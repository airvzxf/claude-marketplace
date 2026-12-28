import { expect, test } from 'claude-code/testing'
import type { Quota } from './quota'
import { continueAlone, decide, type Facts, offGoal } from './rotate'

const text = (alone = 'yes', step = 'Task 3: add slugify.') =>
  `# Ship it\n\n- Date: today\n- Continue alone: ${alone}\n\n## Open questions\nNone\n\n## Next step\n${step}\n\n## Pitfalls\n- none\n`
const facts = (over: Partial<Facts> = {}, handoff = text()): Facts => ({
  handoff: { path: '/h/1-aaaaaaaa.md', mtimeMs: 200, text: handoff },
  turn: { startedAt: 100, reason: 'answer' },
  background: 0,
  draft: '',
  rotations: 0,
  maxRotations: 10,
  ...over
})
const reason = (f: Facts) => {
  const d = decide(f)
  return d.action === 'stop' ? d.reason : d.action
}

test('a handoff written in the turn that just ended, with work left, rotates', () => {
  expect(decide(facts())).toEqual({ action: 'rotate', path: '/h/1-aaaaaaaa.md', step: 'Task 3: add slugify.' })
})

test('no handoff, an older one or an interrupted turn does nothing', () => {
  expect(decide(facts({ handoff: undefined }))).toEqual({ action: 'none' })
  expect(decide(facts({ turn: { startedAt: 201, reason: 'answer' } }))).toEqual({ action: 'none' })
  expect(decide(facts({ turn: { startedAt: 100, reason: 'aborted' } }))).toEqual({ action: 'none' })
  expect(decide(facts({ turn: undefined }))).toEqual({ action: 'none' })
})

test('the handoff decides: only a clear yes continues', () => {
  expect(reason(facts({}, text('no (Q1 blocks the next step)')))).toBe('Q1 blocks the next step')
  expect(reason(facts({}, text('no')))).toBe('the handoff needs you')
  expect(reason(facts({}, text('yes | no (<why>)')))).toContain('yes | no')
  expect(reason(facts({}, text().replace(/- Continue.*\n/, '')))).toContain('does not say')
  expect(continueAlone(text('**yes**'))?.yes).toBe(true)
  expect(continueAlone(`${text().replace(/- Continue.*\n/, '')}\n- Continue alone: yes\n`)).toBeUndefined()
})

test('a next step that serves nothing in the request stops, even when it may go on alone', () => {
  const serves = (line: string) => text().replace('- Continue', `- Next step serves: ${line}\n- Continue`)
  expect(reason(facts({}, serves('nothing, a branch to publish in another project'))))
    .toBe('the next step is not part of what you asked for: a branch to publish in another project')
  expect(reason(facts({}, serves('`nothing`')))).toBe('the next step is not part of what you asked for')
  expect(offGoal(serves('**nada** (un arreglo en otro proyecto)'))).toBe('un arreglo en otro proyecto')
  expect(offGoal(serves('"add slugify" | nothing (left by a test)'))).toBe('left by a test')
  expect(offGoal(serves('"nothing – a bug in another project"'))).toBe('a bug in another project')
  expect(decide(facts({}, serves('"add slugify"'))).action).toBe('rotate')
  expect(decide(facts({}, serves('"accept red | none | blue"'))).action).toBe('rotate')
  expect(decide(facts({}, serves('"print nothing, not even a warning"'))).action).toBe('rotate')
  // A brief from before this line existed goes on, and so does one that only names it further down.
  expect(offGoal(text())).toBeUndefined()
  expect(offGoal(`${text()}\n- Next step serves: nothing, x\n`)).toBeUndefined()
})

