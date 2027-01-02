// What a session that waits leaves for the next copy of the plugin. A change of any of its options, an update or `/reload-plugins`
// loads the plugin again, and the new copy knows nothing of the one before, which had the wait in its memory. So that one keeps it in
// `$.state`, and the new one goes on with it. Kept apart from the engine so it can be tested alone; `register.ts` keeps it and takes
// it up.
//
// It is not kept with the conversation (`lasts`): what is kept so joins it only when a turn ends, and a wait begins after that. So it
// ends with the process, and no conversation opened again later starts anything by itself.
//
// For a while there may be two copies, as what a hook of the old one was doing goes on to its end, its timers too. The version of what
// is kept says whose the wait is, as each copy writes only over the version that it knows; and only the last copy loaded, which says so
// in `$.state` too, loads the next session and runs its command.

import type { Limit, Mark } from './quota'
import type { Turn } from './rotate'
import { isMaybe, isNumber, isOver, isRecord, isText, isWindow } from './turns'
import type { Wait } from '../types'

/** Of its shape: one of another version is not taken up. */
export const WAIT_VERSION = 1
/** The least pause after a reload: what the copy before had just asked of the engine, as to load the next session, is seen by then. */
export const SWAP_MS = 5_000
/** When a new copy looks again, as a hook of the one before may have begun a wait after the first look. */
export const LATE_MS = 10_000

const isTexts = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText)
const isListOf = (value: unknown, is: (one: unknown) => boolean) => Array.isArray(value) && value.every(is)
const isLimit = (value: unknown): value is Limit => isRecord(value) && isWindow(value.window) && isNumber(value.at)
const isMark = (value: unknown): value is Mark => isRecord(value) && isText(value.session) && isText(value.account) && isWindow(value.window) &&
  isNumber(value.model) && isMaybe(value.closeAt, isNumber)
const isUsage = (value: unknown) => isRecord(value) && isText(value.account) && isListOf(value.windows, isWindow) && isMaybe(value.last, isText)
const isPlace = (value: unknown) => isRecord(value) && isMaybe(value.since, isNumber) && isListOf(value.over, isOver)

/** Whether it is a turn, with all the ones before it. */
function isTurn (value: unknown): value is Turn {
  for (let turn = value; turn !== undefined; turn = turn.before) {
    if (!isRecord(turn) || !isNumber(turn.startedAt) || !isMaybe(turn.reason, isText) || !isMaybe(turn.actedAt, isNumber)) return false
  }
  return true
}

/** What was kept, when it is a wait that this version can go on with; undefined for anything else. */
export function waitIn (value: unknown): Wait | undefined {
  if (!isRecord(value) || value.version !== WAIT_VERSION || !isNumber(value.by) || !isText(value.session) || !isText(value.path) || !isText(value.account)) return undefined
  const isWhole = value.for === 'pause' ? isNumber(value.since)
    : value.for === 'usage' ? isLimit(value.limit) && isNumber(value.until)
      : value.for === 'turn' || value.for === 'command'
  const isKnown = isTurn(value.turn) && isMaybe(value.lastEditAt, isNumber) && isNumber(value.background) && isTexts(value.boxes) &&
    isNumber(value.rotations) && isMaybe(value.previousStep, isText) && isMaybe(value.step, isText) && isListOf(value.marks, isMark) &&
    isMaybe(value.usage, isUsage) && isMaybe(value.line, isPlace)
  return isWhole && isKnown ? value as Wait : undefined
}

/** What the options say now, and when the last turn that the new copy knows of began. */
type Now = { isEnabled: boolean; hasGuard: boolean; hasTurns: boolean; turnAt?: number }
export type Plan =
  /** The same wait, for the same thing. */
  | 'hold'
  /** The handoff is decided on again, as when the session goes idle. */
  | 'decide'
  /** The next session is loaded, and its command is missing. */
  | 'begin'
  /** It ends here, and the person is told why. */
  | { reason: string }

const ends = (why: string): Plan => ({ reason: `${why}; to go on, run /clear and type "continue"` })

/** What a new copy of the plugin does with a wait; undefined is one that it cannot read. */
export function planOf (wait: Wait | undefined, { isEnabled, hasGuard, hasTurns, turnAt }: Now): Plan {
  if (!isEnabled) return ends('autoContinue was turned off')
  if (!wait) return ends('the plugin was loaded again, and could not read what this session was waiting for')
  // Nobody knows what was done in that turn before the reload, or the one before did not see it.
  const isInTurn = (turnAt !== undefined && turnAt !== wait.turn?.startedAt) || (wait.turn && wait.turn.reason === undefined)
  if (isInTurn) return ends('the plugin was loaded again in the middle of a turn')
  if (wait.for === 'command') return 'begin'
  if (wait.for === 'pause') return 'decide'
  // Without the option, nobody looks at that any more.
  return (wait.for === 'usage' ? hasGuard : hasTurns) ? 'hold' : 'decide'
}

/** A wait whose next session was being loaded, once that is the one in the terminal: what is left is its command. */
export const loadedFrom = ({ version, by, path, account, step, background, areBoxes, boxes, isBoxLeft, rotations, usage, line }: Wait, session: string): Wait => ({
  version, by, session, for: 'command', path, account, background, areBoxes, boxes, isBoxLeft, rotations: rotations + 1, previousStep: step, marks: [], usage, line
})

/** What is left of the pause before the next session; the whole of it when it begins now. */
export const pauseOf = (since: number | undefined, delayMs: number, now: number) =>
  since === undefined ? delayMs : Math.max(SWAP_MS, since + delayMs - now)
