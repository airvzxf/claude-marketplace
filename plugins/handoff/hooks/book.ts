import { type Carried, carry, FACTS, itemsOf, keyOf, retiredTexts, STAMPED, withSection } from './facts'
import { boundsOf, section, titleOf } from './guard'

// The fact book: every lasting fact of a work, word for word, in a file beside its handoffs, so that the handoff itself
// holds only the ones that matter for its next step. Kept apart from the engine so it can be tested alone. `carry` still
// decides what is carried, and its list goes to the book as it is; here is how a book is written and read, which facts stay
// in the handoff, and the catalog that says in it where the others are. A handoff whose book cannot be read gets what the
// books before it have, and keeps the lines of its catalog as facts, so the way to the book is not lost either.

/** One fact, as its line in a list: `- F12 [2026-12-20 aaaaaaaa] The text`, with the lines indented under it. */
export type Entry = { id: number; stamp: string; text: string; line: string }

export type Book = {
  /** Its file, from the handoffs folder: `facts/<stem>.md`. A handoff that has no book stands for one with its own path. */
  ref: string
  /** The books that it comes from, named in the same way. */
  from: string[]
  /** The words of each topic. */
  topics: Map<string, string[]>
  /** The topics of each fact. */
  tags: Map<number, string[]>
  /** The facts whose topics the session that wrote it changed: they travel in its handoffs. */
  changed: Set<number>
  /** The section "Lasting facts", as `carry` wrote it, and what is in it: its facts and its `retired` lines. */
  body: string
  facts: Entry[]
  retiredHere: string[]
  /** Every `retired` line of the books before, and the facts that a session took out of its own. */
  retired: string[]
}

export const ALWAYS = 'always'
const NAME = /^[a-z0-9][a-z0-9-]*$/
const ENTRY = /^- F(\d+) \[([^\]]*)\] /

