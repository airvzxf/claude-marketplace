import { expect, test } from 'claude-code/testing'

import type { Report } from '../types'
import { ask, begin, callOf, clean, close, cut, duration, endOf, enter, finish, hear, layout, nameOf, reportOf, settle, stamp, stoppedIn, taskOf, tasksIn, tell, textOf, wake, widthOf } from './report'
import type { Call, Log } from './report'

const S = 1000
const MIN = 60 * S
const HOUR = 60 * MIN

/** A call that went on from one moment to another, as the hooks tell of it. */
function called (log: Log, tool: string, input: object, from: number, to: number, end?: Call['end']) {
  const call = { ...callOf(tool, input), from, ...(end ? { end } : {}) }
  log.calls.push(call)
  close(log, call, to)
  return call
}

/** The lines of a report as plain text, without its first one. */
const linesOf = (report: Report | undefined) => (report === undefined ? undefined : textOf(report).split('\n').slice(1))

test('a duration has two units, rounded down', () => {
  expect([0, 999, 1000, 59_600, 60 * S, 5 * MIN, 5 * MIN + 12_999, HOUR - 1, HOUR, 22 * HOUR + 32 * MIN + 59 * S].map(duration))
    .toEqual(['<1s', '<1s', '1s', '59s', '1m 0s', '5m 0s', '5m 12s', '59m 59s', '1h 0m', '22h 32m'])
  expect([24 * HOUR - S, 24 * HOUR, 156 * HOUR + 59 * MIN].map(duration)).toEqual(['23h 59m', '1d 0h', '6d 12h'])
  expect(duration(-5000)).toBe('<1s') // the machine's clock was set back
})

test('the date is local, with every part of two digits', () => {
  expect(stamp(new Date(2026, 0, 2, 3, 4, 5).getTime())).toBe('2026-01-02 03:04:05')
  expect(stamp(new Date(2026, 11, 27, 17, 43, 12).getTime())).toBe('2026-12-27 17:43:12')
})

test('a stretch with everything in it tells each thing once, in the fixed order', () => {
  const log = begin('a', 0)
  tell(log, 0)
  tell(log, 0, true)
  wake(log, 10 * S, true)
  enter(log, 'API wait', 11 * S)
  enter(log, 'Thinking', 13 * S)
  enter(log, 'Writing', 23 * S)
  enter(log, undefined, 26 * S)
  called(log, 'Read', { file_path: 'a.ts' }, 26 * S, 28 * S)
  const shell = { ...callOf('Bash', { command: 'make', description: 'Build it' }), from: 28 * S }
  log.calls.push(shell)
  ask(log, 'Bash', [shell], 28 * S)
  hear(log, true, 29 * S)
  hear(log, false, 34 * S)
  settle(log, shell, 34 * S)
  close(log, shell, 40 * S)
  called(log, 'Agent', { description: 'Look for it', prompt: 'x' }, 40 * S, 60 * S)
  called(log, 'AskUserQuestion', { questions: [] }, 60 * S, 70 * S)
  log.tasks.set('t1', { name: 'Background', detail: 'Serve the docs', from: 30 * S })
  finish(log, 't1', 71 * S)
  log.spans.push({ name: 'Compacting', from: 72 * S, to: 76 * S })
  expect(textOf(tell(log, 80 * S)!)).toBe([
    `» ${stamp(80 * S)} · last output 1m 20s ago · total 1m 20s`,
    '  You          10s  until your message',
    '  API wait     2s',
    '  Thinking     10s',
    '  Writing      3s',
    '  Permission   5s   Bash',
    '  Read         2s',
    '  Shell #1     7s   Build it',
    '  Agent #1     20s  Look for it',
    '  Question     10s  until your answer',
    '  Background   41s  Serve the docs',
    '  Compacting   4s',
    '  Other        7s'
  ].join('\n'))
})

test('what woke the session is not always the person', () => {
  const log = begin('a', 0)
  tell(log, 0, true)
  wake(log, 60 * S, false)
  expect(linesOf(tell(log, 60 * S))).toEqual(['  Idle   1m 0s'])
})

