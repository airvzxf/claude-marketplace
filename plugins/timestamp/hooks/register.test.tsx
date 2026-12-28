import { expect, test } from 'claude-code/testing'
import type { PermissionRequestDecision, PluginRenderInput, RenderElement, RenderNode, SessionAppendInput, SessionAppendResult, SessionMessage, SessionState, ToolCallResult, TurnStepChunk } from 'claude-code'

import { stamp } from './report'

type Body = Parameters<Extract<Parameters<typeof test>[1], (...args: never[]) => unknown>>
type Engine = Body[0]
type On = Body[1]

const S = 1000
const NOW = new Date(2026, 11, 27, 17, 40, 0).getTime()

const text = (said: string, index = 1): TurnStepChunk => ({ kind: 'text', index, text: said })
const thinking: TurnStepChunk = { kind: 'thinking', index: 0, text: '' }
// No test can make a piece of the engine's own, such as the end of a block: here a block ends with the next one, or with this.
const stop: TurnStepChunk = { kind: 'stop', stopReason: 'end_turn', usage: null }

/** What a step yields, in order; a number is that many milliseconds that go by, and an error ends it there. */
type Piece = TurnStepChunk | number | Error

/** Goes to the engine and back until a condition holds, or `tries` times: what the plugin asked for before is done by then. */
async function until ($: Engine, isDone: () => boolean, tries = 500) {
  for (let i = 0; i < tries && !isDone(); i++) await $.classic.Notification({ message: '', notification_type: 'test' })
}
const rest = ($: Engine) => until($, () => false, 10)

/**
 * A session beneath the plugin. What a test changes in `it` is what the engine answers from then on: the time, the conversation
 * open, what draws it, its saved reports, and how a row is stored. `steps` holds what the next steps yield.
 */
function world (on: On) {
  const it = {
    now: NOW,
    id: 'one',
    surfaces: ['terminal'] as 'terminal'[],
    saved: [] as unknown[],
    /** Whether the saved reports are never read, as with an engine that hangs. */
    isStuck: false,
    store: (next: () => Promise<SessionAppendResult>): Promise<SessionAppendResult> => next(),
    steps: [] as Piece[][],
    /** Whether the stream beneath was closed or read to its end. */
    isClosed: false,
    appended: [] as SessionAppendInput[],
    timers: [] as { ms: number; ring: () => void; isCancelled: boolean }[]
  }
  on('clock.now', () => ({ value: it.now }))
  on('clock.after', (_, e, next) => new Promise(done => {
    const timer = { ms: e.ms, ring: () => done({ value: undefined }), isCancelled: false }
    it.timers.push(timer)
    next.signal.addEventListener('abort', () => { timer.isCancelled = true })
  }))
  on('session.id', () => {
    if (it.id === '') throw new Error('no session')
    return { value: it.id }
  })
  on('session.surfaces', () => ({ value: it.surfaces }))
  on('session.messages', () => it.isStuck ? new Promise(() => {}) : ({ value: it.saved.map((data): SessionMessage => ({ role: 'user', text: '', toolUses: [], data })) }))
  on('session.append', async (_, e, next) => {
    const result = await it.store(() => next(e))
    if (result.deny === undefined) it.appended.push(e)
    return result
  })
  on('classic.Notification', () => ({}))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('session.state', (_, e) => ({ status: e.status }))
  on('turn.step', async function * (_, e) {
    it.isClosed = false
    try {
      for (const piece of it.steps.shift() ?? []) {
        if (typeof piece === 'number') it.now += piece
        else if (piece instanceof Error) throw piece
        else yield piece
      }
      return { turnId: e.turnId, index: e.index, answer: 'the answer', toolUses: [], stopReason: 'end_turn' as const, usage: null }
    } finally {
      it.isClosed = true
    }
  })
  return it
}
type World = ReturnType<typeof world>

/** The reports written so far, as plain text. */
const rows = (it: World) => it.appended.map(({ message }) => message.content.map(block => ('text' in block ? block.text : '')).join(''))

