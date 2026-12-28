import type { Line, Report } from '../types'

const SECOND = 1000
// A turn that ends this soon after the last report, with nothing of its own to tell, adds no other: after a short answer it
// would only say how long writing it took.
const QUIET_MS = 10 * SECOND
// With more shells than this in a report, the slowest stay and one line sums up the rest.
const MAX_SHELLS = 12
// What is kept of a text of the model's: more than any screen shows, and far less than a row may hold.
const KEPT = 300
const NAME_COLUMNS = 32

export type Interval = { from: number; to: number }

/** Something that takes time, under the name of its line; `to` is absent while it goes on. */
export type Span = { name: string; detail?: string; from: number; to?: number }

/** What the model does in a step, as the pieces of its response tell. */
export type Phase = 'API wait' | 'Thinking' | 'Writing'

/** A call of a tool. `waits` are the times it waited for a permission; the engine judges a call before it runs it. */
export type Call = Span & {
  waits: Interval[]
  isJudged?: true
  isRun?: true
  end?: 'failed' | 'denied' | 'background' | 'running'
}

/** A request for permission: the tool, its call when that is sure, and since when the person sees it. */
export type Ask = { tool: string; call?: Call; from?: number }

/**
 * The accounts of a conversation since its last report: `from` is the time of that one, or of the first prompt. What a
 * report tells is dropped from here; what still goes on stays for the next.
 */
export type Log = {
  id: string
  startedAt: number
  from: number
  isFirst: boolean
  /** When the last turn ended; absent while one runs. */
  endedAt?: number
  phase?: Span & { name: Phase }
  spans: Span[]
  calls: Call[]
  asks: Ask[]
  isAsking: boolean
  /** The tasks at work in the background, by id: what they are and when they were launched. */
  tasks: Map<string, Span>
}

/** The accounts of a conversation that begins at `at`, or that goes on from its last saved report. */
export const begin = (id: string, at: number, last?: Report): Log => ({
  id,
  startedAt: last === undefined ? at : last.at - last.totalMs,
  from: last?.at ?? at,
  isFirst: last === undefined,
  endedAt: last?.at,
  spans: [],
  calls: [],
  asks: [],
  isAsking: false,
  tasks: new Map()
})

/** A turn begins: the time since the last one ended was a wait for the person, or for whatever else woke the session. */
export function wake (log: Log, at: number, isPerson: boolean) {
  if (log.endedAt !== undefined) log.spans.push({ name: isPerson ? 'You' : 'Idle', from: log.endedAt, to: at })
  log.endedAt = undefined
}

/** The model goes on to another phase, or its response is over. */
export function enter (log: Log, name: Phase | undefined, now: number) {
  if (log.phase !== undefined) log.phase.to = now
  log.phase = name === undefined ? undefined : { name, from: now }
  if (log.phase !== undefined) log.spans.push(log.phase)
}

/** The phase after a piece of the response; the engine's own pieces change none. */
export function phaseAfter (kind: 'engine' | 'thinking' | 'text' | 'tool' | 'input' | 'stop', phase: Phase | undefined): Phase | undefined {
  if (kind === 'engine') return phase
  return kind === 'stop' ? undefined : kind === 'thinking' ? 'Thinking' : 'Writing'
}

/** The wait for an answer is over: it is told as such, and taken off the call that asked. */
function answer (log: Log, { tool, call, from }: Ask, now: number) {
  if (from === undefined) return // nobody saw it: a rule, a hook or a classifier answered
  log.spans.push({ name: 'Permission', detail: nameOf(tool), from, to: now })
  call?.waits.push({ from, to: now })
}

/** Something asks for permission; `calls` are those that may be the one, and only a single one is sure. */
export function ask (log: Log, tool: string, calls: Call[], now: number) {
  log.asks.push({ tool, call: calls.length === 1 ? calls[0] : undefined, from: log.isAsking ? now : undefined })
}

