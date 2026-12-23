import type { EngineInterface, Register } from 'claude-code'
import { carriedNote, carry } from './facts'
import {
  boundaryRule, DEFAULT_LIMITS, FOLDER_PLACEHOLDER, fillSkill, HANDOFF_NAME, type Handoff, handoffNotice, handoffRoot,
  type Level, type Limits, levelOf, MAX_AGE_MS, modelNote, type OldHandoffs, personNote, projectSlug, titleOf
} from './guard'
import { droppedNote, droppedQuestions } from './questions'
import { type Decision, decide, isPerson } from './rotate'

// The context guard: it reads the main session's context size after each tool call, prompt and turn,
// tells the model once per level (warning, hard limit) to plan or run a handoff, and tells the person
// once per level when a turn ends. At a session's start it hands the model the handoff rule and,
// after a start or a /clear, the open handoffs of the folder. The folder is named after the session's
// project root, which a `cd` in its shell does not move, and the mod writes it into the handoff
// skill's text, so the skill writes where the next session looks. Once a tool call leaves this session's
// handoff written, the mod adds to it the "Lasting facts" of the one it goes on from, and names to the model the
// open questions of that one that it no longer asks. With `autoContinue`
// on, when the session goes idle after a handoff that says the work can continue alone, the mod clears
// the session and resumes the handoff in the new one; `rotate.ts` holds the rules. With `useAgentBox` on, the skill's
// text also says when the resumed step goes to a box of the `agent-box` plugin.

type Levels = { model: Level; person: Level }
type Guard = {
  limits: Limits
  /** Per session: the highest level already told to the model and to the person. */
  told: Map<string, Levels>
  /** The dropped questions already told, each with its handoff. */
  dropped: Set<string>
}
type Measure = { level: Level; tokens: number; seen: Levels }
/** What the module knows about going on alone; it outlives a /clear, not a reload. */
export type Alone = {
  enabled: boolean
  max: number
  delayMs: number
  /** Grows with every prompt and turn, so a pending rotation sees that the session moved on. */
  moves: number
  turn?: { startedAt: number; reason?: string }
  lastEditAt?: number
  background: number
  rotations: number
  previousStep?: string
  /** The handoff a rotation or a notice was already made for in this turn. */
  handled?: string
}

/** The skill's name as a slash command. */
const COMMAND = 'handoff:handoff'

/** The tools that write files; Bash does too. */
const EDITS = new Set(['Edit', 'Write', 'NotebookEdit'])
const isHandoff = (input: unknown) =>
  /[\\/]claude-handoffs[\\/]/.test(String((input as { file_path?: unknown } | undefined)?.file_path ?? ''))

