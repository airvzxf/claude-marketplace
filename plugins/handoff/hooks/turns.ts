// Whose turn it is to start the next session when the usage is short, with `takeTurns`. Kept apart from the engine so it can be
// tested alone; `line.ts` reads and writes the files. Without turns, every session that closed for a usage limit starts again at
// the same moment, and together they spend the new window in resuming and closing.
//
// Each session keeps one file with its place, which only it writes, so nobody can take a place and look at the others in one
// step. What makes that safe is the order: a session writes that it tries, then looks again, and enters only when nobody else
// tries and there is still room with all who entered. Of two that try at once, the one that looks last sees the other.

import { isSameReset, MINUTE_MS, type Window } from './quota'
import type { Ended } from '../types'

// The numbers of the rule. They were chosen together by simulation, on one plan: none is right by itself.

/** What a point of the weekly window is worth, in points of the 5-hour one. */
const WEEK_POINT = 8.9
/** The room, in points, below which nobody enters. */
const LEAST_ROOM = 8
/** The room, in points, for each session at work with which one more enters whatever the pace. */
const SESSION_ROOM = 12
/** What has to be left of the 5-hour window, in points for each session at work, for the pace to count. */
const SESSION_LEAST = 6
/** What is kept for closing all the sessions at work, in points: never less, nor more. */
const LEAST_RESERVE = 5
const MOST_RESERVE = 30
/** What one session at work spends, in points a minute, until it can be measured. */
const USUAL_PACE = 0.34
/** How far back the pace is measured, and the minutes of samples that it needs. */
export const PACE_MS = 20 * MINUTE_MS
const LEAST_PACE_MINUTES = 5
/** How long each window lasts, in minutes: what counts when nobody knows its reset. */
const WINDOW_MINUTES = 300
const WEEK_MINUTES = 7 * 24 * 60
/** How long after its reset a window counts as over for the ones that wait for it. */
const AFTER_RESET_MS = MINUTE_MS
/** How often a session looks whether its turn came. */
export const TURN_LOOK_MS = 20_000
/** The pause before looking again, when two sessions tried at once, and how many times. */
export const SETTLE_MS = 2_000
export const SETTLE_TRIES = 3
/** How long one that entered counts as at work once its session was loaded, unless its record says so before. */
export const LOADED_MS = 45_000
/** How often that record is looked at. */
export const LOADED_LOOK_MS = 5_000
/** How long after its pause one that entered may take to load its session. */
export const LOADING_MS = 60_000
/** Without a look for this long, one that waits is taken for hung: three minutes less the look of the one that finds out. */
const LOST_MS = 150_000
/** How often a session notes that the machine is awake, and the gap between two notes that means that it slept. */
export const BEAT_MS = 30_000
const ASLEEP_MS = 45_000
/** The least time between two writes of the usage that a session heard, and between two samples of it. */
export const USAGE_WRITE_MS = 10_000
export const SAMPLE_MS = MINUTE_MS
/** How long the usage of another account holds, as the other program wrote it. */
const OTHER_MS = 60 * MINUTE_MS
/** Without a word for this long, what a session wrote may be removed. */
export const OLD_MS = 24 * 60 * MINUTE_MS
/** The notices of background tasks that the next session gets, the last ones; the characters of each, and those of its summary for the person. */
const NOTICES_MOST = 20
const NOTICE_MOST = 4_000
const SUMMARY_MOST = 120

const VERSION = 1
const FIVE = 'five_hour'
const WEEK = 'seven_day'

/** A process, as Claude Code records it: a pid alone may be of a later process, or of one in a container. */
export type Process = { pid: number; procStart?: string; pidDomain?: string }
/** What the file of a session in the line says. */
export type Place = Process & {
  session: string
  /** One that enters counts as at work; it has its turn, or needs none. */
  state: 'waiting' | 'entering'
  /** What it waits for, or did. */
  for: 'usage' | 'turn'
  /** Whether it is about to enter, if nobody else tries at the same time. */
  isTrying?: true
  /** With `entering`: whether it had waited for its turn; one that only finished its task did not. */
  hasWaited?: true
  /** When it began to wait. */
  since: number
  /** When it last looked, or what it does began. */
  at: number
  /** How long after `at` one that enters counts as at work. */
  lastsMs?: number
  /** Its handoff. */
  path: string
  /** With `usage`: the window that it waits for. */
  account?: string
  kind?: string
  resetsAt?: number
}
/** What a session heard of the usage of an account, and when. */
export type Reading = { at: number; windows: Window[] }
/** How much of the 5-hour window was used at a time, and how many sessions were at work then. */
export type Sample = { at: number; percent: number; resetsAt?: number; account: string; working: number }
/** A window that Claude Code said that was over before its reset: what was heard of it until then no longer counts. */
export type Over = { account: string; kind: string; resetsAt: number; at: number }
/** What the usage file of a session says. */
export type Heard = Process & { at: number; accounts: Record<string, Reading>; samples: Sample[]; over: Over[] }
/** What another program says of the account that the person will go on with. */
export type Other = Reading & { account: string }

