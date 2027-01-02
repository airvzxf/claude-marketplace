import { expect, test } from 'claude-code/testing'
import type { Window } from './quota'
import {
  aheadOf, endedIn, endedLine, endedNote, hasRival, hasRoom, heardIn, isCurrent, isReady, isSameProcess, isTakenIn, isTurnOf, isUsageBack, joined, joinHeard, joinEnded,
  lastsFor, needsNoTurn, nextStep, NO_ENDED, noteAwake, otherIn, otherOf, paceOf, type Place, placeIn, type Reading, type Sample, textOf, turnNote, usageOf,
  type View, withEnded, workingOf
} from './turns'

const NOW = Date.parse('2026-12-05T12:00:00.000Z')
const MIN = 60_000
const five = (percent: number, minutes?: number): Window => ({ kind: 'five_hour', percent, ...minutes === undefined ? {} : { resetsAt: NOW + minutes * MIN } })
const week = (percent: number, minutes = 3 * 24 * 60): Window => ({ kind: 'seven_day', percent, resetsAt: NOW + minutes * MIN })
const view = (over: Partial<View> = {}): View =>
  ({ now: NOW, login: 'a-1', windows: [five(0, 300), week(0)], pace: 0.34, points: 3, line: [], working: 0, isTaken: false, ...over })
const place = (over: Partial<Place> = {}): Place =>
  ({ session: 's1', pid: 1, state: 'waiting', for: 'turn', since: NOW, at: NOW, path: '/h/1.md', ...over })
/** The most sessions that may be at work with those windows, when each one enters in its turn. */
function most (over: Partial<View>): number {
  let working = 0
  while (working < 40 && hasRoom(view({ ...over, working }))) working++
  return working
}

// ---------------------------------------------------------------- the rule

test('room: below 8 points nobody enters, whichever window has them; a point of the week is worth 8.9', () => {
  const rows: [Window[], boolean][] = [
    [[five(92, 60), week(0)], true], [[five(92.5, 60), week(0)], false],
    [[five(0, 60), week(99)], true], [[five(0, 60), week(99.2)], false]
  ]
  for (const [windows, isIn] of rows) expect([windows, hasRoom(view({ windows }))]).toEqual([windows, isIn])
})

test('room: one more enters with 12 points for each, whatever the pace, and a window past its reset has all of them', () => {
  const slow = { pace: 1000 } // that pace lasts for nothing
  expect(most({ ...slow, windows: [five(0, 300), week(0)] })).toBe(8)
  expect(most({ ...slow, windows: [five(64, 300), week(0)] })).toBe(3)
  expect(most({ ...slow, windows: [five(65, 300), week(0)] })).toBe(2)
  expect(most({ ...slow, windows: [five(99, 0), week(0)] })).toBe(8)
  expect(most({ ...slow, windows: [five(0, 300), week(96)] })).toBe(2) // 35.6 points
  expect(most({ ...slow, windows: [five(99, 0), week(100, 0)] })).toBe(8)
})

test('room: with less, one more enters when at their pace the usage left does not run out before the reset', () => {
  // Three at 70%: 100 - 9 to close - 70 = 21 points, which they spend in 20.6 minutes. Four have 18, and spend them in 13.2.
  expect([13, 14, 20, 21].map(minutes => most({ windows: [five(70, minutes), week(0)] }))).toEqual([4, 3, 3, 2])
  expect([20, 21].map(minutes => hasRoom(view({ windows: [five(70, minutes), week(0)], working: 2 })))).toEqual([true, false])
  // Never with less than 6 points each, nor with less than 12 of the week, nor without knowing the reset.
  const soon = { pace: 0 }
  expect(most({ ...soon, windows: [five(70, 1), week(0)] })).toBe(5)
  expect(most({ ...soon, windows: [five(70, 1), week(96)] })).toBe(2)
  expect(most({ ...soon, windows: [five(70), week(0)] })).toBe(2)
})

test('room: what the week has left is the most that the pace may spend here, as in the other account', () => {
  // Three that spend 61.2 points until the reset, with 81 of the 5-hour window and 44.5 of the week.
  const until = (weekly: number) => lastsFor(3, [five(10, 60), week(weekly)], view())
  expect([until(95), until(93)]).toEqual([false, true])
})

test('room: what is kept to close is the points of each session, from 5 to 30', () => {
  const at = (percent: number, points: number, working: number) => hasRoom(view({ windows: [five(percent, 1), week(0)], pace: 0, points, working }))
  expect([at(80, 1, 1), at(80, 10, 1), at(80, 10.1, 1)]).toEqual([true, true, false]) // 2 sessions, 20 points left
  expect([at(69, 30, 4), at(71, 30, 3)]).toEqual([true, false]) // 30 at most
  expect([at(88, 0.1, 1), at(87, 0.1, 1)]).toEqual([true, true])
})

