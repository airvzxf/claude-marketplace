// What the usage guard decides, kept apart from the engine so it can be tested alone: how fast the account's 5-hour
// limit goes, and from which percentage this session has to close so that every session open here still can.

/** Not the one of the context guard, which has two more. */
type Level = 0 | 1 | 2
/** A usage window of the account, `five_hour` or `seven_day`; its reset in milliseconds. */
export type Window = { kind: string; percent: number; resetsAt?: number }
/** How much of the 5-hour limit was used when a response told it. */
export type Sample = { at: number; percent: number }
/** The last reading of an account, and the samples `paceOf` needs. */
export type Account = { windows: Window[]; samples: Sample[] }
export type Quota = {
  window: Window
  level: Level
  closeAt: number
  /** Points a minute of this window. */
  pace: number
  sessions: number
  /** Until the closing point; only at level 1, and when it can be told. */
  minutesLeft?: number
  /** When this was worked out. */
  at: number
}
/** A window, and how much of it was used at a time: what a wait needs of it. */
export type Limit = Pick<Quota, 'window' | 'at'>
/** What a session was told about a window, and the closing point it reached there; `isTold` stays, whatever takes `model` back. */
export type Mark = { session: string; account: string; window: Window; model: Level; person: boolean; isTold?: true; closeAt?: number }

/** Points of the 5-hour limit that closing a session takes. */
export const DEFAULT_POINTS = 3
export const MINUTE_MS = 60_000
/** How long a session waits for usage before it needs its person. */
export const HOLD_MS = 12 * 60 * MINUTE_MS

const WEEK = 'seven_day'
const KINDS = ['five_hour', WEEK]

/** The windows of a reading that the guard follows. */
export function windowsOf (limits: readonly { kind: string; percentUsed: number; resetsAt?: string }[]): Window[] {
  return limits.filter(({ kind, percentUsed }) => KINDS.includes(kind) && Number.isFinite(percentUsed))
    .map(({ kind, percentUsed, resetsAt }) => {
      const at = Date.parse(resetsAt ?? '')
      return { kind, percent: percentUsed, ...(Number.isNaN(at) ? {} : { resetsAt: at }) }
    })
}

/** Whether two resets are of one window: they move some seconds from one answer to the next. */
export const isSameReset = (a: Pick<Window, 'resetsAt'>, b: Pick<Window, 'resetsAt'>) =>
  a.resetsAt !== undefined && b.resetsAt !== undefined && Math.abs(a.resetsAt - b.resetsAt) <= MINUTE_MS

/** Whether `now` is still the window that `before` was; without a reset time, only a new one has less used. */
const isSameWindow = (before: Window, now: Window) => before.kind === now.kind &&
  (before.resetsAt === undefined || now.resetsAt === undefined ? now.percent >= before.percent : isSameReset(before, now))

/** Whether two readings can be of one account: the windows that both have reset at the same time. One is not enough: two accounts can agree there. */
export function sharesResets (a: readonly Window[], b: readonly Window[]): boolean {
  const pairs = a.flatMap(before => b.filter(now => now.kind === before.kind).map(now => isSameReset(before, now)))
  return pairs.length > 0 && pairs.every(Boolean)
}

/**
 * The account after a reading at `at`, or one whose time is not known, which says nothing of the pace. The first sample it
 * keeps is the one `paceOf` measures from.
 */
export function record (before: Account | undefined, windows: Window[], at?: number): Account {
  const [was, is] = [before?.windows, windows].map(all => all?.find(window => window.kind !== WEEK))
  if (!is) return { windows, samples: [] }
  const last = before?.samples.at(-1)
  const goesOn = was && last && is.percent >= last.percent && isSameWindow(was, is)
  const known = goesOn && before ? before.samples : []
  if (at === undefined) return { windows, samples: known }
  const samples = [...known, { at, percent: is.percent }].filter(sample => at - sample.at <= 20 * MINUTE_MS)
  return { windows, samples: samples.slice(Math.max(0, samples.findLastIndex(sample => at - sample.at >= 10 * MINUTE_MS))) }
}

/** The account once Claude Code says that there is usage again: the window most used was the one in the way, whenever it was to be reset. */
export function released (account: Account): Account {
  const [limit] = [...account.windows].sort((a, b) => b.percent - a.percent || (b.resetsAt ?? 0) - (a.resetsAt ?? 0))
  return { ...account, windows: account.windows.filter(window => window !== limit) }
}

const clamp = (value: number, least: number, most: number) => Math.min(most, Math.max(least, value))

/** Points a minute of the 5-hour limit, up to the last response: an idle session does not make it fall. */
export function paceOf (samples: readonly Sample[], sessions: number): number {
  const [first, last] = [samples[0], samples.at(-1)]
  const growth = first && last ? last.percent - first.percent : 0
  const minutes = first && last ? (last.at - first.at) / MINUTE_MS : 0
  return minutes < 3 ? Math.max(0.3 * clamp(sessions, 1, 10), growth / 3) : growth / minutes
}

