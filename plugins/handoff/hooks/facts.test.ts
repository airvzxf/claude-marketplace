import { expect, test } from 'claude-code/testing'
import { carry, carriedNote } from './facts'

const NEW = '2026-12-21 bbbbbbbb'
const doc = (...facts: string[]) => `# Goal\n\n## Next step\nTask 2.\n\n## Lasting facts\n${facts.map(f => `- ${f}`).join('\n')}\n\n## Pitfalls\n- none\n`
const OLD = doc('F1 [2026-12-20 aaaaaaaa] No tocar la rama `legacy`.', 'F2 [2026-12-20 aaaaaaaa] El servidor va en el puerto 8417.\n  - lo pide el proxy', 'F4 [2026-12-20 aaaaaaaa] Máximo 3 procesos.')
const facts = (text: string) => text.split('## Lasting facts\n')[1]!.split('\n\n## ')[0]!.trimEnd().split('\n')

test('the facts of the resumed handoff are copied word for word, and the new ones numbered after them', () => {
  const c = carry(doc('La licencia es MPL-2.0.'), [OLD], NEW)
  expect(facts(c.text)).toEqual([
    '- F1 [2026-12-20 aaaaaaaa] No tocar la rama `legacy`.',
    '- F2 [2026-12-20 aaaaaaaa] El servidor va en el puerto 8417.',
    '  - lo pide el proxy',
    '- F4 [2026-12-20 aaaaaaaa] Máximo 3 procesos.',
    `- F5 [${NEW}] La licencia es MPL-2.0.`
  ])
  expect([c.kept, c.added, c.retired, c.problems]).toEqual([3, [5], [], []])
  expect(c.text).toContain('\n\n## Pitfalls\n- none\n')
})

test('doing it again changes nothing, retired and new facts included', () => {
  const once = carry(doc('El servidor va en el puerto 8533.', 'retire F2: el puerto cambió'), [OLD], NEW)
  expect(facts(once.text)).toEqual([
    '- F1 [2026-12-20 aaaaaaaa] No tocar la rama `legacy`.',
    '- F4 [2026-12-20 aaaaaaaa] Máximo 3 procesos.',
    `- F5 [${NEW}] El servidor va en el puerto 8533.`,
    '- retired F2: el puerto cambió (was: El servidor va en el puerto 8417.',
    '  - lo pide el proxy)'
  ])
  const twice = carry(once.text, [OLD], NEW)
  expect(twice.text).toBe(once.text)
  expect(twice.problems).toEqual([])
})

test('a retired fact is gone in the handoff after the next, and its number is not used again', () => {
  const second = carry(doc('retire F4: la máquina es otra'), [OLD], NEW).text
  const third = carry(doc('Un dato más.'), [second], '2026-12-22 cccccccc')
  expect(facts(third.text).join('\n')).not.toContain('Máximo')
  expect(third.added).toEqual([5])
})

test('a fact retired and written again in the same handoff is a new one', () => {
  const c = carry(doc('retire F4: mal fechado', 'Máximo 3 procesos.'), [OLD], NEW)
  expect([c.kept, c.added, c.retired, c.problems]).toEqual([2, [5], [4], []])
  expect(carry(c.text, [OLD], NEW).text).toBe(c.text)
})

test('a section left empty, with "None" or missing still gets every fact', () => {
  for (const text of [doc(), doc('None'), doc('Ninguno.'), '# Goal\n\n## Pitfalls\n- x\n', '# Goal\n']) {
    const c = carry(text, [OLD], NEW)
    expect(c.kept).toBe(3)
    expect(facts(c.text).length).toBe(4)
    expect(carry(c.text, [OLD], NEW).text).toBe(c.text)
  }
})

test('facts copied by hand are not repeated, and a changed one is kept beside the original', () => {
  const c = carry(doc('F1 [2026-12-20 aaaaaaaa] No tocar la rama `legacy`', 'Máximo 3 procesos.', 'F2 [2026-12-20 aaaaaaaa] El servidor va en el 8533.'), [OLD], NEW)
  expect(c.added).toEqual([5])
  expect(facts(c.text).length).toBe(5)
  expect(c.problems).toEqual(['you changed the text of F2: it is kept as it was, and yours is F5; retire the one that is wrong'])
})

