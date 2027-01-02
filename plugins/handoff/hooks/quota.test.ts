import { expect, test } from 'claude-code/testing'
import {
  type Account, highest, holdNote, judge, kept, type Mark, markOf, paceOf, type Quota, quotaNote, quotaPersonNote, record, released, resumeRule,
  type Sample, sharesResets, toldOf, type Window, windowsOf
} from './quota'

const MIN = 60_000
const NOW = Date.parse('2026-12-05T12:00:00.000Z')
const RESET = NOW + 125 * MIN
const five = (percent: number, resetsAt: number | undefined = RESET): Window => ({ kind: 'five_hour', percent, resetsAt })
const week = (percent: number, resetsAt: number | undefined = NOW + 76 * 60 * MIN): Window => ({ kind: 'seven_day', percent, resetsAt })
const at = (window: Window, pace: number, sessions: number, points = 3) => judge([window], pace, sessions, points, NOW)[0] as Quota
/** The account after these looks: minutes and percentages. */
const after = (looks: [number, number, number?][]) => looks.reduce<Account | undefined>(
  (account, [minute, percent, resetsAt]) => record(account, [five(percent, resetsAt)], NOW + minute * MIN), undefined) as Account
const pace = (looks: [number, number, number?][], sessions = 1) => paceOf(after(looks).samples, sessions)
const close = (value: number, expected: number) => expect(Math.abs(value - expected)).toBeLessThan(1e-9)

test('the levels of real readings', () => {
  expect(at(five(83), 0.85, 7).level).toBe(2)
  expect(at(five(80), 0.78, 5).level).toBe(1)
  expect(at(five(62), 1.74, 7).level).toBe(1)
  expect(at(five(90), 0.33, 2).level).toBe(1)
  expect(at(five(27), 2.2, 5).level).toBe(0)
  close(at(five(0), 0.4, 1).closeAt, 95)
  close(at(five(0), 1.5, 5).closeAt, 82)
  expect(at(week(98), 1.5, 5).level).toBe(2)
  expect(at(week(96), 1.5, 5).level).toBe(1)
  expect(at(week(94.9), 1.5, 5).level).toBe(0)
})

test('the closing point: the sessions, or the pace where a box sees only itself, within its bounds', () => {
  close(at(five(0), 2, 1).closeAt, 100 - (12 + 4))
  close(at(five(0), 9, 1).closeAt, 100 - (15 + 5))
  close(at(five(0), 0, 0).closeAt, 95)
  close(at(five(0), 0, 40).closeAt, 70) // as 10 sessions
  close(at(five(0), 0, 5, 6).closeAt, 70)
  close(at(five(0), 9, 10, 50).closeAt, 5)
  // The warning comes 5 to 20 points before.
  expect([at(five(89.9), 0, 1).level, at(five(90), 0, 1).level]).toEqual([0, 1])
  expect([at(five(59.9), 9, 1).level, at(five(60), 9, 1).level, at(five(80), 9, 1).level]).toEqual([0, 1, 2])
})

test('the pace goes from the last look at least 10 minutes old to the last one', () => {
  close(pace([[0, 10], [4, 20], [5, 22], [15, 32]]), 1)
  close(pace([[0, 10], [2, 11], [8, 18]]), 1) // none is that old: the first
  close(pace([[0, 10], [5, 60], [26, 64], [30, 66]]), 0.5) // more than 20 minutes older than the last: out
  close(pace([[0, 10], [10, 10], [15, 10]]), 0)
})

test('with little time to measure, the pace is guessed from the sessions, or the growth over 3 minutes', () => {
  close(pace([[0, 40]], 5), 1.5)
  close(pace([[0, 40]], 30), 3)
  close(pace([[0, 40], [2.9, 49]], 5), 3)
  close(pace([[0, 40], [2.9, 40.3]], 5), 1.5)
  close(pace([[0, 40], [3, 40.3]], 5), 0.1)
})