/**
 * The level of each window that has not been reset. The reserve is what closing every open session costs, counted or, in
 * a box that sees only itself, read from the pace, and what is spent until each one hears of it.
 */
export function judge (windows: readonly Window[], pace: number, sessions: number, points: number, now: number): Quota[] {
  const closing = Math.max(points * clamp(sessions, 1, 10), Math.min(6 * pace, 15))
  const reserve = clamp(closing + Math.min(2 * pace, 5), 5, 95)
  const notice = clamp(10 * pace, 5, 20)
  return windows.filter(({ resetsAt }) => resetsAt === undefined || resetsAt > now).map(window => {
    // A point of the weekly limit is about 10 of the 5-hour one; the distances shrink a little less, to be safe.
    const isWeek = window.kind === WEEK
    const scaled = (distance: number) => isWeek ? Math.ceil(distance / 8) : distance
    const own = isWeek ? pace / 10 : pace
    const closeAt = 100 - scaled(reserve)
    const level = window.percent >= closeAt ? 2 : window.percent >= closeAt - scaled(notice) ? 1 : 0
    const left = (closeAt - window.percent) / own
    const isTold = level === 1 && pace >= 0.1 && left <= 60
    return { window, level, closeAt, pace: own, sessions, at: now, ...(isTold ? { minutesLeft: Math.max(1, Math.floor(left)) } : {}) }
  })
}

/** The window that matters: the highest level, then the later reset. */
export const highest = <Q extends Quota>(all: readonly Q[]): Q | undefined => [...all]
  .sort((a, b) => b.level - a.level || (b.window.resetsAt ?? 0) - (a.window.resetsAt ?? 0))[0]

/** The mark of a session for a window of an account, new when it has none. */
export function markOf (marks: Mark[], session: string, account: string, window: Window): Mark {
  let mark = marks.find(m => m.session === session && m.account === account && isSameWindow(m.window, window))
  if (!mark) marks.push(mark = { session, account, window, model: 0, person: false })
  mark.window = window
  return mark
}

/**
 * The window that a session was told about and that still counts at `now`, when it is of that account: not past its reset, nor
 * followed by another of its kind. Of several, the one that resets later. Its level does not matter, as it falls by itself when
 * other sessions stop.
 */
export function toldOf (marks: readonly Mark[], session: string, account: string, now: number): Limit | undefined {
  const own = marks.filter(mark => mark.session === session && mark.account === account)
  const [window] = own.filter(({ isTold, window: { kind, resetsAt = Infinity } }, i) =>
    isTold && resetsAt > now && !own.slice(i + 1).some(later => later.window.kind === kind))
    .map(mark => mark.window).sort((a, b) => (b.resetsAt ?? 0) - (a.resetsAt ?? 0))
  return window && { window, at: now }
}

/** Level 2 stays for that session and window once reached, with the closing point of then. */
export function kept (quota: Quota, mark: Mark): Quota & { mark: Mark } {
  if (quota.level === 2) mark.closeAt ??= quota.closeAt
  return mark.closeAt === undefined ? { ...quota, mark } : { ...quota, level: 2, closeAt: mark.closeAt, mark }
}

const nameOf = (window: Window) => window.kind === WEEK ? 'weekly limit' : '5-hour limit'
/** `5-hour limit is 86% used`: rounded down, so it never shows more than there is. */
export const usedOf = ({ window }: Limit) => `${nameOf(window)} is ${Math.floor(window.percent)}% used`
const openOf = ({ sessions }: Quota) => `${sessions} session${sessions === 1 ? '' : 's'} open here`

/** `9 min`, `2 h 5 min` or `3 d 4 h`. */
function spell (ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / MINUTE_MS))
  const hours = Math.floor(minutes / 60)
  if (hours >= 48) return `${Math.floor(hours / 24)} d ${hours % 24} h`
  return hours ? `${hours} h ${minutes % 60} min` : `${minutes} min`
}
/** `in 2 h 5 min (<ISO>)`; undefined without a reset time. */
const resetOf = ({ window: { resetsAt }, at }: Limit) =>
  resetsAt === undefined ? undefined : `in ${spell(resetsAt - at)} (${new Date(resetsAt).toISOString()})`

/** Until when: `At 85% (in ~9 min)`; rounded up, so it is never the percentage used. */
const closingOf = ({ closeAt, minutesLeft }: Quota) =>
  `At ${Math.ceil(closeAt)}%${minutesLeft === undefined ? '' : ` (in ~${minutesLeft} min)`}`

/** The figures at level 2. */
function spentOf (quota: Quota): string {
  const reset = resetOf(quota)
  return `The ${usedOf(quota)}, past the ${Math.floor(quota.closeAt)}% where this session has to close while there is enough left for all ` +
    `(${openOf(quota)})${reset ? `; it resets ${reset}` : ''}.`
}