test('a handoff from before the numbers gets them, in its order', () => {
  const c = carry(doc('Tres.'), [doc('[2026-12-19 99999999] Uno.', '[2026-12-20 aaaaaaaa] Dos.')], NEW)
  expect(facts(c.text)).toEqual(['- F1 [2026-12-19 99999999] Uno.', '- F2 [2026-12-20 aaaaaaaa] Dos.', `- F3 [${NEW}] Tres.`])
})

test('two resumed handoffs are joined, and equal numbers with other facts are kept', () => {
  const c = carry(doc(), [OLD, doc('F1 [2026-12-20 dddddddd] Otra cosa.', 'F2 [2026-12-20 dddddddd] Máximo 3 procesos.')], NEW)
  expect(facts(c.text).at(-1)).toBe('- F5 [2026-12-20 dddddddd] Otra cosa.')
  expect(c.kept).toBe(4)
})

// Two handoffs that gave F1, F2 and F4 to different facts: those of the second become F5, F6 and F7.
const OTHER = doc('F1 [2026-12-20 dddddddd] El panel usa el puerto 90 (antes 80).', 'F2 [2026-12-20 dddddddd] Copia diaria:\n  - a las 3 (hora local)\n  - en `/srv`', 'F4 [2026-12-20 dddddddd] El límite es 5 (was: 3)')
const BOTH = [OLD, OTHER]
const MOVED = ['El panel usa el puerto 90 (antes 80).', 'Copia diaria:\n  - a las 3 (hora local)\n  - en `/srv`', 'El límite es 5 (was: 3)']
const joined = () => carry(doc('La licencia es MPL-2.0.', 'Uso lector de pantalla.'), BOTH, NEW).text
const count = (text: string, part: string) => text.split(part).length - 1

/** The text, after checking that two more passes change nothing and tell nothing. */
function settled (text: string, sources: readonly string[]): string {
  for (let pass = 2; pass <= 3; pass++) {
    const c = carry(text, sources, NEW)
    expect(c.text).toBe(text)
    expect(c.problems).toEqual([])
  }
  return text
}

test('facts whose number was taken get the same new one every time', () => {
  const once = carry(doc('La licencia es MPL-2.0.', 'Uso lector de pantalla.'), BOTH, NEW)
  expect(facts(once.text).slice(4)).toEqual([
    '- F5 [2026-12-20 dddddddd] El panel usa el puerto 90 (antes 80).',
    '- F6 [2026-12-20 dddddddd] Copia diaria:',
    '  - a las 3 (hora local)',
    '  - en `/srv`',
    '- F7 [2026-12-20 dddddddd] El límite es 5 (was: 3)',
    `- F8 [${NEW}] La licencia es MPL-2.0.`,
    `- F9 [${NEW}] Uso lector de pantalla.`
  ])
  settled(once.text, BOTH)
  // As without a clash, the facts of this handoff count as new every time, and those of the others never.
  const twice = carry(once.text, BOTH, NEW)
  expect([twice.kept, twice.added, twice.retired, twice.problems]).toEqual([once.kept, [8, 9], [], []])
})

test('a fact with a new number is retired by it, with its line kept or replaced', () => {
  for (const [i, text] of MOVED.entries()) {
    const line = `- F${i + 5} [2026-12-20 dddddddd] ${text}\n`
    const before = joined()
    expect(before).toContain(line)
    for (const kept of [line, '']) {
      const c = carry(before.replace(line, () => `${kept}- retire F${i + 5}: ya no\n`), BOTH, NEW)
      expect([c.kept, c.added, c.retired, c.problems]).toEqual([5, [8, 9], [i + 5], []])
      expect(settled(c.text, BOTH)).toBe(before.replace(line, '').replace('\n\n## Pitfalls', () => `\n- retired F${i + 5}: ya no (was: ${text})\n\n## Pitfalls`))
    }
  }
})