test('tools at the same time: one line for each tool, with the time during which one of them ran', () => {
  const log = begin('a', 0)
  called(log, 'Read', {}, 0, 4 * S)
  called(log, 'Grep', {}, 1 * S, 2 * S)
  called(log, 'Read', {}, 1 * S, 5 * S, 'failed')
  called(log, 'Read', {}, 7 * S, 8 * S, 'denied')
  called(log, 'Glob', {}, 8 * S, 8 * S + 999) // under a second
  expect(linesOf(tell(log, 9 * S))).toEqual(['  Read ×3   6s  1 failed, 1 denied', '  Grep      1s', '  Other     2s'])
})

test('what always has a line has it below a second too, and says how it ended', () => {
  const log = begin('a', 0)
  called(log, 'Bash', { command: 'true' }, 0, 5)
  called(log, 'PowerShell', { command: 'x', description: 'Show it' }, 5, 9, 'failed')
  called(log, 'Agent', { description: 'Look' }, 9, 10, 'denied')
  called(log, 'AskUserQuestion', {}, 10, 20)
  called(log, 'AskUserQuestion', {}, 20, 30)
  const report = tell(log, 30, true)
  expect(linesOf(report)).toEqual([
    '  Shell #1      <1s  true',
    '  Shell #2      <1s  Show it · failed',
    '  Agent #1      <1s  Look · denied',
    '  Question #1   <1s  until your answer',
    '  Question #2   <1s  until your answer'
  ])
  expect(report?.lines.map(line => line.isBad ?? false)).toEqual([false, true, true, false, false])
})

test('the wait for a permission is taken off its call, and off none when the call is not sure', () => {
  const sure = begin('a', 0)
  const edit = { ...callOf('Edit', {}), from: 0 }
  sure.calls.push(edit)
  ask(sure, 'Edit', [edit], 0)
  hear(sure, true, 1 * S)
  settle(sure, edit, 21 * S) // it runs: answered, whatever the state of the session says later
  hear(sure, false, 22 * S)
  close(sure, edit, 25 * S)
  expect(linesOf(tell(sure, 25 * S))).toEqual(['  Permission   20s  Edit', '  Edit         5s'])

  const unsure = begin('a', 0)
  const two = ['a', 'b', 'c'].map(command => ({ ...callOf('Bash', { command }), from: 0 }))
  unsure.calls.push(...two)
  ask(unsure, 'Bash', two, 0)
  hear(unsure, true, 1 * S)
  close(unsure, two.pop()!, 5 * S) // not the one that asked: the prompt is still there
  hear(unsure, false, 21 * S)
  two.forEach(call => close(unsure, call, 25 * S))
  expect(linesOf(tell(unsure, 25 * S))).toEqual(['  Permission   20s  Bash', '  Shell #1     25s  a', '  Shell #2     25s  b', '  Shell #3     5s   c'])
})

test('two prompts, one after the other in one wait of the session, are each of their call; one nobody saw is no wait', () => {
  const log = begin('a', 0)
  const bash = { ...callOf('Bash', { command: 'a' }), from: 0 }
  const edit = { ...callOf('Edit', {}), from: 0 }
  log.calls.push(bash, edit)
  ask(log, 'Bash', [bash], 0)
  hear(log, true, 0)
  settle(log, bash, 4 * S)
  close(log, bash, 5 * S)
  ask(log, 'Edit', [edit], 5 * S)
  settle(log, edit, 8 * S)
  close(log, edit, 10 * S)
  hear(log, false, 10 * S)
  const read = { ...callOf('Read', {}), from: 10 * S }
  log.calls.push(read)
  ask(log, 'Read', [read], 10 * S) // a hook answers it
  settle(log, read, 11 * S)
  close(log, read, 12 * S)
  expect(linesOf(tell(log, 12 * S))).toEqual([
    '  Permission   4s  Bash', '  Permission   3s  Edit', '  Shell #1     1s  a', '  Edit         7s', '  Read         2s'
  ])
})

