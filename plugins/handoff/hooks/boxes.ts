// Which commands left in the background only run a box of the `agent-box` plugin, which outlives the session, and which notices are
// of them. Kept apart from the engine so it can be tested alone.
//
// A model seldom runs a box alone: it goes to a folder or writes the task before, and prints how it ended behind. What comes before is
// over when the box starts, so it can be anything; what comes behind runs once the session has closed, with nobody to look at it, so it
// can only print or read. Anything else there is a doubt, and so is what cannot be followed: with one, the work stops for the person.

/** A command: its words without their quotes, and whether it goes on beside the next one (`|`), or beside all the rest (`&`). */
type Command = { words: string[]; then: ';' | '|' | '&' }
/** A run of commands, or a text in double quotes, being read; `end` closes it. */
type Frame = {
  end?: ')' | '`' | '"'
  /** What the word outside gets for it. */
  mark: string
  /** Whether it goes on beside the command outside, as `<(...)`. */
  isBeside: boolean
  words: string[]
  word?: string
  /** What the next word is, when it is not one of the command. */
  target?: 'file' | 'end' | 'end after tabs'
}

const OPERATOR = /;;&|;&|;;|;|\|\||\|&|\||&&|&/y
const REDIRECTION = /<<<|<<-?|<>|<&|>>|>\||>&|[<>]/y
/** `${name}` and `$((sum))`, which run nothing. The lengths have a limit, as this is looked for at every `$`. */
const VALUE = /\$\{[^{}'"`\\(]{0,200}\}|\$\(\((?:[^()'"`\\;&|<>]|\([^()'"`\\;&|<>]{0,200}\)){0,200}\)\)/y
const at = (pattern: RegExp, line: string, i: number): string => {
  pattern.lastIndex = i
  return pattern.exec(line)?.[0] ?? ''
}

/**
 * The commands of a shell line in the order in which they end, those of its substitutions too; undefined when it cannot be followed. It
 * is not the whole grammar: what it does not know comes out as one more command. One pass, without recursion, as the line can be long.
 */
function commandsIn (line: string): Command[] | undefined {
  const found: Command[] = []
  const frames: Frame[] = []
  let frame: Frame = { mark: '', isBeside: false, words: [] }
  let texts: { end: string; hasTabs: boolean }[] = []
  const open = (end: Frame['end'], mark = '', isBeside = false) => {
    frames.push(frame)
    frame = { end, mark, isBeside, words: [] }
  }
  const add = (text: string) => { frame.word = (frame.word ?? '') + text }
  const endWord = () => {
    const { word, target } = frame
    if (word === undefined) return
    if (target === undefined) frame.words.push(word)
    else if (target !== 'file') texts.push({ end: word, hasTabs: target === 'end after tabs' })
    frame.word = frame.target = undefined
  }
  const endCommand = (then: Command['then']) => {
    endWord()
    if (frame.words.length || then === '&') found.push({ words: frame.words, then: frame.isBeside && then === ';' ? '|' : then })
    frame.words = []
    frame.target = undefined
  }

  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (c === '\\') {
      const next = line[++i] ?? ''
      if (next !== '\n') add(next)
    } else if (c === frame.end) {
      if (frame.words[0] === 'case') return undefined // the `)` of one of its patterns
      if (c !== '"') endCommand(';')
      const text = c === '"' ? frame.word ?? '' : frame.mark
      const isWord = c === '"' || text !== ''
      frame = frames.pop()!
      if (isWord) add(text)
    } else if (c === '$') {
      const value = at(VALUE, line, i)
      if (value) {
        add(value)
        i += value.length - 1
      } else if (line[i + 1] === '(') {
        open(')', '$()')
        i++
      } else if (line[i + 1] === "'" && frame.end !== '"') {
        const from = i + 2
        for (i = from; line[i] !== "'"; i += line[i] === '\\' ? 2 : 1) if (i >= line.length) return undefined
        add(line.slice(from, i))
      } else add(c)
    } else if (c === '`') open('`', '``')
    else if (frame.end === '"') add(c)
    else if (c === '"') open('"')
    else if (c === "'") {
      const end = line.indexOf("'", i + 1)
      if (end < 0) return undefined
      add(line.slice(i + 1, end))
      i = end
    } else if (c === ' ' || c === '\t') endWord()
    else if (c === '#' && frame.word === undefined) {
      const end = line.indexOf('\n', i)
      i = (end < 0 ? line.length : end) - 1
    } else if (c === '\n') {
      endCommand(';')
      for (const text of texts) {
        const end = endOf(line, i + 1, text)
        if (end === undefined) return undefined
        i = end
      }
      texts = []
    } else if ((c === '<' || c === '>') && line[i + 1] === '(') {
      open(')', '<()', true)
      i++
    } else if (c === '<' || c === '>') {
      if (/^(?:\d+|\{\w+\})$/.test(frame.word ?? '')) frame.word = undefined // the 2 of `2>`
      endWord()
      const sign = at(REDIRECTION, line, i)
      frame.target = sign === '<<' ? 'end' : sign === '<<-' ? 'end after tabs' : 'file'
      i += sign.length - 1
    } else if (c === '&' && line[i + 1] === '>') {
      endWord()
      frame.target = 'file'
      i += line[i + 2] === '>' ? 2 : 1
    } else if (c === ';' || c === '|' || c === '&') {
      const sign = at(OPERATOR, line, i)
      endCommand(sign === '&' ? '&' : sign === '|' || sign === '|&' ? '|' : ';')
      i += sign.length - 1
    } else if (c === '(') {
      endWord()
      open(')')
    } else if (c === ')') endCommand(';') // of a pattern of `case`
    else add(c)
  }
  endCommand(';')
  return frames.length || texts.length ? undefined : found
}

/** Where the line that closes the text of a here-document ends. */
function endOf (line: string, from: number, { end, hasTabs }: { end: string; hasTabs: boolean }): number | undefined {
  for (let start = from; start <= line.length;) {
    const next = line.indexOf('\n', start)
    const stop = next < 0 ? line.length : next
    const text = line.slice(start, stop)
    if ((hasTabs ? text.replace(/^\t+/, '') : text) === end) return stop
    start = stop + 1
  }
  return undefined
}

const ASSIGNMENT = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'fi', '{', '}', '!'])
/** What runs the command that comes behind it, and its options and times. */
const LAUNCHERS = new Set(['command', 'env', 'exec', 'nice', 'nohup', 'setsid', 'stdbuf', 'time', 'timeout'])
const OPTION = /^(?:-|\d[\d.]*[smhd]?$)/
/** The commands that only print or read. They were chosen with real ones: what is not here stops the work, which is the lesser harm. */
const READERS = new Set(['echo', 'printf', 'tail', 'head', 'cat', 'sed', 'grep', 'command', 'wc', 'tee', 'cut', 'jq', 'date', 'ls', 'exit', 'true', 'test', '['])

/** The words of a command from its name on. */
function named (words: readonly string[]): readonly string[] {
  let isLaunched = false
  const from = words.findIndex((word, i) => {
    const next = words[i + 1] ?? '-'
    if (word === 'command' && /^-[vV]$/.test(next)) return true // it only says where that one is
    if (/^(?:ba)?sh$/.test(word)) return next.startsWith('-') // else it runs that file; alone, it runs what it reads
    if (LAUNCHERS.has(word)) return !(isLaunched = true)
    return !(KEYWORDS.has(word) || ASSIGNMENT.test(word) || (isLaunched && OPTION.test(word)))
  })
  return from < 0 ? [] : words.slice(from)
}

/** What it asks of `agent-box`, by its name or its path; undefined when it is another command, or has nothing to ask about. */
const askedOf = ([name = '', verb, ...rest]: readonly string[]) => /(?:^|\/)agent-box$/.test(name) && rest.length ? verb : undefined
const isRun = (words: readonly string[]) => ['run', 'wait'].includes(askedOf(named(words)) ?? '')

function isReader (words: readonly string[]): boolean {
  const own = named(words)
  const [name, verb] = own
  if (name === undefined) return true // an assignment, or the end of a group
  if (name === 'sed') return !own.some(word => /^(?:-[a-zA-Z]*i|--in-place)/.test(word))
  return READERS.has(name) || (/(?:^|\/)agent-box$/.test(name) && ['show', 'runs', 'wait'].includes(verb ?? ''))
}

/** Whether all that a shell command still does, once its first box is at work, is to run boxes, and to print or read. */
export function runsBox (command: string): boolean {
  const all = commandsIn(command)
  if (!all || all.some(({ then }) => then === '&')) return false
  const first = all.findIndex(({ words }) => isRun(words))
  if (first < 0) return false
  // The ones that write in its pipe are not over when it starts.
  let from = first
  while (from > 0 && all[from - 1]!.then === '|') from--
  return all.slice(from).every(({ words }) => isRun(words) || isReader(words))
}

/** Whether a background task is such a run, as the engine tells of it: of a long command it gives the beginning, and that is a doubt. */
export const isBoxRun = ({ type, command }: { type?: string; command?: string }): boolean =>
  type === 'shell' && command !== undefined && !/\.\.\. \[\+\d+ chars\]$/.test(command) && runsBox(command)

/** Whether a notice is only of these background tasks. */
export function isNoticeOf (tasks: ReadonlySet<string>, notice: string): boolean {
  const ids = [...notice.matchAll(/<task-id>([^<]*)<\/task-id>/g)].map(([, id = '']) => id)
  return ids.length > 0 && ids.every(id => tasks.has(id))
}
