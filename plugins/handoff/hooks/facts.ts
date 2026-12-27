import { boundsOf, section } from './guard'

// The "Lasting facts" section, carried from handoff to handoff by the plugin: the model writes only what
// changed (`- <new fact>`, `- retire F7: <why>`), so no session retypes the list, or drops part of it.
// The section has no size limit: asked to keep under one, the model shortened facts that still held.

export const FACTS = 'Lasting facts'

type Fact = { stamp: string; text: string }
/** `body` is the section alone, empty when there is nothing in it. */
export type Carried = { text: string; body: string; kept: number; added: number[]; retired: number[]; problems: string[] }

export const STAMPED = /^\**F(\d+)\**[:.)]?\s+\[(\d{4}-\d\d-\d\d[^\]]*)\]\s*/
const NUMBERED = /^\**F(\d+)\**(?:\s*([:.)–—-])\**\s+|\s+(?!\s)(?=[^\p{L}\d]*\p{Lu}))/u
const STAMP = /^\[(\d{4}-\d\d-\d\d[^\]]*)\]\s*/
/** A date and a session, as the plugin writes them; the model sometimes makes up another. */
const isStamp = (stamp: string | undefined) => /^\d{4}-\d\d-\d\d \w{8}$/.test(stamp ?? '')
/** After the numbers, only what separates them from the reason goes: the end of the bold, spaces and one mark. */
const RETIRE = /^[^\p{L}\p{N}]*retir(?:ed?|ar?|ad[oa])\s+\**(F\d+(?:(?:[\s,&*]|\b(?:and|y)\b)+F\d+)*)\**(?:--|[:;.),–—-]|\s+(?:--|[:;.),–—-])(?=\**(?:\s|$)))?(?:\*+(?=\s|$))?\s*([^]*)$/iu
const NOTHING = /^[^\p{L}\p{N}]*(none( new)?|n\/a|nothing new|no (new|changes)( lasting)?( facts)?|ningun[oa]|nada( nuevo)?|sin (novedades|cambios|datos( duraderos)? nuevos))[^\p{L}\p{N}]*$/iu

/** What tells one fact from another: its text, whatever its spaces, its case and its final period. */
export function keyOf (text: string): string {
  const known = keysOfTexts.get(text)
  if (known !== undefined) return known
  if (keysOfTexts.size > 5000) keysOfTexts.clear()
  const key = text.replace(/\s+/g, ' ').trim().replace(/\.$/, '').toLowerCase()
  keysOfTexts.set(text, key)
  return key
}
/** Each text is asked for many times in a run, and Claude Code runs a mod without a JIT, where that is most of the time. */
const keysOfTexts = new Map<string, string>()

/** The section's items: one per line, with the lines indented under it. The whole list may be indented. */
export function itemsOf (handoff: string): string[] {
  const items: string[] = []
  const lines = section(handoff, FACTS).split('\n').filter(line => line.trim())
  const indent = Math.min(...lines.map(line => line.search(/\S/)))
  for (const line of lines.map(line => line.slice(indent))) {
    if (/^\s/.test(line) && items.length) items.push(`${items.pop()}\n${line.trimEnd()}`)
    else items.push(line.replace(/^[-*]\s+/, '').trimEnd())
  }
  return items.filter(item => !NOTHING.test(item))
}

/** The number the plugin gave an item; 0 without one. */
const numberOf = (item: string) => Number(STAMPED.exec(item)?.[1] ?? 0)

/** The numbers an item retires; none when it is not a `retire` line. */
const retiredBy = (item: string) => [...(RETIRE.exec(item)?.[1] ?? '').matchAll(/\d+/g)].map(id => Number(id[0]))

/** The texts of the facts of the sources, as `keyOf` gives them, by their length. */
type Texts = ReadonlyMap<number, ReadonlySet<string>>
const QUOTE = '(was: '

