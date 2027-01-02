import { expect, test } from 'claude-code/testing'
import type { Quota } from './quota'
import { continueAlone, decide, type Facts, isAfterLimit, isBoxRun, isClosed, isNoticeOf, looksFirst, offGoal, skipsLook, type Turn } from './rotate'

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

const looks = (line: string, alone = 'yes') => text(alone).replace('- Continue', `- User looks first:${line && ` ${line}`}\n- Continue`)

test('nothing to look at, however the header says it', () => {
  for (const word of ['nothing', 'none', 'no', 'nada', 'Nothing', 'NADA']) {
    for (const line of [word, `at ${word}`, `en ${word}`, `a ${word}`, `"${word}"`, `at "${word}"`, `at “${word}”`, `at «${word}»`, `"at ${word}"`,
      `at '${word}'`, `**at ${word}**`, `at \`${word}\``, `at **"${word}"**`]) {
      expect([line, looksFirst(looks(line))]).toEqual([line, undefined])
    }
    for (const rest of [', plan first', ', quedan 3 | 4 tareas', ' (3 tasks left)', ' — 3 tasks left', ' - 3 tasks left', ': 3 tasks left', '; tarea 3 | en curso', '.']) {
      for (const line of [`at ${word}${rest}`, `at "${word}"${rest}`, `"at ${word}${rest}"`, `**${word}**${rest}`]) {
        expect([line, looksFirst(looks(line))]).toEqual([line, undefined])
      }
    }
  }
  expect(looksFirst(looks('at nothing while 3 tasks are left'))).toBeUndefined()
  expect(looksFirst(looks('at nothing, 3 left').replace(/\n/g, '\r\n'))).toBeUndefined()
})

test('what to look at, without the `at`', () => {
  expect(looksFirst(looks('at "the intro video", ~/intro.mp4'))).toBe('"the intro video", ~/intro.mp4')
  expect(looksFirst(looks('**at** "the intro video", `~/intro.mp4`'))).toBe('"the intro video", ~/intro.mp4')
  expect(looksFirst(looks('en "la versión 2", http://localhost:3000'))).toBe('"la versión 2", http://localhost:3000')
  expect(looksFirst(looks('a "la canción", ~/c.mp3'))).toBe('"la canción", ~/c.mp3')
  expect(looksFirst(looks('the plan | the video'))).toBe('the plan | the video')
  // A name that begins with one of the words of nothing.
  for (const what of ['"Nothing Else Matters", ~/n.mp3', '"no more tears", ~/n.mp3', '"Nada, un corto", ~/n.mp4', 'Nothing Else Matters, ~/n.mp3', 'no-code demo, ~/n.html',
    'nada.mp3', 'notes.md', 'nonexistent', 'no more tears, ~/n.mp3', 'no auth page, http://localhost:3000', 'No tears, ~/n.mp3']) {
    expect(looksFirst(looks(`at ${what}`))).toBe(what)
    expect(decide(facts({}, looks(`at ${what}`)))).toMatchObject({ action: 'stop', isCheckIn: true })
  }
  for (const line of ['at nothing while 3 tasks are left', 'none of them yet', 'nada todavía', 'at no, 3 tasks left']) expect([line, looksFirst(looks(line))]).toEqual([line, undefined])
})

test('the line counts whatever its bullet, marks and capitals, and only in the header', () => {
  for (const key of ['- **User looks first**:', '- **User looks first:**', '* User looks first:', '+ User looks first:', '  - User looks first:', '\t* **User looks first** :',
    '- user looks first:', '- User Looks First:', '- `User looks first`:', '- __User looks first:__', '**User looks first:**', 'User looks first:']) {
    const says = (line: string) => looks(line).replace('- User looks first:', key)
    expect([key, looksFirst(says('at "the intro", ~/intro.mp4'))]).toEqual([key, '"the intro", ~/intro.mp4'])
    expect([key, decide(facts({}, says('at "the intro", ~/intro.mp4'))).action]).toEqual([key, 'stop'])
    expect([key, looksFirst(says('at nothing, 3 tasks left')), skipsLook(says('at nothing, 3 tasks left'))]).toEqual([key, undefined, true])
    expect([key, looksFirst(`${text()}\n${key} at "the intro", ~/intro.mp4\n`)]).toEqual([key, undefined])
  }
  // Words of the request are not that line.
  expect(looksFirst(text().replace('- Continue', '- Original request: "the user looks first: at the menu"\n- Continue'))).toBeUndefined()
})