test('a request that nobody saw, of no sure call, is over once a call of its tool runs: the next prompt is not its own', () => {
  const log = begin('a', 0)
  const edits = [1, 2].map(() => ({ ...callOf('Edit', {}), from: 0 }))
  const shell = { ...callOf('Bash', { command: 'make' }), from: 2 * S }
  log.calls.push(...edits, shell)
  ask(log, 'Edit', edits, 0) // a hook answers it
  edits.forEach(edit => settle(log, edit, 1 * S))
  edits.forEach(edit => close(log, edit, 2 * S))
  ask(log, 'Bash', [shell], 2 * S)
  hear(log, true, 2 * S)
  hear(log, false, 8 * S)
  close(log, shell, 9 * S)
  expect(linesOf(tell(log, 9 * S))).toEqual(['  Permission   6s  Bash', '  Edit ×2      2s', '  Shell #1     1s  make'])

  ask(log, 'Edit', edits, 9 * S)
  settle(log, callOf('Read', {}), 10 * S) // another tool: the request still stands
  hear(log, true, 10 * S)
  hear(log, false, 14 * S)
  expect(linesOf(tell(log, 14 * S))).toEqual(['  Permission   4s  Edit', '  Other        1s'])
})

test('a prompt that comes back after another one is still of its call', () => {
  const log = begin('a', 0)
  const edit = { ...callOf('Edit', {}), from: 0 }
  log.calls.push(edit)
  ask(log, 'Edit', [edit], 0)
  hear(log, true, 1 * S)
  hear(log, false, 4 * S)
  hear(log, true, 5 * S)
  settle(log, edit, 7 * S)
  close(log, edit, 8 * S)
  expect(linesOf(tell(log, 8 * S))).toEqual(['  Permission   5s  Edit', '  Edit         3s'])
})

test('a call that was judged and never ran was denied, one that failed before or after failed', () => {
  const call = callOf('Edit', {})
  expect(endOf(call, {})).toBeUndefined()
  expect(endOf(call, {}, 'b1')).toBe('background')
  expect(endOf(call, { isError: true })).toBe('failed') // an input that the tool does not take
  expect(endOf({ ...call, isJudged: true }, { isError: true })).toBe('denied')
  expect(endOf({ ...call, isJudged: true, isRun: true }, { isError: true })).toBe('failed')
  expect(endOf(call, { deny: 'no' })).toBe('denied')
})

test('with more than twelve shells the slowest eleven stay, with their numbers, and one line sums up the rest', () => {
  const log = begin('a', 0)
  // The even ones take a second, the odd ones two: 10 + 10.
  Array.from({ length: 20 }, (_, i) => called(log, 'Bash', { command: `job ${i + 1}` }, i * 10 * S, i * 10 * S + (i % 2 === 0 ? 2 : 1) * S))
  called(log, 'Read', {}, 200 * S, 203 * S)
  const lines = tell(log, 203 * S)!.lines
  expect(lines.map(line => line.name)).toEqual([
    'Shell #1', 'Shell #2', 'Shell #3', 'Shell #5', 'Shell #7', 'Shell #9', 'Shell #11', 'Shell #13', 'Shell #15', 'Shell #17', 'Shell #19',
    '+ 9 more shells', 'Read', 'Other'
  ])
  expect(lines[11]?.ms).toBe(9 * S)

  const twelve = begin('a', 0)
  Array.from({ length: 12 }, (_, i) => called(twelve, 'Bash', { command: 'x' }, i, i + 1))
  expect(tell(twelve, 12)!.lines).toHaveLength(12)
})

test('a call that still runs has its line so far, and goes whole in the report after its end', () => {
  const log = begin('a', 0)
  const read = { ...callOf('Read', {}), from: 2 * S }
  const shell = { ...callOf('Bash', { command: 'make' }), from: 2 * S }
  called(log, 'Bash', { command: 'true' }, 2 * S, 2 * S)
  log.calls.push(read, shell)
  called(log, 'Read', {}, 3 * S, 4 * S, 'failed')
  called(log, 'Bash', { command: 'ls' }, 4 * S, 5 * S)
  const report = tell(log, 10 * S)
  expect(linesOf(report)).toEqual([
    '  Shell #1   <1s  true', '  Read ×2    8s   1 failed, 1 still running', '  Shell #2   8s   make · still running', '  Shell #3   1s   ls', '  Other      2s'
  ])
  expect(report?.lines.map(line => line.isBad ?? false)).toEqual([false, true, false, false, false])
  close(log, read, 10 * S)
  close(log, shell, 30 * S)
  expect(textOf(tell(log, 33 * S)!)).toBe(`» ${stamp(33 * S)} · last output 23s ago · total 33s\n  Read       8s\n  Shell #1   28s  make\n  Other      3s`)
})

