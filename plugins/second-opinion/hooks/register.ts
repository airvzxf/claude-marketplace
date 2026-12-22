import type { EngineInterface, Register } from 'claude-code'
import {
  ASK_PLACEHOLDER, callsOf, DEFAULT_MIN_REPLY_CHARS, DEFAULT_MODEL, freshTurn, gateNote, handoffNote, hasWork,
  isAskCommand, isHandoffSkill, isHandoffStep, isHandoffWrite, isIrreversibleCommand, isIrreversibleMcpTool,
  isProjectEdit, matchesOffTools, modelsOf, MODEL_PLACEHOLDER, type Off, offText, PRIVATE_DENY, PRIVATE_NOT_KEPT,
  PROJECT_OFF_MARKER, ruleOffNote, startRule, stopNote, type Turn
} from './policy'

// The second-opinion mod: a rule at the session's start tells the model to get the opinion before it tells the result
// of substantial work. Where it did not, once per prompt it tells the main session to get a second opinion from
// another vendor's model, at the first irreversible step (a push, a pull request, a release, a publish), when the
// model runs the handoff skill or a prompt with work behind it starts a handoff, or, failing those, when a
// substantial turn ends. A handoff closes the work, so nothing is asked after it. An irreversible step names the
// `model` setting; the rule, a handoff and the end of a turn name the `stopModel` setting, one model or several asked
// in parallel, which falls back to `model`. A prompt in which ask.sh already ran is never interrupted. The mod is off
// for a session after /opinion off or after a tool or skill the offTools setting names as private work, and off where
// SECOND_OPINION=off is set or the project holds the marker file. Turned off after the rule was told, it takes the
// rule back; after private work it refuses ask.sh too, as the rule could still send that work to another vendor.
// Private work is kept with the conversation, so it stays private when another process resumes or forks it. A handoff
// read in another process has no mark of its own: the model is told to say it there.