test('a doubt about what to look at stops', () => {
  for (const line of ['', '  ', 'at', '""', 'at ""', 'at “ ”', '** **']) expect([line, looksFirst(looks(line))]).toEqual([line, ''])
  expect(looksFirst(looks('at "", ~/intro.mp4'))).toBe('~/intro.mp4')
  expect(looksFirst(looks('yes'))).toBe('yes')
  expect(looksFirst(looks('?'))).toBe('?')
  // Both choices of the template, or the line twice.
  expect(looksFirst(looks('at nothing, 3 | 4 tasks left | at "the intro", ~/intro.mp4'))).toBe('"the intro", ~/intro.mp4')
  expect(looksFirst(looks('at nothing | en "la intro", ~/intro.mp4'))).toBe('"la intro", ~/intro.mp4')
  expect(looksFirst(looks('at "the intro", ~/intro.mp4 | at nothing, 3 tasks left'))).toContain('"the intro", ~/intro.mp4')
  for (const both of ['at nothing\n- User looks first: at "the intro", ~/i', 'at "the intro", ~/i\n- User looks first: at nothing']) {
    expect(looksFirst(looks(both))).toBe('"the intro", ~/i')
  }
  expect(looksFirst(looks('at nothing\n- User looks first: nada'))).toBeUndefined()
})

test('a finished work that the person looks at first stops, even when it may go on alone', () => {
  const stop = (reason: string) => ({ action: 'stop', path: '/h/1-aaaaaaaa.md', reason, isCheckIn: true })
  const intro = 'at "the intro video", ~/intro.mp4'
  expect(decide(facts({}, looks(intro)))).toEqual(stop('you look first at what was finished: "the intro video", ~/intro.mp4'))
  expect(decide(facts({}, looks('at ""')))).toEqual(stop('you look first at what was finished'))
  // Whatever else stops it, the person is there to look at the work.
  expect(decide(facts({}, looks(intro, 'no (Q1: the intro video)')))).toEqual(stop('Q1: the intro video'))
  expect(decide(facts({}, looks(intro, 'no')))).toEqual(stop('the handoff needs you'))
  expect(decide(facts({}, looks(intro).replace(/- Continue.*\n/, '')))).toMatchObject({ isCheckIn: true })
  expect(decide(facts({}, looks(intro).replace('- User', '- Next step serves: nothing, a bug\n- User'))))
    .toEqual(stop('the next step is not part of what you asked for: a bug'))
  expect(decide(facts({ turn: { startedAt: 100, reason: 'error' } }, looks(intro)))).toEqual(stop('the turn ended with: error'))
})

test('with nothing to look at, or in a handoff from before that line, all goes on as without it', () => {
  for (const line of ['at nothing', 'at nothing, plan first', 'at nothing, quedan 3 | 4 tareas', 'at "nada"']) {
    expect(decide(facts({}, looks(line)))).toEqual({ action: 'rotate', path: '/h/1-aaaaaaaa.md', step: 'Task 3: add slugify.' })
    expect(decide(facts({}, looks(line, 'no (Q1)')))).toMatchObject({ action: 'stop', reason: 'Q1', isCheckIn: false })
  }
  expect(looksFirst(text())).toBeUndefined()
  // One that only names it further down does not have it.
  const below = `${text()}\n- User looks first: at "x", y\n`
  expect(looksFirst(below)).toBeUndefined()
  expect(decide(facts({}, below)).action).toBe('rotate')
})

test('a handoff that goes on alone with nothing to look at skips the look, unless the plan of the next part comes first', () => {
  for (const line of ['at nothing', 'at nothing, 3 tasks left', '**at** "nada"', 'at nothing, the plan is done', 'at nothing\n- User looks first: nada']) {
    expect([line, skipsLook(looks(line))]).toEqual([line, true])
    for (const alone of ['no (Q1)', 'yes | no (<why>)']) expect([line, alone, skipsLook(looks(line, alone))]).toEqual([line, alone, false])
    expect([line, skipsLook(looks(line).replace(/- Continue.*\n/, ''))]).toEqual([line, false])
  }
  for (const line of ['at nothing, plan first', '`at nothing, Plan first`', '"at nothing, plan first"', 'at nothing\n- User looks first: at nothing, plan first',
    'at "the intro", ~/intro.mp4', '', 'at nothing | at "the intro", ~/intro.mp4']) {
    expect([line, skipsLook(looks(line))]).toEqual([line, false])
  }
  expect(skipsLook(text())).toBe(false)
  expect(skipsLook(`${text()}\n- User looks first: at nothing\n`)).toBe(false)
})

