import { type Book, citedBy, type Entry, type Lost, type Source, topicsIn, travels } from './book'

// The hand-over of the facts that a short handoff leaves in its book: before the first action that touches their topic, the
// call is refused with those facts, word for word, and repeating it passes. Which facts the model has is read from the
// conversation, as it stood when the present request started, and never kept as an account: a compaction, a rewind or a
// resumed session change the conversation, and need nothing here. Kept apart from the engine so it can be tested alone.

/** What a claimed handoff leaves to hand over. */
export type Shelf = {
  /** The claimed handoff, by its path. */
  path: string
  books: Book[]
  /** The facts that every action needs: those that travel always, and those that the handoff holds. */
  always: Entry[]
  /** The books that cannot be read. */
  lost: Lost[]
}

export function shelfOf (path: string, { own, claimed, lost }: Source): Shelf {
  const lines = new Set(claimed.map(({ line }) => line))
  const always = own.flatMap(book => book.facts.filter(({ id, line }) => lines.has(line) || travels(book, id)))
  // Those that only the handoff has, when a version without books wrote it.
  return { path, books: own, always: own.length ? [...new Map([...always, ...claimed].map(fact => [fact.line, fact])).values()] : [], lost }
}

/** One message of the conversation, as the next request carries it. */
type Message = { content: readonly { type: string; [field: string]: unknown }[] }
type Input = Readonly<Record<string, unknown>>

export type Gate = {
  /** By the name of the claimed handoff; undefined until somebody looks for them. */
  shelves: Map<string, Shelf> | undefined
  /** The paths that name the project and not a topic, longest first. */
  places: string[]
  /** The requests seen so far, and the conversation as the present one started: undefined when nobody could look. */
  step: number
  messages: readonly Message[] | undefined
  /** The lines of those messages, once a call asks for them. */
  given: ReadonlySet<string> | undefined
  /** The facts handed over that no look has found yet: how many times, and in which request the last one. */
  handed: Map<string, { times: number; step: number }>
  /** What was told once: the books that cannot be read, an error of ours, the facts that never arrive, the tool for the handoff. */
  told: Set<string>
  /** Whether a person wrote the last prompt. */
  isPerson: boolean
}
export const newGate = (): Gate => ({
  shelves: undefined, places: [], step: 0, messages: undefined, given: undefined, handed: new Map(), told: new Set(), isPerson: false
})

export const hasBooks = ({ shelves }: Gate) => [...shelves?.values() ?? []].some(({ books, lost }) => books.length || lost.length)

/** The calls that only look. Any other tool acts, and so does every command: to tell one that reads is not worth its mistakes. */
const READING = new Set([
  'Read', 'Grep', 'Glob', 'LSP', 'ToolSearch', 'Skill', 'WebSearch', 'WebFetch', 'TaskOutput', 'BashOutput', 'TaskGet', 'TaskList', 'ListAgents',
  'ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool'
])
export const isReading = (tool: string) => READING.has(tool)

/** Every line of the messages; one that `Read` gave has its number before it, and counts without it too. */
export function linesIn (messages: readonly Message[]): Set<string> {
  const lines = new Set<string>()
  const read = (value: unknown): void => {
    if (typeof value === 'string') {
      const marks = ['\t', '→'].filter(mark => value.includes(mark))
      for (const line of value.split('\n')) {
        lines.add(line)
        for (const mark of marks) {
          const at = line.indexOf(mark)
          if (at > 0 && at < 10) lines.add(line.slice(at + 1))
        }
      }
    } else if (Array.isArray(value)) value.forEach(read)
    else if (value && typeof value === 'object') Object.values(value).forEach(read)
  }
  for (const { type, text, input, content } of messages.flatMap(message => message.content)) {
    if (type === 'text') read(text)
    if (type === 'tool_use') read(input)
    if (type === 'tool_result') read(typeof content === 'string' ? content : (content as Message['content'] | undefined)?.map(block => block.text))
  }
  return lines
}
const isIn = (lines: ReadonlySet<string>, fact: string) => fact.split('\n').every(line => lines.has(line))

/** What tells the tool, the call and the loop is not text of the call. */
const ENVELOPE = new Set(['tool', 'tool_use_id', 'agentId', 'requestMeta', 'consent'])
/** All the text of a call, without the paths that name the project: they would touch its topics every time. */
export function textOfCall (input: Input, places: readonly string[]): string {
  const texts: string[] = [String(input.tool).startsWith('mcp__') ? String(input.tool) : '']
  const read = (value: unknown): void => {
    if (typeof value === 'string') texts.push(value)
    else if (value && typeof value === 'object') Object.values(value).forEach(read)
  }
  for (const [name, value] of Object.entries(input)) if (!ENVELOPE.has(name)) read(value)
  return places.reduce((text, place) => text.replaceAll(place, ' '), texts.join('\n'))
}