/** The line as a session sees it in one look. */
export type View = {
  now: number
  /** The account of the login on disk. */
  login: string
  /** What is known of its usage, from all the sessions; undefined when nobody knows it. */
  windows?: Window[]
  /** The windows of the other account, while they hold. */
  other?: Window[]
  /** Points a minute of one session at work. */
  pace: number
  /** Points that closing one session takes. */
  points: number
  /** The others that wait. */
  line: Place[]
  /** How many others are at work, with those that entered. */
  working: number
  /** Whether one of those that entered had waited for its turn. */
  isTaken: boolean
}

// ---------------------------------------------------------------- the files

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
export const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
export const isText = (value: unknown): value is string => typeof value === 'string'
export const isMaybe = (value: unknown, is: (value: unknown) => boolean) => value === undefined || is(value)

/** The text of a file of this version; undefined for any other, half a file or garbage. */
function bodyOf (text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) && value.version === VERSION ? value : undefined
  } catch {
    return undefined
  }
}

const isProcess = (value: Record<string, unknown>) =>
  Number.isInteger(value.pid) && isMaybe(value.procStart, isText) && isMaybe(value.pidDomain, isText)

export function placeIn (text: string): Place | undefined {
  const found = bodyOf(text)
  const isPlace = found && isProcess(found) && isText(found.session) && isText(found.path) && isNumber(found.since) && isNumber(found.at) &&
    (found.state === 'waiting' || found.state === 'entering') && (found.for === 'usage' || found.for === 'turn') &&
    isMaybe(found.lastsMs, isNumber) && isMaybe(found.resetsAt, isNumber) && isMaybe(found.account, isText) && isMaybe(found.kind, isText)
  return isPlace ? found as Place : undefined
}

export const isWindow = (value: unknown): value is Window =>
  isRecord(value) && isText(value.kind) && isNumber(value.percent) && isMaybe(value.resetsAt, isNumber)
const isReading = (value: unknown): value is Reading =>
  isRecord(value) && isNumber(value.at) && Array.isArray(value.windows) && value.windows.every(isWindow)
const isSample = (value: unknown): value is Sample => isRecord(value) && isNumber(value.at) && isNumber(value.percent) &&
  isNumber(value.working) && isText(value.account) && isMaybe(value.resetsAt, isNumber)
export const isOver = (value: unknown): value is Over =>
  isRecord(value) && isText(value.account) && isText(value.kind) && isNumber(value.resetsAt) && isNumber(value.at)

export function heardIn (text: string): Heard | undefined {
  const found = bodyOf(text)
  const isHeard = found && isProcess(found) && isNumber(found.at) && isRecord(found.accounts) && Object.values(found.accounts).every(isReading) &&
    Array.isArray(found.samples) && found.samples.every(isSample) && Array.isArray(found.over) && found.over.every(isOver)
  return isHeard ? found as Heard : undefined
}

/** What a session heard, and what it had written before, each thing once. */
export function joinHeard (before: Pick<Heard, 'accounts' | 'samples' | 'over'>, now: Pick<Heard, 'accounts' | 'samples' | 'over'>) {
  const once = <T>(all: T[]) => {
    const texts = all.map(one => JSON.stringify(one))
    return all.filter((_, i) => texts.indexOf(texts[i]!) === i)
  }
  return { accounts: { ...before.accounts, ...now.accounts }, samples: once([...before.samples, ...now.samples]), over: once([...before.over, ...now.over]) }
}

export function otherIn (text: string): Other | undefined {
  const found = bodyOf(text)
  return found && isReading(found) && isText((found as Partial<Other>).account) && (found as Other).account ? found as Other : undefined
}

export const textOf = (body: Place | Heard) => `${JSON.stringify({ version: VERSION, ...body })}\n`