test('room: the usage of another account counts, until both resets', () => {
  const windows = [five(70, 100), week(0)]
  const with3 = (other?: Window[]) => hasRoom(view({ windows, working: 2, other }))
  // 21 points here and 91 there, for 102 until the reset of this one, and 100 more after it.
  expect(with3()).toBe(false)
  expect(with3([five(0, 200), week(0)])).toBe(true)
  expect(with3([five(0), week(0)])).toBe(false) // nobody knows its reset: 300 minutes, 306 points for 212
  expect(with3([five(99, -1), week(0)])).toBe(false)
  expect([with3([five(0, 200), week(90)]), with3([five(0, 200), week(91)])]).toEqual([true, false]) // 89 and 80.1 points of its week
  expect([with3([five(8, 200), week(0)]), with3([five(12, 200), week(0)])]).toEqual([true, false])
  // An account with less than 8 points of its week is none: its reset does not count either.
  const now = { windows: [five(70, 20), week(0)], working: 2 }
  expect([week(99.2), week(99)].map(left => hasRoom(view({ ...now, other: [five(100, 300), left] })))).toEqual([true, false])
})

test('room: when nobody knows the usage, one works; a window that nobody heard of is in nobody\'s way', () => {
  expect(most({ windows: undefined })).toBe(1)
  expect(most({ windows: [week(96)], pace: 1000 })).toBe(2)
  expect(most({ windows: [five(65, 300)], pace: 1000 })).toBe(2)
})

const sample = (minute: number, percent: number, over: Partial<Sample> = {}): Sample =>
  ({ at: NOW + minute * MIN, percent, resetsAt: NOW + 60 * MIN, account: 'a-1', working: 2, ...over })

test('pace: the growth of the last 20 minutes and one point, for the minutes of each session at work', () => {
  expect(paceOf([sample(-10, 20), sample(-5, 26), sample(0, 29)], NOW)).toBe(10 / 20)
  expect(paceOf([sample(0, 29), sample(-10, 20), sample(-5, 26)], NOW)).toBe(10 / 20) // from several files, in any order
  expect(paceOf([sample(-10, 20), sample(-5, 30), sample(0, 29)], NOW)).toBe(11 / 20) // an older answer that came later
  expect(paceOf([sample(-10, 20, { working: 1 }), sample(0, 29, { working: 3 })], NOW)).toBe(10 / 20)
  expect(paceOf([sample(-21, 0), sample(-10, 20), sample(0, 29)], NOW)).toBe(10 / 20)
})

test('pace: only stretches of one account and window count, and those before a change of login are not forgotten', () => {
  const before = [sample(-15, 50, { account: 'b-2' }), sample(-9, 55, { account: 'b-2' })]
  expect(paceOf([...before, sample(-8, 2), sample(-4, 3)], NOW)).toBe((6 + 2) / 20)
  const next = { resetsAt: NOW + 300 * MIN }
  expect(paceOf([sample(-15, 90), sample(-9, 95), sample(-8, 1, next), sample(-4, 2, next)], NOW)).toBe((6 + 2) / 20)
  const moved = { resetsAt: NOW + 60 * MIN + 20_000 } // the same one, told some seconds later
  expect(paceOf([sample(-10, 20), sample(0, 29, moved)], NOW)).toBe(10 / 20)
})

test('pace: with less than 5 minutes, nobody at work in them, or nothing, the usual one', () => {
  for (const samples of [[], [sample(0, 9)], [sample(-4.9, 1), sample(0, 9)], [sample(-10, 1, { working: 0 }), sample(0, 9, { working: 0 })]]) {
    expect(paceOf(samples, NOW)).toBe(0.34)
  }
  expect(paceOf([sample(-5, 1), sample(0, 10)], NOW)).toBe(1)
})

// ---------------------------------------------------------------- what is known

const heard = (...windows: Window[]): Reading => ({ at: NOW, windows })
const isWindow = (kind: string, percent: number, minutes: number) => ({ kind, percent, resetsAt: NOW + minutes * MIN })

test('readings: in one window the highest percentage counts, whatever came last, and resets some seconds apart are one', () => {
  const moved = { ...five(41, 60), resetsAt: NOW + 60 * MIN - 7000 }
  for (const all of [[heard(five(40, 60)), heard(moved)], [heard(moved), heard(five(40, 60))]]) expect(joined(all, NOW)).toEqual([isWindow('five_hour', 41, 60)])
  // Also when the lower one was heard later: its answer had begun before.
  expect(joined([heard(five(60, 60)), { at: NOW + 5000, windows: [five(58, 60)] }], NOW)).toEqual([isWindow('five_hour', 60, 60)])
})

