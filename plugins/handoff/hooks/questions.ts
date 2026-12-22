// The open questions of a handoff, so that none is lost when the next one is written. Kept apart from the engine so
// it can be tested alone.
import { section } from './guard'

/** `isBlocking`: something waits on it, as in `(blocks: task 3)`; not `(blocks: nothing)` nor `(discussion)`. */
export type Question = { id: string; text: string; isBlocking: boolean; isAnswered: boolean }

/** The questions under "Open questions": each `- **Q1** ...` line with the lines below it. */
export function questionsOf (handoff: string): Question[] {
  const found: Question[] = []
  for (const line of section(handoff, 'Open questions').split('\n')) {
    const head = /^\s*[-*]\s+[*_]{0,2}(Q\d+)[*_]{0,2}\s*(?:\(([^)]*)\))?[*_:\s]*(.*)$/.exec(line)
    if (head) {
      const isBlocking = /\b(?:block|bloque)/i.test(head[2] ?? '') && !/\b(?:nothing|none|nada|ningun[ao]?)\b/i.test(head[2] ?? '')
      found.push({ id: head[1]!, text: head[3]!.trim(), isBlocking, isAnswered: false })
    }
    // The skill writes an answer under its question, as `→ Answer: ...`; one in a language not listed is asked about again.
    const last = found.at(-1)
    if (last && /→\s*[*_]{0,2}(?:answer|respuesta|resposta|réponse|antwort|risposta)/i.test(line)) last.isAnswered = true
  }
  return found
}

/** The words that tell one question from another: those of four letters or more, else the whole text. */
const wordsOf = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}_]{4,}/gu) ?? [text.toLowerCase()])

/**
 * The questions still open in the `earlier` handoffs that `handoff` no longer asks, or asks as if nothing waited on
 * them any more: half of the words are enough to know one again.
 */
export function droppedQuestions (handoff: string, earlier: readonly string[]): Question[] {
  const asked = questionsOf(handoff).map(({ text, isBlocking }) => ({ words: wordsOf(text), isBlocking }))
  return earlier.flatMap(questionsOf).filter(question => {
    if (question.isAnswered) return false
    const words = wordsOf(question.text)
    const same = asked.filter(other => [...words].filter(word => other.words.has(word)).length * 2 >= words.size)
    return !same.length || (question.isBlocking && !same.some(other => other.isBlocking))
  })
}

/** What the model is told when its handoff no longer asks a question that was open, or no longer waits on it. */
export function droppedNote (path: string, dropped: readonly Question[]): string {
  const short = (text: string) => text.length > 200 ? `${text.slice(0, 197)}...` : text
  return [
    `[handoff] ${path} no longer asks what was open in the handoff before it, or no longer says what it blocks:`,
    ...dropped.map(question => `- ${question.id}${question.isBlocking ? ' (it blocked work)' : ''}: ${short(question.text)}`),
    'Put back each one the user has not answered, with its context, its options and what it blocks. Leave out only ' +
    'one that was answered or that the work settled, with the outcome written in the handoff; say that one blocks ' +
    'nothing only when no work waits on it any more.'
  ].join('\n')
}