/**
 * The note for the model the first time its session reaches a level; `isBoxed` in a box of `agent-box`, `isAlone` in a session
 * that the plugin started by itself. That one is not told to leave the handoff it was asked to resume: without one of its own
 * the chain would stop, with nobody there to go on.
 */
export function quotaNote (quota: Quota, isBoxed: boolean, isAlone: boolean): string {
  if (quota.level < 2) {
    const pace = quota.pace >= 0.05 ? ` and grows ~${quota.pace.toFixed(1)} points a minute` : ''
    return `[quota-guard] The ${usedOf(quota)}${pace}, with ${openOf(quota)}. ${closingOf(quota)} this session has to close. ` +
      `Go on, but start nothing that does not fit in ${quota.minutesLeft === undefined ? 'what is left' : 'that time'} ` +
      '(a box, a long review, a release).'
  }
  return `[quota-guard] ${spentOf(quota)} Start nothing new. Take the step in progress to a clean point, ` +
    (isBoxed
      ? 'commit what is done on the branch, and end with a report of what is left. '
      : 'commit it if you are allowed to, and run the handoff skill without asking. Do not wait for a CI run: stop the ' +
        'command that watches it, and name the run in the handoff, as the first thing to check. A box you are running ' +
        'goes on by itself: do not wait for it nor stop it, and name its run there too (`agent-box wait <run id>`). ' +
        (isAlone
          ? ''
          : 'When all this session was asked is to resume a handoff and it has not claimed it yet, do not claim it nor write ' +
            'another: it stays open as it is. Tell the user so, with the ways out: wait for the reset, change to another ' +
            'account, or run `/handoff resume --forced` to go on anyway. ')) +
    'An explicit user instruction to go on in this session overrides this note.'
}

/** The note for the model when what its session was told is of an account that is no longer the one of the login. */
export const CHANGED_NOTE = '[quota-guard] The login changed to another account. What this session was told before about a usage ' +
  'limit (a note, a refusal to resume, the time of a reset) was about the account before and no longer holds: go on with what the ' +
  'user asked. If the new account gets close to a limit, a new note says so.'

/** The line for the person at the end of a turn, at level 2. */
export function quotaPersonNote (quota: Quota, isBoxed: boolean): string {
  const reset = quota.window.resetsAt === undefined ? '' : ` It resets in ${spell(quota.window.resetsAt - quota.at)}.`
  const closing = isBoxed ? 'closes with a report' : 'starts nothing new, and closes with a handoff if it has work to pass on'
  return `The ${usedOf(quota)}: this session ${closing}.${reset} To go on here anyway, say so in your next prompt.`
}

/** What the skill says before it resumes a handoff; nothing at level 0. */
export function resumeRule (quota: Quota | undefined, isUnattended: boolean): string {
  if (!quota?.level) return ''
  if (quota.level === 1 || isUnattended) { // the plugin looked before it started an unattended one, and nobody would read a refusal
    return `Usage: the ${usedOf(quota)}. ${quota.level === 1 ? closingOf(quota) : 'Soon'} this session has to close, so take ` +
      'from the next step only what fits before that, and leave the rest for the next handoff.\n\n'
  }
  return `**Do not resume now.** ${spentOf(quota)} Do not claim the handoff nor start its work. When this session has claimed no ` +
    'handoff and did no work of its own, do not write one either, whatever a [quota-guard] note says: the one to resume stays open ' +
    'as it is, and a new one would take its place. To write one (Mode 2) of work done here, or after a claim, is still right. Tell ' +
    'the user these figures and the ways out, and stop: wait for the reset, change to another account, or run ' +
    '`/handoff resume --forced` to go on anyway, at their own risk.\n\n'
}

/** What the skill says instead with `--forced`. */
export const FORCED_RULE = 'Usage: the user chose to go on whatever the usage (`--forced`), so do the work as usual. Commit each ' +
  'finished step at once, when the user allows commits: the limit may cut this session at any moment.\n\n'

/** Whether a hold can wait for the reset of the window, or it is too far: a look a minute after it still has to come in time. */
const waitsForReset = ({ window: { resetsAt }, at }: Limit) => resetsAt !== undefined && resetsAt + 2 * MINUTE_MS < at + HOLD_MS

/** The line that says that the next session waits; `handoff-watch` reads its start, and the time of the reset. */
export const holdNote = (quota: Limit, path: string) =>
  `Handoff ready. The ${usedOf(quota)}: the next session starts by itself ` +
  (waitsForReset(quota)
    ? `when it resets, ${resetOf(quota)}, or when you change account. `
    : `only if you change account in the next ${HOLD_MS / 3_600_000} h: the reset is further away. `) +
  `Type anything to stay here, or /handoff resume --forced to go on now. ${path}`