/** The session starts, or stops, waiting at a prompt for permission; a call that still has not run may have to ask again. */
export function hear (log: Log, isAsking: boolean, now: number) {
  log.isAsking = isAsking
  if (isAsking) return log.asks.forEach(asked => (asked.from ??= now))
  log.asks.forEach(asked => answer(log, asked, now))
  log.asks = log.asks.filter(({ call }) => call !== undefined).map(asked => ({ ...asked, from: undefined }))
}

/**
 * A call runs, or is over: it asks for nothing any more, whatever the session's state still says. Nor does a request that may
 * have been its own and that nobody saw: left here, the prompt of another tool would pass for its own.
 */
export function settle (log: Log, call: Call, now: number) {
  log.asks.filter(asked => asked.call === call).forEach(asked => answer(log, asked, now))
  const isUnseen = (asked: Ask) => asked.call === undefined && asked.from === undefined && asked.tool === call.name
  log.asks = log.asks.filter(asked => asked.call !== call && !isUnseen(asked))
}

/** A call is over; `task` is what it left in the background. */
export function close (log: Log, call: Call, now: number, task?: string) {
  settle(log, call, now)
  call.to = now
  if (task !== undefined) log.tasks.set(task, { name: 'Background', detail: call.detail, from: call.from })
}

/** A task in the background is over; one that this conversation did not launch is nothing to it. */
export function finish (log: Log, id: string, now: number) {
  const task = log.tasks.get(id)
  if (task !== undefined) log.spans.push({ ...task, to: now })
  log.tasks.delete(id)
}

// The tools whose calls have a line each, and are told however short they are.
const KINDS = new Map([['Bash', 'Shell'], ['PowerShell', 'Shell'], ['Agent', 'Agent'], ['AskUserQuestion', 'Question']])
const ALWAYS = new Set(['Permission', 'Background'])

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)

/** One line of plain text, for the screen: no control, format or half characters, nor the selectors that change a width. */
export const clean = (text: string) =>
  text.slice(0, KEPT).replace(/\s+/g, ' ').replace(/[\p{Cc}\p{Cf}\p{Cs}\ufe0e\ufe0f]/gu, '').trim()

/** The tool's name as a line shows it: `mcp__claude_ai_Tracker__add_note` is `add_note (Tracker)`. */
export function nameOf (tool: string) {
  const [, server, name] = /^mcp__(?:claude_ai_|plugin_)?(.+?)__(.+)$/.exec(tool) ?? []
  return cut(clean(name === undefined ? tool : `${name} (${server})`), NAME_COLUMNS)
}

/** A call from its input: what the model says a command or an agent is for, else the first line of the command. */
export function callOf (tool: string, input: unknown): Call {
  const { description, command } = isRecord(input) ? input : {}
  const kind = KINDS.get(tool)
  const told = typeof description === 'string' ? clean(description) : ''
  const detail = kind === 'Question' ? 'until your answer' : told || (typeof command === 'string' ? clean(command.trim().split('\n', 1)[0] ?? '') : '')
  return { name: tool, from: 0, waits: [], ...(kind !== undefined && detail ? { detail } : {}) }
}

/** What a call left in the background, by its task's id: a command, also one moved there halfway, or an agent. */
export function taskOf (tool: string, result: unknown) {
  if (!isRecord(result)) return undefined
  const isAgent = KINDS.get(tool) === 'Agent' && result.status === 'async_launched'
  const id = isAgent ? result.agentId : KINDS.get(tool) === 'Shell' ? result.backgroundTaskId : undefined
  return typeof id === 'string' ? id : undefined
}

/** The task that a call stopped: no notice of its end comes. */
export const stoppedIn = (tool: string, result: unknown) =>
  (tool === 'TaskStop' && isRecord(result) && typeof result.task_id === 'string' ? result.task_id : undefined)