/** A turn begins, with what woke the session. */
async function ask ($: Engine, kind: 'composer' | 'task-notification' = 'composer', said = 'go') {
  await $.prompt.submit({ text: said, wait: false, origin: { kind } })
  await $.turn.start({ text: said, turnId: 't' })
}

const end = ($: Engine, reason: 'answer' | 'aborted' | 'error' = 'answer') =>
  $.turn.complete({ turnId: 't', reason, answer: 'x', durationMs: 1, isAborted: reason === 'aborted' })

const open = ($: Engine, agentId?: string) =>
  $.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', messageCount: 1, ...(agentId ? { agentId } : {}) })

/** A step read to its end: what came, and what it returned. */
async function step ($: Engine, it: World, pieces: Piece[], agentId?: string) {
  it.steps.push(pieces)
  const stream = open($, agentId)
  const chunks: TurnStepChunk[] = []
  for (;;) {
    const read = await stream.next()
    if (read.done) return { chunks, result: read.value }
    chunks.push(read.value)
  }
}

const bash = ($: Engine, command: string, description?: string) => $.tool.call({ tool: 'Bash', command, ...(description ? { description } : {}) })
const MESSAGES = [{ role: 'user' as const, text: 'go', toolUses: [] }]
const DONE = { result: { stdout: '', stderr: '', interrupted: false } }

test('a report above a text tells where the time since the last one went', async ($, on) => {
  const it = world(on)
  on('tool.call', () => {
    it.now += 200 * S
    return DONE
  })
  await ask($)
  await step($, it, [2 * S, text('Starting.'), stop])
  await bash($, 'make test', 'Run the test suite')
  await step($, it, [1 * S, thinking, 40 * S, thinking, 53 * S, text('The suite passes.'), stop])
  expect(rows(it)).toEqual([
    `» ${stamp(NOW + 2 * S)} · first output · total 2s\n  API wait   2s`,
    `» ${stamp(NOW + 296 * S)} · last output 4m 54s ago · total 4m 56s\n  API wait   1s\n  Thinking   1m 33s\n  Shell #1   3m 20s  Run the test suite`
  ])
  expect(it.appended[1]).toMatchObject({ door: 'note', message: { type: 'system', name: 'timestamp.report', data: { at: NOW + 296 * S, sinceMs: 294 * S, totalMs: 296 * S } } })
})

test('one report for each block of text, none for white space nor for a subagent', async ($, on) => {
  const it = world(on)
  await ask($)
  await step($, it, [text('\n', 0), text(' ', 0), thinking, text(' \n', 1), text('One', 1), text(' more', 1), text('Two', 2), stop])
  expect(rows(it)).toHaveLength(2)
  await step($, it, [text('Mine'), stop], 'a1')
  await rest($)
  expect(rows(it)).toHaveLength(2)
})

test('nothing is written where nothing draws', async ($, on) => {
  const it = world(on)
  it.surfaces = []
  await ask($)
  await step($, it, [3 * S, text('Hello'), stop])
  it.now += 3 * S
  await end($)
  await rest($)
  expect(rows(it)).toEqual([])
  it.surfaces = ['terminal'] // the control: here the same turn does write
  await ask($)
  await step($, it, [text('Hello'), stop])
  expect(rows(it)).toEqual([`» ${stamp(NOW + 6 * S)} · first output · total <1s`])
})

test('the end of a turn has a report only when there is something to say', async ($, on) => {
  const it = world(on)
  on('tool.call', () => DONE)
  await ask($)
  await step($, it, [text('Done.'), 1 * S, stop])
  await end($)
  expect(rows(it)).toHaveLength(1)
  it.now += 60 * S
  await ask($)
  await step($, it, [text('Again.'), stop])
  expect(rows(it)[1]).toBe(`» ${stamp(NOW + 61 * S)} · last output 1m 1s ago · total 1m 1s\n  You       1m 0s  until your message\n  Writing   1s`)
  await bash($, 'true')
  await end($)
  expect(rows(it)[2]).toBe(`» ${stamp(NOW + 61 * S)} · last output <1s ago · total 1m 1s\n  Shell #1   <1s  true`)
  await ask($)
  await step($, it, [text('Not so long.'), 9 * S, stop])
  await end($)
  expect(rows(it)).toHaveLength(4)
  await ask($)
  await step($, it, [text('Long.'), 10 * S, stop])
  await end($, 'error')
  expect(rows(it)).toHaveLength(6)
  expect(rows(it)[5]).toBe(`» ${stamp(NOW + 80 * S)} · last output 10s ago · total 1m 20s\n  Writing   10s`)
})

