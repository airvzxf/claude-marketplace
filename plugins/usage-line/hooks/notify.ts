// What a desktop notification of the session says. Kept apart from the engine so it can be tested alone.

import { until, widthOf } from './format'

/** How the last turn of the main loop ended, how long it took, and whether it said nothing. */
export type Ended = { reason: 'answer' | 'aborted' | 'refusal' | 'error'; durationMs: number; isEmpty?: boolean }

/** A notification: an `isQuiet` one, for a person who was just here, pops up and stays out of the desktop's history. */
export type Notice = { title: string; icon: string; detail: string; isQuiet?: boolean }

/** The session's own handoff, as its file says: how many questions it leaves open, whether it says the work goes on alone. */
export type Brief = { questions: number; goesOn: boolean }

const NAME_COLUMNS = 60
const DETAIL_COLUMNS = 80

// Control characters, line separators and the marks that turn the direction of the text around.
const UNPRINTABLE = /[\p{Cc}\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu

/** The text on one line, cut at so many columns. */
export function oneLine (text: string, columns: number) {
  const line = text.replace(UNPRINTABLE, ' ').replace(/\s+/g, ' ').trim()
  return widthOf(line) <= columns ? line : `${[...line].slice(0, columns - 1).join('').trimEnd()}…`
}

/** The text as the body of a notification takes it: the desktop reads HTML there, and `notify-send` backslashes. */
export const escaped = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\\/g, '\\\\')

/** The body: the project's folder, the session's name and the detail, each on its line, the empty ones left out. */
export function bodyOf (folder: string, name: string, detail: string) {
  const [first, second, third] = [oneLine(folder, NAME_COLUMNS), oneLine(name, NAME_COLUMNS), oneLine(detail, DETAIL_COLUMNS)]
  return [first && `<b>${escaped(first)}</b>`, escaped(second), escaped(third)].filter(Boolean).join('\n')
}

/** The command that shows a notice, in place of the one with that id when there is one; it prints the id. */
export const sendCommand = (notice: Notice, body: string, id?: string) => [
  'notify-send', '-p', ...(id ? ['-r', id] : []), '-a', 'Claude Code', '-i', notice.icon,
  ...(notice.isQuiet ? ['-u', 'low', '-e'] : []), '--', notice.title, body
]

/** The command that takes a notification off the screen. */
export const closeCommand = (id: string) => [
  'gdbus', 'call', '--session', '--dest', 'org.freedesktop.Notifications', '--object-path', '/org/freedesktop/Notifications',
  '--method', 'org.freedesktop.Notifications.CloseNotification', id
]

/** What the end of a turn tells, the first that applies; undefined when the person stopped it, or while its work goes on. */
export function endNotice (ended: Ended, facts: { error?: string; brief?: Brief; isWorking: boolean; isRecent: boolean }): Notice | undefined {
  // Esc at a question or a permission ends the turn as an answer with no text, right after the person's key.
  if (ended.reason === 'aborted' || (ended.reason === 'answer' && ended.isEmpty && facts.isRecent && !facts.brief)) return undefined
  if (ended.reason !== 'answer') {
    return { title: 'Failed', icon: 'dialog-error', detail: (facts.error || ended.reason).replace(/_/g, ' ') }
  }
  const time = until(Math.max(1000, ended.durationMs))
  if (facts.brief) {
    const { questions, goesOn } = facts.brief
    const detail = goesOn ? 'did not go on by itself' : questions > 0 ? `${questions} open question${questions === 1 ? '' : 's'}` : time
    return { title: 'Done with handoff', icon: 'document-save', detail }
  }
  if (facts.isWorking) return undefined
  return { title: 'Done', icon: 'dialog-ok-apply', detail: time, isQuiet: facts.isRecent }
}

// The last event of a monitor that Claude Code itself ends, the only word of that end: no `<status>` comes with it or after it.
const MONITOR_OVER = /<event>\[Monitor (?:expired|timed out|stopped)\b[^\n]*\]<\/event>/

/**
 * The ids of the tasks whose end the task notifications in a text tell, by a `<status>`, which a monitor's event lacks. The id and
 * the status are looked for only before `<summary>` and `<event>`: the text in those is not the engine's.
 */
export function endedIn (text: string) {
  return [...text.matchAll(/<task-notification>[^]*?<\/task-notification>/g)].flatMap(([notification]) => {
    const [head = ''] = notification.split(/<(?:summary|event)>/, 1)
    const id = /<task-id>([^<]+)<\/task-id>/.exec(head)?.[1]
    return id !== undefined && (head.includes('<status>') || MONITOR_OVER.test(notification)) ? [id] : []
  })
}

