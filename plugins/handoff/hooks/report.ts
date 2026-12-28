import type { SessionContextBreakdown } from 'claude-code'
import { FACTS } from './facts'
import { type Limits, limitsFrom, section } from './guard'
import { type Question, questionsOf } from './questions'
import { sharesResets, type Window } from './quota'
import { continueAlone } from './rotate'
import type { Look } from './start'
import type { Loaded, Report, Start } from '../types'

// What the two reports of a session say, kept apart from the engine so it can be tested alone: what its context is made of when
// it has read the handoff that it resumed, and when it has written its own. Only the person sees them. A size is real when it is
// the difference between two responses; what the engine estimates is told only for what was there before the first one.

export const NO_REPORT: Report = {}

const isSize = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
const areSizes = (value: unknown) => isRecord(value) && Object.values(value).every(isSize)

/** What was kept, when it is of the reports; an empty one for anything else, as the transcript is a file that anybody can change. */
export function reportIn (value: unknown): Report {
  if (!isRecord(value)) return NO_REPORT
  const { loaded, usage, skill, started, ended } = value
  const maybe = (one: unknown, is: (one: unknown) => boolean) => one === undefined || is(one)
  const isWindow = (one: unknown) => isRecord(one) && typeof one.kind === 'string' && isSize(one.percent) && maybe(one.resetsAt, isSize)
  const isReport = maybe(loaded, one => isRecord(one) && [one.total, one.skills, one.tools].every(isSize) && areSizes(one.parts) && areSizes(one.plugins)) &&
    maybe(usage, one => isRecord(one) && typeof one.account === 'string' && maybe(one.cost, isSize) && Array.isArray(one.windows) && one.windows.every(isWindow)) &&
    maybe(skill, one => isRecord(one) && isSize(one.before) && maybe(one.at, isSize)) &&
    maybe(started, one => isRecord(one) && [one.tokens, one.handoffs, one.bytes, one.facts].every(isSize) && maybe(one.read, isSize)) &&
    [value.skillTokens, value.closing].every(one => maybe(one, isSize)) && maybe(ended, one => typeof one === 'string') &&
    [value.isResume, value.isCompacted].every(one => maybe(one, flag => flag === true))
  return isReport ? value as Report : NO_REPORT
}

/** What the reports keep of the context at the first prompt. */
export function loadedOf ({ categories, totalTokens, mcpTools, skills }: SessionContextBreakdown): Loaded {
  const sums = (pairs: (readonly [string | undefined, number])[]) => {
    const all = new Map<string, number>()
    for (const [name, tokens] of pairs) if (name) all.set(name, (all.get(name) ?? 0) + tokens)
    return Object.fromEntries(all)
  }
  const ofSkills = (skills?.skillFrontmatter ?? []).filter(({ pluginName }) => pluginName).map(({ pluginName, tokens }) => [pluginName, tokens] as const)
  // A tool that loads on demand is not in the context yet.
  const ofTools = mcpTools.filter(({ isLoaded }) => isLoaded).map(({ serverName, tokens }) => [/^plugin:([^:]+):/.exec(serverName)?.[1], tokens] as const)
    .filter(([plugin]) => plugin)
  return {
    total: totalTokens,
    parts: sums(categories.filter(({ kind }) => kind === 'used').map(({ id, tokens }) => [id, tokens])),
    plugins: sums([...ofSkills, ...ofTools]),
    skills: ofSkills.length,
    tools: ofTools.length
  }
}

/**
 * What is kept after a look at a context of `tokens`; the same object when nothing changed. The text of the skill is in the size
 * from the first response after it. The call that ran it is of the response before, whose size may have come only with it.
 */
export function seenAt (report: Report, tokens: number, windows: Window[], isSkillCall: boolean): Report {
  let now = report
  if (now.skill && now.skill.at !== tokens) {
    const { skill, ...rest } = now
    const added = tokens - skill!.before
    now = isSkillCall ? { ...now, skill: { ...skill!, at: tokens } } : added > 0 ? { ...rest, skillTokens: added } : rest
  }
  // A Claude Code that has just opened may not know them yet at the first prompt.
  if (now.usage && !now.usage.windows.length && windows.length) now = { ...now, usage: { ...now.usage, windows } }
  return now
}