test('a new conversation in the same process starts anew from its first prompt, and one that nobody typed says so', async ($, on) => {
  const it = world(on)
  await ask($)
  await step($, it, [5 * S, text('One'), stop])
  await end($)
  it.now += 3600 * S
  it.id = 'two' // `/clear`, or a jump of another plugin: no `session.start` comes
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })
  it.now += 4 * S // the hooks of the prompt
  await $.turn.start({ text: 'go', turnId: 't' })
  await step($, it, [text('Two'), stop])
  expect(rows(it)[1]).toBe(`» ${stamp(NOW + 3609 * S)} · first output · total 4s\n  Other   4s`)
  await end($)
  it.now += 60 * S
  await ask($, 'task-notification')
  await step($, it, [text('Three'), stop])
  expect(rows(it)[2]).toBe(`» ${stamp(NOW + 3669 * S)} · last output 1m 0s ago · total 1m 4s\n  Idle   1m 0s`)
})

test('after a resume it goes on from the last saved report that can be read', async ($, on) => {
  const it = world(on)
  it.saved = [{ at: 5, totalMs: 1, lines: [] }, { at: NOW - 72 * 3600 * S, sinceMs: 5, totalMs: 60 * S, lines: [] }, { at: 'broken' }, undefined]
  await ask($)
  await step($, it, [text('Back'), stop])
  expect(rows(it)).toEqual([`» ${stamp(NOW)} · last output 3d 0h ago · total 3d 0h\n  You   3d 0h  until your message`])
})

test('with no saved report that can be read, a resume starts anew', async ($, on) => {
  const it = world(on)
  it.saved = [{ at: 'broken' }]
  await ask($)
  await step($, it, [text('Back'), stop])
  expect(rows(it)).toEqual([`» ${stamp(NOW)} · first output · total <1s`])
})

test('loaded in the middle of a turn, it goes on from the saved reports and calls nothing a wait for the person', async ($, on) => {
  const it = world(on)
  it.saved = [{ at: NOW - 90 * S, totalMs: 10 * S, lines: [] }]
  await step($, it, [text('Here'), stop])
  expect(rows(it)).toEqual([`» ${stamp(NOW)} · last output 1m 30s ago · total 1m 40s\n  Other   1m 30s`])
})

test('Esc: the call that was cut has its line in the report at the end of the turn', async ($, on) => {
  const it = world(on)
  on('tool.call', () => {
    it.now += 9 * S
    return { isError: true as const, result: 'Interrupted', text: 'Interrupted' }
  })
  await ask($)
  await step($, it, [text('Off I go'), stop])
  await bash($, 'sleep 60')
  await end($, 'aborted')
  expect(rows(it)[1]).toBe(`» ${stamp(NOW + 9 * S)} · last output 9s ago · total 9s\n  Shell #1   9s  sleep 60 · failed`)
})

test('a command that still runs above a text has its line there, and goes whole in the next report', async ($, on) => {
  const it = world(on)
  let finish = () => {}
  on('tool.call', () => new Promise(done => { finish = () => done(DONE) }))
  await ask($)
  const running = bash($, 'make', 'Build it')
  await rest($)
  await step($, it, [4 * S, text('Meanwhile'), stop])
  it.now += 5 * S
  finish()
  await running
  await end($)
  expect(rows(it)).toEqual([
    `» ${stamp(NOW + 4 * S)} · first output · total 4s\n  API wait   4s\n  Shell #1   4s  Build it · still running`,
    `» ${stamp(NOW + 9 * S)} · last output 5s ago · total 9s\n  Shell #1   9s  Build it`
  ])
})

