// Splits a shell command line into the commands it runs, so that text in quotes is not taken for one.
//
// It reads quotes, comments, line continuations, `$(...)`, `(...)`, backticks and here-documents, not the whole
// grammar. What it cannot follow (a quote that never closes, a here-document with no end) is split on every
// operator, quoted or not: a gate that fires once too often costs less than a step it did not see.

/** A run of code, or a double-quoted string, being read; `end` closes it (none for the command line itself). */
type Frame = {
  end: ')' | '`' | '"' | undefined
  /** What was read of the current command (or of the string), each substitution in it left out. */
  text: string
  /** The same, the content of its quotes left out too. */
  bare: string
  /** The content of its quotes. */
  quoted: string[]
}
const frameTo = (end: Frame['end']): Frame => ({ end, text: '', bare: '', quoted: [] })

const byOperators = (text: string) => text.split(/&&|\|\||[;|\n&]/)

// A command that runs the text it is given: `bash -c '...'`, `eval '...'`, `git submodule foreach '...'`.
const SHELL = /(?:^|[\s/])(?:ba|z|da|k|fi)?sh(?=\s|$)/
const DASH_C = /\s-\w*c(?=\s|$)/
const RUNNER = /(?:^|\s)(?:eval|ssh|su|tmux|watch|foreach|--exec)(?=\s|$)/
const runsText = (bare: string) => RUNNER.test(bare) || (SHELL.test(bare) && DASH_C.test(bare))

const HEREDOC = /<<(-?)[ \t]*((?:'[^'\n]*'|"[^"\n]*"|\\.|[^\s'"\\;&|<>()`])+)/y
const ANSI_QUOTE = /(?:[^'\\]|\\[^])*'/y

/** Each command of a command line, as written, those inside substitutions, subshells and `sh -c` strings too. */
export const commandsOf = (line: string): string[] => read(line) ?? byOperators(line)

// One pass, with a stack instead of recursion: it runs on each command the model sends, however long or nested.
function read (line: string): string[] | undefined {
  const commands: string[] = []
  const frames = [frameTo(undefined)]
  let heredocs: Array<{ word: string; tabs: boolean }> = []

  const add = (frame: Frame, text: string, bare = text) => { frame.text += text; frame.bare += bare }
  const quote = (frame: Frame, mark: string, content: string) => {
    add(frame, mark + content + mark, mark + mark)
    frame.quoted.push(content)
  }
  const endCommand = (frame: Frame) => {
    commands.push(frame.text)
    if (runsText(frame.bare)) for (const text of frame.quoted) commands.push(...commandsOf(text))
    frame.text = frame.bare = ''
    frame.quoted = []
  }

  for (let i = 0; i < line.length; i++) {
    const frame = frames[frames.length - 1]!
    const c = line[i]!

    if (c === '\\') {
      const next = line[++i] ?? ''
      add(frame, next === '\n' ? ' ' : c + next)
    } else if (c === frame.end) {
      // The `)` of a `case` pattern looks like the one that ends the substitution around it.
      if (c === ')' && /^\s*case\s/.test(frame.text)) return undefined
      // So does the quote that opens inside `"${x:-"..."}"`.
      if (c === '"' && frame.text.lastIndexOf('${') > frame.text.lastIndexOf('}')) return undefined
      frames.pop()
      const outer = frames[frames.length - 1]!
      if (c === '"') quote(outer, c, frame.text.replace(/\\(["\\$`])/g, '$1'))
      else {
        endCommand(frame)
        add(outer, c === ')' ? '()' : '``')
      }
    } else if (c === '`') {
      frames.push(frameTo('`'))
    } else if (frame.end === '"') {
      add(frame, c)
      if (c === '$' && line[i + 1] === '(') { frames.push(frameTo(')')); i++ }
    } else if (c === '"') {
      frames.push(frameTo('"'))
    } else if (c === "'") {
      const from = i + 1
      if (line[i - 1] === '$') {
        ANSI_QUOTE.lastIndex = from
        if (!ANSI_QUOTE.test(line)) return undefined
        i = ANSI_QUOTE.lastIndex - 1
      } else {
        i = line.indexOf("'", from)
        if (i < 0) return undefined
      }
      quote(frame, c, line.slice(from, i))
    } else if (c === '(') {
      frames.push(frameTo(')'))
    } else if (c === '#' && (i === 0 || /[\s;|&(]/.test(line[i - 1]!))) {
      const end = line.indexOf('\n', i)
      i = end < 0 ? line.length : end - 1
    } else if (c === '<' && line.startsWith('<<<', i)) {
      add(frame, '<<<')
      i += 2
    } else if (c === '<' && line[i + 1] === '<') {
      HEREDOC.lastIndex = i
      const m = HEREDOC.exec(line)
      if (!m) return undefined
      heredocs.push({ word: m[2]!.replace(/['"\\]/g, ''), tabs: m[1] === '-' })
      add(frame, m[0])
      i += m[0].length - 1
    } else if (c === '\n') {
      endCommand(frame)
      // The text of a here-document is split on every operator: whether it runs depends on what reads it.
      for (const heredoc of heredocs) {
        const end = endOfHeredoc(line, i + 1, heredoc)
        if (!end) return undefined
        commands.push(...byOperators(line.slice(i + 1, end.text)))
        i = end.line
      }
      heredocs = []
    } else if (c === ';' || c === '|' || c === '&' || c === ')') {
      endCommand(frame)
    } else {
      add(frame, c)
    }
  }

  if (frames.length > 1) return undefined
  endCommand(frames[0]!)
  return commands
}

/** Where a here-document's text ends, and the line that closes it; undefined when no line does. */
function endOfHeredoc (line: string, from: number, { word, tabs }: { word: string; tabs: boolean }) {
  for (let at = from; at <= line.length;) {
    const next = line.indexOf('\n', at)
    const end = next < 0 ? line.length : next
    const text = line.slice(at, end)
    if ((tabs ? text.replace(/^\t+/, '') : text) === word) return { text: at, line: end }
    at = end + 1
  }
  return undefined
}