test('readings: one of the window before is dropped, also when the new one began before its time, and each window goes by itself', () => {
  expect(joined([heard(five(97, 60), week(80, 900)), heard(five(3, 180), week(1, 10_000))], NOW))
    .toEqual([isWindow('five_hour', 3, 180), isWindow('seven_day', 1, 10_000)])
  expect(joined([{ at: NOW + 9000, windows: [five(97, 60), week(80, 900)] }, heard(five(3, 180), week(80, 900))], NOW))
    .toEqual([isWindow('five_hour', 3, 180), isWindow('seven_day', 80, 900)])
  expect(joined([], NOW)).toBe(undefined)
})

test('readings: one without a reset counts after the window that is known, or when none is', () => {
  expect(joined([heard(five(97, 60)), heard(five(0))], NOW)).toEqual([isWindow('five_hour', 97, 60)])
  expect(joined([{ at: NOW - 90 * MIN, windows: [five(97, -60)] }, heard(five(4))], NOW)).toEqual([{ kind: 'five_hour', percent: 4 }])
  expect(joined([heard(five(7)), { at: NOW + 1, windows: [five(4)] }], NOW)).toEqual([{ kind: 'five_hour', percent: 4 }])
})

test('readings: one without a reset counts for as long as its window lasts since it was heard, and no more', () => {
  const ago = (hours: number, kind: string): Reading => ({ at: NOW - hours * 60 * MIN, windows: [{ kind, percent: 97 }] })
  for (const [kind, hours] of [['five_hour', 5], ['seven_day', 7 * 24]] as const) {
    expect([kind, joined([ago(hours - 0.01, kind)], NOW)]).toEqual([kind, [{ kind, percent: 97 }]])
    expect([kind, joined([ago(hours, kind)], NOW)]).toEqual([kind, undefined])
  }
  // Nobody works: it would hold them all for ever.
  const heardAgo = (hours: number) => usageOf('a-1', [{ accounts: { 'a-1': ago(hours, 'five_hour') }, over: [] }], NOW)
  expect([4, 5].map(hours => hasRoom(view({ windows: heardAgo(hours) })))).toEqual([false, true])
  expect(joined([ago(9, 'five_hour'), heard(week(20))], NOW)).toEqual([isWindow('seven_day', 20, 3 * 24 * 60)])
})

test('readings: the usage of a login is joined from all the sessions, and what another program wrote counts until one hears of it', () => {
  const file = (at: number, account: string, windows: Window[]) => ({ accounts: { [account]: { at, windows } }, over: [] })
  const all = [file(NOW - MIN, 'a-1', [five(40, 60)]), file(NOW - 2 * MIN, 'a-1', [five(45, 60)]), file(NOW, 'b-2', [five(99, 90)])]
  expect(usageOf('a-1', all, NOW)).toEqual([isWindow('five_hour', 45, 60)])
  expect(usageOf('c-3', all, NOW)).toBe(undefined)
  const other = (at: number) => ({ at, account: 'a-1', windows: [five(50, 60)] })
  expect(usageOf('a-1', all, NOW, other(NOW))).toEqual([isWindow('five_hour', 50, 60)])
  expect(usageOf('a-1', all, NOW, other(NOW - 90_000))).toEqual([isWindow('five_hour', 45, 60)])
  expect(usageOf('c-3', all, NOW, { ...other(NOW - 300 * MIN), account: 'c-3' })).toEqual([isWindow('five_hour', 50, 60)])
})

test('readings: what a session heard is joined with what it had written before a reload, each thing once', () => {
  const [old, now] = [{ at: NOW - MIN, windows: [five(40, 300)] }, { at: NOW, windows: [five(50, 300)] }]
  const sample = (minutes: number) => ({ at: NOW + minutes * MIN, percent: 40, account: 'a-1', working: 1 })
  const over = { account: 'a-1', kind: 'five_hour', resetsAt: NOW, at: NOW - 5 }
  const before = { accounts: { 'a-1': old, 'b-2': old }, samples: [sample(-2), sample(-1)], over: [over] }
  const heard = { accounts: { 'a-1': now }, samples: [sample(-1), sample(0)], over: [over] }
  expect(joinHeard(before, heard)).toEqual({ accounts: { 'a-1': now, 'b-2': old }, samples: [sample(-2), sample(-1), sample(0)], over: [over] })
})