test('a plan that already came first in a handoff before is no reason to skip the look', () => {
  const [plan, copied] = [looks('at nothing, plan first'), looks('**at nothing**, Plan first', 'no (Q1)')]
  expect(skipsLook(plan, [copied])).toBe(true)
  expect(skipsLook(plan, [text(), looks('at nothing, 3 tasks left'), copied])).toBe(true)
  // Only what their own line says counts.
  expect(skipsLook(plan, [text(), looks('at nothing, 3 tasks left'), looks('at "the intro", ~/intro.mp4'), `${text()}\n- User looks first: at nothing, plan first\n`])).toBe(false)
  expect(skipsLook(plan, [])).toBe(false)
  for (const other of [looks('at "the intro", ~/intro.mp4'), looks('at nothing, plan first', 'no (Q1)'), text()]) expect(skipsLook(other, [copied])).toBe(false)
})

test('a next step that is missing or waits on a question stops, whatever the header says', () => {
  expect(reason(facts({}, text('yes', '')))).toBe('the handoff has no next step')
  for (const step of ['After Q1: publish.', '**After Q1**', 'Después de responder Q2, publicar.', 'Wait for Q1.', '`blocked: Q1`', 'Bloqueada por Q3']) {
    expect(reason(facts({}, text('yes', step)))).toBe('the next step depends on an open question')
  }
  expect(decide(facts({}, text('yes', 'Task 2: median(xs), then commit. Q1 (license) blocks nothing.'))).action).toBe('rotate')
  expect(decide(facts({}, text('yes (task 2 was asked for)', 'When the parser fails, print the line. Q1 can wait.'))).action).toBe('rotate')
})

test('with turns, live background work does not stop a session that closes for the usage, and stops any other as ever', () => {
  const alive = (over: Partial<Facts>) => reason(facts({ background: 2, ...over }))
  const spent = { window: { kind: 'five_hour', percent: 97, resetsAt: 900 }, level: 2, closeAt: 90, pace: 1, sessions: 1, at: 300 } as const
  const stops = '2 background task(s) still running'
  for (const closed of [{ isWarned: true }, { quota: spent }, { isForUsage: true }]) {
    expect([closed, alive(closed), alive({ ...closed, hasTurns: true })]).toEqual([closed, stops, 'quota' in closed ? 'hold' : 'rotate'])
  }
  expect([alive({ hasTurns: true }), alive({ hasTurns: true, quota: { ...spent, level: 1 } })]).toEqual([stops, stops])
})

test('with turns, a session that was told of the usage, or that a limit cut, always asks for its turn; without them nobody does', () => {
  const asks = (over: Partial<Facts>) => 'isAsker' in decide(facts(over))
  const cut = { turn: { startedAt: 100, reason: 'answer', isCut: true } } // as once that limit is over
  expect([asks({ hasTurns: true }), asks({ hasTurns: true, isWarned: true }), asks({ hasTurns: true, ...cut })]).toEqual([false, true, true])
  expect([asks({ isWarned: true }), asks(cut)]).toEqual([false, false])
})

test('without turns, only runs of `agent-box` do not stop a session that closes for the usage', () => {
  const alive = (over: Partial<Facts>) => reason(facts({ background: 2, areBoxes: true, ...over }))
  const spent = { window: { kind: 'five_hour', percent: 97, resetsAt: 900 }, level: 2, closeAt: 90, pace: 1, sessions: 1, at: 300 } as const
  for (const over of [{ isWarned: true }, { quota: spent }, { isForUsage: true }]) {
    expect([over, alive(over)]).toEqual([over, 'quota' in over ? 'hold' : 'rotate'])
    expect([over, alive({ ...over, areBoxes: false })]).toEqual([over, '2 background task(s) still running'])
  }
  expect(alive({})).toBe('2 background task(s) still running')
})