/** How a call ended. One that the engine judged and that never ran was refused; an error before that is one of its input. */
export function endOf (call: Call, { deny, isError }: { deny?: string; isError?: boolean }, task?: string): Call['end'] {
  if (deny !== undefined || (isError && call.isJudged && !call.isRun)) return 'denied'
  return isError ? 'failed' : task === undefined ? undefined : 'background'
}

/** The tasks whose end a text of the engine tells: other notices of a task have no `<status>`, and what follows `<summary>` is not the engine's. */
export const tasksIn = (text: string) =>
  [...text.matchAll(/<task-notification>[^]*?<\/task-notification>/g)].flatMap(([notice]) => {
    const [head = ''] = notice.split('<summary>', 1)
    const id = /<task-id>([^<]+)<\/task-id>/.exec(head)?.[1]
    return id !== undefined && head.includes('<status>') ? [id] : []
  })

/** How long at least one of the intervals lasted: what two of them share counts once. */
function lengthOf (intervals: Interval[]) {
  let length = 0
  let end = -Infinity
  for (const { from, to } of [...intervals].sort((a, b) => a.from - b.from)) {
    length += Math.max(0, to - Math.max(from, end))
    end = Math.max(end, to)
  }
  return length
}

/** The intervals a call was at work: its own, less its waits for a permission. */
function workOf ({ from, to, waits }: Done<Call>): Interval[] {
  const starts = [from, ...waits.map(wait => wait.to)]
  const ends = [...waits.map(wait => wait.from), to]
  return starts.map((start, i) => ({ from: start, to: ends[i] ?? to }))
}

type Done<T extends Span> = T & { to: number }
const isDone = <T extends Span>(span: T): span is Done<T> => span.to !== undefined

/** The items by key, in the order in which each key came first. */
function groups<T> (items: T[], keyOf: (item: T, i: number) => string) {
  const found = new Map<string, T[]>()
  items.forEach((item, i) => {
    const key = keyOf(item, i)
    found.set(key, [...(found.get(key) ?? []), item])
  })
  return [...found.values()]
}

const times = (name: string, n: number) => (n > 1 ? `${name} ×${n}` : name)

const NOTES = [['failed', 'failed'], ['denied', 'denied'], ['background', 'in the background'], ['running', 'still running']] as const

/** How the calls of a line ended, or that they have not: nothing for those that went well. */
function noteOf (calls: Call[]): Pick<Line, 'note' | 'isBad'> {
  const notes = NOTES.flatMap(([end, said]) => {
    const n = calls.filter(call => call.end === end).length
    return n === 0 ? [] : [calls.length > 1 ? `${n} ${said}` : said]
  })
  const isBad = calls.some(({ end }) => end === 'failed' || end === 'denied')
  return { ...(notes.length > 0 ? { note: notes.join(', ') } : {}), ...(isBad ? { isBad } : {}) }
}

/** The lines of the tools, in the order they began. */
function linesOfCalls (calls: Done<Call>[]): Line[] {
  const seen = new Map<string, number>()
  const rows = groups(calls, ({ name }, i) => (KINDS.has(name) ? `${i}` : name)).map(group => {
    const [{ name: tool, detail }] = group as [Done<Call>]
    const kind = KINDS.get(tool)
    const n = (seen.get(kind ?? tool) ?? 0) + 1
    seen.set(kind ?? tool, n)
    const name = kind === undefined ? times(nameOf(tool), group.length) : `${kind} #${n}`
    return { kind, line: { name, ms: lengthOf(group.flatMap(workOf)), ...(detail ? { detail } : {}), ...noteOf(group) } }
  }).filter(({ kind, line }) => kind !== undefined || line.ms >= SECOND)
  if (seen.get('Question') === 1) rows.forEach(({ kind, line }) => { if (kind === 'Question') line.name = kind })

  const shells = rows.filter(row => row.kind === 'Shell')
  const kept = shells.length > MAX_SHELLS ? [...shells].sort((a, b) => b.line.ms - a.line.ms).slice(0, MAX_SHELLS - 1) : shells
  const rest = shells.filter(row => !kept.includes(row))
  const lastKept = rows.findLastIndex(row => kept.includes(row))
  const more: Line = { name: `+ ${rest.length} more shells`, ms: rest.reduce((sum, { line }) => sum + line.ms, 0) }
  return rows.flatMap((row, i) => (rest.includes(row) ? [] : i === lastKept && rest.length > 0 ? [row.line, more] : [row.line]))
}