test('readings: a window that Claude Code said that was over no longer counts, until somebody hears of it again', () => {
  const over = [{ account: 'a-1', kind: 'five_hour', resetsAt: NOW + 60 * MIN + 3000, at: NOW }]
  const at = (time: number, percent: number) => ({ accounts: { 'a-1': { at: time, windows: [five(percent, 60), week(20)] } }, over: [] })
  expect(usageOf('a-1', [at(NOW - 1, 97), { accounts: {}, over }], NOW)).toEqual([isWindow('seven_day', 20, 3 * 24 * 60)])
  expect(usageOf('a-1', [at(NOW - 1, 97), at(NOW + 1, 30), { accounts: {}, over }], NOW)).toContainEqual(isWindow('five_hour', 30, 60))
})

test('other account: it holds for 60 minutes, and only while the login is not its own', () => {
  const other = { at: NOW, account: 'b-2', windows: [five(12, 60)] }
  expect(otherOf(other, 'a-1', NOW + 60 * MIN)).toEqual(other.windows)
  expect(otherOf(other, 'a-1', NOW + 60 * MIN + 1)).toBe(undefined)
  expect(otherOf(other, 'b-2', NOW)).toBe(undefined)
  expect(otherOf(undefined, 'a-1', NOW)).toBe(undefined)
})

test('files: half a file, garbage, or one of another version is as if it was not there', () => {
  const mine = place({ for: 'usage', account: 'a-1', kind: 'five_hour', resetsAt: NOW, procStart: '77', pidDomain: 'x' })
  const usage = { pid: 1, at: NOW, accounts: { 'a-1': heard(five(1, 2)) }, samples: [sample(0, 1)], over: [] }
  const other = JSON.stringify({ version: 1, at: NOW, account: 'b-2', windows: [five(12, 60)] })
  expect(placeIn(textOf(mine))).toMatchObject(mine)
  expect(heardIn(textOf(usage))).toMatchObject(usage)
  expect(otherIn(other)).toMatchObject({ account: 'b-2', at: NOW })
  for (const [read, text] of [[placeIn, textOf(mine)], [heardIn, textOf(usage)], [otherIn, other]] as const) {
    for (let length = 0; length < text.trimEnd().length; length++) expect(read(text.slice(0, length))).toBe(undefined)
    for (const bad of ['null', '7', '[]', '{}', '"x"', '{"version":1}', text.replace('"version":1', '"version":2'), text.replace(/"at":\d+/, '"at":"x"')]) {
      expect([bad, read(bad)]).toEqual([bad, undefined])
    }
  }
  expect(placeIn(textOf(place({ state: 'gone' as never })))).toBe(undefined)
  expect(heardIn(textOf({ ...usage, accounts: { a: { at: NOW, windows: [{ kind: 'five_hour' }] } } } as never))).toBe(undefined)
})

// ---------------------------------------------------------------- who counts

test('line: one that waits for usage is ready with another account, a minute after the reset, or when a later window is known', () => {
  const held = { account: 'a-1', kind: 'five_hour', resetsAt: NOW + 60 * MIN }
  const at = (over: Partial<View>) => isUsageBack(held, view(over))
  expect(at({ windows: undefined })).toBe(false)
  expect(at({ login: 'b-2' })).toBe(true)
  expect(at({ login: '', windows: undefined })).toBe(false) // nobody could read it
  expect([at({ now: NOW + 61 * MIN - 1, windows: undefined }), at({ now: NOW + 61 * MIN, windows: undefined })]).toEqual([false, true])
  expect(at({ windows: [five(97, 60.5)] })).toBe(false)
  expect(at({ windows: [five(2, 200)] })).toBe(true)
  expect(at({ windows: [week(2), five(97, 60)] })).toBe(false)
  expect(at({ windows: [five(2, 30)] })).toBe(false)
})

test('line: the first of the ready ones has the turn, and one that is not ready holds nobody back', () => {
  const [first, second, third] = [1, 2, 3].map(n => place({ pid: n, session: `s${n}`, since: NOW + n })) as [Place, Place, Place]
  const isTurn = (me: Place, ...line: Place[]) => isTurnOf(me, view({ line }))
  expect([isTurn(first, second, third), isTurn(second, first, third), isTurn(third, first, second)]).toEqual([true, false, false])
  const held = { ...first, for: 'usage', account: 'a-1', kind: 'five_hour', resetsAt: NOW + 300 * MIN } as const
  expect(isTurn(second, held, third)).toBe(true)
  expect(isTurn(second, { ...held, account: 'b-2' }, third)).toBe(false)
  // The same time: everybody settles it in the same way.
  const same = { ...second, since: first.since }
  expect([isTurn(first, same), isTurn(same, first)]).toEqual([true, false])
  const twin = { ...first, session: 's9', pidDomain: 'box' }
  expect([isTurn(first, twin), isTurn(twin, first)]).toEqual([true, false])
})

