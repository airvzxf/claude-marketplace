import { boundsOf, section } from './guard'

// The "Lasting facts" section, carried from handoff to handoff by the plugin: the model writes only what
// changed (`- <new fact>`, `- retire F7: <why>`), so no session retypes the list, or drops part of it.
// The section has no size limit: asked to keep under one, the model shortened facts that still held.

export const FACTS = 'Lasting facts'

type Fact = { stamp: string; text: string }
export type Carried = { text: string; kept: number; added: number[]; retired: number[]; problems: string[] }

const STAMPED = /^\**F(\d+)\**[:.)]?\s+\[(\d{4}-\d\d-\d\d[^\]]*)\]\s*/
const NUMBERED = /^\**F(\d+)\**(?:\s*([:.)–—-])\**\s+|\s+(?=[^\p{L}\d]*\p{Lu}))/u
const STAMP = /^\[(\d{4}-\d\d-\d\d[^\]]*)\]\s*/
/** A date and a session, as the plugin writes them; the model sometimes makes up another. */
const isStamp = (stamp: string | undefined) => /^\d{4}-\d\d-\d\d \w{8}$/.test(stamp ?? '')
const RETIRE = /^\W*retir(?:ed?|ar?|ad[oa])\s+\**(F\d+(?:(?:[\s,&*]|\b(?:and|y)\b)+F\d+)*)\W*\s*([^]*)$/i
const NOTHING = /^\W*(none( new)?|n\/a|nothing new|no (new|changes)( lasting)?( facts)?|ningun[oa]|nada( nuevo)?|sin (novedades|cambios|datos( duraderos)? nuevos))\W*$/i

const keyOf = (text: string) => text.replace(/\s+/g, ' ').trim().replace(/\.$/, '').toLowerCase()

/** The section's items: one per line, with the lines indented under it. The whole list may be indented. */
function itemsOf (handoff: string): string[] {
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

/**
 * What an item retires, when it is a `retire` line. `was` is the text of the fact, only in a line as the plugin
 * writes it: in one of the model the number decides, whatever text it quotes.
 */
function retireOf (item: string): { ids: number[]; why: string; was: string | undefined } | undefined {
  const match = RETIRE.exec(item)
  if (!match) return undefined
  const ids = [...match[1]!.matchAll(/\d+/g)].map(id => Number(id[0]))
  const was = /\s*\(was: ([^]*)\)$/.exec(match[2]!)
  return { ids, why: match[2]!.slice(0, was?.index).trim(), was: /^retired F\d+: /.test(item) ? was?.[1] : undefined }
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
  const given = sources.map(itemsOf)
  const theirs = new Set(given.flat().flatMap(item => retireOf(item)?.ids ?? numberOf(item)))
  const written = new Set(own.map(numberOf))
  let free = Math.max(0, ...theirs) + 1
  const known = Math.max(0, ...theirs, ...written)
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
  const read = (item: string): { id?: number; fact: Fact } => {
    const stamped = STAMPED.exec(item)
    if (stamped) return { id: Number(stamped[1]), fact: { stamp: isStamp(stamped[2]) ? stamped[2]! : stamp, text: item.slice(stamped[0].length) } }
    // `F5 reloads the page` is a fact, not a number: a number has a mark or a capital after it and comes next.
    // With no fact before it, only a mark tells: `F1 Score` may be the fact's own words.
    const numbered = NUMBERED.exec(item)
    const next = numbered && (known > 0 || numbered[2]) ? Number(numbered[1]) : 0
    const text = next > known && next <= known + own.length ? item.replace(NUMBERED, '') : item
    const mark = STAMP.exec(text)
    return { fact: { stamp: isStamp(mark?.[1]) ? mark![1]! : stamp, text: mark ? text.slice(mark[0].length) : text } }
  }

  // The number that this handoff already gives to a text. One both retired and written again has two, and the retired
  // one is that of the fact of `sources`.
  const ours = new Map<string, number>()
  for (const item of own) {
    const retire = retireOf(item)
    const id = retire ? retire.ids[0]! : numberOf(item)
    const text = retire ? retire.was : item.replace(STAMPED, '')
    if (id && text && (retire || !ours.has(keyOf(text)))) ours.set(keyOf(text), id)
  }

  const before = new Set<number>() // retired by an earlier session
  const moved = new Map<number, number>() // numbers that two of the sources gave to different facts
  const others = new Map<string, { id: number | undefined; fact: Fact }>() // those that need another number, or a first one
  for (const items of given) {
    const gone = new Set(items.flatMap(item => retireOf(item)?.ids ?? []))
    for (const id of gone) before.add(id)
    for (const item of items) {
      if (retireOf(item)) continue
      const { id, fact } = read(item)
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
  // replaced with `retire F6: <why>` is F6 again, and that line finds it.
  for (const [key, { id, fact }] of others) {
    while (facts.has(free) || written.has(free)) free++
    add(fact, free)
    const number = keys.get(key)
    if (id !== undefined && number !== undefined) moved.set(id, number)
  }

  const problems: string[] = []
  const lines: string[] = []
  const gone = new Set(own.flatMap(item => retireOf(item)?.ids ?? [])) // as this handoff writes them
  for (const item of own) {
    const retire = retireOf(item)
    // The text of a line of the plugin says which fact it is: a handoff claimed later may give its number to another.
    const quoted = retire?.was === undefined ? undefined : keys.get(keyOf(retire.was))
    for (const id of quoted === undefined ? retire?.ids ?? [] : [quoted]) {
      const fact = facts.get(id)
      if (fact) lines.push(`- retired F${id}: ${retire!.why || 'no reason given'} (was: ${fact.text})`)
      else if (!written.has(id) && !retired.includes(id) && !before.has(id)) problems.push(`there is no F${id} to retire`)
      if (fact && quoted === undefined && moved.has(id)) problems.push(`two handoffs had an F${id}: "${fact.text}" is the one retired, and the other is F${moved.get(id)}`)
      if (fact) keys.delete(keyOf(fact.text))
      facts.delete(id)
      retired.push(id)
    }
  }
  const kept = facts.size
  const added: number[] = []
  for (const item of own) {
    if (retireOf(item)) continue
    const { id, fact } = read(item)
    if (id !== undefined && gone.has(id)) continue
    const isEdited = id !== undefined && facts.has(id) && !has(fact.text)
    const number = add(fact, id)
    if (number !== undefined) added.push(number)
    if (isEdited) problems.push(`you changed the text of F${id}: it is kept as it was, and yours is F${number}; retire the one that is wrong`)
  }

  const all = [...facts].sort(([a], [b]) => a - b).map(([id, fact]) => `- F${id} [${fact.stamp}] ${fact.text}`)
  const body = [...all, ...lines].join('\n')
  return {
    text: body || own.length ? withSection(handoff, body || 'None') : handoff,
    kept,
    added,
    retired,
    problems
  }
}

/** The handoff with `body` as its section, put before "Pitfalls", or at the end, when it has none. */
function withSection (handoff: string, body: string): string {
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