test('several facts with a new number are retired at once, also when the section is written again from nothing', () => {
  const c = carry(doc('retire F5 y F7: ya no', 'Uso lector de pantalla.'), BOTH, NEW)
  expect([c.kept, c.added, c.retired, c.problems]).toEqual([4, [8], [5, 7], []])
  expect(c.text).toContain(`- F6 [2026-12-20 dddddddd] ${MOVED[1]}\n`)
  settled(c.text, BOTH)
})

test('a fact with a new number, retired and written again, is a new one', () => {
  const c = carry(joined().replace('\n\n## Pitfalls', '\n- retire F7: mal fechado\n- El límite es 5 (was: 3)\n\n## Pitfalls'), BOTH, NEW)
  expect(facts(settled(c.text, BOTH)).slice(-2)).toEqual([`- F10 [${NEW}] El límite es 5 (was: 3)`, '- retired F7: mal fechado (was: El límite es 5 (was: 3))'])
})

test('a handoff claimed later may use the new numbers: no fact is lost, repeated or retired by it', () => {
  const late = doc(...[1, 4, 5, 6].map(id => `F${id} [2026-12-20 eeeeeeee] Tardío ${id}.`))
  const retired = carry(joined().replace('\n\n## Pitfalls', '\n- retire F5: ya no\n\n## Pitfalls'), BOTH, NEW).text
  for (const sources of [[...BOTH, late], [late, ...BOTH], [OLD, late, OTHER]]) {
    for (const [text, isRetired] of [[joined(), false], [retired, true]] as const) {
      const after = settled(carry(text, sources, NEW).text, sources)
      const alive = after.split('- retired')[0]!
      for (const id of [1, 4, 5, 6]) expect(count(alive, `] Tardío ${id}.\n`)).toBe(1)
      for (const part of ['No tocar la rama', 'El servidor va', 'Máximo 3', 'La licencia', 'Uso lector', ...MOVED.slice(1)]) expect(count(after, `] ${part}`)).toBe(1)
      expect(count(alive, MOVED[0]!)).toBe(isRetired ? 0 : 1)
      expect(count(after, `: ya no (was: ${MOVED[0]!})`)).toBe(isRetired ? 1 : 0)
      // The late one keeps the numbers that only the moved facts had, and those it does not use stay as they were.
      for (const id of [5, 6]) expect(after).toContain(`- F${id} [2026-12-20 eeeeeeee] Tardío ${id}.\n`)
      expect(after).toContain('- F7 [2026-12-20 dddddddd] El límite es 5 (was: 3)\n')
      expect(after).toContain(`- F9 [${NEW}] Uso lector de pantalla.\n`)
    }
  }
})

test('a handoff claimed later that repeats a retired fact, with the number of a new one, does not take the new one away', () => {
  const late = doc('F8 [2026-12-20 eeeeeeee] El panel usa el puerto 90 (antes 80).')
  const retired = carry(joined().replace('\n\n## Pitfalls', '\n- retire F5: ya no\n\n## Pitfalls'), BOTH, NEW).text
  const sources = [late, ...BOTH]
  const after = settled(carry(retired, sources, NEW).text, sources)
  expect(count(after, '] La licencia es MPL-2.0.\n')).toBe(1)
  expect(count(after, `- retired F8: ya no (was: ${MOVED[0]})`)).toBe(1)
  expect(count(after, MOVED[0]!)).toBe(1)
})

test('in a `retire` line of the model the number decides, whatever text it quotes', () => {
  const before = carry(doc('Uno.', 'Dos.'), [OLD], NEW).text
  const c = carry(before.replace('\n\n## Pitfalls', '\n- retire F6: duplicado (was: No tocar la rama `legacy`.)\n\n## Pitfalls'), [OLD], NEW)
  expect([c.kept, c.added, c.retired, c.problems]).toEqual([3, [5], [6], []])
  expect(settled(c.text, [OLD])).toBe(before.replace(`- F6 [${NEW}] Dos.\n`, ''))

  const moved = joined()
  const other = carry(moved.replace('\n\n## Pitfalls', '\n- retire F6: duplicado (was: No tocar la rama `legacy`.)\n\n## Pitfalls'), BOTH, NEW)
  expect([other.kept, other.retired, other.problems]).toEqual([5, [6], []])
  expect(count(settled(other.text, BOTH), 'No tocar la rama')).toBe(1)
  expect(other.text).toContain('- F1 [2026-12-20 aaaaaaaa] No tocar la rama `legacy`.\n')
  expect(other.text).toContain(`- retired F6: duplicado (was: ${MOVED[1]})\n`)
})