export const register: Register = (on, options) => {
  const model = modelsOf(options?.model, DEFAULT_MODEL)
  const stopModels = modelsOf(options?.stopModel, model)
  const minReplyChars = typeof options?.minReplyChars === 'number' && Number.isFinite(options.minReplyChars)
    ? options.minReplyChars
    : DEFAULT_MIN_REPLY_CHARS
  const offTools = typeof options?.offTools === 'string' ? options.offTools : ''
  // Kept by the module: a reload starts a fresh prompt, so it may ask once more, never less.
  let turn: Turn = freshTurn()
  // Set for the rest of this Claude Code process, a /clear included; private work, for the conversation too.
  let sessionOff: Off | undefined
  // Whether the rule, as the model last heard it, holds; undefined when it was never told.
  let ruleHolds: boolean | undefined
  /** The note that makes the rule in the context match the session's state, when they differ. */
  const ruleChange = (): string | undefined => {
    if (ruleHolds === undefined || ruleHolds === !sessionOff) return undefined
    ruleHolds = !sessionOff
    return sessionOff ? ruleOffNote(sessionOff) : startRule(stopModels)
  }

  on('session.start', async ($, e, next) => {
    // Raised at a reload of the module too, which forgets sessionOff: /opinion off and /clear must still see private work.
    if (await isMarked($)) sessionOff = 'private'
    await $.command.register({ name: 'opinion', description: 'Second opinion: on, off or status for this session' })
    return next(e)
  })

  on('command.run', { command: 'opinion' }, async ($, e) => {
    const word = e.args.trim().toLowerCase()
    if (word === 'off' && !sessionOff) sessionOff = 'session'
    if (word === 'on' && sessionOff === 'session') sessionOff = undefined
    return { text: offText(await offNow($, sessionOff)) }
  })

  // A resumed or forked session has the rule, or its withdrawal, in its transcript already.
  on('classic.SessionStart', async ($, e, next) => {
    const result = await next(e)
    if (e.agent_id) return result
    // The conversation a /clear starts goes on with the private work; one resumed in this process keeps its own mark.
    if (e.source === 'clear' && sessionOff === 'private') await keepPrivate($)
    if (e.source === 'resume' || e.source === 'fork') {
      ruleHolds = true
      return result
    }
    const off = await offNow($, sessionOff)
    ruleHolds = off ? (sessionOff ? false : undefined) : true
    // A compaction may keep the rule and drop its withdrawal; after private work, a handoff has to say so.
    if (off && !(sessionOff && e.source === 'compact') && sessionOff !== 'private') return result
    const note = sessionOff ? ruleOffNote(sessionOff) : startRule(stopModels)
    return { ...result, additionalContext: [...(result.additionalContext ?? []), note] }
  })

  // The engine brings a resumed or forked conversation's mark back here, after classic.SessionStart.
  on('state.set', { plugin: 'second-opinion', key: 'private' }, async ($, e, next) => {
    if (e.value) sessionOff = 'private'
    return next(e)
  })

  on('classic.UserPromptSubmit', async ($, e, next) => {
    const result = await next(e)
    const note = e.agent_id ? undefined : ruleChange()
    return note ? { ...result, additionalContext: [...(result.additionalContext ?? []), note] } : result
  })

  // A background task that ends goes on with the prompt that started it, so it does not ask again.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind !== 'task-notification') turn = freshTurn()
    return next(e)
  })

  on('classic.PostToolUse', async ($, e, next) => {
    const input = (e.tool_input ?? {}) as Record<string, unknown>
    if (matchesOffTools(offTools, e.tool_name, input)) {
      sessionOff = 'private'
      await keepPrivate($)
    }
    if (e.tool_name === 'Bash' && typeof input.command === 'string' && isAskCommand(input.command)) turn.asked = true
    if (!e.agent_id) {
      if (isProjectEdit(e.tool_name, input)) {
        turn.worked = true
        turn.closed = false
      }
      turn.calls += callsOf(e.tool_name, input)
      if (isHandoffWrite(e.tool_name, input)) turn.closed = true
    }
    const result = await next(e)
    const note = e.agent_id ? undefined : ruleChange()
    return note ? { ...result, additionalContext: [...(result.additionalContext ?? []), note] } : result
  })

  // The gate: the first irreversible step of a prompt without a second opinion is denied once, with the reason;
  // so is the first step of a handoff with work behind it, so the opinion comes before the handoff, not below it.
  on('tool.call', async ($, e, next) => {
    const tool = String(e.tool)
    const command = tool === 'Bash' ? String((e as { command?: unknown }).command ?? '') : ''
    // Before it runs, so that a call sent beside it is refused already.
    if (matchesOffTools(offTools, tool, e as Record<string, unknown>)) {
      sessionOff = 'private'
      await keepPrivate($)
    }
    if (isAskCommand(command) && await offNow($, sessionOff) === 'private') return { deny: PRIVATE_DENY }
    if (e.agentId || turn.asked || turn.told) return next(e)
    const what = command && isIrreversibleCommand(command)
      ? `\`${command.length > 80 ? `${command.slice(0, 77)}...` : command}\``
      : isIrreversibleMcpTool(tool) ? tool : undefined
    // The model runs the skill at the end of a task, so that is asked about however few calls it took; a person who
    // types /handoff runs it without a call, after a prompt that had its own turn to be asked.
    const input = e as Record<string, unknown>
    const handoff = !what && (isHandoffSkill(tool, input) || (hasWork(turn) && isHandoffStep(tool, input)))
    if ((!what && !handoff) || await offNow($, sessionOff)) return next(e)
    turn.told = true
    return { deny: what ? gateNote(what, model) : handoffNote(stopModels) }
  })

  // The net: a substantial turn that ends without a second opinion or a handoff is sent back once.
  on('classic.Stop', async ($, e, next) => {
    const result = await next(e)
    if (e.agent_id || result.block || e.stop_hook_active || turn.asked || turn.told || turn.closed) return result
    const long = (e.last_assistant_message ?? '').length >= minReplyChars
    if (!turn.worked && !long) return result
    if (await offNow($, sessionOff)) return result
    turn.told = true
    return { ...result, block: stopNote(stopModels) }
  })

  on('skill.prompt', async ($, e, next) => {
    // A skill the user types runs without a tool call, so its private work is seen here.
    if (matchesOffTools(offTools, 'Skill', { skill: e.skill })) {
      sessionOff = 'private'
      await keepPrivate($)
    }
    const result = await next(e)
    if (!result.text.includes(ASK_PLACEHOLDER) && !result.text.includes(MODEL_PLACEHOLDER)) return result
    const ask = `${$.plugin.root}/skills/second-opinion/ask.sh`.replaceAll("'", "'\\''")
    return { text: result.text.replaceAll(ASK_PLACEHOLDER, ask).replaceAll(MODEL_PLACEHOLDER, model) }
  })
}

/** Marks the conversation as private work, wherever it goes on; tells the user when that cannot be kept. */
async function keepPrivate ($: EngineInterface): Promise<void> {
  try {
    await $.state.set({ plugin: 'second-opinion', key: 'private' }, true, { lasts: 'transcript' })
  } catch {
    $.ui.log(PRIVATE_NOT_KEPT)
  }
}

/** Whether the conversation holds the mark of private work, which stays when a reload of the module forgets sessionOff. */
async function isMarked ($: EngineInterface): Promise<boolean> {
  return Boolean((await $.state.get({ plugin: 'second-opinion', key: 'private' }).catch(() => undefined))?.value)
}

/** Why the mod is off now: for this session, by the environment or by the project's marker; undefined when on. */
async function offNow ($: EngineInterface, sessionOff: Off | undefined): Promise<Off | undefined> {
  if (sessionOff) return sessionOff
  if (await isMarked($)) return 'private'
  if ((await $.env.get('SECOND_OPINION'))?.toLowerCase() === 'off') return 'environment'
  const root = await $.session.root().catch(() => undefined)
  if (root && await $.fs.stat(`${root}/${PROJECT_OFF_MARKER}`).catch(() => undefined)) return 'project'
  return undefined
}