/** Whether a pid means nothing here, as it is of another pid namespace, such as the one of a container that shares the folder. */
export const isElsewhere = (a: Pick<Process, 'pidDomain'>, b: Pick<Process, 'pidDomain'>) =>
  a.pidDomain !== undefined && b.pidDomain !== undefined && a.pidDomain !== b.pidDomain
export const isSameProcess = (a: Process, b: Process) => a.pid === b.pid && !isElsewhere(a, b)

// ---------------------------------------------------------------- who counts

/** Since when this process knows that the machine is awake, and when it last noted it. */
export type Awake = { since: number; at: number }

/** Another note: after a gap, or in a new process, what was written before it may only look old because the machine slept. */
export const noteAwake = (before: Awake | undefined, now: number): Awake =>
  before && now - before.at <= ASLEEP_MS ? { since: before.since, at: now } : { since: now, at: now }

/** Whether a place still counts, its process alive: one that waits looks now and then, and one that enters does not take for ever. */
export const isCurrent = (place: Place, now: number, { since }: Awake) =>
  now - Math.max(place.at, since) <= (place.state === 'waiting' ? LOST_MS : place.lastsMs ?? LOADED_MS)

/** How many sessions work: the `busy` ones, and the places that entered and are not one of those yet. */
export const workingOf = (busy: readonly Process[], places: readonly Place[]) =>
  busy.length + places.filter(place => place.state === 'entering' && !busy.some(one => isSameProcess(one, place))).length

/** Whether one that had its turn is about to start, or has just done so. */
export const isTakenIn = (places: readonly Place[]) => places.some(({ state, hasWaited }) => state === 'entering' && hasWaited === true)

/** Whether `a` began to wait before `b`; the rest only settles a tie, the same for everybody. */
const isBefore = (a: Place, b: Place) =>
  (a.since - b.since || a.pid - b.pid || (a.session < b.session ? -1 : 1)) < 0

/**
 * Whether the window that a place waits for is over: the login is of another account, its reset was a minute ago, or somebody heard
 * of a later window of that account, as one may begin before its time.
 */
export function isUsageBack (place: Pick<Place, 'account' | 'kind' | 'resetsAt'>, { now, login, windows }: Pick<View, 'now' | 'login' | 'windows'>): boolean {
  const { account, kind, resetsAt } = place
  if (account && login && account !== login) return true
  if (resetsAt === undefined) return false
  return now >= resetsAt + AFTER_RESET_MS || (windows ?? []).some(window =>
    window.kind === kind && window.resetsAt !== undefined && window.resetsAt > resetsAt && !isSameReset(window, { resetsAt }))
}

/** Whether a place only waits for its turn: those that wait for usage keep theirs, and hold nobody back. */
export const isReady = (place: Place, view: Pick<View, 'now' | 'login' | 'windows'>) =>
  place.state === 'waiting' && (place.for === 'turn' || isUsageBack(place, view))

/**
 * The ready ones that go before a place. Without `windows` only what is sure tells them: the login, and the time of a reset. So
 * whoever is found here knows the same of itself, and the first of all finds nobody.
 */
export const aheadOf = (me: Place, line: readonly Place[], view: Pick<View, 'now' | 'login' | 'windows'>) =>
  line.filter(place => isReady(place, view) && isBefore(place, me))

// ---------------------------------------------------------------- what is known of the usage

/**
 * The windows of an account, from what several sessions heard. The later reset is the newer window, and two resets a minute apart are
 * one. In a window the usage only grows, so the highest percentage is the last one, whoever heard it: an answer may have begun before
 * another and end after it. One without a reset counts for as long as such a window lasts since it was heard, or it would never end.
 */
export function joined (readings: readonly Reading[], now: number): Window[] | undefined {
  const all = readings.flatMap(({ at, windows }) => windows.map(window => ({ ...window, at })))
    .filter(({ kind, resetsAt, at }) => resetsAt !== undefined || now - at < (kind === WEEK ? WEEK_MINUTES : WINDOW_MINUTES) * MINUTE_MS)
  const found = [...new Set(all.map(({ kind }) => kind))].map((kind): Window => {
    const own = all.filter(window => window.kind === kind)
    const resetsAt = Math.max(...own.map(window => window.resetsAt ?? -Infinity))
    // One without a reset is of no known window: it counts after that one, or when there is none.
    const loose = own.filter(window => window.resetsAt === undefined && window.at >= resetsAt).sort((a, b) => b.at - a.at)[0]
    if (loose) return { kind, percent: loose.percent }
    return { kind, resetsAt, percent: Math.max(...own.filter(window => isSameReset(window, { resetsAt })).map(({ percent }) => percent)) }
  })
  return found.length ? found : undefined
}