test('line: the ones ahead of a place are the ready ones that began before it; without the usage, only what is sure tells them', () => {
  const me = place({ pid: 9, since: NOW + 9 })
  const held = { for: 'usage', account: 'a-1', kind: 'five_hour', resetsAt: NOW + 60 * MIN } as const
  const line = [place({ pid: 1 }), place({ pid: 2, ...held }), place({ pid: 3, ...held, account: 'b-2' }), place({ pid: 4, ...held, resetsAt: NOW - MIN }),
    place({ pid: 5, since: NOW + 10 }), place({ pid: 6, state: 'entering' })]
  const pids = (windows?: Window[]) => aheadOf(me, line, { now: NOW, login: 'a-1', windows }).map(({ pid }) => pid)
  expect([pids(), pids([five(1, 300)])]).toEqual([[1, 3, 4], [1, 2, 3, 4]])
})

test('line: one that only finished its task needs no turn, unless somebody waits for one, or has just taken the last room', () => {
  const scarce = { windows: [five(90, 300)] }
  const taken = { working: 1, isTaken: true }
  const free = (over: Partial<View>) => needsNoTurn(view({ ...scarce, ...over }))
  expect([free({}), free({ working: 5 }), free({ line: [place()] }), free(taken)]).toEqual([true, true, false, false])
  expect(free({ ...taken, windows: [five(10, 300)] })).toBe(true) // there is room for both
  expect(free({ line: [place({ for: 'usage', account: 'a-1', kind: 'five_hour', resetsAt: NOW + 300 * MIN })] })).toBe(true)
  const entered = place({ state: 'entering' })
  expect([isTakenIn([place(), entered]), isTakenIn([entered, { ...entered, hasWaited: true }])]).toEqual([false, true])
})

test('line: the ones that entered count as at work once, until their record says so', () => {
  const entered = place({ pid: 5, state: 'entering' })
  expect(workingOf([{ pid: 4 }], [entered, place({ pid: 6 })])).toBe(2)
  expect(workingOf([{ pid: 4 }, { pid: 5 }], [entered])).toBe(2)
  // The same pid in a container is another process.
  expect(workingOf([{ pid: 5, pidDomain: 'host' }], [{ ...entered, pidDomain: 'box' }])).toBe(2)
  expect([isSameProcess({ pid: 5, pidDomain: 'host' }, { pid: 5 }), isSameProcess({ pid: 5 }, { pid: 6 })]).toEqual([true, false])
})

test('line: one that does not look counts for two minutes and a half, and for that long again after the machine slept', () => {
  const awake = { since: NOW - 600 * MIN, at: NOW }
  const at = (ms: number, one = place(), since = awake) => isCurrent(one, NOW + ms, since)
  expect([at(150_000), at(150_001)]).toEqual([true, false])
  const entered = place({ state: 'entering', lastsMs: 70_000 })
  expect([at(70_000, entered), at(70_001, entered)]).toEqual([true, false])
  const woke = { since: NOW + 300 * MIN, at: NOW + 300 * MIN }
  expect([at(300 * MIN + 150_000, place(), woke), at(300 * MIN + 150_001, place(), woke)]).toEqual([true, false])
  expect(at(300 * MIN + 70_000, entered, woke)).toBe(true)
})

test('line: a gap between two notes means that the machine slept, and a new process knows nothing of before', () => {
  let awake = noteAwake(undefined, NOW)
  expect(awake).toEqual({ since: NOW, at: NOW })
  for (const at of [30_000, 60_000, 105_000]) awake = noteAwake(awake, NOW + at)
  expect(awake).toEqual({ since: NOW, at: NOW + 105_000 })
  expect(noteAwake(awake, NOW + 150_001)).toEqual({ since: NOW + 150_001, at: NOW + 150_001 })
})

// ---------------------------------------------------------------- two looks

type Step = (me: Place, seen: View) => 'wait' | 'try' | 'enter'
/** What the sessions do, each in its own steps: write, read the file of each other one, and do what the look says. */
type State = { files: (Place | undefined)[]; at: { next: number; asks: boolean; seen: (Place | undefined)[]; isDone: boolean; hasEntered: boolean }[]; reloads: number }
/**
 * Every order of the steps of `count` sessions that begin to wait one after the other, on a window with room for one at work. Each
 * writes its place, reads those of the others one by one, and goes on as `step` says. Answers the most that entered in any of them,
 * the fewest that did once each of the rest had looked again, and how many states there are. The first `finished` ones only finished
 * their task: each writes at once that it enters, and then asks for its turn unless it `starts`. And in the middle of any of them the
 * plugin is loaded again up to `reloads` times, in any session: that one begins anew, with its file as it was, also once it had entered.
 */