/**
 * A request starts, with this conversation; undefined when nobody could look. The lines are read when a call asks for them, but
 * right after a hand-over: whether the facts arrived is told by the next look, not by the next call that needs them.
 */
export function startRequest (gate: Gate, messages: readonly Message[] | undefined): void {
  gate.step++
  gate.given = undefined
  gate.messages = messages
  if (messages && [...gate.handed.values()].some(({ step }) => step === gate.step - 1)) {
    const lines = givenIn(gate, messages)
    for (const line of [...gate.handed.keys()]) if (isIn(lines, line)) gate.handed.delete(line)
  }
}
/** The lines of the conversation as the present request started. */
function givenIn (gate: Gate, messages: readonly Message[]): ReadonlySet<string> {
  gate.messages = undefined
  return gate.given = linesIn(messages)
}

type Needed = { topics: string[]; fact: Entry }
/** The facts that a text needs: those of every action, those of the topics whose words it has, and those that these cite. */
export function neededFor (shelves: Iterable<Shelf>, text: string): Needed[] {
  const needed = new Map<string, Needed>()
  const add = (fact: Entry, topics: string[] = []) => {
    if (!needed.get(fact.line)?.topics.length) needed.set(fact.line, { topics, fact })
  }
  for (const { always, books } of shelves) {
    always.forEach(fact => add(fact))
    for (const book of books) {
      const topics = topicsIn(book, text)
      if (!topics.length) continue
      const touched = book.facts.filter(({ id }) => book.tags.get(id)?.some(name => topics.includes(name)))
      for (const fact of touched) add(fact, book.tags.get(fact.id)!.filter(name => topics.includes(name)))
      const cites = citedBy(touched, book.facts.at(-1)?.id ?? 0)
      for (const fact of book.facts) if (cites.has(fact.id)) add(fact)
    }
  }
  return [...needed.values()]
}

/** Those of the needed facts that these lines do not have; the ones that were handed over twice in vain go apart, as `stuck`. */
function missingFrom (gate: Gate, needed: readonly Needed[], lines: ReadonlySet<string>): { missing: Needed[]; stuck: Needed[] } {
  const missing: Needed[] = []
  const stuck: Needed[] = []
  for (const one of needed) {
    const handed = gate.handed.get(one.fact.line)
    if (isIn(lines, one.fact.line)) gate.handed.delete(one.fact.line)
    else if (handed && handed.times >= 2 && handed.step < gate.step) stuck.push(one)
    else missing.push(one)
  }
  return { missing, stuck }
}
/** The facts as the model gets them, and the note that it did. */
function hand (gate: Gate, needed: readonly Needed[]): string {
  for (const { fact: { line } } of needed) gate.handed.set(line, { times: (gate.handed.get(line)?.times ?? 0) + 1, step: gate.step })
  // The engine closes what it hands over with a tag of its own, right after the last word: that must not be one of a fact.
  return `${needed.map(({ fact }) => fact.line).join('\n')}\n\n(End of the facts.)`
}

const topicsOf = (needed: readonly Needed[]) => [...new Set(needed.flatMap(({ topics }) => topics))]
const REPEAT = 'then repeat the call as it is, or change it if a fact says so.'

const folderOf = ({ path }: Shelf) => path.slice(0, path.lastIndexOf('/archive/'))
/**
 * Whether a command may write the handoff: its whole text is then in the call and touches nearly every topic, just when the
 * context is fullest, while the tools that write files wait for nothing there.
 */
const mayWriteHandoff = ({ tool, command }: Input, shelves: readonly Shelf[]) =>
  tool === 'Bash' && String(command).includes('<<') && shelves.some(shelf => String(command).includes(folderOf(shelf)))

/**
 * Whether a call that acts has to wait: `deny` is what the model reads instead, and `tell` a line for the person. `read` gives
 * the messages as they are now.
 */