test('a run of `agent-box` is told by its whole command, and anything else beside it is a doubt', () => {
  const isBox = (command: string, type = 'shell') => isBoxRun({ type, command })
  for (const command of [
    'agent-box run srt /tmp/task.md', 'agent-box wait 20270101-120000-abcdef', ' agent-box run podman "/tmp/a; b.md" --minutes 90 --resume x\n',
    "cd '/work/my app' && agent-box run srt task.md", '"$HOME"/.local/bin/agent-box run srt "$S/task.md" 2>&1', '~/bin/agent-box run srt t.md > out.txt 2>&1',
    'agent-box run srt t.md &> out.txt'
  ]) expect([command, isBox(command)]).toEqual([command, true])
  for (const command of [
    'agent-box open srt', 'agent-box runs', 'agent-box run', 'agent-box publish srt x y', 'agent-box run srt t.md; make', 'agent-box run srt t.md && make',
    'agent-box run srt t.md || make', 'agent-box run srt t.md & make', 'agent-box run srt t.md\nmake', 'agent-box run srt t.md | tee out', 'make && agent-box run srt t.md',
    'agent-box run srt $(make)', 'agent-box run srt "$(make)"', 'agent-box run srt `make`', 'agent-box run srt "`make`"', 'agent-box run srt <(make)',
    'cd $(make) && agent-box run srt t.md', 'echo agent-box run srt t.md', 'my-agent-box run srt t.md', 'agent-box-old run srt t.md', 'make',
    `agent-box run srt ${'x'.repeat(980)}... [+120 chars]`, ''
  ]) expect([command, isBox(command)]).toEqual([command, false])
  expect([isBox('agent-box run srt t.md', 'monitor'), isBoxRun({ type: 'shell' }), isBoxRun({})]).toEqual([false, false, false])
  // None of them takes for ever.
  for (const part of ['x', '"', "'", '\\', ' 2', ' >', '$', ' &', ' 2>x']) isBox(`agent-box run srt ${part.repeat(1000)};`)
})