/** The lines of a stretch, in the order they are always told; `other` is what none of them explains. */
function linesOf (spans: Done<Span>[], calls: Done<Call>[], other: number): Line[] {
  const long = (name: string, ms: number, detail?: string): Line[] => (ms >= SECOND ? [{ name, ms, ...(detail ? { detail } : {}) }] : [])
  const named = (name: string) => spans.filter(span => span.name === name)
  return [
    ...long('You', lengthOf(named('You')), 'until your message'),
    ...['Idle', 'API wait', 'Thinking', 'Writing'].flatMap(name => long(name, lengthOf(named(name)))),
    ...groups(named('Permission'), ({ detail = '' }) => detail).map(group => ({ name: 'Permission', ms: lengthOf(group), detail: group[0]?.detail ?? '' })),
    ...linesOfCalls(calls),
    ...named('Background').map(({ name, detail, from, to }) => ({ name, ms: lengthOf([{ from, to }]), ...(detail ? { detail } : {}) })),
    ...long('Compacting', lengthOf(named('Compacting'))),
    ...long('Other', other)
  ]
}

/**
 * The report of the stretch that ends now, and the start of the next one. At the end of a turn (`isEnd`) there is none when
 * the stretch is short and has nothing that is always told: its time then goes on into the next.
 */
export function tell (log: Log, now: number, isEnd = false): Report | undefined {
  enter(log, isEnd ? undefined : log.phase?.name, now) // what the model has done until now belongs to this stretch
  if (isEnd) {
    hear(log, false, now)
    log.endedAt = now
  }
  const spans = log.spans.filter(isDone)
  const calls = log.calls.map((call): Done<Call> => (isDone(call) ? call : { ...call, to: now, end: 'running' }))
  const isWorthy = spans.some(({ name }) => ALWAYS.has(name)) || calls.some(({ name }) => KINDS.has(name))
  if (isEnd && now - log.from < QUIET_MS && !isWorthy) return undefined
  // Nobody waits for a task in the background, so it explains nothing of the stretch.
  const explained = lengthOf([...log.spans.filter(({ name }) => name !== 'Background'), ...calls]
    .map(({ from, to }) => ({ from: Math.max(from, log.from), to: Math.min(to ?? now, now) })))
  const report: Report = {
    at: now,
    ...(log.isFirst ? {} : { sinceMs: Math.max(0, now - log.from) }),
    totalMs: Math.max(0, now - log.startedAt),
    lines: linesOf(spans, calls, now - log.from - explained)
  }
  log.spans = log.spans.filter(span => !isDone(span))
  log.calls = log.calls.filter(call => !isDone(call))
  log.from = now
  log.isFirst = false
  return report
}

/** The report that a row holds, undefined when it is not one: another version may have written it, or a hand. */
export function reportOf (data: unknown): Report | undefined {
  if (!isRecord(data) || !Array.isArray(data.lines)) return undefined
  const { at, sinceMs, totalMs } = data
  if (!isNumber(at) || Number.isNaN(new Date(at).getTime()) || !isNumber(totalMs)) return undefined
  if (sinceMs !== undefined && !isNumber(sinceMs)) return undefined
  const lines = data.lines.flatMap((line: unknown): Line[] => {
    if (!isRecord(line) || typeof line.name !== 'string' || !isNumber(line.ms)) return []
    const { name, ms, detail, note, isBad } = line
    return [{
      name: clean(name),
      ms,
      ...(typeof detail === 'string' ? { detail: clean(detail) } : {}),
      ...(typeof note === 'string' ? { note: clean(note) } : {}),
      ...(isBad === true ? { isBad } : {})
    }]
  })
  return lines.length === data.lines.length ? { at, ...(sinceMs === undefined ? {} : { sinceMs }), totalMs, lines } : undefined
}