test('a lower percentage or another reset starts the samples afresh, a reset that moves by seconds does not', () => {
  const samples = (looks: [number, number, number?][]) => after(looks).samples.map((s: Sample) => s.percent)
  expect(samples([[0, 40], [4, 44], [5, 3]])).toEqual([3])
  expect(samples([[0, 40], [4, 44], [5, 45, RESET + 61_000]])).toEqual([45])
  expect(samples([[0, 40], [4, 44], [5, 45, RESET + 59_000]])).toEqual([40, 44, 45])
})

test('no more samples are kept than the pace needs', () => {
  const looks = Array.from({ length: 200 }, (_, minute): [number, number] => [minute / 2, minute / 4])
  expect(after(looks).samples.length).toBe(21)
  expect(record(after(looks), [week(50)], NOW).samples).toEqual([])
})

test('a reading whose time is not known changes the figures, not the pace', () => {
  const before = after([[0, 40], [10, 50]])
  expect(record(before, [five(70)])).toEqual({ windows: [five(70)], samples: before.samples })
  expect(record(before, [five(3)])).toEqual({ windows: [five(3)], samples: [] })
})

test('the highest level counts, then the later reset; a window past its reset does not, nor other kinds', () => {
  const top = (...windows: Window[]) => highest(judge(windows, 1.5, 5, 3, NOW))
  expect(top(five(83), week(96))?.window.kind).toBe('five_hour')
  expect(top(five(83), week(98))?.window.kind).toBe('seven_day')
  expect(top(week(98), five(83, NOW + 100 * 60 * MIN))?.window.kind).toBe('five_hour')
  expect(top(five(99, NOW), week(96))?.level).toBe(1)
  expect(top(five(99, NOW))).toBe(undefined)
  expect(windowsOf([
    { kind: 'spend_limit', percentUsed: 120 }, { kind: 'five_hour', percentUsed: 7, resetsAt: new Date(RESET).toISOString() },
    { kind: 'opus_week', percentUsed: 99 }, { kind: 'seven_day', percentUsed: 5, resetsAt: 'soon' }
  ])).toEqual([five(7), { kind: 'seven_day', percent: 5 }])
})

test('the minutes left are told at level 1 only, and only when they mean something', () => {
  expect(at(five(72), 1, 5).minutesLeft).toBe(undefined) // 11 points at 1 a minute, before the warning
  expect(at(five(74), 1, 5).minutesLeft).toBe(9)
  expect(at(five(83), 1, 5).minutesLeft).toBe(undefined)
  expect(at(five(90), 0.09, 1).minutesLeft).toBe(undefined)
  expect(at(five(90), 0.1, 1).minutesLeft).toBe(50)
  expect(at(week(96), 1.5, 5).minutesLeft).toBe(6)
  expect(at(week(97), 0.17, 5).minutesLeft).toBe(58)
  expect(at(week(97), 0.16, 5).minutesLeft).toBe(undefined) // more than an hour
})

test('level 2 stays for the session and the window, with the closing point of then', () => {
  const marks: Mark[] = []
  const see = (percent: number, sessions: number, session = 'a', resetsAt = RESET) => {
    const quota = at(five(percent, resetsAt), 0, sessions)
    const { level, closeAt } = kept(quota, markOf(marks, session, 'x', quota.window))
    return [level, closeAt]
  }
  expect(see(86, 5)).toEqual([2, 85])
  expect(see(86, 1)).toEqual([2, 85])
  expect(see(96, 1)).toEqual([2, 85])
  expect(see(86, 1, 'b')).toEqual([0, 95])
  expect(see(86, 1, 'a', RESET + 300 * MIN)).toEqual([0, 95])
  expect(markOf(marks, 'a', 'y', five(86)).closeAt).toBe(undefined)
  // Without a reset time, only a new window has less used.
  const bare = (percent: number) => markOf(marks, 'c', 'x', { kind: 'five_hour', percent })
  expect(bare(40)).toBe(bare(50))
  expect(bare(3)).not.toBe(bare(50))
})