/** Whether the skill's text was asked for to resume a handoff; without arguments it writes one. */
export const isResumeRun = (text: string) => /^Arguments: `\s*resume\b/m.test(text)

/**
 * What is kept after a call that left the handoff of the session new or changed, at a context of `tokens`: its closing begins
 * there, unless the skill ran to write it. A run from before the start was to resume, though it did not say it.
 */
export function closingAt (report: Report, tokens: number): Report {
  const { closing = -1, started, isCompacted } = report
  return closing >= (isCompacted ? 0 : started?.tokens ?? 0) ? report : { ...report, closing: tokens }
}

/** What is left after a compaction: the sizes of then and those of now do not add up. The same object when nothing changed. */
export function compacted (report: Report): Report {
  const { skill, closing, ...others } = report
  return report.isCompacted && !skill && closing === undefined ? report : { ...others, isCompacted: true }
}

/** Text from outside, such as what the model wrote, in one line: a control character would move or color the terminal. */
const plain = (text: string) => text.replace(/[\p{C}\p{Z}]+/gu, ' ').trim()
const NAME_LENGTH = 40
const cut = (text: string, length: number) => {
  const letters = [...text]
  return letters.length > length ? `${letters.slice(0, length - 1).join('')}…` : text
}

/** What tells a tool call in the list of steps; undefined for a look that is not of one. */
export function stepName ({ tool_name: tool, tool_input: input }: Look): string | undefined {
  if (!tool) return undefined
  const text = (key: string) => {
    const value = isRecord(input) ? input[key] : undefined
    return typeof value === 'string' ? plain(value.slice(0, 1000)) : ''
  }
  const quoted = (words: string) => words && `"${cut(words, NAME_LENGTH - tool.length - 3)}"`
  const file = tool === 'Read' || tool === 'Edit' || tool === 'Write' ? text('file_path').split(/[\\/]/).at(-1)! : ''
  const what = tool === 'Bash' ? quoted(text('description')) || text('command')
    : tool === 'Agent' ? quoted(text('description')) : tool === 'Skill' ? text('skill') : file
  return cut(plain(`${tool} ${what}`), NAME_LENGTH)
}

/** What the context grew from one response to the next, up to a size of `at`. */
type Step = { name: string; tokens: number; at: number }
export type Steps = {
  /** The last response, none before the first look; and since then: the calls, how many read a claimed handoff, and a prompt. */
  tokens?: number
  calls: readonly string[]
  pages: number
  hasPrompt?: boolean
  /** Whether what those calls add will count as the reading of the handoff, and how many that read something else already did. */
  isReading?: boolean
  others: number
  /** The steps worth telling, and the size where the list begins. */
  list: readonly Step[]
  from?: number
  /** Whether it begins there because the size went down, not because the plugin was loaded then. */
  isAnew?: boolean
}
export const NO_STEPS: Steps = { calls: [], pages: 0, others: 0, list: [] }
const MIN_STEP = 1000

/**
 * The steps after a look at a context of `tokens`, right after `call` or a prompt when one brought it. What a call added is in the
 * next size. `isReading` says whether a reading is open after the look; undefined when nobody knows, and then it goes on.
 */
export function stepAt (
  steps: Steps, tokens: number, { call, isPage, isPrompt = false, isReading }: { call?: string; isPage?: boolean; isPrompt?: boolean; isReading?: boolean } = {}
): Steps {
  let now = steps
  if (now.tokens !== tokens) {
    const { tokens: before, calls, pages, others, list } = now
    const next = { tokens, calls: [], pages: 0, hasPrompt: false, isReading: isReading ?? now.isReading }
    if (before === undefined || before > tokens) now = { ...next, others, list: [], from: tokens, isAnew: before !== undefined }
    else {
      const [first = now.hasPrompt ? 'last reply and your message' : 'no tool call', ...more] = calls
      const step = { name: more.length ? `${first} and ${more.length} more` : first, tokens: tokens - before, at: tokens }
      now = { ...now, ...next, others: others + (now.isReading ? calls.length - pages : 0), list: step.tokens >= MIN_STEP ? [...list, step] : list }
    }
  }
  return {
    ...now,
    calls: call === undefined ? now.calls : [...now.calls, call],
    pages: now.pages + (isPage ? 1 : 0),
    hasPrompt: now.hasPrompt || isPrompt,
    isReading: now.isReading || isReading
  }
}

/** A handoff as the reports tell it. */
export type Stats = { file: string; bytes: number; lines: number; facts: number; factBytes: number }

export function statsOf (file: string, text: string): Stats {
  const bytes = (part: string) => new TextEncoder().encode(part).length
  const facts = section(text, FACTS)
  return {
    file,
    bytes: bytes(text),
    lines: text.trimEnd().split('\n').length, // nobody has to read the blank ones at the end
    facts: facts.match(/^\s*- \**F\d+\b/gm)?.length ?? 0,
    factBytes: bytes(facts)
  }
}

/**
 * Whether all of the claimed handoffs was read, as far as the engine said: up to the last line that each one had then. By now it
 * may have more, as the answers of the user go in it; its lines of now count only when nobody said those.
 */
export const isAllRead = (claimed: readonly Stats[], { read, lines: then }: Start) =>
  claimed.every(({ file, lines }) => read[file] === 0 || (read[file] ?? -1) >= (then?.[file] ?? lines))

const kilo = (tokens: number) => `${(tokens / 1000).toFixed(1)}k`
/** A limit, as the notices of the context guard write it. */
const limitText = (tokens: number) => `${Math.floor(tokens / 1000)}k`
const about = (tokens: number) => `about ${Math.round(tokens / 1000)}k tokens`
/** Whether a figure would show more than `0.0k`. */
const isShown = (tokens: number) => tokens >= 50
export const windowText = (tokens: number) => tokens >= 1_000_000 ? `${Number((tokens / 1_000_000).toFixed(1))}M` : `${Math.round(tokens / 1000)}k`
export const sizeText = (bytes: number) => bytes >= 999_500 ? `${(bytes / 1_000_000).toFixed(1)} MB`
  : `${(bytes / 1000).toFixed(bytes >= 9950 ? 0 : 1)} KB`
export function timeText (ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  const minutes = Math.floor(seconds / 60)
  if (minutes >= 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
  return minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`
}
/** ` (+5.9 KB)`, or nothing when the figure would be a zero. */
const change = (by: number, text: string) => /[1-9]/.test(text) ? ` (${by < 0 ? '-' : '+'}${text})` : ''

