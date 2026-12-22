import { expect, test } from 'claude-code/testing'
import { droppedNote, droppedQuestions, questionsOf } from './questions'

const handoff = (questions: string) => `# Ship it\n\n- Continue alone: no\n\n## Status\n| 1 | a |\n\n## Open questions\n${questions}\n\n## Next step\nAfter Q1.\n`
const Q1 = '- **Q1** (blocks: next step): ¿El informe va en euros o en pesos?\n  - Context: cambia el formato\n  - Options: A) pesos (recommended) · B) euros'
const Q2 = '- **Q2** (discussion): ¿Borramos el archivo viejo `ventas-2024.csv`?'

test('questions are read with their id, their text and whether they have an answer', () => {
  expect(questionsOf(handoff(`${Q1}\n  → Answer: pesos\n${Q2}`))).toEqual([
    { id: 'Q1', text: '¿El informe va en euros o en pesos?', isBlocking: true, isAnswered: true },
    { id: 'Q2', text: '¿Borramos el archivo viejo `ventas-2024.csv`?', isBlocking: false, isAnswered: false }
  ])
  expect(questionsOf(handoff('None'))).toEqual([])
  expect(questionsOf('# No section\n')).toEqual([])
  // An arrow inside the options is not an answer.
  expect(questionsOf(handoff('- **Q1** (blocks: nothing): which path?\n  - Options: A) src → dist · B) none'))[0]!.isAnswered).toBe(false)
  // Nor is a line that only says it is still open.
  expect(questionsOf(handoff(`${Q1}\n  → Pendiente: lo dirá mañana`))[0]!.isAnswered).toBe(false)
})

test('a question that is gone without an answer is dropped; one asked again, renumbered or reworded, is not', () => {
  const before = [handoff(`${Q1}\n${Q2}`)]
  expect(droppedQuestions(handoff(Q1), before).map(q => q.id)).toEqual(['Q2'])
  expect(droppedQuestions(handoff('None'), before).map(q => q.id)).toEqual(['Q1', 'Q2'])
  expect(droppedQuestions(handoff('- **Q1** (discussion): ¿Se puede borrar el archivo `ventas-2024.csv`?\n- **Q2** (blocks: next step): ¿Informe en pesos o en euros?'), before)).toEqual([])
  expect(droppedQuestions(handoff('None'), [handoff('- **Q1** (discussion): ¿A o B?')]).length).toBe(1)
  expect(droppedQuestions(handoff('None'), [handoff(`${Q1}\n  → Respuesta: pesos`)])).toEqual([])
  expect(droppedQuestions(handoff('None'), [])).toEqual([])
})

test('a question that blocked work and now blocks nothing is told too', () => {
  const now = handoff('- **Q1** (blocks: nada): ¿El informe va en euros o en pesos?')
  expect(droppedQuestions(now, [handoff(Q1)]).map(q => q.id)).toEqual(['Q1'])
  expect(droppedQuestions(handoff(Q1), [now])).toEqual([])
})

test('the note names each dropped question, cut when it is long', () => {
  const note = droppedNote('/h/a.md', [{ id: 'Q3', text: 'x'.repeat(500), isBlocking: true, isAnswered: false }])
  expect(note).toContain('/h/a.md no longer asks')
  expect(note).toContain(`- Q3 (it blocked work): ${'x'.repeat(197)}...\n`)
})