test('two readings can be of one account when no window that both have resets at another time', () => {
  expect(sharesResets([five(10), week(20)], [five(3), week(20)])).toBe(true)
  expect(sharesResets([five(10), week(20)], [five(3)])).toBe(true)
  expect(sharesResets([five(10), week(20)], [five(10), week(20, RESET)])).toBe(false)
  expect(sharesResets([five(10)], [five(10, RESET + 61_000)])).toBe(false)
  expect(sharesResets([five(10)], [week(10, RESET)])).toBe(false)
  expect(sharesResets([{ kind: 'five_hour', percent: 1 }], [{ kind: 'five_hour', percent: 1 }])).toBe(false)
})

const spent: Quota = { window: five(86.9), level: 2, closeAt: 85, pace: 1.4, sessions: 5, at: NOW }
const near: Quota = { window: five(72), level: 1, closeAt: 85, pace: 1.4, sessions: 5, minutesLeft: 9, at: NOW }

/** What a session that was only asked to resume is told at level 2. */
const LEAVE_IT = 'When all this session was asked is to resume a handoff and it has not claimed it yet, do not claim it nor write another: ' +
  'it stays open as it is. Tell the user so, with the ways out: wait for the reset, change to another account, or run ' +
  '`/handoff resume --forced` to go on anyway. '

test('the notes for the model', () => {
  expect(quotaNote(near, false, false)).toBe('[quota-guard] The 5-hour limit is 72% used and grows ~1.4 points a minute, with 5 sessions open here. ' +
    'At 85% (in ~9 min) this session has to close. Go on, but start nothing that does not fit in that time (a box, a long review, a release).')
  expect(quotaNote({ ...near, window: week(72), pace: 0.04, sessions: 1, closeAt: 84.2, minutesLeft: undefined }, false, false)).toBe(
    '[quota-guard] The weekly limit is 72% used, with 1 session open here. At 85% this session has to close. ' +
    'Go on, but start nothing that does not fit in what is left (a box, a long review, a release).')
  expect(quotaNote(spent, false, false)).toBe('[quota-guard] The 5-hour limit is 86% used, past the 85% where this session has to close while there is ' +
    'enough left for all (5 sessions open here); it resets in 2 h 5 min (2026-12-05T14:05:00.000Z). Start nothing new. Take the step in ' +
    'progress to a clean point, commit it if you are allowed to, and run the handoff skill without asking. Do not wait for a CI run: stop the ' +
    'command that watches it, and name the run in the handoff, as the first thing to check. A box you are running goes on by itself: do not ' +
    `wait for it nor stop it, and name its run there too (\`agent-box wait <run id>\`). ${LEAVE_IT}An explicit user instruction to go on in this session overrides this note.`)
  const boxed = quotaNote(spent, true, false)
  expect(boxed).toContain('commit what is done on the branch, and end with a report of what is left.')
  expect(boxed).not.toContain('handoff')
  expect(quotaNote({ ...spent, window: { kind: 'five_hour', percent: 86 } }, false, false)).toContain('(5 sessions open here). Start nothing new.')
})

test('only a session of the person, outside a box and at level 2, is told to leave the handoff it did not claim', () => {
  expect(quotaNote(spent, false, true)).toBe(quotaNote(spent, false, false).replace(LEAVE_IT, ''))
  for (const isAlone of [false, true]) {
    expect(quotaNote(spent, true, isAlone)).not.toContain('claim')
    for (const isBoxed of [false, true]) expect(quotaNote(near, isBoxed, isAlone)).not.toContain('claim')
  }
})

test('the line for the person', () => {
  expect(quotaPersonNote(spent, false)).toBe('The 5-hour limit is 86% used: this session starts nothing new, and closes with a handoff if ' +
    'it has work to pass on. It resets in 2 h 5 min. To go on here anyway, say so in your next prompt.')
  expect(quotaPersonNote({ ...spent, window: { kind: 'seven_day', percent: 98 } }, true)).toBe(
    'The weekly limit is 98% used: this session closes with a report. To go on here anyway, say so in your next prompt.')
})