test('the end of a turn tells of a command that still runs, however short the stretch', () => {
  const log = begin('a', 0)
  tell(log, 0)
  log.calls.push({ ...callOf('Read', {}), from: 0 })
  expect(tell(log, 1 * S, true)).toBeUndefined()
  log.calls.push({ ...callOf('Bash', { command: 'make' }), from: 0 })
  expect(linesOf(tell(log, 1 * S, true))).toEqual(['  Read       1s  still running', '  Shell #1   1s  make · still running'])
})

test('a task in the background explains nothing of the stretch in which it ends', () => {
  const log = begin('a', 0)
  log.tasks.set('t', { name: 'Background', detail: 'Build it', from: 0 })
  tell(log, 300 * S)
  enter(log, 'Thinking', 300 * S)
  enter(log, undefined, 304 * S)
  finish(log, 't', 309 * S)
  expect(linesOf(tell(log, 310 * S))).toEqual(['  Thinking     4s', '  Background   5m 9s  Build it', '  Other        6s'])
})

test('what the model was doing at a report is split there: each part belongs to one stretch', () => {
  const log = begin('a', 0)
  enter(log, 'Writing', 0)
  expect(linesOf(tell(log, 4 * S))).toEqual(['  Writing   4s'])
  enter(log, undefined, 6 * S)
  expect(linesOf(tell(log, 6 * S))).toEqual(['  Writing   2s'])
})

test('the end of a turn is told when it is long or has something of its own; if not, its time goes on into the next', () => {
  const log = begin('a', 0)
  tell(log, 1 * S)
  enter(log, 'Writing', 1 * S)
  expect(tell(log, 11 * S - 1, true)).toBeUndefined()
  wake(log, 60 * S, true)
  const next = tell(log, 61 * S)!
  expect(next.sinceMs).toBe(60 * S)
  expect(linesOf(next)).toEqual(['  You       49s  until your message', '  Writing   9s', '  Other     1s'])
  expect(tell(log, 71 * S, true)?.sinceMs).toBe(10 * S)
  finish(log, 'unknown', 71 * S)
  log.tasks.set('t', { name: 'Background', from: 0 })
  finish(log, 't', 71 * S)
  expect(linesOf(tell(log, 71 * S, true))).toEqual(['  Background   1m 11s'])
})

test('each "ago" and the first total add up to the last total, and what was told is dropped', () => {
  const log = begin('a', 1000)
  const reports = [3_456, 9_876, 77_777, 1_000_001].map(now => {
    called(log, 'Bash', { command: 'x' }, now - 10, now)
    enter(log, 'Thinking', now)
    return tell(log, now)!
  })
  expect(reports[0]).toEqual({ at: 3_456, totalMs: 2_456, lines: [{ name: 'Shell #1', ms: 10, detail: 'x' }, { name: 'Other', ms: 2_446 }] })
  expect(reports.reduce((sum, { sinceMs, totalMs }) => sum + (sinceMs ?? totalMs), 0)).toBe(reports.at(-1)!.totalMs)
  expect(log.spans).toHaveLength(1) // the thinking that goes on
  expect(log.calls).toHaveLength(0)
})

test('a conversation goes on from its last report', () => {
  const log = begin('b', 500 * S, { at: 100 * S, totalMs: 60 * S, lines: [] })
  wake(log, 500 * S, true)
  expect(textOf(tell(log, 501 * S)!)).toBe(`» ${stamp(501 * S)} · last output 6m 41s ago · total 7m 41s\n  You     6m 40s  until your message\n  Other   1s`)
})

test('what goes to the background is told at its launch and at its end', () => {
  const log = begin('a', 0)
  const call = { ...callOf('Bash', { command: 'serve', description: 'Serve the docs' }), from: 0, end: 'background' as const }
  log.calls.push(call)
  close(log, call, 20, 'b1')
  expect(linesOf(tell(log, 5 * S))).toEqual(['  Shell #1   <1s  Serve the docs · in the background', '  Other      4s'])
  finish(log, 'b1', 9 * S)
  expect(linesOf(tell(log, 9 * S))).toEqual(['  Background   9s  Serve the docs', '  Other        4s'])
  expect(log.tasks.size).toBe(0)
  expect(taskOf('Bash', { backgroundTaskId: 'b1' })).toBe('b1')
  expect(taskOf('Agent', { status: 'async_launched', isAsync: true, agentId: 'a1' })).toBe('a1')
  expect(taskOf('Agent', { status: 'completed', agentId: 'a1' })).toBeUndefined()
  expect(taskOf('Bash', 'Error: Exit code 1')).toBeUndefined()
  expect(stoppedIn('TaskStop', { task_id: 'b1' })).toBe('b1')
  expect(stoppedIn('TaskStop', 'Error: no such task')).toBeUndefined()
})