test('the wait for a permission has its line and is taken off the call; a call refused never ran', async ($, on) => {
  const it = world(on)
  const answers: PermissionRequestDecision[] = [{ behavior: 'allow' }, { behavior: 'deny', message: 'no' }]
  const waiting: SessionState = { status: 'waiting', waitingFor: 'permission prompt' }
  on('tool.check', () => ({ decision: 'ask' }))
  on('classic.PermissionRequest', async () => {
    await $.session.state(waiting)
    it.now += 30 * S
    await $.session.state({ status: 'busy' })
    return { decision: answers.shift() }
  })
  on('tool.call', () => {
    it.now += 2 * S
    return DONE
  })
  await ask($)
  await bash($, 'make', 'Build it')
  expect(await bash($, 'make install', 'Install it')).toMatchObject({ isError: true })
  await end($)
  expect(rows(it)).toEqual([
    `» ${stamp(NOW + 62 * S)} · first output · total 1m 2s\n  Permission   1m 0s  Bash\n  Shell #1     2s     Build it\n  Shell #2     <1s    Install it · denied`
  ])
})

test('a permission is answered once its call runs, even while the session still says that it waits', async ($, on) => {
  const it = world(on)
  on('tool.check', () => ({ decision: 'ask' }))
  on('classic.PermissionRequest', async () => {
    await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
    it.now += 30 * S
    return { decision: { behavior: 'allow' as const } }
  })
  on('tool.call', () => {
    it.now += 5 * S
    return DONE
  })
  await ask($)
  await bash($, 'make')
  await end($)
  expect(rows(it)).toEqual([`» ${stamp(NOW + 35 * S)} · first output · total 35s\n  Permission   30s  Bash\n  Shell #1     5s   make`])
})

test('a task in the background is told when it ends: by its notice, by the end of the agent, or stopped', async ($, on) => {
  const it = world(on)
  let n = 0
  on('tool.call', (_, e) => ({
    result: e.tool === 'Bash' ? { backgroundTaskId: `b${++n}` } : e.tool === 'Agent' ? { status: 'async_launched', isAsync: true, agentId: 'a1' } : { task_id: 'b2' }
  }))
  await ask($)
  await bash($, 'make', 'Build it')
  await bash($, 'serve', 'Serve it')
  await $.tool.call({ tool: 'Agent', prompt: 'x', description: 'Look for it' })
  await end($)
  expect(rows(it)[0]).toBe([
    `» ${stamp(NOW)} · first output · total <1s`,
    '  Shell #1   <1s  Build it · in the background',
    '  Shell #2   <1s  Serve it · in the background',
    '  Agent #1   <1s  Look for it · in the background'
  ].join('\n'))
  it.now += 20 * S
  await $.turn.complete({ turnId: 's', agentId: 'a1', reason: 'answer', answer: '', durationMs: 1, isAborted: false })
  it.now += 10 * S
  await ask($, 'task-notification', '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>x</summary>\n</task-notification>')
  await $.tool.call({ tool: 'TaskStop', task_id: 'b2' })
  await step($, it, [text('All are over.'), stop])
  expect(rows(it)[1]).toBe([
    `» ${stamp(NOW + 30 * S)} · last output 30s ago · total 30s`,
    '  Idle         30s',
    '  Background   20s  Look for it',
    '  Background   30s  Build it',
    '  Background   30s  Serve it'
  ].join('\n'))
})

test('the tools of a subagent have no line, and its waits neither', async ($, on) => {
  const it = world(on)
  on('classic.PermissionRequest', () => ({}))
  on('tool.call', () => {
    it.now += 5 * S
    return DONE
  })
  await ask($)
  await $.tool.call({ tool: 'Bash', command: 'make', agentId: 'a1' })
  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: {}, agent_id: 'a1' })
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  it.now += 5 * S
  await end($)
  expect(rows(it)).toEqual([`» ${stamp(NOW + 10 * S)} · first output · total 10s\n  Other   10s`])
})