test('a fact with a new number is retired by a line of the model that quotes it and replaces its own', () => {
  const c = carry(joined().replace(/- F5 .*/, () => `- retire F5: ya no (was: ${MOVED[0]})`), BOTH, NEW)
  expect([c.kept, c.added, c.retired, c.problems]).toEqual([5, [8, 9], [5], []])
  expect(count(settled(c.text, BOTH), MOVED[0]!)).toBe(1)
  expect(c.text).toContain(`- retired F5: ya no (was: ${MOVED[0]})\n`)
})

test('a number the model made up, equal to the one a moved fact would get, leaves both', () => {
  const c = carry(doc(`F5 [${NEW}] La licencia es MPL-2.0.`), BOTH, NEW)
  expect(facts(c.text).filter(line => /^- F[5-9]/.test(line))).toEqual([
    `- F5 [${NEW}] La licencia es MPL-2.0.`,
    '- F6 [2026-12-20 dddddddd] El panel usa el puerto 90 (antes 80).',
    '- F7 [2026-12-20 dddddddd] Copia diaria:',
    '- F8 [2026-12-20 dddddddd] El límite es 5 (was: 3)'
  ])
  expect([c.added, c.problems]).toEqual([[5], []])
  settled(c.text, BOTH)
  const retired = carry(c.text.replace(/- F6 .*/, '- retire F6: ya no'), BOTH, NEW)
  expect([retired.kept, retired.retired, retired.problems]).toEqual([5, [6], []])
  expect(settled(retired.text, BOTH)).toContain(`- retired F6: ya no (was: ${MOVED[0]})`)
})

test('facts from before the numbers keep the first one they get', () => {
  const sources = [doc('[2026-12-19 99999999] Uno.', '[2026-12-20 aaaaaaaa] Dos.')]
  const once = carry(doc('Tres.'), sources, NEW).text
  expect(facts(settled(once, sources))).toEqual(['- F1 [2026-12-19 99999999] Uno.', '- F2 [2026-12-20 aaaaaaaa] Dos.', `- F3 [${NEW}] Tres.`])
})

test('several are retired in one line; a wrong number is told; the number the model gives is not text', () => {
  const c = carry(doc('- retire F1, F2 y F9: trabajo terminado', 'F5: Uso lector de pantalla.', 'F5 recarga la página del panel.'), [OLD], NEW)
  expect(c.retired).toEqual([1, 2, 9])
  expect(c.problems).toEqual(['there is no F9 to retire'])
  expect(c.text).toContain('] Uso lector de pantalla.')
  expect(c.text).toContain('] F5 recarga la página del panel.')
})

test('hundreds of long facts are carried whole, and the model is not asked to retire any', () => {
  const old = Array.from({ length: 500 }, (_, i) => `F${i + 1} [2026-12-20 aaaaaaaa] Dato ${i + 1}: ${'detalle '.repeat(100)}fin.`)
  const c = carry(doc('Uno más.'), [doc(...old)], NEW)
  expect(facts(c.text)).toEqual([...old.map(fact => `- ${fact}`), `- F501 [${NEW}] Uno más.`])
  expect(carriedNote('/h/1.md', c)).toBe(
    '[handoff] The plugin completed "Lasting facts" in /h/1.md: 500 carried, 1 new (F501), 0 retired. ' +
    'Do not copy them yourself. The file changed on disk: read it again before editing it.')
})

test('without facts the handoff is left alone', () => {
  expect(carry('# Goal\n\n## Next step\nx\n', [], NEW).text).toBe('# Goal\n\n## Next step\nx\n')
})