function everyOrder (count: number, step: Step, finished = 0, starts = needsNoTurn, reloads = 0): { most: number; fewest: number; states: number } {
  const all = Array.from({ length: count }, (_, i) => i)
  const mine = (i: number, over: Partial<Place> = {}) => place({ pid: i + 1, session: `s${i + 1}`, since: NOW + i + (i < finished ? 10 : 0), ...over })
  const look = (i: number, files: readonly (Place | undefined)[]): View => {
    const others = files.filter((file, j): file is Place => j !== i && file !== undefined)
    return view({ windows: [five(90, 300)], line: others.filter(({ state }) => state === 'waiting'), working: workingOf([], others), isTaken: isTakenIn(others) })
  }
  const act = ({ files, at, reloads }: State, i: number): State => {
    const [nextFiles, nextAt] = [[...files], [...at]]
    const own = at[i]!
    const others = all.filter(j => j !== i)
    if (own.next === 0) { // it writes that it waits, or that it starts
      nextFiles[i] = mine(i, own.asks ? {} : { state: 'entering' })
      nextAt[i] = { ...own, next: 1, seen: [] }
    } else if (own.next <= others.length) {
      const seen = [...own.seen]
      seen[others[own.next - 1]!] = files[others[own.next - 1]!]
      nextAt[i] = { ...own, next: own.next + 1, seen }
    } else if (!own.asks) {
      const isFree = starts(look(i, own.seen))
      nextAt[i] = isFree ? { ...own, seen: [], isDone: true, hasEntered: true } : { ...own, next: 0, seen: [], asks: true }
    } else {
      const then = step(files[i]!, look(i, own.seen))
      if (then === 'try') nextFiles[i] = mine(i, { isTrying: true })
      else nextFiles[i] = mine(i, then === 'enter' ? { state: 'entering', hasWaited: true } : {})
      nextAt[i] = then === 'try' ? { ...own, next: 1, seen: [] } : { ...own, seen: [], isDone: true, hasEntered: then === 'enter' }
    }
    return { files: nextFiles, at: nextAt, reloads }
  }
  const reload = ({ files, at, reloads }: State, i: number): State =>
    ({ files, at: at.map((own, j) => j === i ? { ...own, next: 0, seen: [], isDone: false, hasEntered: false } : own), reloads: reloads - 1 })
  const entered = ({ at }: State) => at.filter(({ hasEntered }) => hasEntered).length
  const known = new Set<string>()
  const left: State[] = [{ files: all.map(() => undefined), at: all.map(i => ({ next: 0, asks: i >= finished, seen: [], isDone: false, hasEntered: false })), reloads }]
  let [most, fewest] = [0, count]
  while (left.length) {
    const state = left.pop()!
    const key = JSON.stringify(state, (_, value) => value?.session ? `${value.pid}${value.state}${value.isTrying}${value.hasWaited}` : value)
    if (known.has(key)) continue
    known.add(key)
    most = Math.max(most, entered(state))
    const open = all.filter(i => !state.at[i]!.isDone)
    for (const i of open) left.push(act(state, i))
    if (state.reloads > 0) left.push(...all.filter(i => state.files[i]).map(i => reload(state, i)))
    if (open.length) continue
    let after = state // the next looks, one session after another, the last one first
    for (const i of [...all].reverse().filter(j => !state.at[j]!.hasEntered)) {
      after = { ...after, at: after.at.map((one, j) => j === i ? { ...one, next: 0, isDone: false } : one) }
      while (!after.at[i]!.isDone) after = act(after, i)
    }
    most = Math.max(most, entered(after))
    fewest = Math.min(fewest, entered(after))
  }
  return { most, fewest, states: known.size }
}

test('two looks: in every order of the steps of two sessions, and of three, one enters where there is room for one', () => {
  for (const count of [2, 3]) {
    const { states, ...entered } = everyOrder(count, nextStep)
    expect([count, entered]).toEqual([count, { most: 1, fewest: 1 }])
    expect(states).toBeGreaterThan(count === 2 ? 50 : 1000)
  }
  // To write and then look once is not enough, nor is a second look that does not mind who else tries.
  const once: Step = (me, seen) => isTurnOf(me, seen) ? 'enter' : 'wait'
  const blind: Step = (me, seen) => !isTurnOf(me, seen) ? 'wait' : me.isTrying ? 'enter' : 'try'
  expect([everyOrder(2, once).most, everyOrder(3, once).most, everyOrder(2, blind).most]).toEqual([2, 3, 2])
})