const limit = (value: unknown, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

export const register: Register = (on, options) => {
  // Kept by the module, so a reload may tell a level once more, never less.
  const guard: Guard = {
    limits: {
      warn: limit(options?.warnTokens, DEFAULT_LIMITS.warn),
      hard: limit(options?.hardTokens, DEFAULT_LIMITS.hard)
    },
    told: new Map(),
    dropped: new Set()
  }
  const alone: Alone = {
    enabled: options?.autoContinue === true,
    max: limit(options?.maxAutoSessions, 10),
    delayMs: Math.max(0, limit(options?.autoDelaySeconds, 10)) * 1000,
    moves: 0,
    background: 0,
    rotations: 0
  }
  const useBoxes = options?.useAgentBox === true
  // The session this Claude Code process ran last: after a /clear, the one whose handoff to point at.
  let lastSession: string | undefined

  on('classic.PostToolUse', async ($, e, next) => {
    const result = await next(e)
    // A subagent's edit too: it leaves a handoff already written just as stale.
    if (EDITS.has(e.tool_name) && !isHandoff(e.tool_input)) alone.lastEditAt = await $.clock.now()
    const carried = !e.agent_id && (e.tool_name === 'Bash' || EDITS.has(e.tool_name))
      ? await carryOver($, guard, e.session_id).catch(err => [
        `[handoff] The plugin could not complete "Lasting facts": ${String(err)}. Copy them from the handoff you resumed.`])
      : []
    const notes = [...carried, await noteForModel($, guard, e)].filter(note => note !== undefined)
    return notes.length ? { ...result, additionalContext: [...(result.additionalContext ?? []), ...notes] } : result
  })

  on('classic.UserPromptSubmit', async ($, e, next) => {
    const result = await next(e)
    const note = await noteForModel($, guard, e)
    return note ? { ...result, additionalContext: [...(result.additionalContext ?? []), note] } : result
  })

  on('classic.Stop', async ($, e, next) => {
    const result = await next(e)
    if (e.agent_id) return result
    alone.background = e.background_tasks?.length ?? 0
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
    const notes = [boundaryRule(alone.enabled)]
    if (e.source === 'startup' || e.source === 'clear') {
      const folder = await sessionFolder($, e.cwd)
      const found = folder ? await openHandoffs($, folder) : undefined
      const notice = found && handoffNotice(found.recent, previous, found.old)
      if (notice) notes.push(notice)
    }
    return { ...result, additionalContext: [...(result.additionalContext ?? []), notes.join('\n\n')] }
  })

  on('session.state', async ($, e, next) => {
    const result = await next(e)
    if (alone.enabled && e.status === 'idle') await consider($, alone)
    return result
  })

  on('prompt.submit', async ($, e, next) => {
    alone.moves++
    if (isPerson(e.origin.kind)) {
      alone.rotations = 0
      alone.previousStep = undefined
    }
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      alone.moves++
      alone.turn = { startedAt: await $.clock.now() }
      alone.background = 0
      alone.handled = undefined
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined && alone.turn) alone.turn.reason = e.reason
    return next(e)
  })

  on('skill.prompt', async ($, e, next) => {
    const result = await next(e)
    if (!result.text.includes(FOLDER_PLACEHOLDER)) return result
    // Inside a box the step is done there: a box opens no other.
    const boxes = useBoxes && !(await $.env.get('AGENT_BOX'))
    return { text: fillSkill(result.text, await sessionFolder($), alone.enabled, boxes) }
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

/**
 * The open handoffs of a handoffs folder: each one of at most a week, and how many are older, with the newest of
 * those, the only old one it reads; none when the folder is missing.
 */
async function openHandoffs (
  $: EngineInterface, folder: string
): Promise<{ recent: Handoff[]; old: OldHandoffs | undefined }> {
  const entries = await $.fs.list(folder).catch(() => [])
  const now = await $.clock.now()
  const withTitle = async (file: { path: string; ageMs: number }): Promise<Handoff> =>
    ({ ...file, title: titleOf(await $.fs.read(file.path, { length: 4096 }).catch(() => '')) })
  const recent: Handoff[] = []
  let count = 0
  let newest: { path: string; ageMs: number } | undefined
  for (const entry of entries) {
    if (entry.kind !== 'file' || !entry.name.endsWith('.md')) continue
    const file = { path: `${folder}/${entry.name}`, ageMs: now - entry.mtimeMs }
    if (file.ageMs <= MAX_AGE_MS) recent.push(await withTitle(file))
    else if (HANDOFF_NAME.test(entry.name)) {
      count++
      if (!newest || file.ageMs < newest.ageMs) newest = file
    }
  }
  return { recent, old: newest && { count, newest: await withTitle(newest) } }
}

/**
 * Completes the "Lasting facts" of this session's handoff, when it has one. The notes for the model: what that changed,
 * and, once each, the questions open in the handoff before it that it no longer asks.
 */
async function carryOver ($: EngineInterface, guard: Guard, sessionId: string | undefined): Promise<string[]> {
  const id = sessionId?.slice(0, 8)
  const folder = id ? await sessionFolder($) : undefined
  if (!id || !folder) return []
  // Oldest first by their last change: the model may write the date in the name in another time zone.
  const ending = (dir: string, end: string) => $.fs.list(dir).catch(() => []).then(entries => entries
    .filter(entry => entry.kind === 'file' && entry.name.endsWith(end))
    .sort((a, b) => a.mtimeMs - b.mtimeMs || (a.name < b.name ? -1 : 1)).map(entry => entry.name))
  const mine = (await ending(folder, `-${id}.md`)).at(-1)
  if (!mine) return []
  // It goes on from this session's earlier handoff, which already has the others, or from those it claimed.
  const archive = `${folder}/archive`
  const earlier = (await ending(archive, `-${id}.md`)).filter(name => !name.includes('.claimed-')).at(-1)
  const sources = earlier ? [earlier] : await ending(archive, `.claimed-${id}.md`)
  const path = `${folder}/${mine}`
  const text = await $.fs.read(path)
  const day = /^(\d{4})(\d\d)(\d\d)-/.exec(mine)
  const before = await Promise.all(sources.map(name => $.fs.read(`${archive}/${name}`)))
  const key = (question: { text: string }) => `${path}\n${question.text}`
  const dropped = droppedQuestions(text, before).filter(question => !guard.dropped.has(key(question)))
  for (const question of dropped) guard.dropped.add(key(question))
  const notes = dropped.length ? [droppedNote(path, dropped)] : []
  const carried = carry(text, before, `${day ? day.slice(1).join('-') : new Date(await $.clock.now()).toISOString().slice(0, 10)} ${id}`)
  if (carried.text === text) return notes
  await $.fs.write(path, carried.text)
  return [carriedNote(path, carried), ...notes]
}

/** What to do with this session's handoff, as things stand now. */
async function decision ($: EngineInterface, alone: Alone): Promise<Decision> {
  const folder = await sessionFolder($)
  if (!folder) return { action: 'none' }
  const id = (await $.session.id()).slice(0, 8)
  const mine = (await $.fs.list(folder).catch(() => []))
    .filter(entry => entry.kind === 'file' && entry.name.endsWith(`-${id}.md`))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)[0]
  if (!mine) return { action: 'none' }
  const path = `${folder}/${mine.name}`
  return decide({
    handoff: { path, mtimeMs: mine.mtimeMs, text: await $.fs.read(path) },
    turn: alone.turn,
    lastEditAt: alone.lastEditAt,
    background: alone.background,
    draft: (await $.prompt.read()).text,
    rotations: alone.rotations,
    maxRotations: alone.max,
    previousStep: alone.previousStep
  })
}

/** When the session goes idle: say why it stops, or announce the rotation and make it after a pause. */
async function consider ($: EngineInterface, alone: Alone): Promise<void> {
  const moves = alone.moves
  const first = await decision($, alone)
  if (first.action === 'none' || alone.handled === first.path || alone.moves !== moves) return
  alone.handled = first.path
  if (first.action === 'stop') return tell($, alone, first)
  const seconds = Math.round(alone.delayMs / 1000)
  $.ui.toast(`Handoff ready: going on in a new session in ${seconds} s. Type anything to stay here.`, { timeoutMs: alone.delayMs })
  $.clock.after(alone.delayMs, () => {
    void rotate($, alone, moves).catch(err => tell($, alone, { path: first.path, reason: String(err) }))
  })
}

/** Clears the session and resumes its handoff in the new one, when it still should. */
async function rotate ($: EngineInterface, alone: Alone, moves: number): Promise<void> {
  const now = await decision($, alone)
  if (now.action === 'none' || alone.moves !== moves) return // a prompt or a turn came in between
  if (now.action === 'stop') return tell($, alone, now)
  const loaded = await $.session.load({ messages: [] })
  if (loaded.skip !== undefined) return tell($, alone, { path: now.path, reason: loaded.skip })
  alone.rotations++
  alone.previousStep = now.step
  alone.lastEditAt = undefined
  await resume($, alone, now.path)
}

/** Starts the new session on the handoff; if it will not take the command, leaves it in the box, when empty, and says so. */
export async function resume ($: Pick<EngineInterface, 'clock' | 'command' | 'prompt' | 'ui'>, alone: Alone, path: string): Promise<void> {
  const isFree = async () => !(await $.prompt.read()).text.trim()
  const moves = alone.moves
  for (const waitMs of [0, 1000, 5000]) {
    if (waitMs) await $.clock.sleep(waitMs)
    if (alone.moves !== moves) return // it entered after all, or the person wrote
    if (!await isFree()) break // the person is writing
    try {
      await $.command.run({ command: COMMAND, args: `resume ${path} unattended` })
      return
    } catch (err) {
      await $.ui.log(`Could not resume the handoff: ${String(err)}`, { to: 'debug' })
    }
  }
  const isFilled = await isFree() && (await $.prompt.fill({ text: `/${COMMAND} resume ${path}` })).isFilled
  await tell($, alone, { path, reason: `the new session did not start on it; ${isFilled ? 'press Enter' : 'type "continue"'} to resume` })
}

/** Tells the person why the work waits for them; a notification too when it was going on alone. */
async function tell ($: Pick<EngineInterface, 'ui'>, alone: Alone, why: { path: string; reason: string }): Promise<void> {
  await $.ui.log(`Handoff ready, waiting for you: ${why.reason}. ${why.path}`, { to: 'transcript' })
  if (alone.rotations > 0) await $.ui.notify(`Waiting for you: ${why.reason}`, { title: 'Handoff' }).catch(() => undefined)
}