/** What is known of the account of the login. What another program wrote counts only until a session hears of that account. */
export function usageOf (login: string, heard: readonly Pick<Heard, 'accounts' | 'over'>[], now: number, other?: Other): Window[] | undefined {
  const over = heard.flatMap(one => one.over).filter(({ account }) => account === login)
  const readings = heard.flatMap(({ accounts }) => Object.hasOwn(accounts, login) ? [accounts[login]!] : [])
  if (other?.account === login && !readings.some(({ at }) => at > other.at)) readings.push(other)
  return joined(readings.map(({ at, windows }) => ({
    at, windows: windows.filter(window => !over.some(one => one.kind === window.kind && isSameReset(one, window) && at <= one.at))
  })), now)
}

/** The windows of the account that the person will go on with, while what was written of it holds. */
export const otherOf = (other: Other | undefined, login: string, now: number): Window[] | undefined =>
  other && other.account !== login && now - other.at <= OTHER_MS ? other.windows : undefined

/** What one session at work spends, in points a minute: from the samples of all, those of the account before a change of login too. */
export function paceOf (samples: readonly Sample[], now: number): number {
  const windows: Sample[][] = []
  for (const sample of [...samples].filter(({ at }) => now - at <= PACE_MS && at <= now).sort((a, b) => a.at - b.at)) {
    const same = windows.find(([first]) => first!.account === sample.account && isSameReset(first!, sample))
    if (same) same.push(sample)
    else windows.push([sample])
  }
  let [growth, minutes, work] = [0, 0, 0]
  for (const window of windows.filter(({ length }) => length > 1)) {
    growth += Math.max(...window.map(({ percent }) => percent)) - window[0]!.percent + 1 // percentages come rounded down
    for (const [i, { at, working }] of window.slice(1).entries()) {
      const span = (at - window[i]!.at) / MINUTE_MS
      minutes += span
      work += span * (working + window[i]!.working) / 2
    }
  }
  return minutes < LEAST_PACE_MINUTES || work <= 0 ? USUAL_PACE : growth / work
}

// ---------------------------------------------------------------- the rule

/** What is used of a window, and when it is reset: nothing past that. One that nobody heard of is in nobody's way. */
function usedIn (windows: readonly Window[], kind: string, now: number): { percent: number; resetsAt?: number } {
  const window = windows.find(one => one.kind === kind)
  if (!window || (window.resetsAt !== undefined && window.resetsAt <= now)) return { percent: 0 }
  return window
}
/** What is left of the weekly window, in points of the 5-hour one. */
const weekLeft = (windows: readonly Window[], now: number) => WEEK_POINT * (100 - usedIn(windows, WEEK, now).percent)

/** Whether `sessions` at work, at their pace, do not run out of usage before the next resets. */
export function lastsFor (sessions: number, windows: readonly Window[], { now, other, pace, points }: View): boolean {
  const five = usedIn(windows, FIVE, now)
  if (weekLeft(windows, now) < SESSION_ROOM * sessions || five.resetsAt === undefined) return false
  if (SESSION_LEAST * sessions > 100 - five.percent) return false
  const reserve = Math.min(MOST_RESERVE, Math.max(LEAST_RESERVE, points * sessions))
  const next = other && weekLeft(other, now) >= LEAST_ROOM ? { ...usedIn(other, FIVE, now), week: weekLeft(other, now) } : undefined
  const left = Math.min(100 - reserve - five.percent, weekLeft(windows, now)) + (next ? Math.max(0, Math.min(100 - reserve - next.percent, next.week)) : 0)
  const own = (five.resetsAt - now) / MINUTE_MS
  const its = !next ? own : next.resetsAt === undefined ? WINDOW_MINUTES : (next.resetsAt - now) / MINUTE_MS
  const spent = (minutes: number) => pace * sessions * minutes
  return spent(Math.min(own, its)) <= left && spent(Math.max(own, its)) <= left + 100
}

/** Whether there is usage for one more session at work. */
export function hasRoom (view: View): boolean {
  const { now, windows, working } = view
  if (!windows) return working === 0 // the first one tells the others
  const room = Math.min(100 - usedIn(windows, FIVE, now).percent, weekLeft(windows, now))
  return room >= LEAST_ROOM && (working === 0 || (working + 1) * SESSION_ROOM <= room || lastsFor(working + 1, windows, view))
}