test('a notice is of a box when every task that it names is one', () => {
  const notice = (...ids: string[]) => ids.map(id => `<task-notification>\n<task-id>${id}</task-id>\n</task-notification>`).join('\n')
  expect([isNoticeOf(['b1', 'b2'], notice('b1')), isNoticeOf(['b1', 'b2'], notice('b2', 'b1'))]).toEqual([true, true])
  expect([isNoticeOf(['b1'], notice('b1', 'm1')), isNoticeOf(['b1'], notice('m1')), isNoticeOf([], notice('b1')), isNoticeOf(['b1'], 'b1')]).toEqual([false, false, false, false])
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

test('every stop asks the person to check in once the sessions without them reach the limit, and below it, with nothing to look at first, only the same next step', () => {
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

/** A turn that an automatic message opened at that time, after the one of `facts`, and how it ended. */
const notice = (startedAt: number, over: Partial<Turn> = {}, before: Turn | undefined = { startedAt: 100, reason: 'answer' }): Turn =>
  ({ startedAt, reason: 'answer', isNotice: true, before, ...over })

test('the turn of a notice leaves the handoff before it as it was, also when it failed or was refused, and through several', () => {
  const on = { action: 'rotate', path: '/h/1-aaaaaaaa.md', step: 'Task 3: add slugify.' }
  for (const reason of ['answer', 'error', 'refusal']) {
    expect([reason, decide(facts({ turn: notice(300, { reason }) }))]).toEqual([reason, on])
    expect([reason, decide(facts({ turn: notice(400, {}, notice(300, { reason })) }))]).toEqual([reason, on])
    expect([reason, decide(facts({ turn: notice(500, {}, notice(400, { reason }, notice(300))) }))]).toEqual([reason, on])
  }
  // The one before is the one that says how the handoff was left.
  for (const ended of ['error', 'refusal']) {
    expect(reason(facts({ turn: { startedAt: 100, reason: ended } }))).toBe(`the turn ended with: ${ended}`)
    expect(reason(facts({ turn: notice(300, {}, { startedAt: 100, reason: ended }) }))).toBe(`the turn ended with: ${ended}`)
    expect(decide(facts({ turn: { startedAt: 201, reason: ended } }))).toEqual({ action: 'none' })
  }
  expect(decide(facts({ turn: notice(300, {}, { startedAt: 100, reason: 'aborted' }) }))).toEqual({ action: 'none' })
  expect(decide(facts({ turn: notice(300, {}, { startedAt: 250, reason: 'answer' }) }))).toEqual({ action: 'none' })
  expect(decide(facts({ turn: { ...notice(300), before: undefined } }))).toEqual({ action: 'none' })
})

test('the turn of a notice that was interrupted or did not end leaves it behind, for the ones after it too', () => {
  for (const reason of ['aborted', undefined]) {
    expect([reason, decide(facts({ turn: notice(300, { reason }) })).action]).toEqual([reason, 'none'])
    expect([reason, decide(facts({ turn: notice(400, {}, notice(300, { reason })) })).action]).toEqual([reason, 'none'])
  }
})

test('work done in the turn of a notice stops, unless that turn wrote the handoff', () => {
  const stop = { action: 'stop', path: '/h/1-aaaaaaaa.md', reason: 'work was done after the handoff was written', isCheckIn: false }
  expect(decide(facts({ turn: notice(300, { hasActed: true }) }))).toEqual(stop)
  for (const reason of ['error', 'refusal']) expect([reason, decide(facts({ turn: notice(300, { hasActed: true, reason }) }))]).toEqual([reason, stop])
  expect(decide(facts({ turn: notice(400, {}, notice(300, { hasActed: true })) }))).toEqual(stop)
  expect(decide(facts({ turn: notice(400, {}, notice(300, { hasActed: true, reason: 'refusal' })) }))).toEqual(stop)
  expect(decide(facts({ turn: notice(150, { hasActed: true }) })).action).toBe('rotate')
  expect(decide(facts({ turn: notice(300, {}, notice(150, { hasActed: true })) })).action).toBe('rotate')
  expect(decide(facts({ turn: notice(300, {}, { startedAt: 100, reason: 'answer', hasActed: true }) })).action).toBe('rotate')
  // Written in it, the rules of any turn.
  expect(reason(facts({ turn: notice(150, { hasActed: true }), lastEditAt: 201 }))).toBe('files changed after the handoff was written')
  expect(reason(facts({ turn: notice(150, { reason: 'error' }) }))).toBe('the turn ended with: error')
})

test('the same step again is no loop after the session was told of the usage: it waits for that window, whatever its level now, and else goes on', () => {
  const quota: Quota = { window: { kind: 'five_hour', percent: 88, resetsAt: 900 }, level: 1, closeAt: 95, pace: 1, sessions: 1, at: 300 }
  const told = { window: { kind: 'five_hour', percent: 87, resetsAt: 800 }, at: 300 }
  const same = (over: Partial<Facts>) => decide(facts({ previousStep: 'Task 3: add slugify.', ...over }))
  for (const now of [undefined, { ...quota, level: 0 as const }, quota]) {
    expect(same({ quota: now, isWarned: true, told })).toEqual({ action: 'hold', path: '/h/1-aaaaaaaa.md', quota: told })
    expect(same({ quota: now, isWarned: true }).action).toBe('rotate')
    expect(same({ quota: now })).toMatchObject({ action: 'stop', isCheckIn: true })
    expect(same({ quota: now, isWarned: true, told: { ...told, window: { kind: 'five_hour', percent: 87 } } }))
      .toMatchObject({ action: 'stop', reason: 'the 5-hour limit is 87% used' })
    // With another step it goes on, told or not.
    for (const isWarned of [true, false]) expect(decide(facts({ quota: now, isWarned, told })).action).toBe('rotate')
  }
  const spent = { ...quota, level: 2 as const }
  for (const over of [{}, { isWarned: true }, { isWarned: true, told }]) expect(same({ quota: spent, ...over })).toMatchObject({ action: 'hold', quota: spent })
  expect(same({ isWarned: true, told, draft: 'wait' })).toMatchObject({ action: 'stop', reason: 'there is text in the prompt box' })
})

test('a turn that a usage limit cut after the handoff is as one that ended, and waits for that limit; for one that nobody knows it stops', () => {
  const cut: Turn = { startedAt: 100, reason: 'error', isCut: true }
  const quota: Quota = { window: { kind: 'five_hour', percent: 100, resetsAt: 900 }, level: 2, closeAt: 95, pace: 1, sessions: 1, at: 300 }
  const unknown = { action: 'stop', path: '/h/1-aaaaaaaa.md', reason: 'the turn ended with: error', isCheckIn: false, isLimit: true }
  expect(decide(facts({ turn: cut, quota }))).toEqual({ action: 'hold', path: '/h/1-aaaaaaaa.md', quota })
  expect(decide(facts({ turn: notice(300, {}, cut), quota })).action).toBe('hold')
  for (const now of [undefined, { ...quota, level: 1 as const }]) {
    expect(decide(facts({ turn: cut, quota: now }))).toEqual(unknown)
    expect(decide(facts({ turn: cut, quota: now, previousStep: 'Task 3: add slugify.' }))).toEqual(unknown)
  }
  expect(decide(facts({ turn: cut, quota: { ...quota, window: { kind: 'five_hour', percent: 100 } } })))
    .toEqual({ ...unknown, reason: 'the 5-hour limit is 100% used' })
  // The handoff decides, as after any turn that ended.
  for (const now of [undefined, quota]) expect(reason(facts({ turn: cut, quota: now }, text('no (Q1)')))).toBe('Q1')
  // Once it was written, the turn did something, or nothing.
  expect(reason(facts({ turn: { ...cut, actedAt: 201 }, quota }))).toBe('work was done after the handoff was written')
  expect(decide(facts({ turn: { ...cut, actedAt: 199, hasActed: true }, quota })).action).toBe('hold')
  expect(decide(facts({ turn: { startedAt: 100, reason: 'answer', actedAt: 201 } })).action).toBe('rotate')
  // Any other error is one, and so is a turn that ended otherwise after the limit came.
  expect(decide(facts({ turn: { startedAt: 100, reason: 'error' }, quota }))).toEqual({ ...unknown, isLimit: undefined })
  expect(reason(facts({ turn: { ...cut, reason: 'refusal' }, quota }))).toBe('the turn ended with: refusal')
  expect(decide(facts({ turn: { ...cut, reason: 'aborted' }, quota })).action).toBe('none')
})

test('a handoff that the person was told to come for does nothing more, through the notices after it, until it is written again', () => {
  for (const told of ['limit', 'other'] as const) {
    expect(decide(facts({ turn: { startedAt: 100, reason: 'answer', told } })).action).toBe('none')
    expect(decide(facts({ turn: notice(300, {}, { startedAt: 100, reason: 'answer', told }) })).action).toBe('none')
    expect(decide(facts({ turn: notice(400, {}, notice(300, { told })) })).action).toBe('none')
    expect(decide(facts({ turn: notice(150, {}, { startedAt: 100, reason: 'answer', told }) })).action).toBe('rotate')
  }
})

test('a session closed with its handoff when its turn is over and nothing was done after it, whatever the handoff says and the person was told', () => {
  const ended: Turn = { startedAt: 100, reason: 'answer' }
  for (const handoff of [text(), text('no (Q1)'), text('yes', ''), looks('at "the intro", ~/intro.mp4')]) {
    for (const turn of [ended, { ...ended, told: 'other' as const }, { ...ended, actedAt: 250 }, { ...ended, reason: 'error' }, { ...ended, reason: 'error', isCut: true }, notice(300),
      notice(300, { reason: undefined }), notice(400, { reason: undefined }, notice(300))]) {
      expect([handoff, turn, isClosed(facts({ turn, background: 1, draft: 'wait', rotations: 10 }, handoff))]).toEqual([handoff, turn, true])
    }
  }
  for (const turn of [undefined, { startedAt: 100 }, { startedAt: 201, reason: 'answer' }, { startedAt: 201 }, { startedAt: 100, reason: 'aborted' }, { ...ended, reason: 'error', actedAt: 250 },
    notice(300, { hasActed: true }), notice(300, { reason: undefined, hasActed: true }), notice(300, { reason: 'aborted' }), notice(400, {}, notice(300, { reason: undefined })),
    notice(150, { reason: undefined })]) {
    expect([turn, isClosed(facts({ turn }))]).toEqual([turn, false])
  }
  expect(isClosed(facts({ lastEditAt: 201 }))).toBe(false)
  expect(isClosed(facts({ lastEditAt: 199 }))).toBe(true)
  expect(isClosed(facts({ handoff: undefined }))).toBe(false)
})

test('the prompt of Claude Code after a usage limit is told by its text, from its first word, and no other of its kind is one', () => {
  const both = ['Your claude.ai usage limit has reset. Continue the task', 'Your claude.ai usage is available again before the usage-limit reset. Continue the task']
  for (const text of both) {
    expect([text, isAfterLimit('auto-continuation', text)]).toEqual([text, true])
    for (const kind of ['composer', 'bridge', 'channel', 'sdk', 'plugin', 'peer', 'unclassified']) expect([kind, text, isAfterLimit(kind, text)]).toEqual([kind, text, false])
    for (const other of [`Permission granted for this exact command only, as one whole string: "echo ${text}"`, `Permission granted for this exact command only:\n${text}`]) {
      expect([other, isAfterLimit('auto-continuation', other)]).toEqual([other, false])
    }
  }
  for (const text of ['', 'x', 'You can continue now. Continue the task you were working on when the usage limit was reached']) expect([text, isAfterLimit('auto-continuation', text)]).toEqual([text, false])
})
