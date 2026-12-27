import { expect, test } from 'claude-code/testing'
import { lookAt, NO_START, type Page, pageOf, sizeOf, startIn } from './start'
import type { Start } from '../types'

const ID = 'bbbbbbbb-1111-2222-3333-444444444444'
const NAME = '20261220-120000-aaaaaaaa.claimed-bbbbbbbb.md'
const PATH = `/state/claude-handoffs/-work-app/archive/${NAME}`
const page = (end: number | undefined, name = NAME): Page => ({ name, end })
/** The start after these looks, each one a context size and the page read right before it, if any. */
const after = (looks: readonly (readonly [tokens: number, page?: Page])[], start: Start = NO_START) =>
  looks.reduce((now, [tokens, read]) => lookAt(now, tokens, read), start)

test('start: the first response, plus what the page added to the next one', async () => {
  const open = after([[30_000], [35_000, page(900)]])
  expect(open).toEqual({ first: 30_000, added: 0, open: 35_000, read: { [NAME]: 900 } })
  const closed = after([[205_000]], open)
  expect(closed).toEqual({ first: 30_000, added: 170_000, read: { [NAME]: 900 } })
  expect(sizeOf(closed)).toBe(200_000)
  // What comes later is work.
  expect(after([[300_000], [400_000]], closed)).toBe(closed)
})

test('start: three pages in three responses add up, and the work between two of them does not count', async () => {
  expect(sizeOf(after([[30_000], [31_000, page(300)], [81_000, page(600)], [131_000, page(900)], [181_000]]))).toBe(180_000)
  expect(sizeOf(after([[30_000], [31_000, page(300)], [81_000], [95_000], [100_000, page(900)], [150_000], [400_000]]))).toBe(130_000)
})

test('start: the pages of one response are one reading, whichever ends first', async () => {
  for (const ends of [[300, 600, 900], [900, 600, 300], [600, 900, 300]]) {
    const open = after([[30_000], ...ends.map(end => [31_000, page(end)] as const)])
    expect([open.open, open.read]).toEqual([31_000, { [NAME]: 900 }])
    expect(sizeOf(after([[131_000], [150_000]], open))).toBe(130_000)
  }
})

test('start: a page read again is not start, but one with lines past the furthest one is', async () => {
  const read = after([[30_000], [31_000, page(500)], [81_000]])
  for (const end of [100, 499, 500, 0]) expect(after([[90_000, page(end)], [140_000]], read)).toBe(read)
  expect(sizeOf(after([[90_000, page(501)], [100_000]], read))).toBe(90_000)
})

test('start: two handoffs count, each one by its own lines, read together or not', async () => {
  const other = '20261219-120000-cccccccc.claimed-bbbbbbbb.md'
  const together = after([[30_000], [31_000, page(900)], [31_000, page(200, other)], [131_000]])
  expect(together).toEqual({ first: 30_000, added: 100_000, read: { [NAME]: 900, [other]: 200 } })
  expect(sizeOf(after([[30_000], [31_000, page(900)], [81_000], [90_000, page(200, other)], [100_000]]))).toBe(90_000)
})

test('start: a page whose lines nobody told counts once for each file', async () => {
  const read = after([[30_000], [31_000, page(undefined)], [81_000]])
  expect(sizeOf(read)).toBe(80_000)
  expect(after([[90_000, page(undefined)], [140_000]], read)).toBe(read)
  expect(sizeOf(after([[90_000, page(undefined, 'x.claimed-bbbbbbbb.md')], [100_000]], read))).toBe(90_000)
})

test('start: the first response is the smallest one seen until a handoff is read, and no start without one', async () => {
  const before = after([[380_000], [30_000], [180_000]]) // the first figure is still that of before a compaction
  expect(before).toEqual({ first: 30_000, added: 0, read: {} })
  expect(sizeOf(before)).toBe(undefined)
  // After 150k of work, the same start as in a fresh session.
  const read = after([[180_000, page(900)], [286_000]], before)
  expect(sizeOf(read)).toBe(136_000)
  expect(after([[20_000]], read)).toBe(read)
})

