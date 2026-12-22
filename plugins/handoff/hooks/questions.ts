// The open questions of a handoff, so that none is lost when the next one is written. Kept apart from the engine so
// it can be tested alone.
import { section } from './guard'

export type Question = { id: string; text: string; isAnswered: boolean }

/** The questions under "Open questions": each `- **Q1** ...` line with the lines below it. */
export function questionsOf (handoff: string): Question[] {
  const found: Question[] = []
  for (const line of section(handoff, 'Open questions').split('\n')) {
    const head = /^\s*[-*]\s+[*_]{0,2}(Q\d+)[*_]{0,2}\s*(?:\([^)]*\))?[*_:\s]*(.*)$/.exec(line)
    if (head) found.push({ id: head[1]!, text: head[2]!.trim(), isAnswered: false })
    // The skill writes an answer under its question, as `→ Answer: ...`, in the language of the handoff.
    const last = found.at(-1)
    if (last && (/^\s*(?:[-*]\s+)?[*_]{0,2}→/.test(line) || /→\s*[*_]{0,2}(?:answer|respuesta)/i.test(line))) last.isAnswered = true
  }
  return found
}

/** The words that tell one question from another: those of four letters or more. */
const wordsOf = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}_]{4,}/gu) ?? [])

/** The questions still open in the `earlier` handoffs that `handoff` no longer asks: half of the words are enough to know one again. */
export function droppedQuestions (handoff: string, earlier: readonly string[]): Question[] {
  const asked = questionsOf(handoff).map(question => wordsOf(question.text))
  return earlier.flatMap(questionsOf).filter(question => {
    const words = wordsOf(question.text)
    if (question.isAnswered || !words.size) return false
    return !asked.some(other => [...words].filter(word => other.has(word)).length * 2 >= words.size)
  })
}

/** What the model is told when its handoff no longer asks a question that was open. */
export function droppedNote (path: string, dropped: readonly Question[]): string {
  const short = (text: string) => text.length > 200 ? `${text.slice(0, 197)}...` : text
  return [
    `[handoff] ${path} no longer asks what was open in the handoff before it:`,
    ...dropped.map(question => `- ${question.id}: ${short(question.text)}`),
    'Put back each one the user has not answered, with its context, its options and what it blocks. Leave out only ' +
    'one that was answered or that the work settled, with the outcome written in the handoff.'
  ].join('\n')
}