/** What a session that waits on the person tells: `question` and `tool` are what it asks, where known. */
export function waitNotice (waitingFor: string | undefined, facts: { question?: string; tool?: string }): Notice {
  switch (waitingFor) {
    case 'input needed':
      return { title: 'Question', icon: 'dialog-question', detail: facts.question ?? facts.tool ?? '' }
    case 'permission prompt':
    case 'sandbox request':
    case 'worker request':
      return { title: 'Permission', icon: 'dialog-password', detail: facts.tool ?? (waitingFor === 'permission prompt' ? '' : waitingFor) }
    default:
      return { title: 'Waiting for you', icon: 'dialog-question', detail: waitingFor ?? '' }
  }
}

const textIn = (value: unknown, key: string) => {
  const found = typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined
  return typeof found === 'string' ? found : ''
}

/**
 * The id of the background task that the result of a call names: the command left there, even halfway, the monitor started, or
 * the task that `TaskStop` stopped; undefined when it names none, as after a call denied or failed.
 */
export const taskIn = (tool: string, result: unknown): string | undefined =>
  textIn(result, tool === 'Monitor' ? 'taskId' : tool === 'TaskStop' ? 'task_id' : 'backgroundTaskId') || undefined

/** The first question asked, and how many more come with it: `Which color? (+2)`. */
export function questionOf (input: unknown): string | undefined {
  const questions = typeof input === 'object' && input !== null ? (input as { questions?: unknown }).questions : undefined
  if (!Array.isArray(questions)) return undefined
  const more = questions.length > 1 ? ` (+${questions.length - 1})` : ''
  const first = oneLine(textIn(questions[0], 'question'), DETAIL_COLUMNS - more.length)
  return first ? first + more : undefined
}

/** The tool that asks for permission and what the model says it is for; never the command itself. */
export function toolOf (name: string, input: unknown) {
  const description = textIn(input, 'description')
  return description ? `${name}: ${description}` : name
}

/** The folder that names the project: the repository's, unless it holds the whole home folder; else the session's own. */
export function projectOf (repo: string | undefined, root: string, home: string) {
  const trim = (path: string) => path.replace(/[\\/]+$/, '')
  const isAbove = (path: string) => path === '' || trim(home) === path || trim(home).startsWith(`${path}/`)
  const top = repo !== undefined && !isAbove(trim(repo)) ? trim(repo) : trim(root)
  return top.split(/[\\/]/).at(-1) || '/'
}

/** The session's name in the end of its transcript: the one given with `/rename`, else the one Claude Code wrote. */
export function nameIn (transcript: string) {
  let given = ''
  let written = ''
  for (const row of transcript.split('\n')) {
    if (!/^\{"type":"(?:custom|ai)-title"/.test(row)) continue
    try {
      const entry: unknown = JSON.parse(row)
      given = textIn(entry, 'customTitle') || given
      written = textIn(entry, 'aiTitle') || written
    } catch { /* a row cut at the end */ }
  }
  return given || written
}

/** What a handoff says of itself; an answered question counts no more. */
export function briefOf (handoff: string): Brief {
  const [head = '', ...sections] = handoff.split('\n## ')
  const alone = /^- Continue alone:[\s*`]*(.*)$/m.exec(head)?.[1] ?? ''
  const open = sections.find(section => section.startsWith('Open questions')) ?? ''
  const questions = open.split(/^\s*[-*]\s+(?=[*_]{0,2}Q\d+)/m).slice(1)
  return {
    questions: questions.filter(question => !/→\s*[*_]{0,2}(?:answer|respuesta|resposta|réponse|antwort|risposta)/i.test(question)).length,
    goesOn: /^yes\b/i.test(alone) && !alone.includes('|')
  }
}

/** How long to wait for a session to go on by itself, from the settings of the handoff plugin; undefined when it does not. */
export function aloneWaitMs (settings: unknown): number | undefined {
  const plugins = (settings as { pluginConfigs?: Record<string, { options?: Record<string, unknown> } | undefined> } | undefined)?.pluginConfigs ?? {}
  const options = Object.entries(plugins).filter(([id]) => id.startsWith('handoff@')).map(([, config]) => config?.options)
    .find(option => option?.autoContinue === true)
  if (!options) return undefined
  const seconds = Number(options.autoDelaySeconds ?? 10)
  return (Number.isFinite(seconds) ? Math.max(0, seconds) : 10) * 1000 + 20_000
}

/** The folder of a project's handoffs, as the handoff plugin names it after the project's root. */
export const handoffFolder = (stateHome: string | undefined, home: string, root: string) =>
  `${stateHome || `${home.replace(/[\\/]+$/, '')}/.local/state`}/claude-handoffs/${root.replace(/[^A-Za-z0-9]/g, '-')}`