test('a notice tells the end of a task only by its status', () => {
  const notice = (id: string, rest: string) => `<task-notification>\n<task-id>${id}</task-id>\n${rest}\n</task-notification>`
  expect(tasksIn(`${notice('b1', '<status>completed</status>\n<summary>x</summary>')}\n${notice('b2', '<summary>waits: <status>completed</status></summary>')}`)).toEqual(['b1'])
  expect(tasksIn('no notice')).toEqual([])
})

test('names and details are one line of plain text, whatever the model wrote', () => {
  expect(clean(' a\n\tb\u001b[31m\u0007 \u202ec\ud800 ')).toBe('a b[31m c')
  expect(callOf('Bash', { command: '\n  first \\\n  second' }).detail).toBe('first \\')
  expect(callOf('Bash', { command: 'x', description: ' \n ' }).detail).toBe('x')
  expect(callOf('Bash', { command: 'x'.repeat(5000) }).detail).toHaveLength(300)
  expect(callOf('Read', { description: 'x' }).detail).toBeUndefined()
  expect(nameOf('mcp__claude_ai_Tracker__add_note')).toBe('add_note (Tracker)')
  expect(nameOf('mcp__docs__search')).toBe('search (docs)')
  expect(nameOf('Read')).toBe('Read')
  expect(widthOf(nameOf(`mcp__docs__${'long_'.repeat(20)}`))).toBe(32)
})

test('a tool named as something every object has is a tool like any other', () => {
  const log = begin('a', 0)
  called(log, 'constructor', {}, 0, 2 * S)
  expect(linesOf(tell(log, 2 * S))).toEqual(['  constructor   2s'])
})

test('a text is cut by the columns it takes, not by its characters', () => {
  expect(widthOf('日本語')).toBe(6)
  expect(widthOf('e\u0301')).toBe(1)
  expect(widthOf('🚀')).toBe(2)
  expect(cut('abcdef', 6)).toBe('abcdef')
  expect(cut('abcdef', 5)).toBe('abcd…')
  expect(cut('日本語', 5)).toBe('日本…')
  expect(cut('日本語', 4)).toBe('日…')
  expect(cut('abc', 0)).toBe('')
})

test('every line fits the screen, and how a call ended is the last to go', () => {
  const report: Report = {
    at: 0, sinceMs: 5000, totalMs: 9000,
    lines: [
      { name: 'Shell #1', ms: 200_000, detail: '実行する 全部のテスト before the release', note: 'failed', isBad: true },
      { name: 'Thinking', ms: 4000 }
    ]
  }
  const rows = (columns: number) => layout(report, columns).map(pieces => pieces.map(({ text }) => text).join(''))
  expect(rows(40).slice(1)).toEqual(['  Shell #1   3m 20s  実行する… · failed', '  Thinking   4s'])
  for (let columns = 1; columns < 100; columns++) rows(columns).forEach(row => expect(widthOf(row)).toBeLessThanOrEqual(columns))
  expect(layout(report, 40)[1]?.at(-1)).toEqual({ text: 'failed', tone: 'bad' })
})

test('a saved report is taken only whole', () => {
  const report: Report = { at: 1, sinceMs: 2, totalMs: 3, lines: [{ name: 'Read', ms: 4, detail: 'a', note: 'failed', isBad: true }] }
  expect(reportOf(JSON.parse(JSON.stringify(report)))).toEqual(report)
  expect(reportOf({ at: 1, totalMs: 3, lines: [{ name: 'a\nb', ms: 4 }] })?.lines[0]?.name).toBe('a b')
  for (const bad of [undefined, null, 'x', {}, { ...report, at: 'x' }, { ...report, at: 1e99 }, { ...report, totalMs: null }, { ...report, sinceMs: 'x' }, { ...report, lines: {} }, { ...report, lines: [{ name: 'Read' }] }]) {
    expect(reportOf(bad)).toBeUndefined()
  }
})