test('compacting has its line, but not what is made ahead of time', async ($, on) => {
  const it = world(on)
  on('session.compact', (_, e) => {
    it.now += 20 * S
    return { messages: e.messages }
  })
  await ask($)
  await $.session.compact({ trigger: 'precompute', messages: MESSAGES })
  await $.session.compact({ trigger: 'auto', messages: MESSAGES })
  await step($, it, [text('Smaller.'), stop])
  expect(rows(it)).toEqual([`» ${stamp(NOW + 40 * S)} · first output · total 40s\n  Compacting   20s\n  Other        20s`])
})

type Props = Record<string, unknown> | undefined
const childrenOf = (node: RenderNode): RenderNode[] => (typeof node === 'string' || node === null || node.type === 'engine' ? [] : node.children ?? [])
const textIn = (node: RenderNode): string => (typeof node === 'string' ? node : childrenOf(node).map(textIn).join(''))

test('compacted right after a resume, the conversation goes on from the reports saved before', async ($, on) => {
  const it = world(on)
  it.saved = [{ at: NOW - 90 * S, sinceMs: 5 * S, totalMs: 10 * S, lines: [] }]
  on('session.compact', (_, e) => {
    it.saved = [] // what a compaction leaves behind is not read any more
    it.now += 20 * S
    return { messages: e.messages }
  })
  await $.session.compact({ trigger: 'manual', messages: MESSAGES })
  it.now += 10 * S
  await ask($)
  await step($, it, [text('Back'), stop])
  expect(rows(it)).toEqual([`» ${stamp(NOW + 30 * S)} · last output 2m 0s ago · total 2m 10s\n  You          2m 0s  until your message\n  Compacting   20s`])
})

test('a compaction is no first message, and it waits no more than a quarter of a second for the saved reports', async ($, on) => {
  const it = world(on)
  on('session.compact', (_, e) => {
    it.now += 20 * S
    return { messages: e.messages }
  })
  await $.session.compact({ trigger: 'manual', messages: MESSAGES })
  it.now += 3600 * S
  await ask($)
  await step($, it, [text('Hello'), stop])
  expect(rows(it)).toEqual([`» ${stamp(NOW + 3620 * S)} · first output · total <1s`])

  it.id = 'two'
  it.isStuck = true
  const before = it.timers.length
  let isOver = false
  const compacting = $.session.compact({ trigger: 'manual', messages: MESSAGES }).then(result => { isOver = true; return result })
  await until($, () => it.timers.length > before)
  await rest($)
  expect(isOver).toBe(false)
  it.timers[before]!.ring()
  expect(await compacting).toMatchObject({ messages: MESSAGES })
})

/** The row of a report as the terminal gets it. The kit's types name the engine's components alone. */
const draw = ($: Engine, props: { text: string; data?: unknown }, columns?: number) =>
  ($.ui.render as unknown as (input: PluginRenderInput) => Promise<RenderElement>)({
    plugin: 'timestamp', component: 'report', surface: 'terminal', requestId: 'row:1', props, ...(columns ? { viewport: { columns, rows: 40 } } : {})
  })

const SAVED = { at: NOW, sinceMs: 5 * S, totalMs: 9 * S, lines: [{ name: 'Shell #1', ms: 5 * S, detail: 'Build it', note: 'failed', isBad: true }] }

for (const detail of ['full', 'line', 'off'] as const) {
  test(`detail: ${detail}`, { options: { detail } }, async ($, on) => {
    const it = world(on)
    await ask($)
    const { chunks } = await step($, it, [2 * S, text('Hello'), stop])
    await end($)
    await rest($)
    expect(chunks).toHaveLength(2)
    expect(rows(it)).toEqual(detail === 'off' ? [] : [`» ${stamp(NOW + 2 * S)} · first output · total 2s\n  API wait   2s`])
    if (detail !== 'off') expect(it.appended[0]?.message.data).toEqual({ at: NOW + 2 * S, totalMs: 2 * S, lines: [{ name: 'API wait', ms: 2 * S }] })
    // The rows of before are drawn whole, unless only the first line is asked for.
    const lines = [`» ${stamp(NOW)} · last output 5s ago · total 9s`, '  Shell #1   5s  Build it · failed']
    expect(childrenOf(await draw($, { text: 'x', data: SAVED })).map(textIn)).toEqual(detail === 'line' ? lines.slice(0, 1) : lines)
  })
}