/** The name of a handoff without `.md`: the same before and after it is claimed. */
export const stemOf = (name: string) => name.replace(/^.*\//, '').replace(/\.md$/, '').replace(/\.claimed-.*$/, '')
export const bookRef = (name: string) => `facts/${stemOf(name)}.md`

// A line of 200 KB of facts is touched as few times as it can be: Claude Code runs a mod without a JIT, so what goes
// character by character, a regular expression too, is slow, and what the engine does by itself (`split`, `indexOf`) is not.
const linesOf = (body: string) => body ? body.split('\n- ').map((line, i) => i ? `- ${line}` : line) : []
const entryOf = (line: string): Entry | undefined => {
  const [head, id, stamp] = ENTRY.exec(line) ?? []
  return head === undefined ? undefined : { id: Number(id), stamp: stamp!, text: line.slice(head.length), line }
}
/** The text of a fact, from its line or its item. */
const textOf = (line: string) => {
  const item = line.startsWith('- ') ? line.slice(2) : line
  return item.slice(STAMPED.exec(item)?.[0].length ?? 0)
}

const EMPTY = () => ({ from: [], topics: new Map(), tags: new Map(), changed: new Set<number>(), retired: [] })

function bookOf (ref: string, body: string, rest: Omit<Book, 'ref' | 'body' | 'facts' | 'retiredHere'> = EMPTY()): Book {
  const lines = linesOf(body)
  const facts = lines.map(entryOf).filter(entry => entry !== undefined)
  return { ref, ...rest, body, facts, retiredHere: lines.filter(line => line.startsWith('- retired F')) }
}

// ---------------------------------------------------------------- the file

const TOPICS = 'Topics'
const TAGS = 'Topics of the facts'
const RETIRED = 'Retired facts'
const BY_SESSION = ' (given by this session)'

/** The start of its SHA-256: it tells a file that was cut or edited, not one that somebody forged. */
async function checkOf (text: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.encode(text)))
  return [...hash.subarray(0, 8)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function bookText (book: Book, folder: string): Promise<string> {
  const part = (name: string, lines: readonly string[]) => ['', `## ${name}`, lines.length ? lines.join('\n') : 'None']
  const rest = [
    ...book.from.map(ref => `- Comes from: ${folder}/${ref}`),
    ...part(TOPICS, [...book.topics].map(([name, words]) => `- ${name}: ${words.join(', ')}`.trimEnd())),
    ...part(TAGS, [...book.tags].sort(([a], [b]) => a - b)
      .map(([id, names]) => `- F${id}: ${names.join(', ')}${book.changed.has(id) ? BY_SESSION : ''}`)),
    ...part(FACTS, book.body ? [book.body] : []),
    ...part(RETIRED, book.retired),
    ''
  ].join('\n')
  return [
    `# Fact book of ${stemOf(book.ref)}`,
    '',
    'Every lasting fact of this work, word for word; its handoff holds only those of the next step. The handoff plugin',
    '(option `factBook`) writes this file and no one else: once edited it fails its check, and is not used.',
    '',
    `- Facts: ${book.facts.length}`,
    `- Check: ${await checkOf(rest)}`,
    rest
  ].join('\n')
}

/** A book from its file. One that fails its check (`isWhole` false) gives what can still be read of it. */
export async function readBook (text: string, ref: string): Promise<{ book: Book; isWhole: boolean }> {
  const [head = ''] = text.split('\n## ', 1)
  const [, count] = /^- Facts: (\d+)$/m.exec(head) ?? []
  const check = /^- Check: (\S+)\n/m.exec(head)
  // No line of a fact starts with `## `, and none is blank, so a code block left open in one of them hides nothing.
  const under = (name: string) => {
    const title = `\n## ${name}\n`
    const start = text.indexOf(title)
    const end = text.indexOf('\n\n', start + title.length)
    const body = start < 0 ? '' : text.slice(start + title.length, end < 0 ? text.length - Number(text.endsWith('\n')) : end)
    return body === 'None' ? '' : body
  }
  const topics = new Map<string, string[]>()
  for (const line of linesOf(under(TOPICS))) topics.set(line.slice(2, line.indexOf(':')), line.slice(line.indexOf(':') + 2).split(', ').filter(Boolean))
  const tags = new Map<number, string[]>()
  const changed = new Set<number>()
  for (const line of linesOf(under(TAGS))) {
    const id = Number(line.slice(3, line.indexOf(':')))
    if (line.endsWith(BY_SESSION)) changed.add(id)
    tags.set(id, line.slice(line.indexOf(':') + 2, changed.has(id) ? -BY_SESSION.length : undefined).split(', '))
  }
  const from = [...head.matchAll(/^- Comes from: .*\/((?:facts|archive)\/[^/]+\.md)$/gm)].map(([, found]) => found!)
  const book = bookOf(ref, under(FACTS), { from, topics, tags, changed, retired: linesOf(under(RETIRED)) })
  const isWhole = check !== null && book.facts.length === Number(count) && await checkOf(text.slice(check.index + check[0].length)) === check[1]
  return { book, isWhole }
}

// ---------------------------------------------------------------- topics, words and numbers

/** The words of a topic, as the model wrote them; one without a letter or a digit is none. */
function wordsOf (text: string): string[] {
  return joined(text.split(/[,\n]/).map(word => word.trim().replace(/^[`'"]+|[`'"]+$/g, '').trim()).filter(word => /[\p{L}\p{N}]/u.test(word)))
}
/** Each word once, as it was first written. */
function joined (words: readonly string[]): string[] {
  const found = new Map<string, string>()
  for (const word of words) if (!found.has(plain(word))) found.set(plain(word), word)
  return [...found.values()]
}

const bytes = new TextEncoder()
/** A text without case, accents or line breaks. */
export function plain (text: string): string {
  let result = text.toLowerCase()
  if (bytes.encode(text).length !== text.length) result = result.normalize('NFD').replace(/\p{M}+/gu, '')
  for (const space of ['\n', '\t', '\r']) result = result.replaceAll(space, ' ')
  while (result.includes('  ')) result = result.replaceAll('  ', ' ')
  return result
}

/** Whether a text ends, or starts, with a letter or a digit. */
const isWordy = (text: string, atEnd: boolean) => (atEnd ? /[\p{L}\p{N}]$/u : /^[\p{L}\p{N}]/u).test(text)

/** Whether a `plain` text has the word between characters that are neither letters nor digits; a final `*` matches any ending. */
export function hasWord (text: string, word: string): boolean {
  const isPrefix = word.endsWith('*')
  const wanted = plain(isPrefix ? word.slice(0, -1) : word).trim()
  if (!wanted) return false
  for (let at = text.indexOf(wanted); at >= 0; at = text.indexOf(wanted, at + 1)) {
    const end = at + wanted.length
    if (!isWordy(text.slice(Math.max(0, at - 2), at), true) && (isPrefix || !isWordy(text.slice(end, end + 2), false))) return true
  }
  return false
}

/** The topics of a book whose words are in a text. */
export function topicsIn (book: Book, text: string): string[] {
  const read = plain(text)
  return [...book.topics].filter(([, words]) => words.some(word => hasWord(read, word))).map(([name]) => name)
}

/** Whether a fact goes in every handoff: nothing says which topic it is of, or a topic of it has no words to find it by. */
export function travels (book: Book, id: number): boolean {
  const names = book.tags.get(id) ?? []
  return !names.length || names.some(name => name === ALWAYS || !book.topics.get(name)?.length)
}

/** The facts that a text cites, up to the number `top`: `F12`, and each one of `F20-F25`. */
export function citedIn (text: string, top: number): Set<number> {
  const ids = new Set<number>()
  const number = /F(\d+)(?:\s?[-–—]\s?(F?)(\d+))?(?![\p{L}\p{N}])/uy
  for (let at = text.indexOf('F'); at >= 0; at = text.indexOf('F', at + 1)) {
    number.lastIndex = at
    const [, first, mark, last] = number.exec(text) ?? []
    if (first === undefined || isWordy(text.slice(Math.max(0, at - 2), at), true)) continue
    ids.add(Number(first))
    // Without its F, a number past the last fact is something else, such as the year of `F1-2026`.
    if (last === undefined || (!mark && Number(last) > top)) continue
    for (let id = Number(first); id <= Math.min(Number(last), top); id++) ids.add(id)
    ids.add(Number(last))
  }
  return ids
}

/** Numbers as a list to read: `F3, F7-F19`. */
export function rangesOf (ids: Iterable<number>): string {
  const runs: [number, number][] = []
  for (const id of [...ids].sort((a, b) => a - b)) {
    const run = runs.at(-1)
    if (run && id <= run[1] + 1) run[1] = id
    else runs.push([id, id])
  }
  return runs.map(([first, last]) => first === last ? `F${first}` : `F${first}-F${last}`).join(', ')
}

// ---------------------------------------------------------------- the catalog

const HEADING = '### Facts in the book'
const LEFT = /^Not here: \d+ of the \d+ facts of this work\. (?:It is|They are) word for word in [^\n]+\.md, under "Lasting facts": read there the facts of a topic before touching it\.(?: Before that book: ([^\n]+\.md)\.)?$/
const OF_TOPIC = /^[a-z0-9][a-z0-9-]*: \d+ facts?, [\d.]+ KB: (F\d+(?:-F\d+)?(?:, F\d+(?:-F\d+)?)*)$/
/** More facts than any work has: the numbers of a catalog are its own, so this only bounds a loop. */
const MANY = 100_000

/** What a line of a catalog says: the book, the ones before it and the facts it has. */
type Pointer = { ref: string; before: string[]; ids: Set<number> }

/**
 * What an item says as a line of a catalog; undefined when it is none. A version without books numbers it as a fact, which
 * may be retired there by mistake: its `retired` line still says where the book is.
 */
function pointerOf (item: string): Pointer | undefined {
  if (!item.includes('(book ')) return undefined
  const text = /^(?:- )?retired F\d+: [^]*\(was: (\(book [^]*)\)$/.exec(item)?.[1] ?? textOf(item)
  const end = text.indexOf(') ')
  if (!text.startsWith('(book ') || end < 0) return undefined
  const ref = bookRef(text.slice('(book '.length, end))
  const said = text.slice(end + 2)
  const left = LEFT.exec(said)
  if (left) return { ref, before: refsIn(left[1] ?? ''), ids: new Set() }
  const [, ids] = OF_TOPIC.exec(said) ?? []
  return ids === undefined ? undefined : { ref, before: [], ids: citedIn(ids, MANY) }
}

const refsIn = (paths: string) => [...paths.matchAll(/\/((?:facts|archive)\/[^/]+?\.md)(?=, |$)/g)].map(([, ref]) => ref!)
const isHeading = (item: string) => item.endsWith(HEADING) && textOf(item) === HEADING

/** The catalogs among the items of a handoff, one per book. */
function pointersIn (items: readonly string[]): Map<string, Pointer> {
  const found = new Map<string, Pointer>()
  for (const pointer of items.map(pointerOf)) {
    if (!pointer) continue
    const { before, ids } = found.get(pointer.ref) ?? { before: [], ids: new Set<number>() }
    found.set(pointer.ref, { ref: pointer.ref, before: [...before, ...pointer.before], ids: new Set([...ids, ...pointer.ids]) })
  }
  return found
}

/** Whether a handoff says that some of its facts are only in a book. */
export const hasCatalog = (handoff: string) => pointersIn(itemsOf(handoff)).size > 0

/** Its first line is for whoever knows nothing of books: a person, or a version of the plugin that carries it as a fact. */
function catalogOf (book: Book, left: readonly Entry[], folder: string): string {
  const name = `- (book ${stemOf(book.ref)})`
  const paths = (refs: readonly string[]) => refs.map(ref => `${folder}/${ref}`).join(', ')
  return [
    '', HEADING,
    `${name} Not here: ${left.length} of the ${book.facts.length} facts of this work. ${left.length === 1 ? 'It is' : 'They are'} word for word in ` +
    `${paths([book.ref])}, under "Lasting facts": read there the facts of a topic before touching it.` +
    (book.from.length ? ` Before that book: ${paths(book.from)}.` : ''),
    ...[...book.topics.keys()].flatMap(topic => {
      const facts = left.filter(({ id }) => book.tags.get(id)?.includes(topic))
      const size = facts.reduce((sum, { line }) => sum + line.length, 0)
      return facts.length ? [`${name} ${topic}: ${facts.length} fact${facts.length === 1 ? '' : 's'}, ${(Math.ceil(size / 100) / 10).toFixed(1)} KB: ${rangesOf(facts.map(({ id }) => id))}`] : []
    })
  ].join('\n')
}

// ---------------------------------------------------------------- where the facts come from

/** Reads a file of the handoffs folder: undefined when it is not there, empty when it is and cannot be read. */
export type Reader = (ref: string) => Promise<string | undefined>
/** A book that a handoff needs and that cannot be used. */
export type Lost = { ref: string; isMissing: boolean; before: string[] }

/** A handoff this session goes on from, with what was read of its books. */
export type Source = {
  name: string
  /** What `carry` takes: the list of each book, then the handoff. */
  texts: string[]
  /** The books of the handoff, and all those that say something of topics. */
  own: Book[]
  books: Book[]
  /** The facts written in the handoff itself. */
  claimed: Entry[]
  /** The `retired` lines written in the handoff itself. */
  retired: string[]
  lost: Lost[]
  problems: string[]
}

const listOf = (lines: readonly string[]) => `## ${FACTS}\n${lines.join('\n')}\n`
const itemLines = (items: readonly string[]) => items.map(item => `- ${item}`)

/**
 * Reads the books of a handoff: its own, by its name; those its catalog names, when a version without books wrote it after
 * resuming one of ours; and any other of this folder that its text names. For one that is missing or fails its check, the
 * books before it. `claimedBy` names the handoffs that a session claimed: a handoff that has no book, as the option was off,
 * still gets the topics that the books before it had. Without it the option is off now: the text of a handoff that has
 * neither a book nor a catalog is then only text, whatever books it names, as before there were any.
 */
export async function gather (
  name: string, text: string, folder: string, read: Reader, claimedBy?: (sid: string) => readonly string[]
): Promise<Source> {
  const all = itemsOf(text)
  const items = all.filter(item => !isHeading(item))
  const pointers = pointersIn(items)
  const own: Book[] = []
  const before: Book[] = []
  const named: Book[] = []
  const lost: (Lost & { ids: Set<number>; book: Book; of: Book[] })[] = []
  const seen = new Set<string>()
  const open = async (ref: string, into: Book[], isExpected: boolean): Promise<void> => {
    if (seen.has(ref)) return
    seen.add(ref)
    const found = await read(ref)
    if (found === undefined && !isExpected) return
    if (ref.startsWith('archive/')) {
      if (found) into.push(bookOf(ref, itemLines(itemsOf(found)).join('\n')))
      return
    }
    const { book, isWhole } = await readBook(found ?? '', ref)
    if (isWhole) {
      into.push(book)
      return
    }
    const pointer = pointers.get(ref)
    const refs = [...new Set([...pointer?.before ?? [], ...book.from])]
    lost.push({ ref, isMissing: found === undefined, before: refs, ids: pointer?.ids ?? new Set(), book, of: into })
    for (const earlier of refs) await open(earlier, into === named ? named : before, false)
  }
  await open(bookRef(name), own, pointers.has(bookRef(name)))
  for (const ref of pointers.keys()) await open(ref, own, true)
  const said = items.filter(pointerOf).reduce((rest, item) => rest.replace(item, ''), text)
  const slug = folder.slice(folder.lastIndexOf('/') + 1)
  const areRead = claimedBy !== undefined || own.length > 0 || lost.length > 0
  for (const [, dir, ref] of areRead ? said.matchAll(/\/claude-handoffs\/([^/\s]+)\/(facts\/[^/\s]+?\.md)(?![\p{L}\p{N}])/gu) : []) {
    if (dir === slug) await open(ref!, named, true)
  }

  const used = [...own, ...before, ...named]
  const refs = new Set(own.map(({ ref }) => ref))
  // The lines of a catalog go once its own book was read, never before: they are then the only way to it.
  const left = items.filter(item => !refs.has(pointerOf(item)?.ref ?? ''))
  // The handoff is later than its books: what it retired is not alive in them, unless it has it alive too. The same goes for
  // the book that cannot be used, which may still say what it retired, and those before it. A book that only the text of the
  // handoff names may be one of long ago, so what its own books retired since is not alive in it either.
  const broken = lost.filter(({ of }) => of === own).map(({ book }) => book)
  const retiredIn = (books: readonly Book[]) => books.flatMap(book => [...book.retired, ...book.retiredHere]).map(line => line.slice(2))
  const deadIn = (lines: readonly string[], alive: readonly string[]) => {
    const dead = retiredTexts(lines, [...used, ...lost.map(({ book }) => book)].flatMap(({ facts }) => facts.map(({ text }) => text)))
    for (const text of dead.size ? alive : []) dead.delete(keyOf(text))
    return dead
  }
  const alive = left.map(textOf)
  const gone = deadIn(items, alive)
  const goneBefore = deadIn([...items, ...retiredIn(broken)], [...alive, ...broken.flatMap(({ facts }) => facts.map(({ text }) => text))])
  const goneSince = named.length ? new Set([...gone, ...deadIn(retiredIn(own), [])]) : gone
  const isRead = (line: string) => refs.has(pointerOf(line)?.ref ?? '')
  const list = (books: readonly Book[], dead: ReadonlySet<string>) => books.map(({ body }) =>
    listOf(dead.size || body.includes('(book ') ? linesOf(body).filter(line => !isRead(line) && !dead.has(keyOf(textOf(line)))) : [body]))

  const claimed = left.filter(item => !pointerOf(item)).map(item => entryOf(`- ${item}`)).filter(entry => entry !== undefined)
  const has = new Set([...own, ...before, { facts: claimed }].flatMap(({ facts }) => facts.map(({ id }) => id)))
  const salvaged = new Map(lost.flatMap(({ book }) => book.facts).toReversed()
    .filter(({ id, text }) => !has.has(id) && !goneBefore.has(keyOf(text))).map(entry => [entry.id, entry]))
  const problems = lost.map(({ ref, isMissing, ids, of, before: refs }) => {
    const none = [...ids].filter(id => !has.has(id) && !salvaged.has(id))
    return `the book ${folder}/${ref}${of === named ? ', which the text of the handoff names,' : ''} ${isMissing ? 'is missing' : 'was cut or edited (it fails its check)'}. ` +
      (refs.length ? `Its facts were looked for in what comes before it: ${refs.map(earlier => `${folder}/${earlier}`).join(', ')}. ` : '') +
      (none.length ? `These have no text: ${rangesOf(none)}. ` : ids.size ? 'Every number it had has its text. ' : '') +
      'Tell the user before you go on'
  })
  if (salvaged.size) problems.push(`the text of ${rangesOf(salvaged.keys())} comes from a book that fails its check, so it may be cut or changed`)

  const topicBooks = [...used]
  if (!own.length && !before.length) {
    const visit = async (handoff: string, been: Set<string>): Promise<void> => {
      const [, sid] = /-(\w{8})$/.exec(stemOf(handoff)) ?? []
      for (const earlier of sid && claimedBy ? claimedBy(sid) : []) {
        const ref = bookRef(earlier)
        if (been.has(ref)) continue
        been.add(ref)
        const found = await read(ref)
        const { book, isWhole } = await readBook(found ?? '', ref)
        if (isWhole) topicBooks.push(book)
        else await visit(earlier, been)
      }
    }
    await visit(name, new Set([bookRef(name)]))
  }
  return {
    name,
    texts: [
      ...list(own, gone), ...list(before, goneBefore), ...list(named, goneSince),
      ...(salvaged.size ? [listOf([...salvaged.values()].map(({ line }) => line))] : []),
      left.length === all.length ? text : listOf(itemLines(left))
    ],
    own,
    books: topicBooks,
    claimed,
    retired: itemLines(items.filter(item => !pointerOf(item))).filter(line => line.startsWith('- retired F')),
    lost: lost.filter(({ of }) => of !== named).map(({ ref, isMissing, before }) => ({ ref, isMissing, before })),
    problems
  }
}

// ---------------------------------------------------------------- the marks of the model

type Marks = {
  items: string[]
  topics: [string, string[]][]
  /** The topics of facts by their number, and of new ones by their text. */
  tags: { ids: number[]; names: string[]; item: string }[]
  facts: { key: string; names: string[] }[]
  problems: string[]
}
/** What the plugin puts before the text of a fact; the marks of the model are found after it too. */
const NUMBER = /^(?:\**F\d+\**[:.)]?\s+)?(?:\[\d{4}-\d\d-\d\d[^\]]*\]\s*)?/
const TOPIC = /^\**topic\s+[*`]*([a-z0-9][a-z0-9-]*)[*`]*\s*:\**\s*([^]*)$/
const TAG = /^\**tag\s+\**(F\d(?:[F\d\s,&*–—-]|\b(?:and|y)\b)*):\**\s*([^]*)$/
const BRACES = /^\{([^{}\n]+)\}\s*(?=\S)/

/**
 * Takes the topics that the model wrote out of the items of its section. One with the number of a fact, and a text that
 * `known` has, is that fact, whatever it looks like.
 */
function marksOf (items: readonly string[], known: ReadonlySet<string>): Marks {
  const marks: Marks = { items: [], topics: [], tags: [], facts: [], problems: [] }
  const namesIn = (list: string) => list.split(',').map(name => name.trim().replace(/^`|`$/g, ''))
  for (const item of items) {
    const [before] = NUMBER.exec(item)!
    const text = item.slice(before.length)
    if (before && known.has(keyOf(text))) {
      marks.items.push(item)
      continue
    }
    const [, topic, words] = TOPIC.exec(text) ?? []
    const [, ids, list] = TAG.exec(text) ?? []
    const [mark, inside] = BRACES.exec(text) ?? []
    if (topic === ALWAYS) marks.problems.push(`"${text}" changed nothing: \`${ALWAYS}\` is not the name of a topic`)
    else if (topic) marks.topics.push([topic, wordsOf(words!)])
    else if (ids) {
      const names = namesIn(list!)
      if (names.every(name => NAME.test(name))) marks.tags.push({ ids: [...citedIn(ids.replaceAll('*', ''), MANY)], names, item: text })
      else marks.problems.push(`"${text}" changed nothing: after the numbers go the names of topics, or \`${ALWAYS}\``)
    } else if (mark && namesIn(inside!).every(name => NAME.test(name))) {
      const rest = text.slice(mark.length)
      marks.items.push(before + rest)
      marks.facts.push({ key: keyOf(rest), names: namesIn(inside!) })
    } else marks.items.push(item)
  }
  return marks
}

// ---------------------------------------------------------------- the handoff and its book

export type Binding = {
  /** The handoff that this session writes. */
  name: string
  text: string
  folder: string
  sources: readonly Source[]
  /** Its own book, as an earlier run left it; undefined when there is none. */
  own: { book: Book; isWhole: boolean } | undefined
  /** The date and the session of a new fact. */
  stamp: string
}
export type Bound = {
  /** What to write in its book; undefined when it has none, and `why` says the reason, if it should have one. */
  book?: Book | undefined
  why?: string | undefined
  /** The handoff. */
  text: string
  carried: Carried
  /** The facts that are only in the book, and those that no topic finds. */
  left: number
  untagged: number
  /** The topics whose words this handoff says. */
  said: string[]
  problems: string[]
}

/** The items of the handoff without its catalog, and the facts that this one names, from its own book, to put back. */
function openUp ({ name, text, sources, own }: Binding) {
  const ref = bookRef(name)
  const read = new Set(sources.flatMap(source => source.own.map(book => book.ref)))
  const all = itemsOf(text)
  const pointer = pointersIn(all).get(ref)
  const books = all.map(item => pointerOf(item)?.ref)
  const items = all.filter((item, i) => !isHeading(item) && books[i] !== ref && !read.has(books[i] ?? ''))
  return {
    read,
    pointer,
    items,
    /** Nothing in it is of a book. */
    isPlain: items.length === all.length,
    /** Those of its own book, by their number: the ones of others are facts until their book is read. */
    kept: all.filter((_, i) => books[i] === ref),
    pins: pointer && own ? own.book.facts.filter(({ id }) => pointer.ids.has(id)) : []
  }
}

/** `carry` over these items alone: among the rest of the handoff, a code block left open in one could hide a heading. */
function carryItems (text: string, items: readonly string[], texts: readonly string[], stamp: string): Carried {
  const carried = carry(listOf(itemLines(items)), texts, stamp)
  return { ...carried, text: carried.body || itemsOf(text).length ? withSection(text, carried.body || 'None') : text }
}

const pinned = (entries: readonly Entry[]) => entries.map(({ line }) => line.slice(2))

/**
 * The handoff with the whole list in it, as without a book; the topics that the model wrote stay in it, for a later run.
 * `extra` are more facts to carry. When its own book cannot be read, the lines of its catalog stay as facts.
 */
function whole (b: Binding, extra: readonly Entry[] = []): Carried {
  const { items, pins, kept, isPlain } = openUp(b)
  const texts = [...b.sources.flatMap(source => source.texts), ...(extra.length ? [listOf(extra.map(({ line }) => line))] : [])]
  if (isPlain) return carry(b.text, texts, b.stamp)
  const put = (more: readonly string[]) => carryItems(b.text, [...more, ...items], texts, b.stamp)
  if (b.own?.isWhole) return put(pinned(pins))
  const has = new Set(linesOf(put(kept).body).map(line => entryOf(line)?.id))
  return put([...pinned(pins.filter(({ id }) => !has.has(id))), ...kept])
}

const problemsOf = (b: Binding, carried: Carried) => [...b.sources.flatMap(source => source.problems), ...carried.problems]

/** The handoff with the whole list, when its book cannot hold it, or when there are to be none. */
export function unbound (b: Binding, why?: string, extra: readonly Entry[] = []): Bound {
  const carried = whole(b, extra)
  return { why, text: carried.text, carried, left: 0, untagged: 0, said: [], problems: problemsOf(b, carried) }
}

/** The handoff of this session with only the facts that matter for its next step, and the book with all of them. */
export function bind (b: Binding): Bound {
  const { folder, own, sources, stamp } = b
  const problems: string[] = []
  const path = `${folder}/${bookRef(b.name)}`
  if (own && !own.isWhole) return unbound(b, `${path} was cut or edited (it fails its check), and is left as it is. Tell the user`)

  const { items, pins, pointer, read } = openUp(b)
  const texts = sources.flatMap(source => source.texts)
  const known = new Set([...texts.flatMap(itemsOf).map(textOf), ...own?.book.facts.map(({ text }) => text) ?? []].map(keyOf))
  const marks = marksOf(items, known)
  const carried = carryItems(b.text, [...pinned(pins), ...marks.items], texts, stamp)
  const list = bookOf(bookRef(b.name), carried.body)
  const { facts, retiredHere } = list
  const byId = new Map(facts.map(fact => [fact.id, fact]))
  const byKey = new Map(facts.map(fact => [keyOf(fact.text), fact]))
  if (pointer && !own) {
    const none = [...pointer.ids].filter(id => !byId.has(id))
    if (none.length) return unbound(b, `${path} is missing, and no text was found for ${rangesOf(none)}. Tell the user before you go on`)
    problems.push(`${path} was missing: it is written again from the handoffs before it, without the topics that this session gave`)
  }

  // Its own book already joined the topics of the books it comes from, and has what this session changed since: it wins
  // over them, and only a book that came later joins it.
  const books = [...new Map(sources.flatMap(source => source.books).map(book => [book.ref, book])).values()]
  const says = own ? [own.book, ...books.filter(({ ref }) => !own.book.from.includes(ref))] : books
  const topics = new Map<string, string[]>()
  const tags = new Map<number, string[]>()
  const changed = new Set<number>()
  const [, sid = ''] = stamp.split(/ (?=\w+$)/)
  for (const book of says) {
    for (const [topic, words] of book.topics) topics.set(topic, topics.has(topic) ? joined([...topics.get(topic)!, ...words]) : words)
    const isOurs = book === own?.book || stemOf(book.ref).endsWith(`-${sid}`)
    for (const { id, text } of book.facts) {
      const now = byKey.get(keyOf(text))?.id
      const names = book.tags.get(id)
      if (now === undefined || !names) continue
      tags.set(now, [...new Set([...tags.get(now) ?? [], ...names])])
      if (isOurs && book.changed.has(id)) changed.add(now)
    }
  }
  problems.push(...marks.problems)
  for (const [topic, words] of marks.topics) {
    const now = new Set(words.map(plain))
    const out = (topics.get(topic) ?? []).filter(word => !now.has(plain(word)))
    if (out.length) problems.push(`the topic ${topic} no longer has the words: ${out.join(', ')}`)
    topics.set(topic, words)
  }
  const tag = (id: number, names: readonly string[]) => {
    if (tags.get(id)?.join() !== names.join()) changed.add(id)
    tags.set(id, [...names])
  }
  for (const { ids, names, item } of marks.tags) {
    const unknown = names.filter(name => name !== ALWAYS && !topics.has(name))
    if (unknown.length) {
      problems.push(`"${item}" changed nothing: there is no topic ${unknown.join(', ')}; write \`topic ${unknown[0]}: <its words>\` too`)
      continue
    }
    const none = ids.filter(id => !byId.has(id))
    if (none.length) problems.push(`there is no ${rangesOf(none)} to tag`)
    for (const id of ids.filter(id => byId.has(id))) {
      tag(id, names)
      const others = new Set(sources.flatMap(source => [...source.books, { facts: source.claimed }]).flatMap(book => book.facts)
        .filter(fact => fact.id === id).map(fact => byKey.get(keyOf(fact.text))?.id).filter(other => other !== undefined && other !== id))
      if (others.size) problems.push(`two handoffs had an F${id}: "${byId.get(id)!.text}" is the one tagged, and the other is ${rangesOf(others as Set<number>)}`)
    }
  }
  for (const { key, names } of marks.facts) {
    const fact = byKey.get(key)
    if (!fact) continue
    tag(fact.id, names)
    const unknown = names.filter(name => name !== ALWAYS && !topics.has(name))
    if (unknown.length) problems.push(`F${fact.id} names a topic that does not exist (${unknown.join(', ')}): it travels in every handoff until you write \`topic ${unknown[0]}: <its words>\``)
  }

  const retired = new Set([
    ...own?.book.retired ?? [], ...books.flatMap(book => [...book.retired, ...book.retiredHere]),
    ...sources.flatMap(source => source.retired)
  ])
  // The book never shrinks by itself: what it had is still there, or is retired in it.
  const exact = new Set(facts.map(({ text }) => text))
  // The numbers that the model wrote: a fact that it writes without one may get that of another, which it left out.
  const written = new Set(items.map(item => Number(STAMPED.exec(item)?.[1] ?? 0)))
  const missing: Entry[] = []
  for (const fact of own?.book.facts ?? []) {
    const isOurs = fact.stamp.endsWith(` ${sid}`)
    const isThere = isOurs ? exact.has(fact.text) : byKey.has(keyOf(fact.text))
    if (isThere || read.has(pointerOf(fact.line.slice(2))?.ref ?? '') || retiredHere.some(line => line.endsWith(` (was: ${fact.text})`))) continue
    if (!isOurs) {
      missing.push(fact)
      continue
    }
    const isReworded = written.has(fact.id) || byKey.has(keyOf(fact.text))
    retired.add(`- retired F${fact.id}: ${isReworded ? 'reworded' : 'taken out'} by the session that added it (was: ${fact.text})`)
    // A model that writes its handoff again after a compaction may have only forgotten it; one that wrote `retire` did not.
    if (!isReworded && !carried.retired.includes(fact.id)) {
      problems.push(`F${fact.id}, which this session added, is no longer in the handoff: "${fact.text}" It stays readable in ${path}, under "Retired facts"; if it still holds, write it again`)
    }
  }
  if (missing.length) return unbound(b, `the handoffs before it no longer give ${rangesOf(missing.map(({ id }) => id))}, which ${path} has. That book is left as it was, and those facts are back in the handoff`, missing)

  const all = [...problems, ...problemsOf(b, carried)]
  if (!carried.body && !topics.size && !retired.size && !own) return { text: carried.text, carried, left: 0, untagged: 0, said: [], problems: all }
  const from = [...new Set([...own?.book.from ?? [], ...sources.flatMap(source =>
    [...(source.own.length ? [] : [`archive/${source.name}`]), ...source.books.map(({ ref }) => ref)])])]
  const book = { ...list, from, topics, tags, changed, retired: [...retired] }
  // A fact that this handoff had left in the book is not a new one, not even when no source gives it any more.
  const put = new Set(pins.map(({ id }) => id))
  const added = new Set([...carried.added.filter(id => !put.has(id)), ...changed, ...facts.filter(fact => fact.stamp.endsWith(` ${sid}`)).map(({ id }) => id)])
  const here = stayHere(book, b.text, added)
  const left = facts.filter(({ id }) => !here.has(id))
  const body = [...facts.filter(({ id }) => here.has(id)).map(({ line }) => line), ...retiredHere, catalogOf(book, left, folder)].join('\n')
  return {
    book,
    text: left.length ? withSection(b.text, body) : carried.text,
    carried,
    left: left.length,
    untagged: facts.filter(({ id, line }) => !tags.get(id)?.length && !pointerOf(line)).length,
    said: marks.topics.map(([topic]) => topic),
    problems: all
  }
}

/** The facts that the handoff itself holds: `added` and those that its next step needs. */
function stayHere (book: Book, handoff: string, added: ReadonlySet<number>): Set<number> {
  const top = book.facts.at(-1)?.id ?? 0
  const lines = handoff.split('\n')
  const at = boundsOf(lines, FACTS)
  const rest = at ? [...lines.slice(0, at.start), ...lines.slice(at.end)].join('\n') : handoff
  const topics = new Set(topicsIn(book, [titleOf(handoff), ...['Next step', 'Decisions and constraints', 'Pitfalls'].map(name => section(handoff, name))].join('\n')))
  const cites = citedIn(rest, top)
  const first = book.facts.filter(({ id }) =>
    added.has(id) || cites.has(id) || travels(book, id) || book.tags.get(id)!.some(topic => topics.has(topic)))
  return new Set([...first.map(({ id }) => id), ...(first.length < book.facts.length ? citedBy(first, top) : [])])
}

/** The numbers that these facts cite; the lines of a catalog cite none, they only say where facts are. */
export const citedBy = (facts: readonly Entry[], top: number) =>
  citedIn(facts.filter(({ line }) => !pointerOf(line)).map(({ text }) => text).join('\n'), top)

/** What the model is told after the plugin wrote its handoff and its book. */
export function boundNote (path: string, folder: string, bound: Bound): string {
  const { book, carried, left, why } = bound
  const ids = (list: readonly number[]) => list.length ? ` (${rangesOf(list)})` : ''
  const where = !book
    ? why ? `The whole list is in the handoff, without a book: ${why}. ` : ''
    : `All of them are word for word in its book, ${folder}/${book.ref}` +
      (left ? `; the handoff holds the ${book.facts.length - left} that its next step needs. ` : ', and none was left out of the handoff. ') +
      (bound.untagged ? `${bound.untagged} of them ${bound.untagged === 1 ? 'has' : 'have'} no topic, and go in every handoff. ` : '') +
      (bound.said.length ? `Topics written: ${bound.said.join(', ')}. ` : '')
  return [
    `[handoff] The plugin completed "${FACTS}" in ${path}: ${carried.kept} carried, ${carried.added.length} new${ids(carried.added)}, ` +
    `${carried.retired.length} retired${ids(carried.retired)}. ${where}Do not copy them yourself. The file changed on disk: read it again before editing it.`,
    ...bound.problems.map(problem => `Check: ${problem}.`)
  ].join('\n')
}

/** A claimed handoff with the whole list back in it, for a session that works without books. */
export function fillBack (text: string, source: Source, stamp: string): string {
  const { body } = carry('', source.texts, stamp)
  return withSection(text, [body, ...source.retired].filter(Boolean).join('\n') || 'None')
}