test('start: the lines that a handoff had when it was read are kept with its furthest line', async () => {
  const other = '20261219-120000-cccccccc.claimed-bbbbbbbb.md'
  const read = after([[30_000], [31_000, { ...page(500), total: 900 }], [31_000, { ...page(9, other), total: 9 }], [81_000, { ...page(900), total: 900 }], [120_000]])
  expect(read).toEqual({ first: 30_000, added: 89_000, read: { [NAME]: 900, [other]: 9 }, lines: { [NAME]: 900, [other]: 9 } })
  expect(after([[121_000, { ...page(100), total: 902 }], [122_000]], read)).toBe(read) // it grew, and nothing new of it was read
  expect(after([[121_000, { ...page(902), total: 902 }]], read).lines).toEqual({ [NAME]: 902, [other]: 9 })
})

test('start: a context that shrinks during a reading takes nothing away', async () => {
  expect(sizeOf(after([[30_000], [100_000, page(900)], [60_000], [90_000]]))).toBe(30_000)
})

test('start: a call reads a page only with `Read`, of a handoff that this session claimed', async () => {
  const call = (over = {}) => pageOf({
    session_id: ID, tool_name: 'Read', tool_input: { file_path: PATH }, tool_response: { type: 'text', file: { startLine: 301, numLines: 300, totalLines: 900 } }, ...over
  })
  expect(call()).toEqual({ name: NAME, end: 600, total: 900 })
  expect(call({ tool_response: { file: { startLine: 301, numLines: 300, totalLines: 'x' } } })).toEqual({ name: NAME, end: 600 })
  expect(call({ tool_input: { file_path: `C:\\state\\claude-handoffs\\x\\archive\\${NAME}` } })).toEqual({ name: NAME, end: 600, total: 900 })
  expect(call({ tool_response: { file: { startLine: 5000, numLines: 0, totalLines: 900 } } })).toEqual({ name: NAME, end: 0, total: 900 })
  for (const tool_response of [undefined, null, 'text', {}, { type: 'file_unchanged', file: { filePath: PATH } }, { file: { startLine: '1', numLines: 9 } }]) {
    expect(call({ tool_response })).toEqual({ name: NAME, end: undefined })
  }
  for (const path of ['/state/claude-handoffs/-work-app/20261220-120000-aaaaaaaa.md', PATH.replace('claimed-bbbbbbbb', 'claimed-dddddddd'),
    '/state/claude-handoffs/-work-app/20261220-120000-bbbbbbbb.md', `/work/app/${NAME}`, `${PATH}.tmp`, `${PATH}/x.md`]) {
    expect(call({ tool_input: { file_path: path } })).toBe(undefined)
  }
  for (const over of [{ tool_name: 'Bash', tool_input: { command: `cat ${PATH}` } }, { tool_name: 'Write' }, { tool_name: undefined }, { tool_input: undefined }]) {
    expect(call(over)).toBe(undefined)
  }
})

test('start: what was kept counts only with the shape of a start', async () => {
  const kept = { first: 30_000, added: 0, open: 31_000, read: { [NAME]: 900 } }
  expect(startIn(kept)).toBe(kept) // as 0.11.0 kept it
  const now = { ...kept, lines: { [NAME]: 900 } }
  expect(startIn(now)).toBe(now)
  for (const other of [undefined, null, true, 7, 'x', [], {}, NO_START, { ...kept, first: '30' }, { ...kept, first: undefined }, { ...kept, added: NaN },
    { ...kept, added: -1 }, { ...kept, open: null }, { ...kept, read: null }, { ...kept, read: { [NAME]: 'all' } }, { first: 1, added: 0 },
    { ...kept, lines: null }, { ...kept, lines: 9 }, { ...kept, lines: { [NAME]: '900' } }]) {
    expect(startIn(other)).toBe(NO_START)
  }
})
