import type { EngineInterface, Register } from 'claude-code'
import {
  BOUNDARY_RULE, DEFAULT_LIMITS, FOLDER_PLACEHOLDER, fillFolder, type Handoff, handoffNotice, handoffRoot, type Level,
  type Limits, levelOf, MAX_AGE_MS, modelNote, personNote, projectSlug, titleOf
} from './guard'

// The context guard: it reads the main session's context size after each tool call, prompt and turn,
// tells the model once per level (warning, hard limit) to plan or run a handoff, and tells the person
// once per level when a turn ends. At a session's start it hands the model the handoff rule and,
// after a start or a /clear, the open handoffs of the folder. The folder is named after the session's
// project root, which a `cd` in its shell does not move, and the mod writes it into the handoff
// skill's text, so the skill writes where the next session looks.

type Levels = { model: Level; person: Level }
type Guard = {
  limits: Limits
  /** Per session: the highest level already told to the model and to the person. */
  told: Map<string, Levels>
}
type Measure = { level: Level; tokens: number; seen: Levels }

const limit = (value: unknown, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

export const register: Register = (on, options) => {
  // Kept by the module, so a reload may tell a level once more, never less.
  const guard: Guard = {
    limits: {
      warn: limit(options?.warnTokens, DEFAULT_LIMITS.warn),
      hard: limit(options?.hardTokens, DEFAULT_LIMITS.hard)
    },
    told: new Map()
  }
  // The session this Claude Code process ran last: after a /clear, the one whose handoff to point at.
  let lastSession: string | undefined

  on('classic.PostToolUse', async ($, e, next) => {
    const result = await next(e)
    const note = await noteForModel($, guard, e)
    return note ? { ...result, additionalContext: [...(result.additionalContext ?? []), note] } : result
  })

  on('classic.UserPromptSubmit', async ($, e, next) => {
    const result = await next(e)
    const note = await noteForModel($, guard, e)
    return note ? { ...result, additionalContext: [...(result.additionalContext ?? []), note] } : result
  })

  on('classic.Stop', async ($, e, next) => {
    const result = await next(e)
    if (e.agent_id) return result
    const m = await measure($, guard, e.session_id)
    if (m && m.level > 0 && m.seen.person < m.level) {
      m.seen.person = m.level
      await $.ui.log(personNote(m.level, m.tokens, guard.limits), { to: 'transcript' })
    }
    return result
  })

  on('classic.SessionStart', async ($, e, next) => {
    const result = await next(e)
    const previous = lastSession !== e.session_id ? lastSession : undefined
    lastSession = e.session_id
    if (e.agent_id || e.source === 'resume' || e.source === 'fork') return result
    const notes = [BOUNDARY_RULE]
    if (e.source === 'startup' || e.source === 'clear') {
      const folder = await sessionFolder($, e.cwd)
      const notice = folder ? handoffNotice(await openHandoffs($, folder), previous) : undefined
      if (notice) notes.push(notice)
    }
    return { ...result, additionalContext: [...(result.additionalContext ?? []), notes.join('\n\n')] }
  })

  on('skill.prompt', async ($, e, next) => {
    const result = await next(e)
    if (!result.text.includes(FOLDER_PLACEHOLDER)) return result
    const folder = await sessionFolder($)
    return folder ? { text: fillFolder(result.text, folder) } : result
  })
}

/**
 * The handoffs folder of this session: named after its project root with links resolved (else `fallback`,
 * a directory the hook was given); undefined without a home folder.
 */
async function sessionFolder ($: EngineInterface, fallback?: string): Promise<string | undefined> {
  const home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? ''
  const root = await $.session.root().catch(() => fallback)
  if (!home || !root) return undefined
  const real = (await $.fs.stat(root, { resolve: true }).catch(() => undefined))?.realPath ?? root
  return `${handoffRoot(await $.env.get('XDG_STATE_HOME'), home)}/${projectSlug(real)}`
}

/** The session's context size and its level, with the levels already told; undefined before any response. */
async function measure ($: EngineInterface, guard: Guard, sessionId: string): Promise<Measure | undefined> {
  const tokens = (await $.session.usage()).context.tokens
  if (tokens === undefined) return undefined
  const level = levelOf(tokens, guard.limits)
  const seen = guard.told.get(sessionId) ?? { model: 0, person: 0 }
  // The context dropped (compaction, rewind): tell each level again when it comes back.
  if (level < seen.model) seen.model = level
  if (level < seen.person) seen.person = level
  guard.told.set(sessionId, seen)
  return { level, tokens, seen }
}

/** The note for the model when the main session's context reaches a level it was not told yet. */
async function noteForModel ($: EngineInterface, guard: Guard, e: { session_id: string; agent_id?: string }) {
  if (e.agent_id) return undefined // a subagent's context is not the session's
  const m = await measure($, guard, e.session_id)
  if (!m || m.level === 0 || m.seen.model >= m.level) return undefined
  m.seen.model = m.level
  return modelNote(m.level, m.tokens, guard.limits)
}

/** The open handoffs of a handoffs folder, at most a week old; none when the folder is missing. */
async function openHandoffs ($: EngineInterface, folder: string): Promise<Handoff[]> {
  const entries = await $.fs.list(folder).catch(() => [])
  const now = await $.clock.now()
  const found: Handoff[] = []
  for (const entry of entries) {
    if (entry.kind !== 'file' || !entry.name.endsWith('.md')) continue
    const ageMs = now - entry.mtimeMs
    if (ageMs > MAX_AGE_MS) continue
    const path = `${folder}/${entry.name}`
    const title = titleOf(await $.fs.read(path, { length: 4096 }).catch(() => ''))
    found.push({ path, title, ageMs })
  }
  return found
}