/** Whether it is the turn of a place: the first of the ready ones, when there is room. */
export const isTurnOf = (me: Place, view: View) => !aheadOf(me, view.line, view).length && hasRoom(view)

/**
 * Whether one that only finished its task starts without asking: nobody waits for a turn, and nobody has just taken the last room,
 * in the gap between the end of its work and its place in the line, when it counted as nothing. Two that finished do not stop each other.
 */
export const needsNoTurn = (view: View) => !view.line.some(place => isReady(place, view)) && (!view.isTaken || hasRoom(view))

/** Whether another one is about to enter: then neither does, and both look again. */
export const hasRival = ({ line }: View) => line.some(({ isTrying }) => isTrying)

/**
 * What a session that asks for its turn does after a look: it waits; or it tries, which it writes before it looks again; or, if it
 * had written that it tries, it enters. Two cannot enter on the room of one: each wrote that it tries before its last look, so the
 * one whose last look came later saw the other trying, and waits, or already entered, and counted it.
 */
export function nextStep (me: Place, view: View): 'wait' | 'try' | 'enter' {
  if (hasRival(view) || !isTurnOf(me, view)) return 'wait'
  return me.isTrying ? 'enter' : 'try'
}

// ---------------------------------------------------------------- what is said

/** The line that says that the next session waits for its turn; `handoff-watch` reads it. It names no reset: that may have passed. */
export const turnNote = (path: string) =>
  'Handoff ready. The usage left has no room for one more session yet: the next session starts by itself when its turn comes. ' +
  `Type anything to stay here, or /handoff resume --forced to go on now. ${path}`

/** On one line, and without what a terminal obeys. */
const oneLine = (text: string) => text.replace(/[\s\p{Cc}]+/gu, ' ').trim()

/** The line that says that something in the background ended, when it does not enter a session that closed. */
export function endedLine (notice: string): string {
  const summary = oneLine(/<summary>([^]*?)<\/summary>/.exec(notice)?.[1] ?? '')
  const shown = summary.length > SUMMARY_MOST ? `${summary.slice(0, SUMMARY_MOST - 1)}…` : summary
  return `A background task ended while the handoff waits, and the next session will be told${shown ? `: ${shown}` : '.'}`
}

const fileIn = (notice: string) => oneLine(/<output-file>([^<]*)<\/output-file>/.exec(notice)?.[1] ?? '')

export const NO_ENDED: Ended = { last: [], more: 0, files: [] }

/** The last ones, as a monitor may send hundreds; of those before, how many there were and where their output is. */
function lastOf ({ last, more, files }: Ended): Ended {
  const left = last.slice(0, -NOTICES_MOST)
  const names = [...files, ...left.map(fileIn)]
  return { last: last.slice(-NOTICES_MOST), more: more + left.length, files: names.filter((name, i) => name && names.indexOf(name) === i) }
}

/** Keeps one more notice; a very long one is cut, and says where the whole output is when the notice did. */
export function withEnded (ended: Ended, notice: string): Ended {
  const file = fileIn(notice)
  const rest = `\n[cut here, ${notice.length - NOTICE_MOST} characters more${file ? `; the whole output is in ${file}` : ''}]`
  return lastOf({ ...ended, last: [...ended.last, notice.length > NOTICE_MOST ? notice.slice(0, NOTICE_MOST) + rest : notice] })
}

export const joinEnded = (a: Ended, b: Ended): Ended =>
  lastOf({ last: [...a.last, ...b.last], more: a.more + b.more, files: [...a.files, ...b.files] })

/** What was kept of them; none when it is not that. */
export function endedIn (value: unknown): Ended {
  const isTexts = (all: unknown) => Array.isArray(all) && all.every(isText)
  return isRecord(value) && isTexts(value.last) && isTexts(value.files) && isNumber(value.more) ? value as Ended : NO_ENDED
}

/** What whoever goes on is told of the background tasks that ended meanwhile. */
export function endedNote ({ last, more, files }: Ended): string {
  const before = more ? `There were ${more} more before these${files.length ? `; their output is in ${files.join(', ')}` : ''}.\n\n` : ''
  return '[handoff] These background tasks of the session that wrote the handoff ended while the handoff waited, and nobody has looked at ' +
    `them yet:\n\n${before}${last.join('\n\n')}`
}