test('a number or a mark the model made up is not left in the text', () => {
  const c = carry(doc('F5 [2026-12-21 16:18] Uno.', '[2026-12-21] Dos.', 'F6 [2026-12-21 bbbbbbbb] Tres.', 'F7 Rama `x`: no.'), [OLD], NEW)
  expect(facts(c.text).slice(-4)).toEqual([`- F5 [${NEW}] Uno.`, `- F6 [${NEW}] Tres.`, `- F7 [${NEW}] Dos.`, `- F8 [${NEW}] Rama \`x\`: no.`])
  expect(carry(c.text, [OLD], NEW).text).toBe(c.text)
})

test('a list indented as a whole is read line by line', () => {
  const c = carry('# G\n\n## Lasting facts\n\n    - Cinco.\n      - detalle\n    - retire F4: ya no\n    - Seis.\n', [OLD], NEW)
  expect(facts(c.text).slice(-4)).toEqual([`- F5 [${NEW}] Cinco.`, '  - detalle', `- F6 [${NEW}] Seis.`, '- retired F4: ya no (was: Máximo 3 procesos.)'])
  expect(carry(c.text, [OLD], NEW).text).toBe(c.text)
})

test('retire takes the ways a list of numbers is written', () => {
  for (const line of ['retire F1, F2, and F4: x', 'retire **F1**, **F2** & **F4**: x', 'Retirar F1, F2 y F4: x', 'retire F1 F2 F4: x']) {
    const c = carry(doc(line), [OLD], NEW)
    expect([c.retired, c.kept, c.added, c.problems]).toEqual([[1, 2, 4], 0, [], []])
  }
})

test('retiring from one of two handoffs with the same number says which fact went', () => {
  const c = carry(doc('retire F1: ya no'), [OLD, doc('F1 [2026-12-20 dddddddd] Otra cosa.')], NEW)
  expect(c.problems).toEqual(['two handoffs had an F1: "No tocar la rama `legacy`." is the one retired, and the other is F5'])
})

test('which of two facts was retired is told once', () => {
  const c = carry(doc('retire F1: ya no'), BOTH, NEW)
  expect(c.problems.length).toBe(1)
  expect(settled(c.text, BOTH)).toContain('- retired F1: ya no (was: No tocar la rama `legacy`.)')
})

test('when nothing is left the section says so, and a wrong number is still told', () => {
  const c = carry(doc(`F1 [${NEW}] Uno.`, 'retire F1: x', 'retire F9: y'), [], NEW)
  expect(facts(c.text)).toEqual(['None'])
  expect(c.problems).toEqual(['there is no F9 to retire'])
  expect(carry(c.text, [], NEW).text).toBe(c.text)
})

test('a heading inside a code block is not the section', () => {
  const block = '```markdown\n## Lasting facts\n- <new fact>\n\n## Pitfalls\n```'
  const c = carry(`# G\n\n## Status\n${block}\n\n## Pitfalls\n- x\n`, [OLD], NEW)
  expect(c.text.startsWith(`# G\n\n## Status\n${block}\n\n## Lasting facts\n- F1 [`)).toBe(true)
  expect(c.text.endsWith('- F4 [2026-12-20 aaaaaaaa] Máximo 3 procesos.\n\n## Pitfalls\n- x\n')).toBe(true)
  expect(c.added).toEqual([])
})

test('a code block left open, or on one line, does not hide the section', () => {
  for (const fence of ['```', '```true```']) {
    for (const text of [`# G\n\n## Verify\n${fence}\n\n## Lasting facts\n- Cinco.\n`, `# G\n\n## Verify\n${fence}\n`]) {
      const once = carry(text, [OLD], NEW).text
      expect(once.split('## Lasting facts').length).toBe(2)
      expect(carry(once, [OLD], NEW).text).toBe(once)
    }
  }
})

test('a first fact may open with its own F1, and a line that says there is nothing is not a fact', () => {
  expect(facts(carry(doc('F1 Score mínimo: 0.9.'), [], NEW).text)).toEqual([`- F1 [${NEW}] F1 Score mínimo: 0.9.`])
  for (const line of ['N/A', 'No new lasting facts.', '(no changes)', 'Sin datos duraderos nuevos.']) expect(carry(doc(line), [OLD], NEW).added).toEqual([])
})
