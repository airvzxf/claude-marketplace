import type { EngineInterface, Register, SessionRateLimit, SessionUsage } from 'claude-code'
import {
  bind, type Binding, type Book, bookRef, bookText, boundNote, fillBack, gather, hasCatalog, readBook, type Reader, unbound
} from './book'
import { isBoxRun, isNoticeOf, runsBox } from './boxes'
import { carriedNote } from './facts'
import { failNote, type Gate, hasBooks, isReading, judgeCall, newGate, noteForPrompt, type Shelf, shelfOf, startRequest } from './gate'
import {
  boundaryRule, DEFAULT_LIMITS, FOLDER_PLACEHOLDER, fillSkill, HANDOFF_NAME, type Handoff, handoffNotice, handoffRoot,
  isForcedResume, isStartTold, type Level, type Limits, levelOf, limitsFrom, limitsOf, MAX_AGE_MS, modelNote, type OldHandoffs,
  personNote, projectSlug, resumeWords, riseOf, startNote, startPersonNote, titleOf
} from './guard'
import {
  carryEnded, endedOf, fail, hear, hearOver, isBehind, keepEnded, leave, type Line, lookAtLine, newLine, noteEnded, type Notices, put, recall, stepAside,
  tidy, usageKnown, wake, watchStart
} from './line'
import { droppedNote, droppedQuestions } from './questions'
import {
  type Account, CHANGED_NOTE, DEFAULT_POINTS, FORCED_RULE, highest, HOLD_MS, holdNote, judge, kept, type Limit, type Mark, markOf,
  MINUTE_MS, paceOf, type Quota, quotaNote, quotaPersonNote, record, released, resumeRule, sharesResets, toldOf, windowsOf
} from './quota'
import {
  closingAt, compacted, endRows, isAllRead, isResumeRun, loadedOf, NO_STEPS, questionsForLater, reportIn, seenAt, type Shown, startOf, startRows,
  statsOf, stepAt, stepName, type Steps
} from './report'
import { ACTS, type Decision, decide, type Facts, isAfterLimit, isClosed, isNotice, isPerson, lookNote, skipsLook, type Turn } from './rotate'
import { configPaths, lookAtSessions } from './sessions'
import { type Look, lookAt, NO_START, pageOf, sizeOf, startIn } from './start'
import {
  endedLine, endedNote, hasRival, isTurnOf, isUsageBack, joinEnded, LOADING_MS, needsNoTurn, nextStep, NO_ENDED, SETTLE_MS, SETTLE_TRIES, TURN_LOOK_MS, turnNote
} from './turns'
import { LATE_MS, loadedFrom, pauseOf, type Plan, planOf, SWAP_MS, WAIT_VERSION, waitIn } from './wait'
import type { Report, Start, Wait } from '../types'

// The context guard: it reads the main session's context size after each tool call, prompt and turn,
// tells the model once per level (warning, hard limit, and with `largeHardTokens` those of a large task) to plan
// or run a handoff, and tells the person once per level when a turn ends. With `startTokens`, the limits of a session go up with
// the size it started with, handoff included; `start.ts` holds the rules of that size, which `$.state` keeps with the
// conversation, as a reload would forget it. At a session's start the mod hands the model
// the handoff rule and, after a start or a /clear, the open handoffs of the folder. The folder is named after the session's
// project root, which a `cd` in its shell does not move, and the mod writes it into the handoff
// skill's text, so the skill writes where the next session looks. Once a tool call leaves this session's
// handoff written, the mod adds to it the "Lasting facts" of the one it goes on from, and names to the model the
// open questions of that one that it no longer asks. With `factBook` on, the handoff holds only the facts that its next
// step needs, and a book beside it (`facts/`) has them all; `book.ts` holds the rules. The mod hands over the others before the
// first action that touches their topic, and `gate.ts` holds the rules of that. With `autoContinue`
// on, when the session goes idle after a handoff that says the work can continue alone, the mod clears
// the session and resumes the handoff in the new one; `rotate.ts` holds the rules. Resumed by hand, such a handoff does not
// start with its open questions, unless it stopped for the person to check in. One that would go on with nothing for the person
// to look at first has the model decide that again, once, as soon as it is written. A notice, an automatic message of a background
// task or of another session, stops none of this by itself: when its turn ends, the same handoff is decided on again. Claude Code
// goes on by itself too, with the old conversation, after a usage limit: in a session that closed with a handoff that prompt
// does not enter, and the handoff is decided on right then, so that only one of the two goes on. With
// `useAgentBox` on, the skill's text also says when the resumed step goes to a box of the `agent-box` plugin.
//
// The usage guard, at the same moments: it reads what is used of the account's 5-hour and weekly limits, tells the model and
// the person when this session has to close, and holds the next one until the window resets or the login on disk is another
// account's; `quota.ts` holds the rules. A reading says neither whose it is nor when it was taken, so `take` notes each one as
// it arrives, with the login then on disk: also the one that Claude Code asks for at its start, before any response. When the
// login changes, the model is told that what it heard of the account before no longer holds.
//
// With `takeTurns`, the sessions of the machine do not start all at once when there is usage again: each one waits for its turn in
// a line, which is a folder with one file for each session; `turns.ts` holds the rules, and `line.ts` the files. What ends in the
// background of a session that closed does not wake it: whoever goes on is told. Any error in that leaves things as without it.
// Without it, that holds for the runs of `agent-box`, which outlive the session, when it closed for the usage.
//
// A change of any option of the plugin loads it again, and a new copy knows nothing of the one before. What a session waits for, with
// what was known of it, is kept in `$.state` for that copy, which goes on with it as the options say by then, or tells the person that
// it ended; `wait.ts` holds the rules.
//
// The session reports, on unless `showReport` is off: once the session has read the handoff that it resumed, and once it has
// written its own, the person sees what its context is made of, and the model never does; `report.ts` holds the rules. They use
// the same looks, and the context broken down at the first prompt and when the skill runs. An error in them goes to the debug
// log and no further. What a reload must not forget is in `$.state`; the list of steps is not, and the report says so.

type Levels = {
  model: Level
  person: Level
  /** Who was told that the session started past the largest start. */
  start: { model: boolean; person: boolean }
}
type Guard = {
  /** The ones of the options; those of a session go up with its start. */
  limits: Limits
  /** The start of a session that its limits are for; 0 keeps them fixed. */
  usual: number
  /** The start where they stop going up; it counts only above `usual`. */
  largest: number
  /** Per session: the highest level already told to the model and to the person. */
  told: Map<string, Levels>
  /** The dropped questions already told, each with its handoff. */
  dropped: Set<string>
  /** The handoffs whose `User looks first` the model was already told to decide again. */
  looked: Set<string>
  /** The claimed handoffs already looked at, to put back the facts that are only in a book. */
  filled: Set<string>
  /** The end of the last work on the handoffs: see `inTurn`. */
  last: Promise<unknown>
  /** Undefined with the session reports off. */
  reports?: Reports
}
/** The handoff of a session as a tool call left it, before the plugin completes it, and the text of those it goes on from, once read. */
type Written = { path: string; version: string; text: string; before: string[] }
/** What the module keeps of a session for its reports; the rest is in `$.state`. */
type Reports = {
  session?: string
  /** Whether it began here and has no response yet: only then what is in the context is what was loaded. */
  isNew: boolean
  steps: Steps
  /** How many times the context was broken down. */
  breakdowns: number
  /** The pages read when the claimed handoffs were last looked at. */
  checked?: string
  /** The last end report shown, and the one of the session right before this one, when it had any. */
  shown?: Shown
  before?: Shown
  /** As the one of `Guard`: two calls that end at once would show a report twice. */
  last: Promise<unknown>
}
type Measure = {
  level: Level
  tokens: number
  seen: Levels
  /** The ones of this session. */
  limits: Limits
  /** What the session started with, 0 when unknown, and how much that moved its limits. */
  start: number
  rise: number
  /** Whether the start is past the largest one, enough to tell it, once its last page is counted. */
  isPast: boolean
  /** What is kept of the start; undefined when nothing is. */
  kept: Start | undefined
}
type QuotaGuard = {
  /** Points of the 5-hour limit that closing a session takes; 0 or less turns the guard off. */
  points: number
  /** The account of the login on disk, empty while it is not known, and the version of the record that said so. */
  login: { id: string; mtimeMs?: number }
  accounts: Map<string, Account>
  /** The last reading recorded, as text, and the account it was recorded for. */
  last?: string
  owner: string
  /** The looks so far, and the latest one that recorded: one that took longer must not put an older reading back. */
  looks: number
  recorded: number
  open?: { at: number; count: number; working: number }
  marks: Mark[]
  /** The sessions told to go on whatever the usage. */
  forced: Set<string>
  /** With `takeTurns`, the other sessions are told of each reading that has just come. */
  line?: Line
}
/** A handoff that waits for usage: for the reset of `quota`, unless `until` comes first. Without `quota`, one that waits for its turn. */
type Hold = {
  path: string
  quota?: Limit
  /** The last turn when its line was said: after another one, it is said again. */
  turn?: Turn
  account: string
  until: number
  timer?: { cancel: () => void }
}
/** What this copy of the plugin keeps in `$.state` for the next one. */
type Kept = {
  /** The one that this copy read or wrote last: when what is there has another, another copy wrote it. */
  version?: number
  /** The conversation that waited last, which may have begun before this copy was loaded. */
  session?: string
  wait?: Wait
  /** Whether another copy has the wait by now. */
  isStale?: boolean
  /** A new one each time that the wait ends: a write that was on its way then does not bring it back. */
  stay: object
  /** Nothing waits any more. */
  forget: () => void
  /** The end of the last work on it, which is done one by one. */
  last: Promise<unknown>
}
/** What the module knows about going on alone; it outlives a /clear, and a reload only while the session waits: see `memoryOf`. */
export type Alone = {
  enabled: boolean
  max: number
  delayMs: number
  /** Grows with every prompt and turn but those of a notice, so what opened a session sees that it moved on. */
  moves: number
  /** The last turn of the main loop; none once the person wrote after it. */
  turn?: Turn
  /** Whether the next turn is the one of a notice, which has just come. */
  isNoticeNext?: boolean
  /**
   * Only while the session is idle, and a new one each time, also when a hold ends: whether its handoff was decided on, and the
   * pause before it goes on, with when that began in a copy of the plugin from before a reload. A look that is on its way decides
   * only for the one it began with.
   */
  idle?: { isDecided?: boolean; pause?: { cancel: () => void }; since?: number }
  /** Whether the engine said that the session is not idle; of one that is, a new copy of the plugin hears nothing. */
  isBusy?: boolean
  lastEditAt?: number
  background: number
  /** Whether all of that is runs of `agent-box`. */
  areBoxes: boolean
  /** The ids of all the runs of `agent-box` that this process left in the background, also once they ended. */
  boxes: Set<string>
  /** Without `takeTurns`, whether the next session is to start by itself while those go on, as this one closed for the usage. */
  isBoxLeft?: boolean
  /** The next session, while the plugin loads it, or while it is seen whether the copy before this one did. */
  loading?: { path: string; step: string; isLeft?: true }
  rotations: number
  previousStep?: string
  /** Whether the last thing decided about a handoff was a stop for the person to check in. */
  isCheckIn?: boolean
  hold?: Hold
  kept?: Kept
  /** When this copy of the plugin was loaded. */
  loadedAt?: number
  /** While it takes up the wait of the copy before: what comes meanwhile has to find it. */
  taking?: Promise<unknown>
  /** Why that wait ended, until the person is told. */
  lost?: string
  /** With `takeTurns`, what it keeps of the line of the sessions that wait; without it, nothing of that runs. */
  line?: Line
}

