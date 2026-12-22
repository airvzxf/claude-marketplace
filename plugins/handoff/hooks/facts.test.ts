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
