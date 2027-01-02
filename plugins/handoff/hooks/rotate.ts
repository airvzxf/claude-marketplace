// When a session may go on alone: clear itself and resume its own handoff. Kept apart from the engine
// so it can be tested alone. Every doubt ends in "stop": the person then goes on by hand, as without this.

import { section } from './guard'
import { type Limit, type Quota, usedOf } from './quota'

/** A turn of the main loop: when its prompt entered, and how it ended. */
export type Turn = {
  startedAt: number
  reason?: string
  /** Whether what ended it, with `error`, was a usage limit; its reason is `answer` once that is over. */
  isCut?: boolean
  /** Whether a notice opened it: then the handoff of the turn `before` it still counts. */
  isNotice?: boolean
  before?: Turn
  /** Whether anything but reading was done in it, or went on in the background until it came. */
  hasActed?: boolean
  /** When it last did. */
  actedAt?: number
  /** Whether the person was told to come for its handoff, which is theirs from then on; for a usage `limit` alone, until that is over. */
  told?: 'limit' | 'other'
}

export type Facts = {
  /** The session's own open handoff, when there is one. */
  handoff?: { path: string; mtimeMs: number; text: string }
  /** The last turn of the main loop. */
  turn?: Turn
  /** When a file other than a handoff was last edited. */
  lastEditAt?: number
  /** Background work still alive when the turn stopped. */
  background: number
  /** Whether all of that is runs of `agent-box`, which go on by themselves. */
  areBoxes?: boolean
  /** The text in the prompt box. */
  draft: string
  /** Sessions this process started alone since the person last wrote. */
  rotations: number
  maxRotations: number
  /** The "Next step" of the handoff the last rotation resumed. */
  previousStep?: string
  /** How close the account is to a usage limit; undefined when it is not known. */
  quota?: Quota
  /** Whether the session was told that it was close to a limit, whichever. */
  isWarned?: boolean
  /** That limit, until it is reset or the login is of another account. */
  told?: Limit
  /** Whether the sessions take turns to start. */
  hasTurns?: boolean
  /** Whether it closed for the usage, as it already waited for it or was to ask for its turn; without turns, only with `areBoxes`. */
  isForUsage?: boolean
}

export type Decision =
  | { action: 'none' }
  /**
   * `isCheckIn`: the person is expected to look at the work, as its handoff says that they look first or it reached the sessions
   * that it may do without them, whatever stopped the last one, or as its next step is the same as before.
   * `isLimit`: only a usage limit is in the way, and nothing says until when.
   */
  | { action: 'stop'; path: string; reason: string; isCheckIn: boolean; isLimit?: true }
  | { action: 'hold'; path: string; quota: Limit }
  /** `isAsker`, only with turns: the session closed for the usage, so the next one always waits for its turn. */
  | { action: 'rotate'; path: string; step: string; isAsker?: true }