/**
 * Whether the open questions of a handoff that says `yes` wait when a person resumes it. Without going on alone, or after a stop
 * for the person to check in, that pause is for them, and the questions come first.
 */
const areQuestionsLater = ({ enabled, isCheckIn }: Alone) => enabled && !isCheckIn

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
    limits: limitsOf({
      warn: limit(options?.warnTokens, DEFAULT_LIMITS.warn),
      hard: limit(options?.hardTokens, DEFAULT_LIMITS.hard),
      largeWarn: limit(options?.largeWarnTokens, DEFAULT_LIMITS.largeWarn),
      largeHard: limit(options?.largeHardTokens, DEFAULT_LIMITS.largeHard)
    }),
    usual: Math.max(0, limit(options?.startTokens, 0)),
    largest: Math.max(0, limit(options?.maxStartTokens, 0)),
    told: new Map(),
    dropped: new Set(),
    looked: new Set(),
    filled: new Set(),
    last: Promise.resolve(),
    ...options?.showReport === false ? {} : { reports: { isNew: false, steps: NO_STEPS, breakdowns: 0, last: Promise.resolve() } }
  }
  const alone: Alone = {
    enabled: options?.autoContinue === true,
    max: limit(options?.maxAutoSessions, 10),
    delayMs: Math.max(0, limit(options?.autoDelaySeconds, 10)) * 1000,
    moves: 0,
    background: 0,
    areBoxes: true,
    boxes: new Set(),
    rotations: 0
  }
  const quota: QuotaGuard = {
    points: limit(options?.sessionPoints, DEFAULT_POINTS),
    login: { id: '' },
    accounts: new Map(),
    owner: '',
    looks: 0,
    recorded: 0,
    marks: [],
    forced: new Set()
  }
  const line = options?.takeTurns === true && alone.enabled && quota.points > 0 ? newLine(quota.points, alone.delayMs) : undefined
  alone.line = quota.line = line
  const notices: Notices | undefined = line ?? (alone.enabled && quota.points > 0 ? {} : undefined)
  const useBoxes = options?.useAgentBox === true
  const useBook = options?.factBook === true
  const gate = newGate()
  // The session this Claude Code process ran last: after a /clear, the one whose handoff to point at.
  let lastSession: string | undefined

  on('classic.PostToolUse', async ($, e, next) => {
    if (notices && e.tool_name === 'Bash') noteBox(alone, e.tool_input, e.tool_response) // here the command is whole
    const result = await next(e)
    // A subagent's edit too: it leaves a handoff already written just as stale.
    if (EDITS.has(e.tool_name) && !isHandoff(e.tool_input)) {
      alone.lastEditAt = await $.clock.now()
      await keepAgain($, alone, quota)
    }
    let written: Written | undefined
    const carried = !e.agent_id && (e.tool_name === 'Bash' || EDITS.has(e.tool_name))
      ? await inTurn(guard, () => carryOver($, guard, e.session_id, useBook, handoff => { written = handoff })).catch(err => [
        `[handoff] The plugin could not complete "Lasting facts": ${String(err)}. Copy them from the handoff you resumed` +
        `${useBook ? ', and from its book, in the folder `facts` beside `archive`' : ''}.`])
      : []
    const looks = alone.enabled ? lookAgain(guard, written) : []
    const notes = [...carried, ...looks, ...await notesForModel($, guard, quota, alone, e, true, written?.version)]
    return notes.length ? { ...result, additionalContext: [...(result.additionalContext ?? []), ...notes] } : result
  })

  if (guard.reports) {
    on('classic.PostToolUseFailure', async ($, e, next) => {
      const result = await next(e)
      // Only the reports hear of it, so that the limits of the session are the same without them.
      if (!e.agent_id) await report($, guard, async reports => noteLook($, reports, e, await $.session.usage()))
      return result
    })
  }

  // Of every loop, and before it runs: a call that is refused or fails counts too.
  on('tool.call', { tool: ACTS }, async ($, e, next) => {
    const { turn } = alone
    if (turn) turn.hasActed = true
    if (turn && !isHandoff(e)) turn.actedAt = await $.clock.now()
    await keepAgain($, alone, quota)
    return next(e)
  })

  // A handoff is claimed with a command: it is looked for here and not after the tool's own event, which a command that claims
  // it and then fails does not raise.
  if (useBook) {
    on('turn.step', async function * ($, e, next) {
      if (e.agentId === undefined) await lookAtRequest($, gate)
      return yield * next(e)
    })
    on('tool.call', async ($, e, next) => {
      if (e.agentId !== undefined) return next(e)
      const { deny, tell } = isReading(e.tool) || ((e.tool === 'Write' || e.tool === 'Edit') && isHandoff(e)) ? {} : await askGate($, gate, e)
      if (tell) await $.ui.log(tell, { to: 'transcript' })
      if (deny) return { deny }
      const ran = await next(e)
      if (e.tool === 'Bash') await findShelves($, gate).catch(() => { gate.shelves = undefined }) // looked for again at the next call
      return ran
    }).catch(($, e, next) => {
      const deny = next.called || e.agentId !== undefined ? undefined : failNote(gate, next.error.message ?? next.error.kind)
      return deny ? { deny } : next(e)
    })
  } else { // nothing hands over what a claimed handoff left in its book
    on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
      const ran = await next(e)
      if (e.agentId !== undefined || ran.deny !== undefined) return ran
      const notes = await inTurn(guard, () => fillClaimed($, guard)).catch(err => [
        `[handoff] The plugin could not put the facts back in the handoff you claimed: ${String(err)}. Read them in the book it names.`])
      return notes.length ? { ...ran, context: [...(ran.context ?? []), ...notes] } : ran
    })
  }

  on('classic.UserPromptSubmit', async ($, e, next) => {
    const result = await next(e)
    // The engine asks for the skill's text, where the word is read too, only after this: no note may say to close by then.
    if (isForcedResume(e.prompt)) quota.forced.add(e.session_id)
    const facts = useBook && gate.isPerson && !e.agent_id ? await factsForPrompt($, gate, e.prompt) : []
    const notes = [...facts, ...await notesForModel($, guard, quota, alone, e, false)]
    return notes.length ? { ...result, additionalContext: [...(result.additionalContext ?? []), ...notes] } : result
  })

  on('classic.Stop', async ($, e, next) => {
    const result = await next(e)
    if (e.agent_id) return result
    alone.background = e.background_tasks?.length ?? 0
    for (const task of e.background_tasks ?? []) if (isBoxRun(task)) alone.boxes.add(task.id) // it may be from before a reload
    alone.areBoxes = (e.background_tasks ?? []).every(({ id }) => alone.boxes.has(id))
    const usage = await $.session.usage()
    const m = await measure($, guard, e, usage.context.tokens)
    if (m && m.level > 0 && m.seen.person < m.level) {
      m.seen.person = m.level
      await $.ui.log(personNote(m.level, m.tokens, m.limits, m.start, m.rise), { to: 'transcript' })
    }
    if (m?.isPast && !m.seen.start.person) {
      m.seen.start.person = true
      await $.ui.log(startPersonNote(m.start, guard.largest), { to: 'transcript' })
    }
    const seen = await look($, quota, e.session_id, usage.rateLimits, true).catch(() => undefined)
    if (seen?.level === 2 && !seen.mark.person && !quota.forced.has(e.session_id)) {
      seen.mark.person = true
      await $.ui.log(quotaPersonNote(seen, Boolean(await $.env.get('AGENT_BOX'))), { to: 'transcript' })
    }
    await report($, guard, async reports => {
      await noteLook($, reports, e, usage, m)
      await showStart($, reports, alone, e, usage, m, true)
      await showEnd($, guard, reports, quota, e, usage, m)
    })
    return result
  })

  on('classic.SessionStart', async ($, e, next) => {
    const result = await next(e)
    if (alone.taking) await alone.taking
    const last = lastSession ?? alone.kept?.session
    const previous = last !== e.session_id ? last : undefined
    lastSession = e.session_id
    if (line) wake($, line)
    if (notices && !e.agent_id) await carryEnded($, notices)
    if (previous && !e.agent_id) { // another session took this terminal
      endHold(alone)
      if (!alone.loading) alone.isBoxLeft = false // else, until its first prompt, what ends is for it
      if (!line?.isStarting) leave(line)
      alone.turn = undefined
      if (alone.kept) alone.kept.stay = {}
      alone.kept = undefined // the engine keeps what it has for that one
      if (alone.loading) await nextLoaded($, alone, quota, alone.loading)
      // A fork goes on with the conversation, under an id that claimed nothing: only this gate still has its facts.
      if (e.source !== 'fork') Object.assign(gate, newGate())
    }
    if (!e.agent_id) {
      await report($, guard, async reports => {
        if (e.source === 'fork') reports.session = e.session_id // the same conversation, with its steps
        beginReports(reports, e.session_id, e.source === 'startup' || e.source === 'clear')
        if (e.source === 'compact') await keepReport($, compacted)
      })
    }
    // The handoff is no longer in the context: if it is read again, it counts again.
    if (keepsStart(guard) && !e.agent_id && e.source === 'compact') await keepStart($, start => start.first === undefined ? start : NO_START)
    if (e.agent_id || e.source === 'resume' || e.source === 'fork') return result
    const notes = [boundaryRule(alone.enabled)]
    if (e.source === 'startup' || e.source === 'clear') {
      const folder = await sessionFolder($, e.cwd)
      const found = folder ? await openHandoffs($, folder) : undefined
      const notice = found && handoffNotice(found.recent, previous, found.old, areQuestionsLater(alone))
      if (notice) notes.push(notice)
    }
    return { ...result, additionalContext: [...(result.additionalContext ?? []), notes.join('\n\n')] }
  })

  // Of each copy of the plugin, also in the middle of a session.
  on('session.start', async ($, e, next) => {
    void takeUp($, alone, quota).then(() => { if (line) wake($, line) }) // by then it has its place, if it waits
    await alone.taking // and not for the rest, which may take seconds
    if (e.isInteractive) $.clock.after(LATE_MS, () => { void takeUp($, alone, quota, true) })
    return next(e)
  })

  on('session.state', async ($, e, next) => {
    alone.isBusy = e.status !== 'idle'
    if (alone.taking) await alone.taking
    if (alone.kept?.isStale) Object.assign(alone.kept, { version: undefined, isStale: false }) // only the copy of the plugin in use hears this
    if (!alone.isBusy && alone.loading?.isLeft) alone.loading = undefined // nobody was loading it
    if (line) wake($, line)
    if (e.status === 'idle') alone.idle ??= {}
    else {
      endIdle(alone)
      // Also when no turn begins, as with a compaction: nobody starts from here now. While the next one is loaded, it is that one's.
      if (!line?.isStarting) stepAside(line)
    }
    const result = await next(e)
    if (e.status === 'idle' && alone.lost) await tellLost($, alone, quota)
    else if (alone.kept?.wait?.for === 'command') return result // the next session is loaded and has not begun: there is nothing to decide
    else if (alone.enabled && e.status === 'idle') await (alone.hold ? lookAtHold($, alone, quota, alone.hold) : consider($, alone, quota))
    return result
  })

  on('session.measure', async ($, e, next) => {
    if (quota.points > 0 && e.changed.includes('rateLimits')) {
      try {
        await take($, quota, (await $.session.usage()).rateLimits, true)
      } catch { /* the next response brings another */ }
    }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (alone.taking) await alone.taking
    const { turn } = alone
    if (alone.enabled && isAfterLimit(e.origin.kind, e.text) && await takeOver($, alone, quota)) return { drop: NOT_HERE }
    const isForNext = notices && e.origin.kind === 'task-notification' && (line !== undefined || isNoticeOf(alone.boxes, e.text))
    if (isForNext && await isWaiting($, alone, quota)) {
      await noteEnded($, notices, e.text)
      try {
        await $.ui.log(endedLine(e.text), { to: 'transcript' })
      } catch { /* whoever goes on is told all the same */ }
      return { drop: KEPT }
    }
    const enter = () => notices && !isNotice(e.origin.kind, e.isMeta) ? tellEnded($, notices, e, next) : next(e)
    gate.isPerson = isPerson(e.origin.kind) // not before: another prompt may come while that is decided
    if (alone.turn !== turn) return enter() // one did, or its turn began: this one enters behind it, and takes nothing of it away
    if (isPerson(e.origin.kind)) {
      alone.rotations = 0
      alone.previousStep = undefined
    }
    const opensTurn = e.turnId === undefined
    const isAutomatic = isNotice(e.origin.kind, e.isMeta)
    alone.isNoticeNext = isAutomatic && opensTurn
    if (!isAutomatic) {
      moveOn(alone)
      // It leaves behind what was written until now, unless it came into a turn that no notice opened: there, as ever, that counts.
      if (opensTurn) alone.turn = undefined
      else if (alone.turn?.isNotice) alone.turn = { startedAt: await $.clock.now() }
    }
    const result = await enter() // the turn that it opens starts in there
    if (result.drop !== undefined) alone.isNoticeNext = false
    return result
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      const isAutomatic = alone.isNoticeNext
      alone.isNoticeNext = false
      if (line) line.isStarting = false // the next session began, or it could not be loaded
      if (isAutomatic) {
        endIdle(alone)
        stepAside(line) // it cannot start now: the others go first until this turn ends
      } else moveOn(alone)
      const startedAt = await $.clock.now()
      // Background work that the turn before left alive went on after its handoff, and nobody was told yet. One that waits did not mind it.
      const hasActed = alone.background > 0 && line?.since === undefined && !alone.isBoxLeft
      alone.turn = isAutomatic ? { startedAt, isNotice: true, before: alone.turn, hasActed } : { startedAt }
      alone.background = 0
      await keepAgain($, alone, quota)
    }
    return next(e)
  })

  // It comes right before the end of the turn, which only says `error`.
  on('classic.StopFailure', ($, e, next) => {
    if (!e.agent_id && e.error === 'rate_limit' && alone.turn) alone.turn.isCut = true
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      if (alone.turn) alone.turn.reason = e.reason
      if (e.reason === 'aborted') alone.moves++ // the person is here
    }
    return next(e)
  })

  if (alone.enabled) {
    on('session.end', async ($, e, next) => {
      if (alone.taking) await alone.taking
      const { kept } = alone
      if (kept?.wait && !alone.loading) { // what the person writes from now on is not heard here, and the wait may not come back after it
        if (e.reason === 'unload') await tell($, alone, { path: kept.wait.path, reason: 'the plugin was turned off' }).catch(() => undefined)
        else kept.forget()
        await kept.last
      }
      if (!notices) return next(e)
      if (line && !line.isStarting) { // else the next one is being loaded in its place
        endHold(alone)
        leave(line, true)
        await line.last
      }
      await endedOf($, notices) // a /clear begins without what was kept
      return next(e)
    })
  }

  on('skill.prompt', async ($, e, next) => {
    const result = await next(e)
    if (!result.text.includes(FOLDER_PLACEHOLDER)) return result
    // Inside a box the step is done there: a box opens no other.
    const boxes = useBoxes && !(await $.env.get('AGENT_BOX'))
    const usage = await usageRule($, quota, resumeWords(result.text))
    await report($, guard, reports => noteSkill($, reports, isResumeRun(result.text)))
    return { text: fillSkill(result.text, await sessionFolder($), alone.enabled, boxes, usage, useBook, areQuestionsLater(alone)) }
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

/**
 * Changes what is kept of the session's start, and answers it; undefined when it cannot be read or kept, and then the limits are
 * those of the options: a start that is not kept would grow at each look.
 */
async function keepStart ($: EngineInterface, change: (start: Start) => Start): Promise<Start | undefined> {
  try {
    // The calls of one response end at the same time: what another one wrote meanwhile is read again and not undone.
    for (let tries = 0; tries < 20; tries++) {
      const { value, version } = await $.state.get({ plugin: 'handoff', key: 'start' })
      const before = startIn(value)
      const after = change(before)
      if (after === before) return after
      const { isSet } = await $.state.set({ plugin: 'handoff', key: 'start' }, after, { ifVersion: version, lasts: 'transcript' })
      if (isSet) return after
    }
  } catch { /* as if nothing was kept */ }
  return undefined
}

/** Whether the start of a session is kept: its limits go up with it, or its reports tell it. */
const keepsStart = (guard: Guard) => guard.usual > 0 || guard.reports !== undefined

/** The level of a context size under the limits of its session, with what was already told; undefined before any response. */
async function measure ($: EngineInterface, guard: Guard, e: Look, tokens: number | undefined): Promise<Measure | undefined> {
  if (tokens === undefined) return undefined
  // Before the level: the last page of the handoff may be what takes the context past the limit of a usual start.
  const kept = keepsStart(guard) ? await keepStart($, start => lookAt(start, tokens, pageOf(e))) : undefined
  const start = kept && sizeOf(kept)
  const limits = limitsFrom(guard.limits, start, guard.usual, guard.largest)
  const level = levelOf(tokens, limits)
  const seen = guard.told.get(e.session_id) ?? { model: 0, person: 0, start: { model: false, person: false } }
  // The context dropped (compaction, rewind): tell each level again when it comes back.
  if (level < seen.model) seen.model = level
  if (level < seen.person) seen.person = level
  guard.told.set(e.session_id, seen)
  return {
    level,
    tokens,
    seen,
    limits,
    start: start ?? 0,
    rise: riseOf(start, guard.usual, guard.largest),
    isPast: start !== undefined && kept?.open === undefined && isStartTold(start, guard.usual, guard.largest),
    kept
  }
}

/**
 * The notes for the model when the main session's context, or its account's usage, reaches a level it was not told yet, or when
 * the login is no longer of the account whose usage it was told. `written` is the version of the session's handoff that the call left.
 */
async function notesForModel (
  $: EngineInterface, guard: Guard, quota: QuotaGuard, alone: Alone, e: Look & { agent_id?: string }, isAfterResponse: boolean, written?: string
): Promise<string[]> {
  if (e.agent_id) return [] // a subagent's context is not the session's
  const usage = await $.session.usage()
  const notes: string[] = []
  const m = await measure($, guard, e, usage.context.tokens)
  if (m && m.level > 0 && m.seen.model < m.level) {
    m.seen.model = m.level
    notes.push(modelNote(m.level, m.tokens, m.limits))
  }
  if (m?.isPast && !m.seen.start.model) {
    m.seen.start.model = true
    notes.push(startNote(m.start, guard.largest))
  }
  await report($, guard, async reports => {
    if (!isAfterResponse && usage.context.tokens === undefined) return noteFirst($, reports, quota, e.session_id, usage)
    await noteLook($, reports, e, usage, m, { isPrompt: !isAfterResponse, written })
    await showStart($, reports, alone, e, usage, m, false)
  })
  const seen = await look($, quota, e.session_id, usage.rateLimits, isAfterResponse).catch(() => undefined)
  if (quota.forced.has(e.session_id)) return notes
  const near = seen && seen.level > seen.mark.model ? seen : undefined
  const outdated = quota.marks.filter(mark => mark.session === e.session_id && mark.model > 0 && mark.account !== quota.login.id)
  for (const mark of outdated) Object.assign(mark, { model: 0, person: false }) // told again if the login goes back
  if (near) {
    Object.assign(near.mark, { model: near.level, isTold: true })
    notes.push(quotaNote(near, Boolean(await $.env.get('AGENT_BOX')), alone.rotations > 0))
  } else if (outdated.length) notes.push(CHANGED_NOTE)
  return notes
}

/**
 * Records a reading for its account, and answers the account of the login on disk and the time; undefined without a reading.
 * `hasArrived` is true when it came right before, with a response or by itself: it is of the login on disk. Nobody knows whose
 * another new one is, as the login may have changed since it came: it counts only with the resets of the last one recorded, as
 * one more of that account, and its time says nothing about the pace.
 */
async function take (
  $: EngineInterface, quota: QuotaGuard, limits: readonly SessionRateLimit[], hasArrived: boolean
): Promise<{ id: string; now: number } | undefined> {
  const windows = windowsOf(limits)
  if (!windows.length) return undefined
  const turn = ++quota.looks
  const now = await $.clock.now()
  const reading = JSON.stringify(windows)
  const isNew = reading !== quota.last
  if (isNew || !hasArrived) await readLogin($, quota)
  const id = quota.login.id
  const before = quota.accounts.get(quota.owner)
  const isOfOwner = before !== undefined && sharesResets(before.windows, windows)
  if (turn > quota.recorded && (hasArrived || (isNew && isOfOwner))) {
    // With the login changed, a reading with the resets of the account before is a late response of that one.
    if (isNew && !isOfOwner) quota.owner = id
    quota.accounts.set(quota.owner, record(quota.accounts.get(quota.owner), windows, hasArrived ? now : undefined))
    quota.last = reading
    quota.recorded = turn
    if (hasArrived && quota.line) {
      hear($, quota.line, quota.owner, windows, now, async () => (await countSessions($, quota, await $.session.id(), now)).working)
    }
  }
  return { id, now }
}

/**
 * How close the account of the login on disk is to a limit, for this session; undefined while nothing is known of it.
 * `limits` is the last reading of this process, maybe from before a change of login. `isAfterResponse` is false when no
 * response came right before, such as at a prompt.
 */
async function look (
  $: EngineInterface, quota: QuotaGuard, sessionId: string, limits: readonly SessionRateLimit[], isAfterResponse: boolean
): Promise<(Quota & { mark: Mark }) | undefined> {
  const taken = quota.points > 0 ? await take($, quota, limits, isAfterResponse) : undefined
  const account = taken && quota.accounts.get(taken.id)
  if (!account) return undefined
  const { id, now } = taken
  const sessions = (await countSessions($, quota, sessionId, now)).count
  return highest(judge(account.windows, paceOf(account.samples, sessions), sessions, quota.points, now)
    .map(one => kept(one, markOf(quota.marks, sessionId, id || quota.login.id, one.window)))) // it may have got its name meanwhile
}

/** The same, right before something starts; a failure means that nothing is known. */
async function lookNow ($: EngineInterface, quota: QuotaGuard) {
  if (quota.points <= 0) return undefined
  try {
    return await look($, quota, await $.session.id(), (await $.session.usage()).rateLimits, false)
  } catch {
    return undefined
  }
}

/** Does the work of the session reports, one at a time. A failure in it is only for the debug log: nothing else may notice. */
export async function report ($: Pick<EngineInterface, 'ui'>, guard: Pick<Guard, 'reports'>, work: (reports: Reports) => Promise<unknown>): Promise<void> {
  const { reports } = guard
  if (!reports) return
  try {
    await inTurn(reports, () => work(reports))
  } catch (err) {
    try {
      await $.ui.log(`Session report: ${String(err)}`, { to: 'debug' })
    } catch { /* there is nowhere left to say it */ }
  }
}

/** Begins the reports of a session, when it is another one; `isNew` when nobody wrote in it yet. */
function beginReports (reports: Reports, session: string, isNew = false): void {
  const { shown, session: previous } = reports
  if (previous === session) return
  Object.assign(reports, { session, isNew, steps: NO_STEPS, breakdowns: 0, checked: undefined, before: shown?.session === previous ? shown : undefined })
}

/** Changes what is kept of the reports, and answers it; it fails when it cannot be kept, as a report would be shown at each look. */
async function keepReport ($: EngineInterface, change = (kept: Report) => kept): Promise<Report> {
  const before = reportIn((await $.state.get({ plugin: 'handoff', key: 'report' })).value)
  const after = change(before)
  if (after === before) return after
  const { isSet } = await $.state.set({ plugin: 'handoff', key: 'report' }, after, { lasts: 'transcript' })
  if (!isSet) throw new Error('what it needs could not be kept')
  return after
}

/** The context broken down, which takes about 10 ms: at most three times in a session, and undefined after that. */
const breakDown = async ($: EngineInterface, reports: Reports) =>
  reports.breakdowns++ < 3 ? (await $.session.usage({ breakdown: 'summary' })).context.breakdown : undefined

/** Keeps what a session starts with, at its first prompt. In one that did not begin here it is no longer known. */
async function noteFirst ($: EngineInterface, reports: Reports, quota: QuotaGuard, session: string, { rateLimits, cost }: SessionUsage) {
  beginReports(reports, session)
  if (!reports.isNew) return
  reports.isNew = false
  const usage = { account: await loginNow($, quota), windows: windowsOf(rateLimits), ...cost ? { cost: cost.usd } : {} }
  await keepReport($, kept => ({ ...kept, usage }))
  const breakdown = await breakDown($, reports)
  if (breakdown) await keepReport($, kept => ({ ...kept, loaded: loadedOf(breakdown) }))
}

/** The account of the login on disk, read apart: the usage guard tells whose a reading is by when it sees the login change. */
const loginNow = ($: EngineInterface, quota: QuotaGuard) => readLogin($, { ...quota, login: { id: '' }, accounts: new Map(), marks: [] })

/**
 * Notes a look at the context: the step that it ends, the size of the skill's text when it has just come, and the beginning of the
 * closing when the call `written` a version of the session's handoff that no end report told. Without `m`, nobody looked at the start.
 */
async function noteLook (
  $: EngineInterface, reports: Reports, e: Look, { context: { tokens }, rateLimits }: SessionUsage, m?: Measure,
  { isPrompt, written }: { isPrompt?: boolean; written?: string } = {}
) {
  beginReports(reports, e.session_id)
  if (tokens === undefined) return
  reports.isNew = false
  // Loaded after a page was read, it did not see the calls beside that one: not a number, whatever is added, so none is told.
  if (reports.steps.tokens === undefined && m?.kept?.added) reports.steps = { ...reports.steps, others: NaN }
  const isReading = m && m.kept?.open !== undefined
  reports.steps = stepAt(reports.steps, tokens, { call: stepName(e), isPage: pageOf(e) !== undefined, isPrompt, isReading })
  await keepReport($, kept => {
    const now = seenAt(kept, tokens, windowsOf(rateLimits), e.tool_name === 'Skill')
    return written === undefined || written === kept.ended ? now : closingAt(now, tokens)
  })
}

/** Notes a run of the handoff skill: where the closing of the session begins, and the size of the context before its text. */
async function noteSkill ($: EngineInterface, reports: Reports, isResume: boolean) {
  const { started, skillTokens } = await keepReport($)
  if (isResume && started) return // its report was already shown
  const { tokens } = (await $.session.usage()).context
  await keepReport($, kept => ({ ...kept, ...isResume ? { isResume } : tokens === undefined ? {} : { closing: tokens } }))
  if (skillTokens !== undefined && !isResume) return
  const breakdown = await breakDown($, reports)
  const at = tokens === undefined ? {} : { at: tokens }
  if (breakdown) await keepReport($, kept => ({ ...kept, skill: { before: breakdown.totalTokens, ...at } }))
}

/**
 * Shows the start report, once, when all of the claimed handoffs was read; at the end of a turn, with what was seen of that. Then
 * the session may have done all of its work: of its start only the first response and what the reading added are known.
 */
async function showStart (
  $: EngineInterface, reports: Reports, alone: Alone, e: Look, { context, startedAt, rateLimits }: SessionUsage, m: Measure | undefined, isEnd: boolean
) {
  const start = m?.kept
  if (!start || start.open !== undefined) return
  const wasRead = Object.keys(start.read).length > 0
  const pages = JSON.stringify(start.read)
  if (!isEnd && (!wasRead || pages === reports.checked)) return
  reports.checked = pages
  const kept = await keepReport($)
  if (kept.started || kept.isCompacted || !(wasRead || kept.isResume)) return
  const folder = await sessionFolder($)
  if (!folder) return
  const names = (await readerOf($, folder)).claimedBy(e.session_id.slice(0, 8))
  const texts = await Promise.all(names.map(name => $.fs.read(`${folder}/archive/${name}`)))
  const claimed = texts.map((text, i) => statsOf(names[i]!, text))
  const isWhole = isAllRead(claimed, start)
  if (!claimed.length || !(isWhole || isEnd)) return
  const at = await $.clock.now()
  const { tokens, limits } = m
  const known = isWhole ? { tokens, read: start.added } : { tokens: (start.first ?? tokens) + start.added }
  const sum = (key: 'bytes' | 'facts') => claimed.reduce((all, one) => all + one[key], 0)
  const started = { ...known, handoffs: claimed.length, bytes: sum('bytes'), facts: sum('facts') }
  await keepReport($, now => ({ ...now, started })) // first: twice is worse than never
  await show($, startRows({
    tokens, limits, claimed, isWhole, at, window: context.window, report: kept, read: wasRead ? start.added : undefined, ms: at - startedAt,
    windows: windowsOf(rateLimits), before: reports.before, others: reports.steps.others, questions: areQuestionsLater(alone) ? questionsForLater(texts) : []
  }))
}

/** Shows the end report when the open handoff of this session is new, or changed since the last one. */
async function showEnd (
  $: EngineInterface, guard: Guard, reports: Reports, quota: QuotaGuard, e: Look, { context, startedAt, rateLimits, cost }: SessionUsage, m: Measure | undefined
) {
  const folder = m && e.session_id ? await sessionFolder($) : undefined
  if (!m || !folder) return
  const mine = (await filesEnding($, folder, `-${e.session_id.slice(0, 8)}.md`)).at(-1)
  if (!mine) return
  const path = `${folder}/${mine.name}`
  const ended = versionOf(path, mine)
  const kept = await keepReport($)
  if (kept.ended === ended) return
  const written = statsOf(mine.name, await $.fs.read(path))
  const account = await loginNow($, quota)
  const at = await $.clock.now()
  const { limits, usual, largest } = guard
  const [tokens, first, ms] = [m.tokens, m.kept?.first, at - startedAt]
  // First, as in the other one. A handoff written again has a closing of its own.
  await keepReport($, ({ closing, ...others }) => ({ ...others, ended }))
  await show($, endRows({
    tokens, limits, usual, largest, first, written, ms, at, account, window: context.window, report: kept, steps: reports.steps,
    windows: windowsOf(rateLimits), cost: cost?.hasUnknownPrice ? undefined : cost?.usd
  }))
  reports.shown = { session: e.session_id, start: startOf(kept, first), tokens, ms }
}

/** One call for each line: the transcript draws a line break inside a text as an unknown character. */
async function show ($: EngineInterface, rows: readonly string[]) {
  for (const row of rows) await $.ui.log(row, { to: 'transcript' })
}

/** Brings the login on disk up to date, and answers its account; a record that says none keeps the last one. */
async function readLogin ($: EngineInterface, quota: QuotaGuard): Promise<string> {
  const { login, accounts } = quota
  try {
    const path = (await configPaths($)).login
    const { mtimeMs } = await $.fs.stat(path)
    if (mtimeMs === login.mtimeMs) return login.id
    const found: unknown = JSON.parse(await $.fs.read(path)) // caught half written, it fails and is read again
    login.mtimeMs = mtimeMs
    const id = (found as { oauthAccount?: { accountUuid?: unknown } | null } | null)?.oauthAccount?.accountUuid
    if (typeof id !== 'string' || !id) return login.id
    const unnamed = login.id ? undefined : accounts.get('')
    if (unnamed) { // it was this account all along
      accounts.delete('')
      accounts.set(id, unnamed)
      quota.owner = id
      for (const mark of quota.marks) mark.account ||= id
    }
    login.id = id
  } catch { /* unknown: the last one stays */ }
  return login.id
}

/** The sessions open here that may still spend, this one included, and how many of them are at work; counted at most once a minute. */
async function countSessions ($: EngineInterface, quota: QuotaGuard, sessionId: string, now: number): Promise<{ count: number; working: number }> {
  if (quota.open && now - quota.open.at < MINUTE_MS) return quota.open
  const { count, busy } = await lookAtSessions($, sessionId, now)
  quota.open = { at: now, count, working: busy.length }
  return quota.open
}

/** What the skill says about the usage left before it resumes a handoff; `words` are its arguments after `resume`, if it may be that. */
async function usageRule ($: EngineInterface, quota: QuotaGuard, words: readonly string[] | undefined): Promise<string> {
  if (quota.points <= 0 || !words) return ''
  const id = await $.session.id().catch(() => '')
  if (words.includes('--forced')) quota.forced.add(id)
  if (quota.forced.has(id)) return FORCED_RULE
  const seen = await lookNow($, quota)
  const isUnattended = words.includes('unattended')
  if (seen?.level === 2 && !isUnattended) seen.mark.model = 2 // the refusal tells it
  if (seen?.level) seen.mark.isTold = true // and not its `model`: the note of that level is still to come
  return resumeRule(seen, isUnattended)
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

/** The files of a folder whose name ends so, oldest first by their last change: the model may write the date in the name in another time zone. */
const filesEnding = async ($: EngineInterface, folder: string, end: string) => (await $.fs.list(folder).catch(() => []))
  .filter(entry => entry.kind === 'file' && entry.name.endsWith(end))
  .sort((a, b) => a.mtimeMs - b.mtimeMs || (a.name < b.name ? -1 : 1))

/** What tells a handoff from itself before a change. */
const versionOf = (path: string, { mtimeMs }: { mtimeMs: number }) => `${path} ${mtimeMs}`

/**
 * Completes the "Lasting facts" of this session's handoff, when it has one, and says how it was before that. The notes for the
 * model: what that changed, and, once each, the questions open in the handoff before it that it no longer asks.
 */
async function carryOver (
  $: EngineInterface, guard: Guard, sessionId: string | undefined, useBook: boolean, say: (handoff: Written) => void
): Promise<string[]> {
  const id = sessionId?.slice(0, 8)
  const folder = id ? await sessionFolder($) : undefined
  if (!id || !folder) return []
  const ending = async (dir: string, end: string) => (await filesEnding($, dir, end)).map(entry => entry.name)
  const own = (await filesEnding($, folder, `-${id}.md`)).at(-1)
  if (!own) return []
  const mine = own.name
  const path = `${folder}/${mine}`
  const text = await $.fs.read(path)
  const left: Written = { path, version: versionOf(path, own), text, before: [] }
  say(left)
  // It goes on from this session's earlier handoff, which already has the others, or from those it claimed.
  const archive = `${folder}/archive`
  const earlier = (await ending(archive, `-${id}.md`)).filter(name => !name.includes('.claimed-')).at(-1)
  const sources = earlier ? [earlier] : await ending(archive, `.claimed-${id}.md`)
  const day = /^(\d{4})(\d\d)(\d\d)-/.exec(mine)
  const before = await Promise.all(sources.map(name => $.fs.read(`${archive}/${name}`)))
  left.before = before
  const key = (question: { text: string }) => `${path}\n${question.text}`
  const dropped = droppedQuestions(text, before).filter(question => !guard.dropped.has(key(question)))
  for (const question of dropped) guard.dropped.add(key(question))
  const notes = dropped.length ? [droppedNote(path, dropped)] : []
  const { read, claimedBy } = await readerOf($, folder)
  const named = await Promise.all(sources.map((name, i) => gather(name, before[i]!, folder, read, useBook ? claimedBy : undefined)))
  const written = useBook || hasCatalog(text) ? await read(bookRef(mine)) : undefined
  const binding: Binding = {
    name: mine,
    text,
    folder,
    sources: named,
    own: written === undefined ? undefined : await readBook(written, bookRef(mine)),
    stamp: `${day ? day.slice(1).join('-') : await today($)} ${id}`
  }
  if (!useBook) {
    const { text: after, carried, problems } = unbound(binding)
    if (after === text) return notes
    await $.fs.write(path, after)
    return [carriedNote(path, { ...carried, problems }), ...notes]
  }
  const { isNew, ...bound } = await bindAndKeep($, binding, written)
  if (bound.text !== text) await $.fs.write(path, bound.text)
  return isNew || bound.text !== text ? [boundNote(path, folder, bound), ...notes] : notes
}

/** The note about a handoff that goes on alone with nothing to look at: once for each file, as the model may leave that line as it is. */
function lookAgain (guard: Guard, handoff: Written | undefined): string[] {
  if (!handoff || guard.looked.has(handoff.path) || !skipsLook(handoff.text, handoff.before)) return []
  guard.looked.add(handoff.path)
  return [lookNote(handoff.path)]
}

/** The short handoff, once its book is on disk with every fact; the whole list, and why, when anything of that fails. */
async function bindAndKeep ($: EngineInterface, binding: Binding, written: string | undefined) {
  try {
    const bound = bind(binding)
    return { ...bound, isNew: bound.book !== undefined && await keepBook($, binding.folder, bound.book, written) }
  } catch (err) {
    return { ...unbound(binding, `it could not be written (${String(err)})`), isNew: false }
  }
}

/** Writes a book, unless it is as `written` already, and reads it back; whether it changed. */
async function keepBook ($: EngineInterface, folder: string, book: Book, written: string | undefined): Promise<boolean> {
  const path = `${folder}/${book.ref}`
  const text = await bookText(book, folder)
  if (text === written) return false
  await $.fs.write(`${path}.tmp`, text)
  await $.fs.rename(`${path}.tmp`, path)
  // The very text that holds the list of `carry` as it is: with it, every fact is there, word for word.
  if (await $.fs.read(path) !== text || !text.includes(book.body)) throw new Error('what was read back is not what was written')
  return true
}

const today = async ($: EngineInterface) => new Date(await $.clock.now()).toISOString().slice(0, 10)

/** Runs the work on the handoffs one at a time: two tool calls can end at once, and each would undo what the other wrote. */
function inTurn<T> (guard: { last: Promise<unknown> }, work: () => Promise<T>): Promise<T> {
  const done = guard.last.then(work)
  guard.last = done.catch(() => undefined)
  return done
}

/** What reads the books of a handoffs folder, and which handoffs a session claimed. */
async function readerOf ($: EngineInterface, folder: string): Promise<{ read: Reader; claimedBy: (sid: string) => string[] }> {
  const [facts, archive] = await Promise.all(['facts', 'archive'].map(async dir => (await $.fs.list(`${folder}/${dir}`).catch(() => []))
    .filter(entry => entry.kind === 'file').map(entry => entry.name)))
  const there = new Set([...facts!.map(name => `facts/${name}`), ...archive!.map(name => `archive/${name}`)])
  return {
    read: async ref => there.has(ref) ? await $.fs.read(`${folder}/${ref}`).catch(() => '') : undefined,
    claimedBy: sid => archive!.filter(name => name.endsWith(`.claimed-${sid}.md`))
  }
}

/** Reads the books of the handoffs that this session claimed and nobody read yet. */
async function findShelves ($: EngineInterface, gate: Gate): Promise<void> {
  const known = gate.shelves
  const found = new Map<string, Shelf>()
  const folder = await sessionFolder($)
  if (folder) {
    const id = (await $.session.id()).slice(0, 8)
    const { read, claimedBy } = await readerOf($, folder)
    for (const name of claimedBy(id).filter(name => !known?.has(name))) {
      const path = `${folder}/archive/${name}`
      found.set(name, shelfOf(path, await gather(name, await $.fs.read(path), folder, read)))
    }
    const root = await $.session.root()
    const real = (await $.fs.stat(root, { resolve: true }).catch(() => undefined))?.realPath ?? root
    gate.places = [folder, folder.slice(folder.lastIndexOf('/') + 1), real, root].filter(place => place.length > 1).sort((a, b) => b.length - a.length)
  }
  // Two calls can end at once: what the other one found meanwhile stays, and when it failed, the next call looks again.
  if (!known || gate.shelves) gate.shelves = new Map([...gate.shelves ?? [], ...found])
}

/** Keeps the conversation as a request starts with it. The response waits for this, so the calls are the ones to read it. */
async function lookAtRequest ($: EngineInterface, gate: Gate): Promise<void> {
  // With no book there is nothing to look for; one claimed by a call of this response is news to it.
  const isIdle = gate.shelves !== undefined && !hasBooks(gate)
  startRequest(gate, isIdle ? [] : await $.session.messages({ as: 'api' }).catch(() => undefined))
}

/** Whether a call has to wait for facts. An error of ours stops one call, to say it, and no more. */
async function askGate ($: EngineInterface, gate: Gate, input: object): Promise<{ deny?: string; tell?: string }> {
  try {
    if (!gate.shelves) await findShelves($, gate)
    return hasBooks(gate) ? await judgeCall(gate, input as Record<string, unknown>, () => $.session.messages({ as: 'api' })) : {}
  } catch (err) {
    const deny = failNote(gate, String(err))
    return deny ? { deny } : {}
  }
}

/** The facts that what a person wrote needs; an error is for the next call to tell. */
async function factsForPrompt ($: EngineInterface, gate: Gate, prompt: string): Promise<string[]> {
  try {
    if (!gate.shelves) await findShelves($, gate)
    const note = hasBooks(gate) ? noteForPrompt(gate, prompt, await $.session.messages({ as: 'api' })) : undefined
    return note ? [note] : []
  } catch {
    return []
  }
}

/** Puts back in the handoffs that this session claimed the facts that are only in their books; the notes for the model. */
async function fillClaimed ($: EngineInterface, guard: Guard): Promise<string[]> {
  const id = (await $.session.id()).slice(0, 8)
  const folder = await sessionFolder($)
  if (!folder) return []
  const { read, claimedBy } = await readerOf($, folder)
  const notes: string[] = []
  for (const name of claimedBy(id).filter(name => !guard.filled.has(name))) {
    const path = `${folder}/archive/${name}`
    const text = await $.fs.read(path)
    if (hasCatalog(text)) {
      const source = await gather(name, text, folder, read)
      const filled = fillBack(text, source, `${await today($)} ${id}`)
      if (filled !== text) await $.fs.write(path, filled)
      notes.push([
        `[handoff] The plugin put back in ${path} the lasting facts that were only in its book: read it now, whole, also if you did before.`,
        ...source.problems.map(problem => `Check: ${problem}.`)
      ].join('\n'))
    }
    guard.filled.add(name)
  }
  return notes
}

/** This session's handoff and what there is to decide on it, as things stand now; undefined when it has none. */
async function factsNow ($: EngineInterface, alone: Alone, quota: QuotaGuard): Promise<Facts | undefined> {
  const folder = await sessionFolder($)
  if (!folder) return undefined
  const session = await $.session.id()
  const mine = (await $.fs.list(folder).catch(() => []))
    .filter(entry => entry.kind === 'file' && entry.name.endsWith(`-${session.slice(0, 8)}.md`))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)[0]
  if (!mine) return undefined
  const path = `${folder}/${mine.name}`
  const now = await lookNow($, quota)
  const marks = quota.forced.has(session) ? [] : quota.marks
  return {
    handoff: { path, mtimeMs: mine.mtimeMs, text: await $.fs.read(path) },
    turn: alone.turn,
    lastEditAt: alone.lastEditAt,
    background: alone.background,
    areBoxes: alone.areBoxes,
    draft: (await $.prompt.read()).text,
    rotations: alone.rotations,
    maxRotations: alone.max,
    previousStep: alone.previousStep,
    quota: now,
    isWarned: marks.some(mark => mark.session === session && mark.isTold),
    told: toldOf(marks, session, await readLogin($, quota), await $.clock.now()),
    ...alone.line ? { hasTurns: true, isForUsage: alone.line.isForUsage } : { isForUsage: alone.isBoxLeft === true }
  }
}

/** What to do with this session's handoff; one that waited judges it with what the others heard of the usage meanwhile. */
async function decision ($: EngineInterface, alone: Alone, quota: QuotaGuard): Promise<Decision> {
  if (alone.line?.since !== undefined) await learn($, quota, alone.line)
  const facts = await factsNow($, alone, quota)
  return facts ? decide(facts) : { action: 'none' }
}

/** When the session goes idle: say why it stops, or announce the rotation and make it after a pause. */
async function consider ($: EngineInterface, alone: Alone, quota: QuotaGuard): Promise<void> {
  const { idle } = alone
  if (!idle || idle.isDecided) return
  const first = await decision($, alone, quota)
  if (alone.idle !== idle || idle.isDecided) return // a prompt or a turn came in between, or another look
  endHold(alone)
  if (first.action === 'none') return leaveAll(alone)
  idle.isDecided = true
  const at = await $.clock.now()
  const pauseMs = pauseOf(idle.since, alone.delayMs, at)
  if (first.action === 'rotate' && !await keepWait($, alone, quota, { for: 'pause', path: first.path, since: idle.since ?? at })) return
  const now = alone.line && first.action === 'rotate' ? await askTurn($, alone, quota, alone.line, idle, first) : first
  if (alone.idle !== idle) return
  if (now.action === 'none') return leaveAll(alone)
  alone.isCheckIn = now.action === 'stop' && now.isCheckIn
  if (now.action === 'stop') return tell($, alone, now)
  // With anything else in the background, `decide` stops. Of a turn that a limit cut nobody tells what it left there.
  alone.isBoxLeft ||= !alone.line && (alone.background > 0 || now.action === 'hold')
  if (now.action === 'hold') return hold($, alone, quota, now)
  if (now.action === 'wait') return waitTurn($, alone, quota, alone.line!, now.path)
  const seconds = Math.round(pauseMs / 1000)
  $.ui.toast(`Handoff ready: going on in a new session in ${seconds} s. Type anything to stay here.`, { timeoutMs: pauseMs })
  idle.pause = $.clock.after(pauseMs, () => {
    void rotate($, alone, quota, idle).catch(err => tell($, alone, { path: first.path, reason: String(err) }))
  })
}

/** What another work on the line answers; when that fails, `without`, as the plugin goes on then as if there were no turns. */
async function orWithout<T> ($: EngineInterface, line: Line, without: T, work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (err) {
    await fail($, line, err)
    return without
  }
}

/** Takes what the others heard of the account of the login as heard here; with an error, this session goes by what it knows. */
async function learn ($: EngineInterface, quota: QuotaGuard, line: Line): Promise<void> {
  await orWithout($, line, undefined, async () => {
    const login = await readLogin($, quota)
    const windows = await usageKnown($, line, login)
    if (windows) quota.accounts.set(login, record(quota.accounts.get(login), windows))
  })
}

/**
 * Whether the next session may start now: one that closed for the usage asks for its turn, and one that only finished its task does
 * when somebody waits for theirs. Answers the decision, which may be another one by now, or that it waits. While nobody is told to
 * go on, the place in the line says what this session does, so that no other one takes the same room.
 */
async function askTurn (
  $: EngineInterface, alone: Alone, quota: QuotaGuard, line: Line, idle: Alone['idle'], first: Decision & { action: 'rotate' }
): Promise<Decision | { action: 'wait'; path: string }> {
  const isHere = () => alone.idle === idle
  const { path } = first
  const waiting = { state: 'waiting', for: 'turn', path } as const
  const entering = { state: 'entering', for: 'turn', path, lastsMs: line.delayMs + LOADING_MS } as const
  if (line.since === undefined && !first.isAsker) {
    const isFree = await orWithout($, line, true, async () => {
      await put($, line, entering, isHere) // first: whoever looks from now on counts it
      return needsNoTurn(await lookAtLine($, line, await readLogin($, quota)))
    })
    if (isFree || !isHere()) return first
  }
  const since = await $.clock.now()
  if (!isHere()) return first
  line.since ??= since
  line.isForUsage ||= first.isAsker === true
  await keepAgain($, alone, quota)
  const now = await decision($, alone, quota)
  if (now.action !== 'rotate' || !isHere()) return now
  line.login = quota.login.id
  const hasTurn = await orWithout($, line, true, async () => {
    for (let tries = 1; isHere(); tries++) {
      const me = await put($, line, waiting, isHere)
      let view = await lookAtLine($, line, line.login = await readLogin($, quota))
      if (me && nextStep(me, view) === 'try') {
        const trying = await put($, line, { ...waiting, isTrying: true }, isHere)
        view = await lookAtLine($, line, line.login)
        if (trying && nextStep(trying, view) === 'enter') return await put($, line, { ...entering, hasWaited: true }, isHere) !== undefined
        await put($, line, waiting, isHere)
      }
      // Only the one whose turn it would be tries again: the others wait for that one.
      if (!me || !hasRival(view) || !isTurnOf(me, view) || tries >= SETTLE_TRIES) return false
      await $.clock.sleep(SETTLE_MS)
    }
    return false
  })
  return hasTurn ? now : { action: 'wait', path }
}

/** Says, when it did not yet, that the next session waits for its turn, and looks often whether it came. Nothing ends this wait by itself. */
async function waitTurn ($: EngineInterface, alone: Alone, quota: QuotaGuard, line: Line, path: string): Promise<void> {
  const held: Hold = { path, turn: alone.turn, account: quota.login.id, until: Infinity }
  watchHold($, alone, quota, held)
  const isSaid = line.said !== undefined && line.said.turn === alone.turn
  line.said = { turn: alone.turn }
  await sayHold($, alone, quota, held, isSaid)
}

/** Looks now and then whether what a handoff waits for came. */
function watchHold ($: EngineInterface, alone: Alone, quota: QuotaGuard, held: Hold): void {
  alone.hold = held
  held.timer = $.clock.every(held.quota ? MINUTE_MS : TURN_LOOK_MS, () => {
    void lookAtHold($, alone, quota, held).catch(err => tell($, alone, { path: held.path, reason: String(err) }))
  })
}

/** Says the line of a wait, unless it `isSaid`, and then keeps the wait: a copy of the plugin that finds it has no line to say. */
async function sayHold ($: EngineInterface, alone: Alone, quota: QuotaGuard, held: Hold, isSaid: boolean): Promise<void> {
  const { path, account, until, quota: limit } = held
  if (!isSaid) await $.ui.log(limit ? holdNote(limit, path) : turnNote(path), { to: 'transcript' })
  if (alone.hold === held) await keepWait($, alone, quota, { path, account, ...limit ? { for: 'usage', until, limit } : { for: 'turn' } })
}

/** Decides anew when the turn of a handoff came, or when the turn of a notice did after its line. */
async function lookAtTurn ($: EngineInterface, alone: Alone, quota: QuotaGuard, line: Line, held: Hold): Promise<void> {
  const { idle } = alone
  const isNext = alone.turn !== held.turn || await orWithout($, line, true, async () => {
    const me = await put($, line, { state: 'waiting', for: 'turn', path: held.path }, () => alone.hold === held && alone.idle === idle)
    const login = await readLogin($, quota)
    // First what is cheap to read, as there may be many that wait, each with its looks.
    return me !== undefined && !await isBehind($, line, me, login) && nextStep(me, await lookAtLine($, line, login)) === 'try'
  })
  if (!isNext || !idle || alone.hold !== held || alone.idle !== idle) return
  alone.idle = {}
  await consider($, alone, quota)
}

/** Why the notice of a background task did not enter; the line above it says more. */
const KEPT = 'kept for the next session'

/** Keeps the id of the background task of a shell command that runs a box, also of one that went there by itself. */
function noteBox (alone: Alone, input: unknown, response: unknown): void {
  const id = (response as { backgroundTaskId?: unknown } | undefined)?.backgroundTaskId
  const command = (input as { command?: unknown } | undefined)?.command
  if (typeof id === 'string' && typeof command === 'string' && runsBox(command)) alone.boxes.add(id)
}

/** Whether this session closed and the next one is to start by itself, so what ends in the background is for that one. */
async function isWaiting ($: EngineInterface, alone: Alone, quota: QuotaGuard): Promise<boolean> {
  const { moves, line } = alone
  const facts = await factsNow($, alone, quota).catch(() => undefined)
  if (alone.isBoxLeft || line?.since !== undefined || line?.isStarting) return true // also when that was decided meanwhile
  // It closed for the usage, and nobody decided on that yet: the notice was already there when its turn ended.
  if (!facts || alone.moves !== moves || !(facts.isWarned || facts.quota?.level === 2) || !isClosed(facts)) return false
  const { action } = decide(facts)
  return action === 'hold' || action === 'rotate'
}

/** Lets a prompt enter with what ended in the background meanwhile; when it does not enter, the next one brings it. */
async function tellEnded<E extends { context?: readonly string[] }, R extends { drop?: string }> (
  $: EngineInterface, notices: Notices, e: E, next: (e: E) => Promise<R>
): Promise<R> {
  await endedOf($, notices)
  const told = notices.ended ?? NO_ENDED
  notices.ended = NO_ENDED // of two prompts at once, one brings it
  let isTold = false
  try {
    const result = await next(told.last.length ? { ...e, context: [...(e.context ?? []), endedNote(told)] } : e)
    isTold = result.drop === undefined
    return result
  } finally {
    if (!isTold) notices.ended = joinEnded(told, notices.ended ?? NO_ENDED) // another session may have begun meanwhile
    if (told.last.length) await keepEnded($, notices)
  }
}

/** Why the prompt with which Claude Code goes on by itself after a usage limit did not enter; below it, Claude Code says that it did not run. */
const NOT_HERE = 'nothing is lost: this session closed with a handoff, and it is the next session that goes on from it'

/**
 * Claude Code is about to go on by itself with this conversation after a usage limit. When the session closed with a handoff, whoever
 * goes on from it does so in its place: answers true, as that prompt must not enter, and the handoff is decided on right away, or as
 * soon as the session is idle again.
 */
async function takeOver ($: EngineInterface, alone: Alone, quota: QuotaGuard): Promise<boolean> {
  const { moves, rotations, line } = alone
  if (line) await learn($, quota, line)
  const facts = await factsNow($, alone, quota).catch(() => undefined) // claimed at this very moment
  if (alone.rotations > rotations) return true // the next session took its place meanwhile: it was not for that one
  if (!facts?.handoff || alone.moves !== moves || !isClosed(facts)) return false
  const { path } = facts.handoff
  const account = quota.accounts.get(quota.login.id)
  if (account) quota.accounts.set(quota.login.id, released(account)) // it may be from before
  const over = account?.windows.find(window => !released(account).windows.includes(window))
  if (line && over) await hearOver($, line, quota.login.id, over)
  endLimit(alone)
  if (alone.idle) {
    endIdle(alone)
    alone.idle = {} // another look may be on its way, with the limit of before
    await consider($, alone, quota).catch(err => tell($, alone, { path, reason: String(err) }))
  }
  return true
}

/** A usage limit is over, or is of another account: nothing waits for it, and what only it stopped counts as if it had not come. */
function endLimit (alone: Alone): void {
  endHold(alone)
  alone.previousStep = undefined // the session closed for the usage: the same step again is no loop
  for (let turn = alone.turn; turn; turn = turn.before) {
    if (turn.isCut) turn.reason = 'answer'
    if (turn.told === 'limit') turn.told = undefined
  }
}

/** The session is no longer idle: what was decided, or was being decided, is decided again when it is. */
function endIdle (alone: Alone): void {
  alone.idle?.pause?.cancel()
  alone.idle = undefined
}

/** A prompt or a turn that is not of a notice: nothing waits any more. */
function moveOn (alone: Alone): void {
  alone.moves++
  alone.lost = undefined
  if (alone.loading?.isLeft) alone.loading = undefined
  endIdle(alone)
  endHold(alone)
  leaveAll(alone)
}

/** Nobody goes on from here by itself: the place in the line is free, and what ends in the background is for this session. */
function leaveAll (alone: Alone): void {
  alone.isBoxLeft = false
  leave(alone.line)
  alone.kept?.forget()
}

/** Clears the session and resumes its handoff in the new one, when it still should. */
async function rotate ($: EngineInterface, alone: Alone, quota: QuotaGuard, idle: Alone['idle']): Promise<void> {
  const { line } = alone
  alone.loading = undefined
  const now = await decision($, alone, quota)
  if (alone.idle !== idle) return // a prompt or a turn came in between
  if (now.action === 'none') return leaveAll(alone)
  alone.isCheckIn = now.action === 'stop' && now.isCheckIn
  if (now.action === 'stop') return tell($, alone, now)
  if (now.action === 'hold') return hold($, alone, quota, now)
  if (line?.since !== undefined && quota.login.id !== line.login) { // it entered on the usage of another account
    alone.idle = {}
    return consider($, alone, quota)
  }
  if (!await claimWait($, alone, now.step) || alone.idle !== idle) return // another copy of the plugin has it, or something came in between
  if (line) line.isStarting = true
  alone.loading = now
  const loaded = await $.session.load({ messages: [] }).catch(err => {
    if (alone.idle === idle) throw err
  }).finally(() => { alone.loading = undefined })
  if (!loaded) { // refused, as a turn began meanwhile: when it ends, this is decided again
    if (line) line.isStarting = false
    stepAside(line)
    return
  }
  if (loaded.skip !== undefined) return tell($, alone, { path: now.path, reason: loaded.skip })
  await begin($, alone, now)
}

/** The next session is loaded: it goes on from the handoff. */
async function begin ($: EngineInterface, alone: Alone, { path, step }: { path: string; step: string }): Promise<void> {
  alone.rotations++
  alone.previousStep = step
  alone.lastEditAt = undefined
  if (alone.line) void watchStart($, alone.line, path)
  await resume($, alone, path)
}

/**
 * The next session has just taken the place of the one that closed: until its command enters, it waits for that. When it was the copy of
 * the plugin before this one that loaded it, this one goes on from there.
 */
async function nextLoaded ($: EngineInterface, alone: Alone, quota: QuotaGuard, loading: NonNullable<Alone['loading']>): Promise<void> {
  const { path, step, isLeft } = loading
  const { line } = alone
  const over = { rotations: alone.rotations + 1, previousStep: step, lastEditAt: undefined }
  await keepWait($, alone, quota, { for: 'command', path, hasWaited: line?.place?.hasWaited }, over)
  if (!isLeft) return
  alone.loading = undefined
  endIdle(alone)
  if (line) line.isStarting = true
  const { moves } = alone
  $.clock.after(0, () => {
    if (alone.moves === moves) void begin($, alone, loading).catch(err => tell($, alone, { path, reason: String(err) }))
  })
}

// ---------------------------------------------------------------- what a reload of the plugin must not lose

/** What the module has in memory that decides on a handoff that waits. */
const memoryOf = (alone: Alone, quota: QuotaGuard, session: string) => ({
  turn: alone.turn,
  lastEditAt: alone.lastEditAt,
  background: alone.background,
  areBoxes: alone.areBoxes,
  boxes: [...alone.boxes],
  isBoxLeft: alone.isBoxLeft,
  rotations: alone.rotations,
  previousStep: alone.previousStep,
  marks: quota.forced.has(session) ? [] : quota.marks.filter(mark => mark.session === session),
  usage: { account: quota.owner, windows: quota.accounts.get(quota.owner)?.windows ?? [], last: quota.last },
  line: alone.line && { since: alone.line.since, isForUsage: alone.line.isForUsage, over: alone.line.heard.over }
})

const newKept = ($: EngineInterface): Kept => {
  const kept: Kept = {
    stay: {},
    last: Promise.resolve(),
    forget: () => {
      kept.stay = {}
      if (!kept.wait) return
      kept.wait = undefined
      void inTurn(kept, async () => {
        const ifVersion = kept.version
        const { isSet, version } = await $.state.set({ plugin: 'handoff', key: 'wait' }, null, ifVersion === undefined ? {} : { ifVersion })
        if (isSet) kept.version = version
        else kept.isStale = true // it is for the copy that has it to say when it ends
      }).catch(() => undefined)
    }
  }
  return kept
}

/**
 * Keeps what this session waits for, so that a copy of the plugin loaded meanwhile goes on with it. False when it is another copy that
 * has the wait by now, and this one has to leave it. When it cannot be kept, the wait goes on here all the same.
 */
async function keepWait (
  $: EngineInterface, alone: Alone, quota: QuotaGuard, what: Pick<Wait, 'for' | 'path'> & Partial<Wait>, over: Partial<Wait> = {}
): Promise<boolean> {
  const kept = alone.kept ??= newKept($)
  const { stay } = kept
  try {
    const session = kept.session = await $.session.id()
    const wait = { account: quota.login.id, ...what, ...memoryOf(alone, quota, session), ...over, version: WAIT_VERSION, by: alone.loadedAt ?? 0, session }
    return await writeWait($, kept, stay, JSON.parse(JSON.stringify(wait)) as Wait) // as it is now: the turn changes later
  } catch {
    return true
  }
}

/** Writes it over the version that this copy knows; false when there is another. */
async function writeWait ($: EngineInterface, kept: Kept, stay: object, wait: Wait): Promise<boolean> {
  return inTurn(kept, async () => {
    if (kept.isStale) return false
    if (kept.stay !== stay) return true // it ended meanwhile, and whoever asks for this sees that
    kept.wait = wait
    const ifVersion = kept.version ?? (await $.state.get({ plugin: 'handoff', key: 'wait' })).version
    const { isSet, version } = await $.state.set({ plugin: 'handoff', key: 'wait' }, wait, { ifVersion })
    if (isSet) kept.version = version
    else Object.assign(kept, { wait: undefined, isStale: true })
    return isSet
  })
}

/** Keeps the same wait again, when there is one, as something that decides on it changed. */
async function keepAgain ($: EngineInterface, alone: Alone, quota: QuotaGuard): Promise<void> {
  const wait = alone.kept?.wait
  if (wait) await keepWait($, alone, quota, wait)
}

/** Right before the next session is loaded, or its command runs: whether it is still for this copy of the plugin to do that. */
async function claimWait ($: EngineInterface, alone: Alone, step?: string): Promise<boolean> {
  const { kept, loadedAt = 0 } = alone
  if (kept?.isStale) return false
  if (!kept?.wait) return true // it could not be kept
  try {
    const { value: newest = 0 } = await $.state.get({ plugin: 'handoff', key: 'copy' })
    if (newest > loadedAt) return false // that one finds the wait at its late look
    // The next conversation counts its own versions, and it is the copy that heard it begin that goes on there.
    if (kept.wait?.session !== await $.session.id()) return false
    return await writeWait($, kept, kept.stay, { ...kept.wait, ...step === undefined ? {} : { step } })
  } catch {
    return true
  }
}

/** Goes on with what the copy of the plugin before this one was waiting for, when there is something; `isLate` once that one may be the next. */
async function takeUp ($: EngineInterface, alone: Alone, quota: QuotaGuard, isLate = false): Promise<void> {
  const own = alone.kept?.wait
  const taking = restoreWait($, alone, quota, isLate)
  alone.taking = taking.catch(() => undefined).finally(() => { alone.taking = undefined })
  try {
    const found = await taking
    if (found) await goOn($, alone, quota, found.plan, found.wait)
  } catch (err) {
    const left = alone.kept?.wait
    if (left && left !== own) await tell($, alone, { path: left.path, reason: String(err) }).catch(() => undefined)
  }
}

/** Makes the wait that the engine kept the one of this copy, with what was known then; undefined when there is none to go on with. */
async function restoreWait ($: EngineInterface, alone: Alone, quota: QuotaGuard, isLate: boolean): Promise<{ wait: Wait; plan: Plan } | undefined> {
  const by = alone.loadedAt ??= await $.clock.now()
  if (!isLate) await $.state.set({ plugin: 'handoff', key: 'copy' }, by).catch(() => undefined) // from now on, no other one starts anything
  const kept = alone.kept ??= newKept($)
  const left = await inTurn(kept, async () => {
    for (let tries = 0; tries < 5; tries++) {
      const { value, version } = await $.state.get({ plugin: 'handoff', key: 'wait' })
      if (!value && !kept.wait) Object.assign(kept, { version: undefined, isStale: false })
      if (!value || version === kept.version || (isLate && value.by >= by)) return undefined
      // The same, in a new version: from now on, the copy that wrote it can do nothing with it.
      const wait = { ...value, by }
      const taken = await $.state.set({ plugin: 'handoff', key: 'wait' }, wait, { ifVersion: version })
      if (!taken.isSet) continue
      Object.assign(kept, { version: taken.version, isStale: false })
      return kept.wait = wait
    }
    return undefined
  })
  if (!left) return undefined
  let wait = waitIn(left)
  kept.session = await $.session.id()
  const isNext = wait !== undefined && wait.session !== kept.session && wait.for === 'pause' && wait.step !== undefined
  if ((wait && wait.session !== kept.session && !isNext) || alone.moves > 0) { // of another conversation, or the person wrote here
    kept.forget()
    return undefined
  }
  if (wait && isNext) { // the copy before had asked for the next session, which came right now
    wait = loadedFrom(wait, kept.session)
    kept.version = undefined
    await writeWait($, kept, kept.stay, wait)
  }
  const { line } = alone
  const plan = planOf(wait, { isEnabled: alone.enabled, hasGuard: quota.points > 0, hasTurns: line !== undefined, turnAt: alone.turn?.startedAt })
  if (!wait || typeof plan !== 'string') return { wait: wait ?? left, plan }
  Object.assign(alone, {
    turn: wait.turn, lastEditAt: wait.lastEditAt, background: wait.background, areBoxes: wait.areBoxes, isBoxLeft: wait.isBoxLeft,
    rotations: wait.rotations, previousStep: wait.previousStep
  })
  for (const id of wait.boxes) alone.boxes.add(id)
  // That copy may have asked for the next session, which comes at any moment now.
  if (wait.for === 'pause' && wait.step !== undefined) alone.loading = { path: wait.path, step: wait.step, isLeft: true }
  if (quota.points > 0) {
    quota.marks = [...quota.marks.filter(({ session }) => session !== wait.session), ...wait.marks]
    quota.login.id ||= wait.account
    if (wait.usage?.windows.length && !quota.accounts.size) {
      quota.owner = wait.usage.account
      quota.accounts.set(quota.owner, record(undefined, wait.usage.windows))
      quota.last = wait.usage.last
    }
  }
  if (line && wait.line) {
    line.since = wait.line.since
    line.isForUsage = wait.line.isForUsage
    line.heard.over.push(...wait.line.over)
  }
  return { wait, plan }
}

/** Does with a wait what its plan says. Nothing while the session is busy: it is looked at when that is over, as any other. */
async function goOn ($: EngineInterface, alone: Alone, quota: QuotaGuard, plan: Plan, wait: Wait): Promise<void> {
  const { line, moves, kept } = alone
  const { path, limit } = wait
  endHold(alone) // a late look may find this copy with one
  alone.idle?.pause?.cancel()
  if (line) await orWithout($, line, undefined, () => recall($, line))
  else if (wait.line) await tidy($, newLine(0, 0)).catch(() => undefined) // with its option off, nobody else would
  if (typeof plan !== 'string') {
    alone.lost = plan.reason
    return alone.isBusy ? undefined : tellLost($, alone, quota)
  }
  if (plan === 'begin') {
    if (line) {
      line.isStarting = true
      await watchStart($, line, path, wait.hasWaited)
    }
    $.clock.after(SWAP_MS, () => { // the command of the copy before may be on its way
      if (alone.moves === moves) void resume($, alone, path).catch(err => tell($, alone, { path, reason: String(err) }))
    })
    return
  }
  if (alone.moves !== moves || alone.kept !== kept) return
  alone.idle = alone.isBusy ? undefined : { isDecided: plan === 'hold', since: wait.since }
  if (plan === 'decide') return alone.idle && consider($, alone, quota)
  const held: Hold = { path, turn: alone.turn, account: wait.account, until: wait.until ?? Infinity, ...limit ? { quota: limit } : {} }
  if (line) {
    if (limit) line.since ??= limit.at
    line.isForUsage ||= limit !== undefined
    line.said = limit ? undefined : { turn: alone.turn }
    await keepAgain($, alone, quota) // it may have had no place until now, and the next copy has to know of it
    if (alone.moves !== moves || alone.kept !== kept) return
  } else alone.isBoxLeft = true
  watchHold($, alone, quota, held)
  if (alone.idle) await lookAtHold($, alone, quota, held) // what it waits for may have come
}

/** Tells the person that the wait of before a reload ended, when its handoff is still there. */
async function tellLost ($: EngineInterface, alone: Alone, quota: QuotaGuard): Promise<void> {
  const { lost: reason, moves } = alone
  alone.lost = undefined
  const own = (await factsNow($, alone, quota).catch(() => undefined))?.handoff?.path
  const path = own ?? String(alone.kept?.wait?.path)
  const isThere = own !== undefined || await $.fs.exists(path).catch(() => false)
  if (!reason || alone.moves !== moves) return
  if (isThere) return tell($, alone, { path, reason })
  leaveAll(alone)
}

/**
 * Says that the next session waits for usage, and looks once a minute whether it still has to. Not at the level: with the
 * sessions stopped the pace falls and the closing point goes up, so all of them would start again right away.
 */
async function hold ($: EngineInterface, alone: Alone, quota: QuotaGuard, what: { path: string; quota: Limit }): Promise<void> {
  const held: Hold = { path: what.path, quota: what.quota, turn: alone.turn, account: quota.login.id, until: what.quota.at + HOLD_MS }
  watchHold($, alone, quota, held)
  const { line } = alone
  if (line) {
    line.since ??= what.quota.at
    line.isForUsage = true
    line.said = undefined
    await orWithout($, line, undefined, () => keepPlace($, alone, line, held))
    if (alone.hold !== held) return
  }
  await sayHold($, alone, quota, held, false)
}

/** Says to the others that this session is here, and waits for the usage of that account. */
async function keepPlace ($: EngineInterface, alone: Alone, line: Line, held: Hold): Promise<undefined> {
  const { path, account, quota } = held
  const { kind, resetsAt } = quota!.window
  const what = { state: 'waiting', for: 'usage', path, account, kind, ...resetsAt === undefined ? {} : { resetsAt } } as const
  await put($, line, what, () => alone.hold === held)
}

function endHold (alone: Alone): void {
  alone.hold?.timer?.cancel()
  alone.hold = undefined
}

/** Decides anew when it is time to go on, or when the turn of a notice came after the line of the hold; or gives up. */
async function lookAtHold ($: EngineInterface, alone: Alone, quota: QuotaGuard, held: Hold): Promise<void> {
  const now = await $.clock.now()
  const account = await readLogin($, quota)
  if (alone.hold !== held || !alone.idle) return // in the turn of a notice: it is looked at again when that one ends
  const { line } = alone
  if (line && !held.quota) return lookAtTurn($, alone, quota, line, held)
  held.account ||= account // it could not be read before
  // First: a machine that slept past it has nobody waiting for this.
  if (now >= held.until) return tell($, alone, { path: held.path, reason: `it waited ${HOLD_MS / 3_600_000} h for the usage limit`, isLimit: true })
  const { kind, resetsAt = Infinity } = held.quota!.window
  const isSaidAgain = alone.turn !== held.turn
  // With turns, another session may have heard of the next window before its time.
  const isBack = line !== undefined && await orWithout($, line, false, async () => {
    await keepPlace($, alone, line, held)
    return isUsageBack({ account, kind, resetsAt }, { now, login: account, windows: await usageKnown($, line, account) })
  })
  if (alone.hold !== held || !alone.idle) return
  if (isBack || account !== held.account || now >= resetsAt + (isSaidAgain ? 0 : MINUTE_MS)) { // past its reset there is no line to say
    endLimit(alone)
    alone.idle = {} // another look may be on its way, with the account or the limit of before
  } else if (!isSaidAgain) return
  await consider($, alone, quota)
}

/** Starts the new session on the handoff; if it will not take the command, leaves it in the box, when empty, and says so. */
export async function resume ($: EngineInterface, alone: Alone, path: string): Promise<void> {
  const isFree = async () => !(await $.prompt.read()).text.trim()
  const moves = alone.moves
  for (const waitMs of [0, 1000, 5000]) {
    if (waitMs) await $.clock.sleep(waitMs)
    if (alone.moves !== moves) return // it entered after all, or the person wrote
    if (!await isFree()) break // the person is writing
    if (!await claimWait($, alone) || alone.moves !== moves) return // another copy of the plugin does it, or something entered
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

/** Tells the person why the work waits for them, and from then on it does; a notification too when it was going on alone. */
async function tell ($: Pick<EngineInterface, 'ui'>, alone: Alone, why: { path: string; reason: string; isLimit?: true }): Promise<void> {
  endHold(alone)
  alone.isBoxLeft = false
  alone.kept?.forget()
  if (alone.line) alone.line.isStarting = false
  leave(alone.line, true)
  if (alone.turn) alone.turn.told = why.isLimit ? 'limit' : 'other'
  if (alone.idle) alone.idle.isDecided = true // for a look that is on its way too
  await $.ui.log(`Handoff ready, waiting for you: ${why.reason}. ${why.path}`, { to: 'transcript' })
  if (alone.rotations > 0) await $.ui.notify(`Waiting for you: ${why.reason}`, { title: 'Handoff' }).catch(() => undefined)
}