const headOf = (tokens: number, window: number) =>
  `${kilo(tokens)} tokens, ${Math.round(tokens / window * 100)}% of the ${windowText(window)} window`
/** How far a size is from the first notice of the context guard; empty with all of them off. */
function noticeText (tokens: number, limits: Limits, left: string, notice: string): string {
  const first = Math.min(...Object.values(limits).filter(limit => limit > 0))
  if (first === Infinity) return ''
  return `${first > tokens ? `${kilo(first - tokens)} ${left}` : 'past'} ${notice} (${limitText(first)})`
}

const WINDOWS = [['five_hour', '5-hour limit'], ['seven_day', 'weekly']] as const
/** The usage of now, and of the start for the windows that are still the same; rounded down, so it never shows more than there is. */
const usageText = (now: readonly Window[], at: number, before: readonly Window[] = []) => WINDOWS.flatMap(([kind, name]) => {
  const window = now.find(one => one.kind === kind && (one.resetsAt === undefined || one.resetsAt > at))
  if (!window) return []
  const start = before.find(one => sharesResets([one], [window]))
  const [from, to] = [start ?? window, window].map(({ percent }) => `${Math.floor(percent)}%`)
  return [`${name} ${from === to ? '' : `${from} to `}${to}`]
}).join(', ')

/** The names that the reports give to the categories of the engine. */
const PARTS = [
  ['system', 'system_prompt'], ['tools', 'system_tools'], ['MCP', 'mcp_tools', 'mcp_instructions'], ['agents', 'custom_agents'],
  ['CLAUDE.md and memory', 'memory_files'], ['skills', 'skills'], ['hooks and other notes', 'messages']
] as const