/** The header line `- Continue alone: yes | no (<why>)`; undefined when missing. */
export function continueAlone (text: string): { yes: boolean; why: string } | undefined {
  const head = text.split('\n## ')[0] ?? ''
  const value = /^- Continue alone:(.*)$/m.exec(head)?.[1]?.replace(/[*`]/g, '').trim()
  if (value === undefined) return undefined
  const yes = /^yes\b/i.test(value) && !value.includes('|')
  return { yes, why: yes ? '' : value.replace(/^no\b[\s:,.;—-]*/i, '').replace(/^\((.*)\)\.?$/, '$1') }
}

/** What the next step is when the header says `- Next step serves: nothing, <what>`; undefined when it serves the request or the line is missing. */
export function offGoal (text: string): string | undefined {
  const head = text.split('\n## ')[0] ?? ''
  const value = /^- Next step serves:(.*)$/m.exec(head)?.[1]?.replace(/[*`]/g, '').trim() ?? ''
  // A model may fill in both choices: a quote of the request, then `| nothing (...)`. The doubt stops.
  const what = /(?:^["“«]?|["”»]\s*\|\s*)(?:nothing|none|nada)\b[\s:,.;–—-]*(.*)$/i.exec(value)?.[1]
  return what?.replace(/["”»]$/, '').replace(/^\((.*)\)\.?$/, '$1')
}

/**
 * Whether a `User looks first` says that there is nothing to look at. The name of a finished work may begin with the same word
 * ("Nothing Else Matters", "no more tears"): so in quotes the word has to be alone, and without them other words may come right after
 * it only when it has no capital and is not a `no`.
 */
function isNothing (value: string): boolean {
  const bare = value.replace(/^["“«'‘]([^"“”«»]*)["”»'’]$/, '$1').replace(/^(?:at|en|a)\s+/i, '') // the quotes may hold all of it
  const [, quote, word = '', rest = ''] = /^(["“«'‘]?)\s*(nothing|none|nada|no)(.*)$/i.exec(bare) ?? []
  if (!word) return false
  if (quote) return /^\s*["”»'’]/.test(rest)
  return /^\s*(?:$|[,;(|–—]|[.:…-](?:\s|$))/.test(rest) || (/^\s/.test(rest) && ['nothing', 'none', 'nada'].includes(word))
}

/** What the header lines `- User looks first: ...` say, whatever their bullet, marks and capitals: taken as missing, one would not stop. */
const looksIn = (text: string) => [...(text.split('\n## ')[0] ?? '').matchAll(/^[ \t*+_`-]*user looks first[ \t*_`]*:[*_`]*(.*)$/gim)]
  .map(([, value = '']) => value.replace(/[*`]/g, '').trim())

/**
 * What the person looks at before the next step, from the header line `- User looks first: at "<what>", <where>`: empty when the
 * line does not say it, and undefined when it says `at nothing` or is missing. Anything else is a doubt, and the doubt stops.
 */
export function looksFirst (text: string): string | undefined {
  // A model may write the line twice, or fill in both choices, `at nothing, ... | at "x", ...`: the one that asks to look counts.
  const asked = looksIn(text).flatMap(value => isNothing(value) ? value.split(/\|\s*(?=at\s|(?:(?:en|a)\s+)?["“«])/i).slice(1) : [value])
    .find(value => !isNothing(value))
  return asked?.replace(/^(?:at|en|a)(?:\s+|$)/i, '').replace(/^["“«]\s*["”»][\s,]*/, '')
}

const isPlanFirst = (text: string) => looksIn(text).some(value => /\bplan first\b/i.test(value))

/**
 * Whether a handoff that may go on alone says that there is nothing to look at first. That the plan of the next part comes first is a
 * good reason for it, unless one of the handoffs `before` it said so too: by now that plan may be written, and the line only copied.
 */
export function skipsLook (text: string, before: readonly string[] = []): boolean {
  return looksIn(text).length > 0 && looksFirst(text) === undefined && continueAlone(text)?.yes === true &&
    (!isPlanFirst(text) || before.some(isPlanFirst))
}

/** What the model is told, once, when its handoff `skipsLook`: a small one copies that line from the handoff before, or leaves it bare. */
export const lookNote = (path: string) =>
  `[handoff] ${path} says that the user looks first \`at nothing\`, so the next session starts without them. Decide that line again, from ` +
  'what this session finished and what the next step starts, and not from the line of the handoff before:\n' +
  '- It finished the first whole piece of a series that depends on the taste of the user, who has not seen it (the pieces left are not ' +
  'a reason to go on), or the last task of a part, and the next step starts another part: the user looks first. Write ' +
  '`at "<what was finished>", <where to see it>`, `Continue alone: no (<why>)`, and the open question of whether they accept it, as the skill says.\n' +
  '- Tasks of the same part are left: `at nothing, <those tasks>`.\n' +
  '- The user said to go on without them: `at nothing, «<their words>»`. That they asked for one task or piece per session does not say it.\n' +
  'If the line already says the right one, leave it as it is.'

/** A next step that opens by waiting on a question ("After Q1", "Blocked: Q1"), in the languages seen; one that only names it goes on. */
const WAITS = /^[\W_]*(?:(?:after|once|when|wait(?:s|ing)?|tras|después de|cuando|esper(?:a|ar|ando))\s[^.:;,\n]*|(?:blocked|bloquead[oa])\b[^.;,\n]*)\bQ\d+\b/i

/**
 * The turn that wrote a handoff, whether work was done after that, and whether the person was told to come for it; undefined when a
 * later turn left it behind, as the person went on here: any but one that a notice opened and nobody cut.
 */
function writerOf (writtenAt: number, last: Turn | undefined): { turn: Turn; isOutdated: boolean; isTold: boolean } | undefined {
  let [isOutdated, isTold] = [false, false]
  for (let turn = last; turn && turn.reason !== 'aborted'; turn = turn.before) {
    isTold ||= turn.told !== undefined
    // One that ended by itself may have checked its handoff; one that failed was still at work.
    if (writtenAt >= turn.startedAt) return { turn, isTold, isOutdated: isOutdated || (turn.reason !== 'answer' && (turn.actedAt ?? 0) > writtenAt) }
    if (turn.reason === undefined) return undefined
    isOutdated ||= turn.hasActed === true
  }
  return undefined
}

/** Whether the session closed with its handoff, whatever that says: its turn is over, and nobody did anything here since it was written. */
export function isClosed ({ handoff, turn: last, lastEditAt = 0 }: Facts): boolean {
  if (!handoff) return false
  // The turn of a notice that came after it, and is still going on, leaves it as it is until it does something.
  const isIntact = last?.isNotice && last.reason === undefined && !last.hasActed && handoff.mtimeMs < last.startedAt
  const writer = writerOf(handoff.mtimeMs, isIntact ? last.before : last)
  return writer?.turn.reason !== undefined && !writer.isOutdated && lastEditAt <= handoff.mtimeMs
}

export function decide (f: Facts): Decision {
  const { handoff } = f
  if (!handoff) return { action: 'none' }
  const writer = writerOf(handoff.mtimeMs, f.turn)
  if (!writer || writer.isTold) return { action: 'none' }
  const { turn, isOutdated } = writer
  const toSee = looksFirst(handoff.text)
  const stop = (reason: string, isCheckIn = toSee !== undefined || f.rotations >= f.maxRotations): Decision & { action: 'stop' } =>
    ({ action: 'stop', path: handoff.path, reason, isCheckIn })
  // A usage limit that came once the handoff was written cut nothing of the work.
  const isCut = turn.reason === 'error' && turn.isCut === true
  const ending = `the turn ended with: ${turn.reason ?? 'no answer'}`
  if (turn.reason !== 'answer' && !isCut) return stop(ending)
  const alone = continueAlone(handoff.text)
  if (!alone) return stop('the handoff does not say whether the work can continue alone')
  if (!alone.yes) return stop(alone.why || 'the handoff needs you')
  const aside = offGoal(handoff.text)
  if (aside !== undefined) return stop(`the next step is not part of what you asked for${aside ? `: ${aside}` : ''}`)
  if (toSee !== undefined) return stop(`you look first at what was finished${toSee ? `: ${toSee}` : ''}`)
  const step = section(handoff.text, 'Next step')
  if (!step) return stop('the handoff has no next step')
  if (WAITS.test(step)) return stop('the next step depends on an open question')
  if (isOutdated) return stop('work was done after the handoff was written')
  if (f.lastEditAt !== undefined && f.lastEditAt > handoff.mtimeMs) return stop('files changed after the handoff was written')
  const isSpent = f.quota?.level === 2
  // A session that closes for the usage does not wait for a box that it left at work or, with turns, for anything in the background: the
  // next one is told when that ends.
  if (f.background > 0 && !((f.hasTurns || f.areBoxes) && (isSpent || f.isWarned || f.isForUsage))) return stop(`${f.background} background task(s) still running`)
  const isSame = step === f.previousStep
  // A session that closed for the usage, or took only what fitted in it, may have done nothing of its step: that is no loop.
  if (isSame && !isSpent && !f.isWarned && !isCut) return stop('the next step is the same as in the previous handoff', true)
  if (f.rotations >= f.maxRotations) return stop(`${f.rotations} session(s) in a row without you`)
  if (f.draft.trim()) return stop('there is text in the prompt box')
  // One more session on that step would be told the same, and each start costs.
  const limit = isSpent ? f.quota : isSame ? f.told : undefined
  if (limit?.window.resetsAt !== undefined) return { action: 'hold', path: handoff.path, quota: limit }
  if (limit || isCut) return { ...stop(limit ? `the ${usedOf(limit)}` : ending), isLimit: true }
  return { action: 'rotate', path: handoff.path, step, ...f.hasTurns && (f.isWarned || turn.isCut) ? { isAsker: true } : {} }
}

/** A word of a shell command, with what it has in quotes, and where its output goes: nothing in them runs another command. */
const WORD = /(?:'[^']*'|"(?:[^"\\`$]|\\.|\$(?!\())*"|\\.|\$(?!\()|[^\s'"\\;&|<>()`$])+/.source
const OUTPUT = `(?:\\d?>{1,2}(?:&\\d|[ \\t]*${WORD})|&>{1,2}[ \\t]*${WORD})`
/** A command that only gives a task to a box, or waits for one, maybe from another folder: with anything else beside it, it is a doubt. */
const BOX_RUN = new RegExp(`^\\s*(?:cd[ \\t]+${WORD}[ \\t]*&&\\s*)?(${WORD})[ \\t]+(?:run|wait)(?:[ \\t]+(?:${WORD}|${OUTPUT}))+\\s*$`)

/** Whether a background task is a run of `agent-box`, which outlives the session, as the engine tells of it: a long command comes cut. */
export function isBoxRun ({ type, command }: { type?: string; command?: string }): boolean {
  const word = type === 'shell' && command !== undefined && !/\.\.\. \[\+\d+ chars\]$/.test(command) ? BOX_RUN.exec(command)?.[1] : undefined
  return word !== undefined && /(?:^|\/)agent-box$/.test(word.replace(/['"\\]/g, ''))
}

/** Whether a notice is only of these background tasks. */
export function isNoticeOf (tasks: readonly string[], notice: string): boolean {
  const ids = [...notice.matchAll(/<task-id>([^<]*)<\/task-id>/g)].map(([, id = '']) => id)
  return ids.length > 0 && ids.every(id => tasks.includes(id))
}

/** The origins of a prompt that a person wrote, here or from another device. */
export const isPerson = (kind: string) => kind === 'composer' || kind === 'bridge' || kind === 'channel'

/** Whether a prompt is an automatic message: of a background task, of another session, or one that the engine queued by itself, with no origin. */
export const isNotice = (kind: string, isMeta = false) =>
  kind === 'task-notification' || kind === 'peer' || kind === 'peer-send-message' || (kind === 'unclassified' && isMeta)

/**
 * Whether a prompt is the one with which Claude Code goes on by itself after a usage limit. Of its kind are also those that follow an
 * action of the person, such as a command that they allowed once the turn had ended, so the text tells: from its first word, as a
 * command may hold any. Should a later version change that text, the old conversation would go on beside the handoff, which is milder
 * than to drop what a person did.
 */
export const isAfterLimit = (kind: string, text: string) => kind === 'auto-continuation' && text.startsWith('Your claude.ai usage')

/** The tools whose call counts as something done after a handoff: all but those that only read. A command may only read too, but nobody knows. */
export const ACTS = /^(?!(?:Read|Grep|Glob|ToolSearch|ListAgents)$)/