test('two looks: in every order, one that only finished its task and the ones that wait do not enter together on the room of one', () => {
  for (const count of [2, 3]) expect([count, everyOrder(count, nextStep, 1)]).toEqual([count, { most: 1, fewest: 1, states: expect.any(Number) }])
  // Two that finished start as ever, with nobody in the line.
  expect(everyOrder(2, nextStep, 2)).toMatchObject({ most: 2, fewest: 2 })
  // That nobody waits is not enough: the one that waited may have entered while the work of the other was over and its place not there.
  const onlyLine = (seen: View) => !seen.line.some(one => isReady(one, seen))
  expect(everyOrder(2, nextStep, 1, onlyLine).most).toBe(2)
})

test('two looks: in every order, also with the plugin loaded again in the middle of any step, one enters', { timeoutMs: 30_000 }, () => {
  for (const [count, finished, reloads] of [[2, 0, 2], [2, 1, 2], [3, 0, 1]] as const) {
    const { states, ...entered } = everyOrder(count, nextStep, finished, needsNoTurn, reloads)
    expect([count, finished, entered]).toEqual([count, finished, { most: 1, fewest: 1 }])
    expect(states).toBeGreaterThan(everyOrder(count, nextStep, finished).states * 2)
  }
})

/** Numbers that look random, and are the same for the same seed. */
function randomOf (seed: number) {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
  }
}

test('property: in any line, with any usage and any order of steps, no more enter than there is room for, in their order, and never nobody', () => {
  const counted = { entered: 0, several: 0, none: 0 }
  for (let seed = 1; seed <= 3000; seed++) {
    const random = randomOf(seed)
    const upTo = (most: number) => Math.floor(random() * (most + 1))
    const count = 1 + upTo(6)
    const busy = Array.from({ length: random() < 0.4 ? 0 : upTo(5) }, (_, i) => ({ pid: 100 + i }))
    const base = view({
      windows: random() < 0.1 ? undefined : [five(upTo(100), 1 + upTo(299)), week(random() < 0.7 ? upTo(90) : 90 + upTo(10))],
      pace: random() * 1.5, points: 1 + upTo(5), other: random() < 0.3 ? [five(upTo(100), 1 + upTo(299)), week(upTo(100))] : undefined
    })
    const files: (Place | undefined)[] = Array(count).fill(undefined)
    const mine = (i: number): Place => ({
      ...place({ pid: i + 1, session: `s${i}`, since: NOW + sinces[i]! }),
      ...holds[i] ? { for: 'usage' as const, account: 'a-1', kind: 'five_hour', resetsAt: NOW + 400 * MIN } : {}
    })
    const sinces = files.map(() => upTo(5))
    const holds = files.map(() => random() < 0.25)
    const view2 = (i: number) => {
      const others = files.filter((file, j): file is Place => j !== i && file !== undefined)
      return { ...base, line: others.filter(({ state }) => state === 'waiting'), working: workingOf(busy, others) }
    }
    const stages = files.map(() => 'write' as 'write' | 'look' | 'act' | 'done')
    const seen: View[] = []
    /** One step of a session, which may be long after its last one. */
    const act = (i: number) => {
      if (stages[i] === 'write') {
        files[i] = mine(i)
        stages[i] = holds[i] ? 'done' : 'look'
      } else if (stages[i] === 'look') {
        seen[i] = view2(i)
        stages[i] = 'act'
      } else {
        const then = nextStep(files[i]!, seen[i]!)
        if (then === 'enter') {
          // Nobody that was ready then began to wait before it.
          expect([seed, seen[i]!.line.filter(one => one.for === 'turn' && one.since < sinces[i]!)]).toEqual([seed, []])
        }
        files[i] = { ...mine(i), ...then === 'try' ? { isTrying: true } : then === 'enter' ? { state: 'entering' } : {} }
        stages[i] = then === 'try' ? 'look' : 'done'
      }
    }
    for (let round = 0; round < 3; round++) {
      for (let open = [...files.keys()]; open.length; open = open.filter(i => stages[i] !== 'done')) {
        const i = open[upTo(open.length - 1)]!
        if (stages[i] !== 'done') act(i)
      }
      for (const i of files.keys()) if (files[i]!.state === 'waiting' && !holds[i]) stages[i] = 'write'
    }
    const entered = files.filter(file => file!.state === 'entering').length
    if (entered) expect([seed, hasRoom({ ...base, working: busy.length + entered - 1 })]).toEqual([seed, true])
    const isNeeded = holds.includes(false) && !busy.length && hasRoom({ ...base, working: 0 })
    if (isNeeded) expect([seed, entered > 0]).toEqual([seed, true])
    counted[entered > 1 ? 'several' : entered ? 'entered' : 'none']++
  }
  for (const times of Object.values(counted)) expect(times).toBeGreaterThan(200) // it tried all kinds
})