/** "6d 12h", "22h 32m", "5m 0s", "58s", "<1s". */
export function duration (ms: number) {
  const seconds = Math.floor(ms / SECOND)
  if (seconds < 1) return '<1s'
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ${minutes % 60}m`
  return `${Math.floor(hours / 24)}d ${hours % 24}h`
}

const two = (n: number) => String(n).padStart(2, '0')

/** "2026-12-27 17:43:12", in the local time zone. */
export function stamp (ms: number) {
  const date = new Date(ms)
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`
}

const WIDE = /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}/u
const NARROW = /[\p{Mn}\p{Me}]/u
const widthOfOne = (char: string) => (NARROW.test(char) ? 0 : WIDE.test(char) ? 2 : 1)

/** Columns a text takes: two for a wide character (Chinese, an emoji), none for a mark on the one before. */
export const widthOf = (text: string) => [...text].reduce((sum, char) => sum + widthOfOne(char), 0)

/** The text, or as much of it as fits in the columns with an ellipsis. */
export function cut (text: string, columns: number) {
  if (widthOf(text) <= columns) return text
  if (columns < 1) return ''
  let kept = ''
  let room = columns - 1
  for (const char of text) {
    room -= widthOfOne(char)
    if (room < 0) break
    kept += char
  }
  return `${kept.trimEnd()}…`
}

/** A part of a line of the screen: the mark and the time, what is dim, or what went wrong. */
export type Piece = { text: string; tone: 'mark' | 'dim' | 'bad' }

const pad = (text: string, columns: number) => text + ' '.repeat(Math.max(0, columns - widthOf(text)))

/** The pieces that fit in the columns, the last one cut. */
function fit (pieces: Piece[], columns: number) {
  let room = columns
  return pieces.flatMap(piece => {
    const text = cut(piece.text, room)
    room = text === piece.text ? room - widthOf(text) : 0
    return text ? [{ ...piece, text }] : []
  })
}

/** The report line by line, each of one row of that many columns: only its detail is cut, while there is room for the rest. */
export function layout ({ at, sinceMs, totalMs, lines }: Report, columns = Infinity): Piece[][] {
  const since = sinceMs === undefined ? 'first output' : `last output ${duration(sinceMs)} ago`
  const names = Math.max(0, ...lines.map(line => widthOf(line.name)))
  const spent = Math.max(0, ...lines.map(line => duration(line.ms).length))
  const rows = lines.map(({ name, ms, detail = '', note = '', isBad }): Piece[] => {
    const start = `  ${pad(name, names)}   ${pad(duration(ms), spent)}  `
    const shown = cut(detail, columns - widthOf(start) - (note ? widthOf(` · ${note}`) : 0))
    if (!note) return [{ text: (start + shown).trimEnd(), tone: 'dim' }]
    return [{ text: `${start}${shown}${shown ? ' · ' : ''}`, tone: 'dim' }, { text: note, tone: isBad ? 'bad' : 'dim' }]
  })
  const head: Piece[] = [{ text: `» ${stamp(at)}`, tone: 'mark' }, { text: ` · ${since} · total ${duration(totalMs)}`, tone: 'dim' }]
  return [head, ...rows].map(pieces => fit(pieces, columns))
}

/** The whole report as plain text. */
export const textOf = (report: Report) => layout(report).map(pieces => pieces.map(({ text }) => text).join('')).join('\n')