test('a next step that is missing or waits on a question stops, whatever the header says', () => {
  expect(reason(facts({}, text('yes', '')))).toBe('the handoff has no next step')
  for (const step of ['After Q1: publish.', '**After Q1**', 'Después de responder Q2, publicar.', 'Wait for Q1.', '`blocked: Q1`', 'Bloqueada por Q3']) {
    expect(reason(facts({}, text('yes', step)))).toBe('the next step depends on an open question')
  }
  expect(decide(facts({}, text('yes', 'Task 2: median(xs), then commit. Q1 (license) blocks nothing.'))).action).toBe('rotate')
  expect(decide(facts({}, text('yes (task 2 was asked for)', 'When the parser fails, print the line. Q1 can wait.'))).action).toBe('rotate')
})

test('an error, live background work, late edits and a draft stop', () => {
  expect(reason(facts({ turn: { startedAt: 100, reason: 'error' } }))).toBe('the turn ended with: error')
  expect(reason(facts({ background: 2 }))).toBe('2 background task(s) still running')
  expect(reason(facts({ lastEditAt: 201 }))).toBe('files changed after the handoff was written')
  expect(decide(facts({ lastEditAt: 199 })).action).toBe('rotate')
  expect(reason(facts({ draft: 'wait' }))).toBe('there is text in the prompt box')
})

test('loops stop: too many sessions alone, or the same next step twice', () => {
  expect(reason(facts({ rotations: 10 }))).toBe('10 session(s) in a row without you')
  expect(reason(facts({ previousStep: 'Task 3: add slugify.' }))).toContain('same as in the previous handoff')
})

test('every stop asks the person to check in once the sessions without them reach the limit, and below it only the same next step', () => {
  const spent: Quota = { window: { kind: 'five_hour', percent: 86.4 }, level: 2, closeAt: 85, pace: 1, sessions: 5, at: 300 }
  const areCheckIns = (over: Partial<Facts>) => ([
    [{ turn: { startedAt: 100, reason: 'error' } }], [{}, text('no (Q1)')], [{}, text().replace(/- Continue.*\n/, '')],
    [{}, text().replace('- Continue', '- Next step serves: nothing\n- Continue')], [{}, text('yes', '')], [{}, text('yes', 'After Q1: publish.')],
    [{ lastEditAt: 201 }], [{ background: 2 }], [{ draft: 'wait' }], [{ quota: spent }]
  ] as [Partial<Facts>, string?][]).map(([more, handoff]) => {
    const d = decide(facts({ ...more, ...over }, handoff))
    return d.action === 'stop' ? d.isCheckIn : d.action
  })
  expect(areCheckIns({ rotations: 9 })).toEqual(Array(10).fill(false))
  expect(areCheckIns({ rotations: 10 })).toEqual(Array(10).fill(true))
  expect(areCheckIns({ maxRotations: 0 })).toEqual(Array(10).fill(true))
  expect(decide(facts({ previousStep: 'Task 3: add slugify.' }))).toMatchObject({ action: 'stop', isCheckIn: true })
  // With no usage left either, it is the stop for the limit, and not a wait.
  const quota = { ...spent, window: { ...spent.window, resetsAt: 900 } }
  expect(decide(facts({ rotations: 10, quota }))).toEqual({ action: 'stop', path: '/h/1-aaaaaaaa.md', reason: '10 session(s) in a row without you', isCheckIn: true })
})

test('with no usage left it holds, after every other reason to stop', () => {
  const quota: Quota = { window: { kind: 'five_hour', percent: 86.4, resetsAt: 900 }, level: 2, closeAt: 85, pace: 1, sessions: 5, at: 300 }
  expect(decide(facts({ quota }))).toEqual({ action: 'hold', path: '/h/1-aaaaaaaa.md', quota })
  expect(decide(facts({ quota: { ...quota, level: 1 } })).action).toBe('rotate')
  expect(decide(facts({ quota, previousStep: 'Task 3: add slugify.' })).action).toBe('hold') // it closed before it could do it
  expect(reason(facts({ quota, draft: 'wait' }))).toBe('there is text in the prompt box')
  expect(reason(facts({ quota }, text('no (Q1)')))).toBe('Q1')
  expect(reason(facts({ quota: { ...quota, window: { kind: 'five_hour', percent: 86.4 } } }))).toBe('the 5-hour limit is 86% used')
})