test('two looks: one that tries hears of a rival, whoever came first', () => {
  const me = place({ isTrying: true })
  const rival = place({ pid: 2, session: 's2', since: NOW + 5, isTrying: true })
  expect([nextStep(me, view()), nextStep(me, view({ line: [rival] })), hasRival(view({ line: [rival] }))]).toEqual(['enter', 'wait', true])
  expect(nextStep(place(), view({ line: [{ ...rival, isTrying: undefined }] }))).toBe('try')
  expect(isReady(rival, view())).toBe(true)
})

// ---------------------------------------------------------------- what is said

test('said: the line of a wait for the turn says what it waits for, how to stay or go on, and names no reset', () => {
  const line = turnNote('/h/1.md')
  expect(line).toMatch(/^Handoff ready\. [^:]+: the next session starts by itself when its turn comes\. /)
  expect(line).toContain('Type anything to stay here, or /handoff resume --forced to go on now. ')
  expect(line.endsWith('/h/1.md')).toBe(true)
  expect(line).not.toMatch(/reset|\d{4}-/)
})

const ended = (result: string, file = '/tmp/x/tasks/b1.output') =>
  `<task-notification>\n<task-id>b1</task-id>\n${file ? `<output-file>${file}</output-file>\n` : ''}<status>completed</status>\n<summary>Background command "the\n build" completed</summary>\n<result>${result}</result>\n</task-notification>`

const keptOf = (notices: readonly string[]) => notices.reduce(withEnded, NO_ENDED)

test('said: what ended meanwhile is told whole, one after another, and a very long one is cut and says where the rest is', () => {
  const two = endedNote(keptOf([ended('one'), ended('two')]))
  expect(two).toContain(`${ended('one')}\n\n${ended('two')}`)
  const long = keptOf([ended('x'.repeat(9000)), ended('two')])
  expect(endedNote(long)).toMatch(/x\n\[cut here, \d+ characters more; the whole output is in \/tmp\/x\/tasks\/b1\.output\]/)
  expect(endedNote(long)).toContain(ended('two'))
  expect(endedNote(long).length).toBeLessThan(5000)
  expect(endedNote(keptOf([ended('x'.repeat(9000), '')]))).toMatch(/\[cut here, \d+ characters more\]$/)
  expect(joinEnded(long, NO_ENDED)).toEqual(long) // not cut again
})

test('said: of many, the last 20, how many more there were and the files with their output, each once', () => {
  const many = Array.from({ length: 300 }, (_, i) => ended(`event ${i}.`, i < 290 ? `/tmp/x/${i % 3}.output` : ''))
  const kept = keptOf(many)
  expect([kept.last.length, kept.more, kept.files]).toEqual([20, 280, ['/tmp/x/0.output', '/tmp/x/1.output', '/tmp/x/2.output']])
  const note = endedNote(kept)
  expect(note).toContain('There were 280 more before these; their output is in /tmp/x/0.output, /tmp/x/1.output, /tmp/x/2.output.')
  expect([note.includes('event 279.'), note.includes('event 280.'), note.includes('event 299.')]).toEqual([false, true, true])
  expect(endedNote(keptOf(many.slice(0, 20)))).not.toContain('more before these')
  expect(joinEnded(keptOf(many.slice(0, 150)), keptOf(many.slice(150)))).toEqual(kept)
  expect(endedNote(keptOf(Array(21).fill(ended('x', ''))))).toContain('There were 1 more before these.\n')
})

test('said: what the engine kept counts only with its shape', () => {
  const kept = keptOf([ended('one')])
  expect(endedIn(JSON.parse(JSON.stringify(kept)))).toEqual(kept)
  for (const odd of [undefined, null, 7, 'x', [], {}, { last: ['x'] }, { last: [7], more: 0, files: [] }, { last: [], more: '1', files: [] }]) expect(endedIn(odd)).toEqual(NO_ENDED)
})

test('said: the line for the person is one line, with the summary of the notice when it has one', () => {
  expect(endedLine(ended('x'))).toBe('A background task ended while the handoff waits, and the next session will be told: Background command "the build" completed')
  expect(endedLine('<task-notification></task-notification>')).toBe('A background task ended while the handoff waits, and the next session will be told.')
  expect(endedLine(`<summary>${'y'.repeat(500)}</summary>`).length).toBeLessThan(210)
  expect(endedLine('<summary>a\u001b[31mb</summary>')).not.toContain('\u001b')
})