test('a row takes the width of the screen, or 80 columns, and says in the colour of errors what went wrong', async $ => {
  const data = { ...SAVED, lines: [{ ...SAVED.lines[0], detail: 'x'.repeat(200) }] }
  const wide = childrenOf(await draw($, { text: 'x', data }))
  expect(wide.map(row => textIn(row).length)).toEqual([53, 80])
  const narrow = childrenOf(await draw($, { text: 'x', data }, 40))
  expect(narrow.map(row => textIn(row).length)).toEqual([39, 40]) // the first one is cut at a space
  const pieces = narrow.map(row => childrenOf(row).map(piece => [textIn(piece).slice(0, 4), (piece as { props?: Props }).props]))
  expect(pieces).toMatchObject([[['» 20', { color: 'suggestion' }], [' · l', { dimColor: true }]], [['  Sh', { dimColor: true }], ['fail', { color: 'error' }]]])
})

test('a row that holds no report is drawn by the engine', async $ => {
  for (const props of [{ text: 'x' }, { text: 'x', data: { ...SAVED, lines: 'x' } }, { text: 'x', data: { ...SAVED, at: 'x' } }]) {
    expect(await draw($, props)).toMatchObject({ type: 'engine' })
  }
  expect(await draw($, { text: 'x', data: SAVED })).toMatchObject({ type: 'Box' })
})

test('a text goes on before its report is stored, and only the end of its block waits for it', async ($, on) => {
  const it = world(on)
  let keep = () => {}
  it.store = next => new Promise(done => { keep = () => done(next()) })
  await ask($)
  it.steps.push([text('One'), text(' more'), stop])
  const stream = open($)
  expect((await stream.next()).value).toEqual(text('One'))
  expect((await stream.next()).value).toEqual(text(' more'))
  let isOut = false
  const last = stream.next().then(read => { isOut = true; return read })
  await until($, () => it.timers.length > 0)
  await rest($)
  expect(isOut).toBe(false)
  expect(it.timers.map(timer => timer.ms)).toEqual([250])
  keep()
  expect((await last).value).toEqual(stop)
  expect(rows(it)).toHaveLength(1)
  await until($, () => it.timers[0]!.isCancelled)
  expect(it.timers[0]!.isCancelled).toBe(true) // no timer is left on
})

test('a report that is never stored holds the end of a text a quarter of a second, and nothing else', async ($, on) => {
  const it = world(on)
  it.store = () => new Promise(() => {})
  await ask($)
  const reading = step($, it, [text('One', 1), text('Two', 2), stop])
  for (const n of [1, 2]) {
    await until($, () => it.timers.length === n)
    it.timers[n - 1]?.ring()
  }
  const { chunks, result } = await reading
  expect(chunks).toEqual([text('One', 1), text('Two', 2), stop])
  expect(result).toMatchObject({ answer: 'the answer' })
  expect(it.timers).toHaveLength(2)
})

test('a report stored too late for its own text does not pass for that of the next one', async ($, on) => {
  const it = world(on)
  const keep: (() => void)[] = []
  it.store = next => new Promise(done => { keep.push(() => done(next())) })
  await ask($)
  it.steps.push([text('One', 1), text('Two', 2), stop])
  const stream = open($)
  await stream.next()
  const second = stream.next()
  await until($, () => it.timers.length === 1)
  it.timers[0]?.ring()
  await second
  await until($, () => keep.length === 2)
  keep[0]?.()
  await until($, () => rows(it).length === 1)
  await rest($)
  const last = stream.next()
  await until($, () => it.timers.length === 2)
  expect(it.timers).toHaveLength(2) // the end of the second text waits for its own report
  keep[1]?.()
  expect((await last).value).toEqual(stop)
  expect(rows(it)).toHaveLength(2)
})