function loadedRows ({ total, parts, plugins, skills, tools }: Loaded): string[] {
  const named = PARTS.map(([name, ...ids]) => [name, ids.reduce((sum, id) => sum + (parts[id] ?? 0), 0)] as const)
  const rest = total - named.reduce((sum, [, tokens]) => sum + tokens, 0) // a category that a later engine adds
  // Not as a sum: each figure is rounded on its own, and they would not add up.
  const list = (all: readonly (readonly [string, number])[]) => {
    const shown = all.filter(([, tokens]) => isShown(tokens)).map(([name, tokens]) => `${name} ${kilo(tokens)}`)
    return shown.length ? ` (${shown.join(', ')})` : ''
  }
  const ofPlugins = Object.values(plugins).reduce((sum, tokens) => sum + tokens, 0)
  const count = (many: number, what: string) => many ? [`${many} ${what}${many === 1 ? '' : 's'}`] : []
  const each = list(Object.entries(plugins).sort(([a], [b]) => a < b ? -1 : 1))
  return [
    `Loaded before the first prompt: ${kilo(total)}${list([...named, ['other', rest]])}`,
    ...isShown(ofPlugins) ? [`Of that, plugins: ${kilo(ofPlugins)} in ${[...count(skills, 'skill'), ...count(tools, 'MCP tool')].join(' and ')}${each}`] : []
  ]
}

/** The open questions of the handoffs that could go on alone, when a session that resumes one does not ask them first. */
export const questionsForLater = (handoffs: readonly string[]): Question[] =>
  handoffs.filter(text => continueAlone(text)?.yes).flatMap(questionsOf).filter(({ isAnswered }) => !isAnswered)

const MAX_QUESTIONS = 6
const QUESTION_LENGTH = 60
function questionsRow (questions: readonly Question[]): string[] {
  if (!questions.length) return []
  const shown = questions.slice(0, MAX_QUESTIONS).map(({ id, text }) => `${id} ${cut(plain(text), QUESTION_LENGTH)}`)
  const more = questions.length - shown.length
  const list = [...shown, ...more ? [`and ${more} more`] : []].join(' · ')
  return [`Open questions: ${questions.length}, left for later unless the next step waits on one; say so to have them now: ${list}`]
}

/** An end report that was shown, for the start report of the session that comes after it. */
export type Shown = { session: string; start?: number; tokens: number; ms: number }

/** Every row is one line, whatever text from outside it has; those after the first go under it. */
const rowsOf = (head: string, rows: readonly string[]) => [plain(head), ...rows.map(row => `  ${plain(row)}`)]

/** The start report, one text for each line. One that waited in vain for all of the reading comes late, and is of no start. */
export function startRows (view: {
  tokens: number; window: number; limits: Limits; report: Report; claimed: readonly Stats[]
  /** What reading them added; undefined when no reading was seen. */
  read: number | undefined
  /** The calls of the same responses that read something else. */
  others: number
  isWhole: boolean; ms: number; at: number; windows: readonly Window[]; before?: Shown
  /** The open questions left for later; none when the session asks them all. */
  questions: readonly Question[]
}): string[] {
  const { tokens, report: { loaded, skillTokens = 0 }, claimed, read, before } = view
  const total = (key: 'bytes' | 'lines' | 'facts' | 'factBytes') => claimed.reduce((sum, one) => sum + one[key], 0)
  const isOne = claimed.length === 1
  const files = [
    isOne ? claimed[0]!.file.replace(/\.claimed-[^.]*(?=\.md$)/, '') : `${claimed.length} handoffs`, sizeText(total('bytes')), `${total('lines')} lines`,
    ...total('facts') ? [`${total('facts')} lasting facts (${Math.round(total('factBytes') / total('bytes') * 100)}% of the file${isOne ? '' : 's'})`] : []
  ].join(', ')
  const measured = `${kilo(read ?? 0)}${view.others > 0 ? ` with ${view.others} other call${view.others === 1 ? '' : 's'}` : ''}`
  const reading = read === undefined ? 'not measured, as no Read of the claimed file was seen: it is in the other steps; '
    : view.isWhole ? `${measured} = ` : `${measured}, only the part read with the Read tool; `
  const others = tokens - (loaded?.total ?? 0) - skillTokens - (read ?? 0)
  const notice = noticeText(tokens, view.limits, 'left before', 'the first context notice')
  const usage = usageText(view.windows, view.at)
  return rowsOf(`Session ${view.isWhole ? 'start' : 'so far'}: ${headOf(tokens, view.window)}${notice && `; ${notice}`}`, [
    ...loaded ? loadedRows(loaded) : [],
    ...isShown(skillTokens) ? [`The handoff skill and the prompt: ${kilo(skillTokens)}`] : [],
    `Reading the handoff: ${reading}${files}`,
    ...others >= 100 ? [`${loaded ? 'Other' : 'What was loaded, and other'} steps until here: ${kilo(others)}`] : [],
    `In ${timeText(view.ms)}${usage && `; ${usage}`}`,
    ...questionsRow(view.questions),
    ...before ? [`The session before it: ${before.start === undefined ? '' : `${kilo(before.start)} to `}${kilo(before.tokens)} tokens in ${timeText(before.ms)}`] : []
  ])
}

