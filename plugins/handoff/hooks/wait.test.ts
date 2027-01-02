import { expect, test } from 'claude-code/testing'
import { loadedFrom, pauseOf, planOf, SWAP_MS, WAIT_VERSION, waitIn } from './wait'
import type { Wait } from '../types'

const NOW = Date.parse('2026-12-05T12:00:00.000Z')
const WINDOW = { kind: 'five_hour', percent: 97, resetsAt: NOW + 3_600_000 }
const wait = (over: Partial<Wait> = {}): Wait => ({
  version: WAIT_VERSION, by: NOW, session: 's1', for: 'usage', path: '/h/1.md', limit: { window: WINDOW, at: NOW }, until: NOW + 12 * 3_600_000, account: 'a-1',
  turn: { startedAt: NOW - 1000, reason: 'answer', before: { startedAt: NOW - 2000, reason: 'answer' } }, background: 0, areBoxes: true, boxes: ['b1'],
  rotations: 2, previousStep: 'Task 1.', marks: [{ session: 's1', account: 'a-1', window: WINDOW, model: 2, person: true, isTold: true, closeAt: 95 }],
  usage: { account: 'a-1', windows: [WINDOW], last: '[]' }, line: { since: NOW, isForUsage: true, over: [] }, ...over
})

test('wait: what was kept counts only with its shape, and nothing else makes it fail', () => {
  const whole = [wait(), wait({ for: 'turn', limit: undefined, until: undefined }), wait({ for: 'pause', since: NOW }), wait({ for: 'command', turn: undefined }),
    wait({ marks: [], usage: undefined, line: undefined, previousStep: undefined, boxes: [] })]
  for (const one of whole) expect(waitIn(JSON.parse(JSON.stringify(one)))).toEqual(JSON.parse(JSON.stringify(one)))
  const odd: unknown[] = [undefined, null, 7, 'x', [], {}, { version: WAIT_VERSION }, wait({ for: 'pause' }), wait({ limit: undefined }), wait({ until: undefined }),
    ...[
      { version: 2 }, { version: undefined }, { by: 'x' }, { session: 7 }, { for: 'sleep' }, { path: undefined }, { account: undefined }, { until: '12' }, { limit: { at: NOW } },
      { limit: { window: { kind: 'five_hour' }, at: NOW } }, { turn: null }, { turn: { startedAt: 'x' } }, { turn: { startedAt: NOW, before: 7 } },
      { turn: { startedAt: NOW, reason: 7 } }, { background: undefined }, { boxes: 'b1' }, { boxes: [7] }, { rotations: '2' }, { previousStep: 7 }, { step: 7 },
      { marks: undefined }, { marks: [{}] }, { marks: [{ ...wait().marks[0], window: null }] }, { usage: { account: 'a-1' } }, { line: {} }, { line: { over: [{}] } },
      { lastEditAt: 'x' }
    ].map(over => ({ ...wait(), ...over }))]
  for (const one of odd) expect([JSON.stringify(one), waitIn(one)]).toEqual([JSON.stringify(one), undefined])
})

const ON = { isEnabled: true, hasGuard: true, hasTurns: true }
const why = (text: string) => ({ reason: expect.stringContaining(text) })

test('wait: a new copy waits for the same thing while the options have it, and else the handoff is decided on again', () => {
  const plans = (now: Partial<typeof ON>) => (['usage', 'turn', 'pause', 'command'] as const).map(what => planOf(wait({ for: what }), { ...ON, ...now }))
  expect(plans({})).toEqual(['hold', 'hold', 'decide', 'begin'])
  expect(plans({ hasTurns: false })).toEqual(['hold', 'decide', 'decide', 'begin'])
  expect(plans({ hasGuard: false, hasTurns: false })).toEqual(['decide', 'decide', 'decide', 'begin'])
})

test('wait: it ends, and the person is told why and what to do, with the option off, in the middle of a turn, or when it cannot be read', () => {
  for (const plan of [planOf(wait(), { ...ON, isEnabled: false }), planOf(undefined, { ...ON, isEnabled: false })]) expect(plan).toEqual(why('autoContinue was turned off'))
  expect(planOf(undefined, ON)).toEqual(why('could not read what this session was waiting for'))
  expect([planOf(wait(), { ...ON, turnAt: NOW }), planOf(wait(), { ...ON, turnAt: NOW - 1000 })]).toEqual([why('in the middle of a turn'), 'hold']) // its own one
  expect(planOf(wait({ turn: { startedAt: NOW, isNotice: true } }), ON)).toEqual(why('in the middle of a turn'))
  // What `handoff-watch` takes for the beginning of the path is not in it.
  const plan = planOf(undefined, ON)
  expect([typeof plan === 'string' || plan.reason.includes('. /'), plan]).toEqual([false, why('to go on, run /clear and type "continue"')])
})

test('wait: what is left of the pause counts from its beginning, and after a reload it is never less than what shows what was on its way', () => {
  expect([undefined, NOW, NOW - 4_000, NOW - 9_000, NOW - 60_000].map(since => pauseOf(since, 10_000, NOW))).toEqual([10_000, 10_000, 6_000, SWAP_MS, SWAP_MS])
  expect([pauseOf(undefined, 0, NOW), pauseOf(NOW, 0, NOW)]).toEqual([0, SWAP_MS])
})

test('wait: once the next session is the one in the terminal, only its command is missing, and it counts as one more', () => {
  const loaded = JSON.parse(JSON.stringify(loadedFrom(wait({ for: 'pause', since: NOW, step: 'Task 2.', lastEditAt: NOW }), 's2')))
  expect(waitIn(loaded)).toMatchObject({ session: 's2', for: 'command', path: '/h/1.md', rotations: 3, previousStep: 'Task 2.', boxes: ['b1'], marks: [] })
  expect([loaded.turn, loaded.step, loaded.lastEditAt, planOf(loaded, ON)]).toEqual([undefined, undefined, undefined, 'begin'])
})