test('a report that cannot be stored changes nothing in the turn', async ($, on) => {
  const it = world(on)
  for (const store of [async () => { throw new Error('full') }, async () => ({ deny: 'no' })]) {
    it.store = store
    await ask($)
    const { chunks, result } = await step($, it, [2 * S, text('One'), stop])
    expect(chunks).toEqual([text('One'), stop])
    expect(result).toMatchObject({ answer: 'the answer' })
    expect(await end($)).toMatchObject({ text: 'x' })
  }
  expect(rows(it)).toEqual([])
})

test('a failure of the accounting changes nothing in the turn, and it goes on with the next one', async ($, on) => {
  const it = world(on)
  it.id = ''
  await ask($)
  const { chunks, result } = await step($, it, [text('One'), stop])
  expect(chunks).toEqual([text('One'), stop])
  expect(result).toMatchObject({ answer: 'the answer' })
  await end($)
  expect(rows(it)).toEqual([])
  it.id = 'one'
  await ask($)
  await step($, it, [text('Two'), stop])
  expect(rows(it)).toHaveLength(1)
})

test('every piece of a step goes on as it came, and so does its result, in the main loop and in a subagent', async ($, on) => {
  const it = world(on)
  const pieces: TurnStepChunk[] = [
    thinking, text('One'), { kind: 'tool', index: 2, id: 'x', name: 'Bash' }, { kind: 'input', index: 2, json: '{"command":' }, { kind: 'input', index: 2, json: '"ls"}' }, stop
  ]
  await ask($)
  for (const agentId of [undefined, 'a1']) {
    const { chunks, result } = await step($, it, pieces, agentId)
    expect(chunks).toEqual(pieces)
    expect(result).toEqual({ turnId: 't', index: 0, answer: 'the answer', toolUses: [], stopReason: 'end_turn', usage: null })
  }
})

test('an error of the stream passes through, and the time it took is told', async ($, on) => {
  const it = world(on)
  await ask($)
  it.steps.push([1 * S, thinking, 18 * S, new Error('overloaded')])
  const stream = open($)
  expect((await stream.next()).value).toEqual(thinking)
  await expect(stream.next()).rejects.toThrow('no implementation for turn.step') // what the kit makes of an error beneath
  await end($, 'error')
  expect(rows(it)).toEqual([`» ${stamp(NOW + 19 * S)} · first output · total 19s\n  API wait   1s\n  Thinking   18s`])
})

test('a stream closed early closes the one beneath, and one that ends early is over', async ($, on) => {
  const it = world(on)
  await ask($)
  it.steps.push([thinking, text('One'), stop])
  const stream = open($)
  await stream.next()
  await stream.return(undefined as never)
  await until($, () => it.isClosed)
  expect(it.isClosed).toBe(true)
  it.now += 15 * S // the model is not thinking any more
  await end($, 'aborted')
  expect(rows(it)).toEqual([`» ${stamp(NOW + 15 * S)} · first output · total 15s\n  Other   15s`])
  const { chunks, result } = await step($, it, [])
  expect(chunks).toEqual([])
  expect(result).toMatchObject({ answer: 'the answer' })
})

test('a call returns what it returned beneath, and fails as it failed', async ($, on) => {
  const it = world(on)
  const answers: (ToolCallResult | Error)[] = [
    { result: { stdout: 'a', stderr: '', interrupted: false }, context: ['read this'] }, { deny: 'not that' }, new Error('broken')
  ]
  on('tool.call', () => {
    const answer = answers.shift()
    if (answer instanceof Error || answer === undefined) throw answer
    return answer
  })
  await ask($)
  expect(await bash($, 'a')).toMatchObject({ result: { stdout: 'a' }, context: ['read this'] })
  expect(await bash($, 'b')).toEqual({ deny: 'not that' })
  await expect(bash($, 'c')).rejects.toThrow('no implementation for tool.call') // what the kit makes of an error beneath
  await end($)
  expect(rows(it)).toEqual([`» ${stamp(NOW)} · first output · total <1s\n  Shell #1   <1s  a\n  Shell #2   <1s  b · denied\n  Shell #3   <1s  c · failed`])
})