test('the line of a hold names the reset it waits for, or says that it is too far', () => {
  expect(holdNote(spent, '/h/1.md')).toBe('Handoff ready. The 5-hour limit is 86% used: the next session starts by itself when it resets, ' +
    'in 2 h 5 min (2026-12-05T14:05:00.000Z), or when you change account. Type anything to stay here, or /handoff resume --forced to go on now. /h/1.md')
  const far = holdNote({ ...spent, window: week(98) }, '/h/1.md')
  expect(far).toContain('only if you change account in the next 12 h: the reset is further away.')
  expect(far).not.toContain('2026')
  // The hold looks once a minute, and a minute after the reset: one it could miss by its own end is too far.
  expect(holdNote({ ...spent, window: five(86, NOW + 718 * MIN) }, '/h/1.md')).toContain('only if you change account')
  expect(holdNote({ ...spent, window: five(86, NOW + 717 * MIN) }, '/h/1.md')).toContain('when it resets')
})

test('what a resume says at each level', () => {
  expect(resumeRule(undefined, false)).toBe('')
  expect(resumeRule({ ...near, level: 0 }, false)).toBe('')
  expect(resumeRule(near, false)).toContain('the 5-hour limit is 72% used. At 85% (in ~9 min) this session has to close, so take from the next step only what fits')
  expect(resumeRule(spent, false)).toBe('**Do not resume now.** The 5-hour limit is 86% used, past the 85% where this session has to close while ' +
    'there is enough left for all (5 sessions open here); it resets in 2 h 5 min (2026-12-05T14:05:00.000Z). Do not claim the handoff nor ' +
    'start its work. When this session has claimed no handoff and did no work of its own, do not write one either, whatever a [quota-guard] ' +
    'note says: the one to resume stays open as it is, and a new one would take its place. To write one (Mode 2) of work done here, or after ' +
    'a claim, is still right. Tell the user these figures and the ways out, and stop: wait for the reset, change to another account, or run ' +
    '`/handoff resume --forced` to go on anyway, at their own risk.\n\n')
  // The plugin looked right before it started that one, and nobody is there to read a refusal.
  expect(resumeRule(spent, true)).toContain('take from the next step only what fits')
})

test('the window that a session was told about counts until its reset, or a newer one, for that session and account alone', () => {
  const mark = (window: Window, over: Partial<Mark> = {}): Mark => ({ session: 's1', account: 'a', window, model: 0, person: false, isTold: true, ...over })
  const [first, later] = [five(87, NOW + 60 * MIN), { ...week(98), resetsAt: NOW + 600 * MIN }]
  const told = (...marks: Mark[]) => toldOf(marks, 's1', 'a', NOW)
  expect(told(mark(first))).toEqual({ window: first, at: NOW })
  expect(told(mark(first), mark(later))?.window).toBe(later)
  expect(told(mark(later), mark(first))?.window).toBe(later)
  expect(told(mark(first), mark(later, { isTold: undefined }))?.window).toBe(first)
  expect(told(mark(first), mark(later, { session: 's2' }), mark(later, { account: 'b' }))?.window).toBe(first)
  const unknown = { kind: 'five_hour', percent: 87 }
  expect(told(mark(unknown))?.window).toBe(unknown)
  expect(told(mark(five(87, NOW)))).toBeUndefined()
  for (const before of [first, unknown]) expect(told(mark(before), mark(five(2, NOW + 300 * MIN), { isTold: undefined }))).toBeUndefined()
  expect(told()).toBeUndefined()
  // Why its level says nothing: the same percentage, as the other sessions stop.
  expect(([[1.5, 6], [1.5, 3], [0.3, 1]] as const).map(([pace, sessions]) => judge([first], pace, sessions, 3, NOW)[0]?.level)).toEqual([2, 1, 0])
})

test('once there is usage again the window most used no longer counts, and the others do', () => {
  const left = (...windows: Window[]) => released({ windows, samples: [{ at: NOW, percent: 1 }] })
  expect(left(five(100), week(98))).toEqual({ windows: [week(98)], samples: [{ at: NOW, percent: 1 }] })
  expect(left(week(100), five(40)).windows).toEqual([five(40)])
  // Of two alike, the one that resets later.
  expect(left(five(100), week(100)).windows).toEqual([five(100)])
  expect(left(week(100), five(100)).windows).toEqual([five(100)])
  expect(left(five(97)).windows).toEqual([])
  expect(left().windows).toEqual([])
})