function byLength (facts: Iterable<string>): Texts {
  const texts = new Map<number, Set<string>>()
  for (const key of [...facts].map(keyOf)) texts.set(key.length, (texts.get(key.length) ?? new Set<string>()).add(key))
  return texts
}

/**
 * Where the quote at the end of a `retire` line starts, if it has one. The reason and the fact can have a `(was: ` of
 * their own, so it is the one whose text is a fact of the sources. When none is, it is one that nothing closes before the
 * end: the first in a line of the plugin, the last in one of the model, where `(was: 8) changed (today)` has none. In one
 * of the plugin the text of the fact may close its own, as `a) or b)` does: then it is the first of all.
 */
function quoteOf (line: string, isOurs: boolean, texts: Texts): number | undefined {
  if (!line.endsWith(')')) return undefined
  // The key of the line ends with the key of each quote, in the same order. Only one as long as a fact is looked up, so a
  // line with thousands of them is read once.
  const key = keyOf(line.slice(0, -1))
  let at = -1
  for (const { index } of line.matchAll(/\(was:\s/gi)) {
    at = key.indexOf(QUOTE, at + 1)
    if (at >= 0 && texts.get(key.length - at - QUOTE.length)?.has(key.slice(at + QUOTE.length))) return index
  }
  const open: number[] = []
  for (const { 0: mark, index } of line.slice(0, -1).matchAll(/[()]/g)) {
    if (mark === '(') open.push(index)
    else open.pop()
  }
  const quotes = open.filter(start => line.startsWith(QUOTE, start))
  return isOurs ? quotes[0] ?? /\(was: /.exec(line)?.index : quotes.at(-1)
}

/**
 * What an item retires, when it is a `retire` line. `was` is the text of the fact, only in a line as the plugin
 * writes it: in one of the model the number decides, whatever text it quotes.
 */
function retireOf (item: string, texts: Texts): { ids: number[]; why: string; was: string | undefined } | undefined {
  const line = RETIRE.exec(item)?.[2]
  if (line === undefined) return undefined
  const isOurs = /^retired F\d+: /.test(item)
  const quote = quoteOf(line, isOurs, texts)
  const why = line.slice(0, quote).trim()
  return {
    ids: retiredBy(item),
    why: /[\p{L}\p{N}]/u.test(why) ? why : 'no reason given',
    was: isOurs && quote !== undefined ? line.slice(quote + QUOTE.length, -1) : undefined
  }
}

/** The facts that the `retired` lines among `items` quote, as `keyOf` gives them; `facts` are the texts they may be of. */
export function retiredTexts (items: readonly string[], facts: Iterable<string>): Set<string> {
  const lines = items.filter(item => RETIRE.test(item))
  const texts = byLength(lines.length ? facts : [])
  return new Set(lines.map(item => retireOf(item, texts)?.was).filter(was => was !== undefined).map(keyOf))
}

/**
 * The handoff with the facts of `sources` (the handoffs this session goes on from) in its section, less those
 * it retires, plus its new ones, numbered. Doing it again changes nothing: a fact of `sources` that cannot keep
 * its number, because another has it, gets the same new one every time. A retired fact stays readable, in its
 * `retired` line, for one handoff more.
 */
export function carry (handoff: string, sources: readonly string[], stamp: string): Carried {
  const facts = new Map<number, Fact>()
  const keys = new Map<string, number>() // the number of each text of `facts`, which holds none twice
  const own = itemsOf(handoff)
  // `F5 reloads the page` is a fact, not a number: a number has a mark or a capital after it and comes next (`next`):
  // after `top`, the highest one so far, by no more than the `count` lines of the list. With no fact before it, only a
  // mark tells: `F1 Score` may be the fact's own words. With a mark, that of a fact retired beside it (`dead`) is one too.
  const read = (item: string, top: number, count: number, dead?: ReadonlyMap<number, string | undefined>): { id: number | undefined; next?: number | undefined; fact: Fact } => {
    const stamped = STAMPED.exec(item)
    if (stamped) return { id: Number(stamped[1]), fact: { stamp: isStamp(stamped[2]) ? stamped[2]! : stamp, text: item.slice(stamped[0].length) } }
    const numbered = NUMBERED.exec(item)
    const number = numbered && (top > 0 || numbered[2]) ? Number(numbered[1]) : 0
    const id = numbered?.[2] && dead?.get(number) !== undefined ? number : undefined
    const next = number > top && number <= top + count ? number : undefined
    const text = (id ?? next) === undefined ? item : item.replace(NUMBERED, '')
    const mark = STAMP.exec(text)
    return { id, next, fact: { stamp: isStamp(mark?.[1]) ? mark![1]! : stamp, text: mark ? text.slice(mark[0].length) : text } }
  }
  // How the lines of a source are read depends on that source alone, so it is the same every time.
  const given = sources.map(source => {
    const items = itemsOf(source)
    const top = Math.max(0, ...items.flatMap(item => [numberOf(item), ...retiredBy(item)]))
    const lines = items.filter(item => !RETIRE.test(item)).map(item => read(item, top, items.length))
    return { top, lines: lines.map(({ id, next, fact }) => ({ id: id ?? next, fact })), retires: items.filter(item => RETIRE.test(item)) }
  })
  const theirs = new Set(given.flatMap(({ lines, retires }) => [...lines.map(({ id }) => id ?? 0), ...retires.flatMap(retiredBy)]))
  const written = new Set(own.map(numberOf))
  const gone = new Set(own.flatMap(retiredBy)) // as this handoff writes them
  let free = Math.max(0, ...theirs) + 1
  const known = Math.max(0, ...given.map(({ top }) => top), ...written)
  let last = known
  const retired: number[] = []
  const has = (text: string) => keys.has(keyOf(text))
  const add = (fact: Fact, id?: number): number | undefined => {
    if (!fact.text || has(fact.text)) return undefined
    const number = id !== undefined && !facts.has(id) && !retired.includes(id) ? id : last + 1
    last = Math.max(last, number)
    facts.set(number, fact)
    keys.set(keyOf(fact.text), number)
    return number
  }
  const texts = byLength(given.flatMap(({ lines }) => lines.map(({ fact }) => fact.text)))

  // The number that this handoff already gives to a text. One both retired and written again has two, and the retired
  // one is that of the fact of `sources`.
  const ours = new Map<string, number>()
  for (const item of own) {
    const retire = retireOf(item, texts)
    const id = retire ? retire.ids[0]! : numberOf(item)
    const text = retire ? retire.was : item.replace(STAMPED, '')
    if (id && text && (retire || !ours.has(keyOf(text)))) ours.set(keyOf(text), id)
  }

  const before = new Map<number, string | undefined>() // retired by an earlier session, with their text if it is there
  const moved = new Map<number, number>() // numbers that two of the sources gave to different facts
  const others = new Map<string, { id: number | undefined; fact: Fact }>() // those that need another number, or a first one
  for (const { lines, retires } of given) {
    const gone = new Set(retires.flatMap(retiredBy))
    for (const item of retires) {
      const { ids, was } = retireOf(item, texts)!
      for (const id of ids) before.set(id, was === undefined ? before.get(id) : keyOf(was))
    }
    for (const { id, fact } of lines) {
      const key = keyOf(fact.text)
      if (keys.has(key) || others.has(key) || (id !== undefined && gone.has(id))) continue
      if (id !== undefined && !facts.has(id)) add(fact, id)
      else {
        const had = ours.get(key)
        if (had !== undefined && !theirs.has(had) && !facts.has(had)) add(fact, had)
        others.set(key, { id, fact })
      }
    }
  }
  // Those still without a number get the first ones that nobody has, in order. So a fact whose line the model
  // replaced with `retire F6: <why>` is F6 again, and that line finds it, also when a new fact was written as F6.
  for (const [key, { id, fact }] of others) {
    while (facts.has(free) || (written.has(free) && !gone.has(free))) free++
    add(fact, free)
    const number = keys.get(key)
    if (id !== undefined && number !== undefined) moved.set(id, number)
  }

  const problems: string[] = []
  const lines: string[] = []
  const dead = new Map<number, string | undefined>() // the text of the fact that each number of `gone` retires, if known
  for (const item of own) {
    const retire = retireOf(item, texts)
    // The text of a line of the plugin says which fact it is: a handoff claimed later may give its number to another.
    const quoted = retire?.was === undefined ? undefined : keys.get(keyOf(retire.was))
    for (const id of quoted === undefined ? retire?.ids ?? [] : [quoted]) {
      const fact = facts.get(id)
      if (fact) lines.push(`- retired F${id}: ${retire!.why} (was: ${fact.text})`)
      else if (!written.has(id) && !retired.includes(id) && !before.has(id)) problems.push(`there is no F${id} to retire`)
      if (fact && quoted === undefined && moved.has(id)) problems.push(`two handoffs had an F${id}: "${fact.text}" is the one retired, and the other is F${moved.get(id)}`)
      const number = quoted === undefined ? id : retire!.ids[0]!
      dead.set(number, dead.get(number) ?? (fact ? keyOf(fact.text) : before.get(id)))
      if (fact) keys.delete(keyOf(fact.text))
      facts.delete(id)
      retired.push(id)
    }
  }
  const kept = facts.size
  const added: number[] = []
  for (const item of own) {
    if (RETIRE.test(item)) continue
    const { id, fact } = read(item, known, own.length, dead)
    const isReused = id !== undefined && gone.has(id)
    if (isReused) {
      // The line of the retired fact goes. With no text to tell which one it is, that is the first with its number.
      const key = keyOf(fact.text)
      if (dead.get(id) === undefined) dead.set(id, key)
      if (dead.get(id) === key) continue
    }
    const isEdited = !isReused && id !== undefined && facts.has(id) && !has(fact.text)
    const number = add(fact, isReused ? undefined : id)
    if (number === undefined) continue
    added.push(number)
    if (isReused) problems.push(`you wrote a new fact with the number of F${id}, which you retire: it is kept as F${number}`)
    if (isEdited) problems.push(`you changed the text of F${id}: it is kept as it was, and yours is F${number}; retire the one that is wrong`)
  }

  const all = [...facts].sort(([a], [b]) => a - b).map(([id, fact]) => `- F${id} [${fact.stamp}] ${fact.text}`)
  const body = [...all, ...lines].join('\n')
  return {
    text: body || own.length ? withSection(handoff, body || 'None') : handoff,
    body,
    kept,
    added,
    retired,
    problems
  }
}

/** The handoff with `body` as its section, put before "Pitfalls", or at the end, when it has none. */
export function withSection (handoff: string, body: string): string {
  const lines = handoff.split('\n')
  const own = boundsOf(lines, FACTS)
  const next = own ?? boundsOf(lines, 'Pitfalls')
  if (!next) return `${handoff.trimEnd()}\n\n## ${FACTS}\n${body}\n`
  const rest = lines.slice(own ? own.end : next.start)
  return [...lines.slice(0, next.start), `## ${FACTS}`, body, '', ...rest].join('\n')
}

/** What the model is told after the plugin changed its handoff. */
export function carriedNote (path: string, carried: Carried): string {
  const ids = (list: readonly number[]) => list.length ? ` (${list.map(id => `F${id}`).join(', ')})` : ''
  return [
    `[handoff] The plugin completed "${FACTS}" in ${path}: ${carried.kept} carried, ${carried.added.length} new${ids(carried.added)}, ` +
    `${carried.retired.length} retired${ids(carried.retired)}. Do not copy them yourself. The file changed on disk: read it again before editing it.`,
    ...carried.problems.map(problem => `Check: ${problem}.`)
  ].join('\n')
}
