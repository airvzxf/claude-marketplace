import { boundsOf, section } from './guard'

// The "Lasting facts" section, carried from handoff to handoff by the plugin: the model writes only what
// changed (`- <new fact>`, `- retire F7: <why>`), so no session retypes the list, or drops part of it.

export const FACTS = 'Lasting facts'
/** Past either of these, the model is asked, once per session, to retire some facts. Nothing is dropped for it. */
export const MAX_FACTS = 80
export const MAX_FACTS_CHARS = 12_000

type Fact = { stamp: string; text: string }
export type Carried = { text: string; kept: number; added: number[]; retired: number[]; problems: string[]; isOver: boolean }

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

/** What an item retires, when it is a `retire` line. */
function retireOf (item: string): { ids: number[]; why: string } | undefined {
  const match = RETIRE.exec(item)
  if (!match) return undefined
  const ids = [...match[1]!.matchAll(/\d+/g)].map(id => Number(id[0]))
  return { ids, why: match[2]!.replace(/\s*\(was: [^]*\)$/, '').trim() }
}

/**
 * The handoff with the facts of `sources` (the handoffs this session goes on from) in its section, less those
 * it retires, plus its new ones, numbered. Doing it again changes nothing. A retired fact stays readable, in
 * its `retired` line, for one handoff more.
 */
export function carry (handoff: string, sources: readonly string[], stamp: string): Carried {
  const facts = new Map<number, Fact>()
  const own = itemsOf(handoff)
  const given = sources.map(itemsOf)
  const numbers = [...given.flat().flatMap(item => retireOf(item)?.ids ?? []), ...[...given.flat(), ...own].map(numberOf)]
  const known = Math.max(0, ...numbers)
  let last = known
  const has = (text: string) => [...facts.values()].some(fact => keyOf(fact.text) === keyOf(text))
  const add = (fact: Fact, id?: number): number | undefined => {
    if (!fact.text || has(fact.text)) return undefined
    const number = id !== undefined && !facts.has(id) ? id : last + 1
    last = Math.max(last, number)
    facts.set(number, fact)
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

  const before = new Set<number>() // retired by an earlier session
  const moved = new Map<number, number>() // numbers that two of the sources gave to different facts
  for (const items of given) {
    const gone = new Set(items.flatMap(item => retireOf(item)?.ids ?? []))
    for (const id of gone) before.add(id)
    for (const item of items) {
      if (retireOf(item)) continue
      const { id, fact } = read(item)
      if (id !== undefined && gone.has(id)) continue
      const number = add(fact, id)
      if (id !== undefined && number !== undefined && number !== id) moved.set(id, number)
    }
  }

  const problems: string[] = []
  const lines: string[] = []
  const retired: number[] = []
  const written = new Set(own.map(numberOf))
  for (const item of own) {
    const retire = retireOf(item)
    for (const id of retire?.ids ?? []) {
      const fact = facts.get(id)
      if (fact) lines.push(`- retired F${id}: ${retire!.why || 'no reason given'} (was: ${fact.text})`)
      else if (!written.has(id) && !retired.includes(id) && !before.has(id)) problems.push(`there is no F${id} to retire`)
      if (fact && moved.has(id)) problems.push(`two handoffs had an F${id}: "${fact.text}" is the one retired, and the other is F${moved.get(id)}`)
      facts.delete(id)
      retired.push(id)
    }
  }
  const kept = facts.size
  const added: number[] = []
  for (const item of own) {
    if (retireOf(item)) continue
    const { id, fact } = read(item)
    if (id !== undefined && retired.includes(id)) continue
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
    problems,
    isOver: all.length > MAX_FACTS || all.join('\n').length > MAX_FACTS_CHARS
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
export function carriedNote (path: string, carried: Carried, isAsking: boolean): string {
  const ids = (list: readonly number[]) => list.length ? ` (${list.map(id => `F${id}`).join(', ')})` : ''
  const notes = [
    `[handoff] The plugin completed "${FACTS}" in ${path}: ${carried.kept} carried, ${carried.added.length} new${ids(carried.added)}, ` +
    `${carried.retired.length} retired${ids(carried.retired)}. Do not copy them yourself. The file changed on disk: read it again before editing it.`,
    ...carried.problems.map(problem => `Check: ${problem}.`)
  ]
  if (isAsking) {
    notes.push(`The section is past its limit (${MAX_FACTS} facts or ${MAX_FACTS_CHARS} characters). Add \`- retire F<n>: <why>\` lines to it for ` +
      'facts of finished work and for several that one new line can say together. Keep how the user works and what they forbid.')
  }
  return notes.join('\n')
}