/** The heaviest steps between two sizes, the start of the session and its closing. */
function stepsRow ({ list, from = 0, isAnew }: Steps, start: number | undefined, closing: number): string[] {
  const heaviest = list.filter(({ at }) => at > (start ?? 0) && at <= closing).sort((a, b) => b.tokens - a.tokens).slice(0, 5)
  const since = start !== undefined && from > start && !isAnew ? ' (since the plugin was reloaded)' : ''
  return heaviest.length ? [`Heaviest steps of the work${since}: ${heaviest.map(({ name, tokens }) => `${kilo(tokens)} ${name}`).join(' · ')}`] : []
}

/** How many bytes a token of a handoff has, when this session does not know it from the one it read. */
const BYTES_PER_TOKEN = 2.5
/** The bytes per token of that one. Only a figure that a text can have: what else was in its reading may be most of the size. */
function ratioOf ({ started }: Report): number {
  const ratio = started?.read ? started.bytes / started.read : 0
  return ratio >= 1.5 && ratio <= 5 ? ratio : BYTES_PER_TOKEN
}

/** The size that the session started with, or its first response without a start report; after a compaction it is of no use. */
export const startOf = ({ started, isCompacted }: Report, first: number | undefined) => isCompacted ? undefined : started?.tokens ?? first

/** The end report, one text for each line. `limits` are those of the options: the next session has its own. */
export function endRows (view: {
  tokens: number; window: number; limits: Limits; usual: number; largest: number; report: Report; first: number | undefined
  steps: Steps; written: Stats; ms: number; at: number; windows: readonly Window[]; account: string; cost: number | undefined
}): string[] {
  const { tokens, report, written } = view
  const { started, loaded, skillTokens, isCompacted } = report
  const start = startOf(report, view.first)
  const closing = report.closing !== undefined && report.closing <= tokens && report.closing >= (start ?? 0) ? report.closing : undefined
  const parts = start === undefined || start > tokens ? []
    : [['Start', start], ...closing === undefined ? [['work and closing', tokens - start]] : [['work', closing - start], ['closing', tokens - closing]]] as [string, number][]
  const split = parts.filter(([, size]) => isShown(size)).map(([name, size]) => `${name} ${kilo(size)}`).join(' + ')

  const inTokens = written.bytes / ratioOf(report)
  const [moreBytes, moreFacts] = started?.handoffs === 1 ? [written.bytes - started.bytes, written.facts - started.facts] : [0, 0]
  const facts = written.facts ? `, ${written.facts} lasting facts${change(moreFacts, `${Math.abs(moreFacts)}`)}` : ''

  const next = loaded && skillTokens !== undefined ? loaded.total + skillTokens + inTokens : undefined
  const notice = next === undefined ? '' : noticeText(next, limitsFrom(view.limits, next, view.usual, view.largest), 'before', 'its first context notice')

  const usage = usageText(view.windows, view.at, report.usage?.account === view.account ? report.usage.windows : [])
  const cost = view.cost !== undefined && report.usage?.cost !== undefined ? view.cost - report.usage.cost : 0
  const spent = [...usage ? [`${usage}, all sessions included`] : [], ...cost >= 0.01 ? [`about ${cost.toFixed(2)} USD at API prices`] : []]
  return rowsOf(`Session end: ${headOf(tokens, view.window)}, in ${timeText(view.ms)}`, [
    ...isCompacted ? ['No start, work and closing: this is the size after a compaction'] : split ? [split] : [],
    ...stepsRow(view.steps, start, closing ?? Infinity),
    `Handoff written: ${written.file}, ${sizeText(written.bytes)}${change(moreBytes, sizeText(Math.abs(moreBytes)))}, ${about(inTokens)}${facts}`,
    ...next === undefined ? [] : [`The next session will start at ${about(next)}${notice && `, ${notice}`}`],
    ...spent.length ? [spent.join('; ')] : []
  ])
}
