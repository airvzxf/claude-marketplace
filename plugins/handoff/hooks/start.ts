import type { Start } from '../types'

// What a session started with, kept apart from the engine so it can be tested alone: the context of its first response, plus
// what reading the handoffs that it claimed added. The size after the reading would not do: in a session that worked before it
// resumed one, that work is no start.

/** What a call read of a claimed handoff: the name of its file, the last line, and how many it has, when the engine said them. */
export type Page = { name: string; end: number | undefined; total?: number }
/** What a look needs of the event that brings it: only a tool call has the last three. */
export type Look = { session_id: string; tool_name?: string; tool_input?: unknown; tool_response?: unknown }

export const NO_START: Start = { added: 0, read: {} }

const isSize = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0

/** What was kept, when it is a start; an empty one for anything else, as the transcript is a file that anybody can change. */
export function startIn (value: unknown): Start {
  const { first, added, open, read, lines = {} } = (value ?? {}) as Partial<Start> // a state of 0.11.0 has no `lines`
  const areSizes = (sizes: unknown) => typeof sizes === 'object' && sizes !== null && Object.values(sizes).every(isSize)
  const isStart = isSize(first) && isSize(added) && (open === undefined || isSize(open)) && areSizes(read) && areSizes(lines)
  return isStart ? value as Start : NO_START
}

/** The page of a handoff claimed by this session that a call read; undefined for any other call. */
export function pageOf ({ session_id: id, tool_name: tool, tool_input: input, tool_response: response }: Look): Page | undefined {
  const path = tool === 'Read' ? String((input as { file_path?: unknown } | undefined)?.file_path) : ''
  const [, name, claimedBy] = /[\\/]claude-handoffs[\\/](?:.*[\\/])?([^\\/]+\.claimed-([^\\/]+)\.md)$/.exec(path) ?? []
  if (!name || claimedBy !== id.slice(0, 8)) return undefined
  const { startLine, numLines, totalLines } =
    (response as { file?: { startLine?: unknown; numLines?: unknown; totalLines?: unknown } } | undefined)?.file ?? {}
  const hasLines = typeof startLine === 'number' && typeof numLines === 'number'
  const end = hasLines ? (numLines > 0 ? startLine + numLines - 1 : 0) : undefined
  return { name, end, ...hasLines && typeof totalLines === 'number' ? { total: totalLines } : {} }
}

/**
 * The start after a look at a context of `tokens`, right after `page` was read, if one was; the same object when nothing
 * changed. The size is the one of the last response, so a page is in it only from the next one on: a reading is open until the
 * size is another one, and what it grew is what the page added. Two pages of one response are so one reading.
 */
export function lookAt (start: Start, tokens: number, page?: Page): Start {
  let now = start
  if (now.open !== undefined && now.open !== tokens) {
    const { open, ...rest } = now
    now = { ...rest, added: now.added + Math.max(0, tokens - open) }
  }
  // The smallest one: right after a compaction the size may still be that of before.
  if (sizeOf(now) === undefined && (now.first ?? Infinity) > tokens) now = { ...now, first: tokens }
  // A page read again is not start: only one with lines past the furthest one, or the first without its lines.
  const furthest = page && now.read[page.name]
  if (page && (page.end === undefined ? furthest === undefined : page.end > (furthest ?? 0))) {
    const lines = page.total === undefined ? {} : { lines: { ...now.lines, [page.name]: page.total } }
    now = { ...now, open: tokens, read: { ...now.read, [page.name]: page.end ?? 0 }, ...lines }
  }
  return now
}

/** The size that the session started with; undefined when it read no handoff, however large its first response was. */
export const sizeOf = ({ first, added, read }: Start) =>
  first !== undefined && Object.keys(read).length ? first + added : undefined