export async function judgeCall (gate: Gate, input: Input, read: () => Promise<readonly Message[]>): Promise<{ deny?: string; tell?: string }> {
  const shelves = [...gate.shelves?.values() ?? []]
  const unread = lostNote(gate, shelves)
  if (unread) return { deny: `[handoff] This call did NOT run. ${unread} Then repeat the call: the plugin stops no other for this.` }
  const needed = neededFor(shelves, textOfCall(input, gate.places))
  if (!needed.length) return {}
  // With no look at the start of this request, such as right after a reload, what there is now has to do.
  const { missing, stuck } = missingFrom(gate, needed, gate.messages ? givenIn(gate, gate.messages) : gate.given ?? linesIn(await read()))
  const tell = stuck.length && !gate.told.has('stuck')
    ? { tell: `Handoff: ${stuck.length} lasting fact(s), such as "${stuck[0]!.fact.line.slice(0, 80)}", were handed to Claude twice and did not arrive as they are in ` +
        `the book, so nothing waits for them any more. The book: ${shelves.flatMap(shelf => shelf.books.map(({ ref }) => ref)).join(', ')}` }
    : {}
  if (stuck.length) gate.told.add('stuck')
  if (!missing.length) return tell
  if (!gate.told.has('write') && mayWriteHandoff(input, shelves)) {
    gate.told.add('write')
    return { ...tell, deny: '[handoff] This call did NOT run. If it writes the handoff, use the Write tool, which waits for nothing. If it does something else, repeat it, and it gets the lasting facts that it needs.' }
  }
  // What came with the refusal of another call of this response, or with a `Read` in it, was not there when it was written.
  const now = linesIn(await read())
  const late = missing.filter(({ fact }) => !isIn(now, fact.line) && gate.handed.get(fact.line)?.step !== gate.step)
  const topics = topicsOf(missing)
  const about = topics.length ? ` (${topics.length === 1 ? 'topic' : 'topics'}: ${topics.join(', ')})` : ''
  if (!late.length) {
    return { ...tell, deny: `[handoff] This call did NOT run: the lasting facts that it needs${about} came beside it, in this same response, so it was written without them. Read them, ${REPEAT}` }
  }
  const isElsewhere = input.tool === 'Agent' || (input.tool === 'Bash' && /\bagent-box\b/.test(String(input.command)))
  return {
    ...tell,
    deny: `[handoff] This call did NOT run: it needs lasting facts of this work that you did not have${about}. Read them all, ${REPEAT}` +
      (isElsewhere ? ' A subagent or a box does not get these facts: its prompt must say the ones it needs.' : '') +
      (late.length < missing.length ? ' Others that it needs came beside it, in this same response: read them too.' : '') +
      `\n\n${hand(gate, late)}`
  }
}

/** What the model hears of what a person wrote, before it answers: the facts that it touches; undefined when it has them all. */
export function noteForPrompt (gate: Gate, prompt: string, messages: readonly Message[]): string | undefined {
  const needed = neededFor(gate.shelves?.values() ?? [], textOfCall({ prompt }, gate.places))
  const { missing } = needed.length ? missingFrom(gate, needed, linesIn(messages)) : { missing: [] }
  if (!missing.length) return undefined
  const topics = topicsOf(missing)
  return `[handoff] Lasting facts of this work that you did not have${topics.length ? `, for what the user wrote (${topics.join(', ')})` : ''}. ` +
    `Read them all before you answer or act:\n\n${hand(gate, missing)}`
}

/** What to do about the books that cannot be read, told once; undefined when there are none. */
function lostNote (gate: Gate, shelves: readonly Shelf[]): string | undefined {
  const lost = shelves.flatMap(shelf => shelf.lost.map(book => ({ ...book, path: shelf.path, folder: folderOf(shelf) })))
    .filter(({ ref }) => !gate.told.has(ref))
  if (!lost.length) return undefined
  for (const { ref } of lost) gate.told.add(ref)
  return lost.map(({ ref, isMissing, before, path, folder }) =>
    `The book with the lasting facts of ${path} cannot be used: ${folder}/${ref} ${isMissing ? 'is missing' : 'was cut or edited (it fails its check)'}. ` +
    `Read whole, with the Read tool: ${[path, ...(isMissing ? [] : [`${folder}/${ref}`]), ...before.map(earlier => `${folder}/${earlier}`)].join(', ')}.`).join(' ') +
    ' Tell the user.'
}

/** What the model hears, once, when the look itself fails. */
export function failNote (gate: Gate, why: string): string | undefined {
  if (gate.told.has('error')) return undefined
  gate.told.add('error')
  const where = [...gate.shelves?.values() ?? []].flatMap(({ path, books }) => [path, ...books.map(({ ref }) => ref)])
  return `[handoff] This call did NOT run: the plugin could not find out which lasting facts it needs (${why}). They are in ` +
    `${where.join(', ') || 'the handoff that you claimed, and in its book, in the folder `facts` beside `archive`'}: read what matters for it, and tell the user. ` +
    'Then repeat the call: the plugin stops no other for this.'
}
