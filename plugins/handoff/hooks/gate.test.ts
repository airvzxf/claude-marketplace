import { expect, test } from 'claude-code/testing'
import { bind, bookRef, bookText, gather } from './book'
import { isReading, judgeCall, linesIn, neededFor, newGate, noteForPrompt, type Shelf, shelfOf, textOfCall } from './gate'

const FOLDER = '/state/claude-handoffs/-work-app'
const A = '2026-12-20 aaaaaaaa'
const ONE = '20261220-100000-aaaaaaaa.md'
const TWO = '20261220-110000-bbbbbbbb.md'
const PATH = `${FOLDER}/archive/20261220-110000-bbbbbbbb.claimed-cccccccc.md`

/** A handoff whose book has five facts: F1 and F2 of the topic `caja`, F3 of `red`, cited by F2, F4 of no topic, and F5 new, only cited by F3. */
async function claimed (change: (book: string) => string | undefined = book => book, extra = '') {
  const files = new Map<string, string>()
  const read = async (ref: string) => files.get(ref)
  const first = bind({
    name: ONE, folder: FOLDER, sources: [], own: undefined, stamp: A,
    text: '# G\n\n## Lasting facts\n- {caja} La caja no tiene red.\n- {caja} Abrir la caja:\n  - con `srt`\n  - ver F3\n- {red} El puerto es 8417, ver F5.\n- Israel firma.\n- {red} Sin IPv6.\n- topic caja: caja, srt\n- topic red: red, puerto\n'
  })
  files.set(bookRef(ONE), await bookText(first.book!, FOLDER))
  const second = bind({ name: TWO, text: '# G\n', folder: FOLDER, sources: [await gather(ONE, first.text, FOLDER, read)], own: undefined, stamp: '2026-12-20 bbbbbbbb' })
  const file = change(await bookText(second.book!, FOLDER))
  if (file !== undefined) files.set(bookRef(TWO), file)
  const text = second.text + extra
  return { text, file, shelf: shelfOf(PATH, await gather(TWO, text, FOLDER, read)) }
}
const ids = (shelves: Shelf[], text: string) => neededFor(shelves, text).map(({ fact }) => fact.id)
const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] })

test('an action needs the facts that travel always, those of the topics it touches, and those that these cite', async () => {
  const { shelf } = await claimed()
  expect(ids([shelf], 'ls')).toEqual([4])
  expect(ids([shelf], 'abrir la CAJA')).toEqual([4, 1, 2, 3])
  expect(ids([shelf], 'el puerto')).toEqual([4, 3, 5])
  expect(neededFor([shelf], 'srt y puerto').map(({ topics }) => topics)).toEqual([[], ['caja'], ['caja'], ['red'], ['red']])
  // A fact that only the handoff has, from a version without books.
  const old = await claimed(undefined, '\n- F9 [2026-12-20 bbbbbbbb] Suelto.\n')
  expect(ids([old.shelf], 'ls')).toEqual([4, 9])
})

test('the lines of the conversation are those of its texts, its calls and its results, with the numbers of `Read` or without', () => {
  const lines = linesIn([
    user('uno\ndos'),
    { content: [{ type: 'thinking', thinking: 'no' }, { type: 'tool_use', input: { edits: [{ new_string: 'tres\n  cuatro' }] } }] },
    { content: [{ type: 'tool_result', content: '     1\tcinco\n    12→  seis\nsiete\tocho muy largo\n1234567890\tno' }, { type: 'tool_result', content: [{ type: 'text', text: 'nueve' }, { type: 'image', source: {} }] }] }
  ])
  for (const line of ['uno', 'dos', 'tres', '  cuatro', 'cinco', '  seis', 'siete\tocho muy largo', 'nueve']) expect([line, lines.has(line)]).toEqual([line, true])
  expect(lines.has('no')).toBe(false)
})

test('the text of a call is all of it, without the paths that name the project', () => {
  const input = { tool: 'Agent', tool_use_id: 'caja', agentId: 'caja', prompt: 'mira /work/caja/src', options: { list: ['red', 3] } }
  expect(textOfCall(input, ['/work/caja'])).toBe('\nmira  /src\nred')
  expect(textOfCall({ tool: 'mcp__caja__abrir' }, [])).toBe('mcp__caja__abrir')
})

test('looking is not acting, and any tool that is not known acts', () => {
  for (const tool of ['Read', 'Grep', 'Glob', 'LSP', 'ToolSearch', 'Skill', 'WebSearch', 'WebFetch', 'TaskOutput']) expect(isReading(tool)).toBe(true)
  for (const tool of ['Bash', 'Edit', 'Agent', 'AskUserQuestion', 'mcp__x__read', 'Nueva']) expect(isReading(tool)).toBe(false)
})

test('what a person writes brings the facts it touches, once', async () => {
  const { shelf } = await claimed()
  const gate = { ...newGate(), shelves: new Map([['x', shelf]]) }
  const note = noteForPrompt(gate, '¿Tiene red la caja?', [user(`- F4 [${A}] Israel firma.`)])!
  expect(note).toBe('[handoff] Lasting facts of this work that you did not have, for what the user wrote (caja, red). Read them all before you answer or act:\n\n' +
    `- F1 [${A}] La caja no tiene red.\n- F2 [${A}] Abrir la caja:\n  - con \`srt\`\n  - ver F3\n- F3 [${A}] El puerto es 8417, ver F5.\n- F5 [${A}] Sin IPv6.\n\n(End of the facts.)`)
  expect(noteForPrompt(gate, '¿Tiene red la caja?', [user(`- F4 [${A}] Israel firma.\n${note}`)])).toBe(undefined)
})

test('a book that cannot be read stops one call, which says what to read instead', async () => {
  for (const [change, why, isThere] of [[() => undefined, 'is missing', false], [(book: string) => book.replace('8417', '8418'), 'was cut or edited', true]] as const) {
    const { shelf } = await claimed(change)
    const gate = { ...newGate(), shelves: new Map([['x', shelf]]) }
    const { deny } = await judgeCall(gate, { tool: 'Bash', command: 'ls' }, async () => [])
    expect(deny).toContain(`cannot be used: ${FOLDER}/${bookRef(TWO)} ${why}`)
    expect(deny).toContain(`Read whole, with the Read tool: ${PATH}, ${isThere ? `${FOLDER}/${bookRef(TWO)}, ` : ''}${FOLDER}/${bookRef(ONE)}. Tell the user.`)
    expect(await judgeCall(gate, { tool: 'Bash', command: 'abrir la caja' }, async () => [])).toEqual({})
  }
})
