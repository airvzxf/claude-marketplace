import { expect, test } from 'claude-code/testing'
import {
  bind, type Binding, type Book, bookRef, bookText, boundNote, citedIn, fillBack, gather, hasCatalog, hasWord, plain, rangesOf, readBook, stemOf, topicsIn, unbound
} from './book'
import { carry, itemsOf } from './facts'

const FOLDER = '/state/claude-handoffs/-work-app'

/**
 * The handoffs folder of a work, without the engine: what `carryOver` does with it, session by session. With `isOn` false
 * it does what 0.8.5 did, so the same steps in two folders tell what a book changes.
 */
class Folder {
  files = new Map<string, string>()
  problems: string[] = []
  isOn: boolean

  constructor (isOn: boolean) {
    this.isOn = isOn
  }

  read = async (ref: string) => this.files.get(ref)
  claimedBy = (sid: string) => [...this.files.keys()].filter(ref => ref.endsWith(`.claimed-${sid}.md`)).map(ref => ref.slice('archive/'.length))

  claim (name: string, sid: string) {
    this.files.set(`archive/${stemOf(name)}.claimed-${sid}.md`, this.files.get(name)!)
    this.files.delete(name)
  }

  /** Those that a session goes on from: its earlier handoff, else the ones it claimed. */
  before (sid: string) {
    const earlier = [...this.files.keys()].filter(ref => ref.startsWith('archive/') && ref.endsWith(`-${sid}.md`) && !ref.includes('.claimed-')).at(-1)
    return earlier ? [earlier.slice('archive/'.length)] : this.claimedBy(sid)
  }

  sources = (sid: string) => Promise.all(this.before(sid).map(name => gather(name, this.files.get(`archive/${name}`)!, FOLDER, this.read, this.claimedBy)))

  /** What a session with the option off does with those it claimed. */
  async fill (sid: string) {
    for (const source of await this.sources(sid)) {
      const ref = `archive/${source.name}`
      const text = this.files.get(ref)!
      if (hasCatalog(text)) this.files.set(ref, fillBack(text, source, `2026-12-20 ${sid}`))
    }
  }

  /** What the end of a tool call does with the handoff `name` of a session, whose option is off without `hasBook`. */
  async run (name: string, hasBook = true) {
    const sid = stemOf(name).slice(-8)
    const text = this.files.get(name)!
    const stamp = `2026-12-20 ${sid}`
    if (!this.isOn) {
      const c = carry(text, this.before(sid).map(source => this.files.get(`archive/${source}`)!), stamp)
      this.files.set(name, c.text)
      this.problems = c.problems
      return
    }
    const written = this.files.get(bookRef(name))
    const binding: Binding = {
      name, text, folder: FOLDER, sources: await this.sources(sid), own: written === undefined ? undefined : await readBook(written, bookRef(name)), stamp
    }
    const bound = hasBook ? bind(binding) : unbound(binding)
    if (bound.book) this.files.set(bookRef(name), await bookText(bound.book, FOLDER))
    this.files.set(name, bound.text)
    this.problems = bound.problems
    return bound
  }

  async book (name: string): Promise<Book> {
    const { book, isWhole } = await readBook(this.files.get(bookRef(name))!, bookRef(name))
    expect(isWhole).toBe(true)
    return book
  }
}

const doc = (facts: readonly string[], step = 'Nothing yet.') =>
  `# Goal\n\n## Next step\n${step}\n\n## Lasting facts\n${facts.map(fact => `- ${fact}`).join('\n') || 'None'}\n\n## Pitfalls\n- none\n`
const listOf = (handoff: string) => itemsOf(handoff).map(item => `- ${item}`).join('\n')
const A = '2026-12-20 aaaaaaaa'
const B = '2026-12-20 bbbbbbbb'
const ONE = '20261220-100000-aaaaaaaa.md'
const TWO = '20261220-110000-bbbbbbbb.md'
const THREE = '20261220-120000-cccccccc.md'

/** A work of three topics: what the first session wrote, and the second one resumed. */
async function started (facts = [
  '{agent-box} La caja no tiene red.', '{tests} Las pruebas tardan 4 s.', '{tests, agent-box} En la caja faltan 2 pruebas.', 'Israel firma los commits.',
  'topic agent-box: agent-box, caja, cajas, srt', 'topic tests: prueba*, test, tests'
]) {
  const folder = new Folder(true)
  folder.files.set(ONE, doc(facts))
  await folder.run(ONE)
  folder.claim(ONE, 'bbbbbbbb')
  return folder
}

test('the book has the whole list and the topics, and the handoff the facts of its next step with a catalog of the others', async () => {
  const folder = await started()
  expect(listOf(folder.files.get('archive/20261220-100000-aaaaaaaa.claimed-bbbbbbbb.md')!)).toBe( // those of its own session travel
    `- F1 [${A}] La caja no tiene red.\n- F2 [${A}] Las pruebas tardan 4 s.\n- F3 [${A}] En la caja faltan 2 pruebas.\n- F4 [${A}] Israel firma los commits.`)
  folder.files.set(TWO, doc(['Uno nuevo.'], 'Arreglar los TESTS.'))
  const bound = (await folder.run(TWO))!
  expect(folder.files.get(TWO)).toBe(doc([]).replace('Nothing yet.', 'Arreglar los TESTS.').replace('None', [
    `- F2 [${A}] Las pruebas tardan 4 s.`, `- F3 [${A}] En la caja faltan 2 pruebas.`, `- F4 [${A}] Israel firma los commits.`, `- F5 [${B}] Uno nuevo.`,
    '', '### Facts in the book',
    `- (book 20261220-110000-bbbbbbbb) Not here: 1 of the 5 facts of this work. It is word for word in ${FOLDER}/facts/20261220-110000-bbbbbbbb.md, under "Lasting facts": ` +
    `read there the facts of a topic before touching it. Before that book: ${FOLDER}/facts/20261220-100000-aaaaaaaa.md.`,
    '- (book 20261220-110000-bbbbbbbb) agent-box: 1 fact, 0.1 KB: F1'
  ].join('\n')))
  const book = await folder.book(TWO)
  expect(book.facts.map(({ id }) => id)).toEqual([1, 2, 3, 4, 5])
  expect([...book.topics]).toEqual([['agent-box', ['agent-box', 'caja', 'cajas', 'srt']], ['tests', ['prueba*', 'test', 'tests']]])
  expect([...book.tags]).toEqual([[1, ['agent-box']], [2, ['tests']], [3, ['tests', 'agent-box']]])
  expect(book.from).toEqual(['facts/20261220-100000-aaaaaaaa.md'])
  expect(boundNote('/h.md', FOLDER, bound)).toBe(
    '[handoff] The plugin completed "Lasting facts" in /h.md: 4 carried, 1 new (F5), 0 retired. All of them are word for word in its book, ' +
    `${FOLDER}/facts/20261220-110000-bbbbbbbb.md; the handoff holds the 4 that its next step needs. 2 of them have no topic, and go in every handoff. ` +
    'Do not copy them yourself. The file changed on disk: read it again before editing it.')
})

test('a book says the same once written and read, whatever its facts have inside', async () => {
  const facts = ['Un bloque:\n  ```sh\n  ls\n  ## Lasting facts', '## Retired facts', '- F9 [x] raro', '{no es una marca} texto', '{a, b}', '{x} con marca', 'topic x: uno, dos palabras, `tres`']
  const folder = await started(facts)
  const book = await folder.book(ONE)
  expect(await readBook(await bookText(book, FOLDER), book.ref)).toEqual({ book, isWhole: true })
  expect(book.facts.map(({ text }) => text)).toEqual(['Un bloque:\n  ```sh\n  ls\n  ## Lasting facts', '## Retired facts', '- F9 [x] raro', '{no es una marca} texto', '{a, b}', 'con marca'])
  expect([...book.topics]).toEqual([['x', ['uno', 'dos palabras', 'tres']]])
})

test('a book that was cut or edited fails its check', async () => {
  const text = (await started()).files.get(bookRef(ONE))!
  const isWhole = async (file: string) => (await readBook(file, 'facts/x.md')).isWhole
  expect(await isWhole(text)).toBe(true)
  for (const file of ['', text.slice(0, -1), text.slice(0, 400), text.replace('4 s', '5 s'), text.replace('srt', 'srt, x'), text.replace(/- Check: .*\n/, ''), text.replace('Facts: 4', 'Facts: 3'), `${text}\n`]) {
    expect(await isWhole(file)).toBe(false)
  }
})

test('a word is found between characters that are neither letters nor digits, without case or accents', () => {
  const has = (text: string, word: string) => hasWord(plain(text), word)
  for (const [text, word] of [
    ['plugins/agent-box/x', 'agent-box'], ['La CAJA.', 'caja'], ['¿Cuál es la canción?', 'CANCION'], ['cancion', 'canción'], ['podman-compose', 'podman*'], ['podmanes', 'podman*'],
    ['agent_box', 'box'], ['corre\n  la   prueba', 'corre la prueba'], ['mira .env.local', '.env'], ['a/b.c', 'b.c'], ['encajar la caja', 'caja'], ['«srt»', 'srt'], ['日本 語', '日本']
  ] as const) expect([text, word, has(text, word)]).toEqual([text, word, true])
  for (const [text, word] of [
    ['encajar', 'caja'], ['cajas', 'caja'], ['caja2', 'caja'], ['2caja', 'caja'], ['ñcaja', 'caja'], ['mipodman', 'podman*'], ['x.env', '.env'], ['cualquier cosa', '*'], ['日本語', '日本'], ['𝐀caja', 'caja'], ['caja𝐀', 'caja']
  ] as const) expect([text, word, has(text, word)]).toEqual([text, word, false])
})

test('numbers are cited alone or as a range, and written as ranges', () => {
  expect([...citedIn('F3, (F7-F9) y F12.', 99)]).toEqual([3, 7, 8, 9, 12])
  expect([...citedIn('F2–F4, F6-8, F1-2026, AF5, F30x, 0xF31', 40)]).toEqual([2, 3, 4, 6, 7, 8, 1])
  expect([...citedIn('F9-F999999999', 11)]).toEqual([9, 10, 11, 999999999])
  expect(rangesOf([7, 3, 8, 9, 12, 13])).toBe('F3, F7-F9, F12-F13')
})

/** The numbers of the facts that a handoff holds. */
const held = (folder: Folder, name = TWO) => itemsOf(folder.files.get(name)!).flatMap(item => /^F(\d+) \[/.exec(item)?.[1] ?? []).map(Number)
/** A work with one fact of a topic each, and `more` for the second session, that nothing of its next step touches. */
async function second (text: string, facts = Array.from({ length: 9 }, (_, i) => `{t${i + 1}} Dato ${i + 1}.`)) {
  const folder = await started([...facts, ...Array.from({ length: 9 }, (_, i) => `topic t${i + 1}: palabra${i + 1}`)])
  folder.files.set(TWO, text)
  await folder.run(TWO)
  return folder
}

test('the facts of the topics of the next step, those cited and those that travel always stay in the handoff, and no others', async () => {
  expect(held(await second(doc([])))).toEqual([])
  expect(held(await second(doc([], 'Con palabra3 y con Palabra5.')))).toEqual([3, 5])
  expect(held(await second(doc([]).replace('# Goal', '# Goal palabra1').replace('- none', '- palabra2')))).toEqual([1, 2])
  expect(held(await second(doc([]).replace('\n## Lasting', '\n## Decisions and constraints\n- palabra4\n\n## Status\npalabra6, F7 y F8-F9\n\n## Lasting')))).toEqual([4, 7, 8, 9])
  // One level of citations, no further.
  const chain = ['{t1} Dato 1, ver F2.', '{t2} Dato 2, ver F3.', '{t3} Dato 3, ver F4.', '{t4} Dato 4.', '{t5, always} Dato 5.', '{t6, sin-palabras} Dato 6.', 'Dato 7.']
  expect(held(await second(doc([], 'palabra1'), chain))).toEqual([1, 2, 5, 6, 7])
  expect(held(await second(doc(['Nuevo, ver F3.', 'tag F4: t1, t4']), chain))).toEqual([3, 4, 5, 6, 7, 8])
})

test('a topic line replaces its words and names those it took out, also when it is read again', async () => {
  const folder = await started()
  folder.files.set(TWO, doc(['topic agent-box: caja, Podman*', 'topic vacio:'], 'srt'))
  await folder.run(TWO)
  expect(folder.problems).toEqual(['the topic agent-box no longer has the words: agent-box, cajas, srt'])
  const [text, book] = [folder.files.get(TWO), folder.files.get(bookRef(TWO))]
  for (let pass = 0; pass < 2; pass++) {
    await folder.run(TWO)
    expect([folder.files.get(TWO), folder.files.get(bookRef(TWO)), folder.problems]).toEqual([text, book, []])
  }
  expect([...(await folder.book(TWO)).topics]).toEqual([['agent-box', ['caja', 'Podman*']], ['tests', ['prueba*', 'test', 'tests']], ['vacio', []]])
  expect(held(folder)).toEqual([4]) // `srt` is no longer a word
})

test('a tag replaces the topics of facts that exist; what does not exist is told and changes nothing', async () => {
  const folder = await started()
  folder.files.set(TWO, doc(['tag F1, F3-F4: tests', 'tag F2 y F9: always', 'tag F4: nada', 'tag F3: Dos Palabras', 'topic always: x', '{otro} Nuevo.']))
  await folder.run(TWO)
  expect([...(await folder.book(TWO)).tags]).toEqual([[1, ['tests']], [2, ['always']], [3, ['tests']], [4, ['tests']], [5, ['otro']]])
  expect(folder.problems).toEqual([
    '"tag F3: Dos Palabras" changed nothing: after the numbers go the names of topics, or `always`',
    '"topic always: x" changed nothing: `always` is not the name of a topic',
    'there is no F9 to tag',
    '"tag F4: nada" changed nothing: there is no topic nada; write `topic nada: <its words>` too',
    'F5 names a topic that does not exist (otro): it travels in every handoff until you write `topic otro: <its words>`'
  ])
  expect(held(folder)).toEqual([1, 2, 3, 4, 5]) // all of them changed here
  folder.claim(TWO, 'cccccccc')
  folder.files.set(THREE, doc([]))
  await folder.run(THREE)
  expect(held(folder, THREE)).toEqual([2, 5])
})

test('a fact that a source has with something like a mark is not changed', async () => {
  const folder = new Folder(true)
  const facts = [`F1 [${A}] {foo} texto`, `F2 [${A}] topic foo: una frase`, `F3 [${A}] tag F1: foo`]
  folder.files.set(ONE, doc(facts))
  folder.claim(ONE, 'bbbbbbbb')
  for (const own of [[], facts]) {
    folder.files.set(TWO, doc(own))
    for (let pass = 0; pass < 2; pass++) await folder.run(TWO)
    expect(listOf(folder.files.get(TWO)!)).toBe(listOf(doc(facts)))
    expect([(await folder.book(TWO)).topics.size, (await folder.book(TWO)).tags.size]).toEqual([0, 0])
  }
  // Without the number it is a mark that the model writes now, and the fact stays.
  folder.files.set(TWO, doc(['topic foo: una frase', 'tag F1: foo']))
  await folder.run(TWO)
  const book = await folder.book(TWO)
  expect([listOf(folder.files.get(TWO)!), [...book.topics], [...book.tags]]).toEqual([listOf(doc(facts)), [['foo', ['una frase']]], [[1, ['foo']]]])
})

test('two books join the words of a topic and the topics of a fact, by its text, and a number of both is told when it is tagged', async () => {
  const folder = await started(['{x} Uno.', '{x} Común.', 'topic x: a, b'])
  folder.files.set(THREE, doc(['{y} Otro.', '{y} Tercero.', '{y} Común.', 'topic x: B, c', 'topic y: d']))
  await folder.run(THREE)
  folder.claim(THREE, 'bbbbbbbb')
  folder.files.set(TWO, doc(['tag F1: x, y']))
  await folder.run(TWO)
  const book = await folder.book(TWO)
  expect(book.facts.map(({ id, text }) => [id, text, book.tags.get(id)])).toEqual([[1, 'Uno.', ['x', 'y']], [2, 'Común.', ['x', 'y']], [4, 'Otro.', ['y']], [5, 'Tercero.', ['y']]])
  expect([...book.topics]).toEqual([['x', ['a', 'b', 'c']], ['y', ['d']]])
  expect(folder.problems).toEqual(['two handoffs had an F1: "Uno." is the one tagged, and the other is F4'])
})

test('a handoff claimed after the first run adds its topics, and does not undo what this session changed', async () => {
  const folder = await started(['{x} Uno.', 'topic x: a, b'])
  folder.files.set(TWO, doc(['topic x: a']))
  await folder.run(TWO)
  folder.files.set(THREE, doc(['{x} Tarde.', 'topic x: c']))
  await folder.run(THREE)
  folder.claim(THREE, 'bbbbbbbb')
  for (let pass = 0; pass < 2; pass++) {
    await folder.run(TWO)
    expect((await folder.book(TWO)).topics.get('x')).toEqual(['a', 'c'])
    expect((await folder.book(TWO)).facts.map(({ text }) => text)).toEqual(['Uno.', 'Tarde.'])
  }
})

test('a fact that its own session takes out or rewords stays readable in the book, for good', async () => {
  const folder = await started()
  folder.files.set(TWO, doc(['Mío.', 'Tuyo.']))
  await folder.run(TWO)
  folder.files.set(TWO, folder.files.get(TWO)!.replace(`- F5 [${B}] Mío.\n`, '').replace('Tuyo.', 'tuyo.'))
  await folder.run(TWO)
  const lines = ['- retired F5: taken out by the session that added it (was: Mío.)', '- retired F6: reworded by the session that added it (was: Tuyo.)']
  expect((await folder.book(TWO)).retired).toEqual(lines)
  folder.files.set(TWO, folder.files.get(TWO)!.replace('## Lasting facts\n', '## Lasting facts\n- retire F1: ya no\n'))
  await folder.run(TWO)
  folder.claim(TWO, 'cccccccc')
  folder.files.set(THREE, doc([]))
  await folder.run(THREE)
  expect((await folder.book(THREE)).retired).toEqual([...lines, '- retired F1: ya no (was: La caja no tiene red.)'])
})

test('a fact that its own session leaves out is told once, and one that it rewords or retires is not', async () => {
  const told = (id: number, text: string) => `F${id}, which this session added, is no longer in the handoff: "${text}" It stays readable in ${FOLDER}/${bookRef(TWO)}, under "Retired facts"; if it still holds, write it again`
  const folder = await started()
  folder.files.set(TWO, doc(['Mío.', 'Tuyo.', 'Suyo.', 'Nuestro.']))
  await folder.run(TWO)
  const change = (from: string, to: string) => folder.files.set(TWO, folder.files.get(TWO)!.replace(from, to))
  change(`- F5 [${B}] Mío.\n`, '')
  change('Tuyo.', 'Vuestro.')
  change('## Lasting facts\n', '## Lasting facts\n- retire F7: ya no\n')
  await folder.run(TWO)
  expect(folder.problems).toEqual([told(5, 'Mío.')])
  await folder.run(TWO)
  expect(folder.problems).toEqual([])
  // Written again from nothing, the facts have no numbers, and one may get that of another that was left out.
  folder.files.set(TWO, doc(['nuestro', 'Otro.']))
  await folder.run(TWO)
  expect(folder.problems).toEqual([told(6, 'Vuestro.')])
  folder.files.set(TWO, folder.files.get(TWO)!.replace('## Lasting facts\n', '## Lasting facts\n- Vuestro.\n'))
  await folder.run(TWO)
  expect([folder.problems, (await folder.book(TWO)).facts.map(({ text }) => text).slice(4)]).toEqual([[], ['nuestro', 'Otro.', 'Vuestro.']])
})

test('with a source gone, the facts that only the book has go back to the handoff, and the book is left as it was', async () => {
  const folder = await started()
  folder.files.set(TWO, doc([]))
  await folder.run(TWO)
  const book = folder.files.get(bookRef(TWO))!
  folder.files.delete('archive/20261220-100000-aaaaaaaa.claimed-bbbbbbbb.md')
  // The model writes the file again, without its catalog.
  folder.files.set(TWO, doc(['Nuevo.']))
  const bound = (await folder.run(TWO))!
  expect(bound.why).toContain('the handoffs before it no longer give F1-F4')
  expect(folder.files.get(bookRef(TWO))).toBe(book)
  for (const text of ['La caja no tiene red.', 'Israel firma los commits.', 'Nuevo.']) expect(folder.files.get(TWO)).toContain(`] ${text}\n`)
  expect(folder.files.get(TWO)).not.toContain('(book ')
  // With its catalog, the book itself gives them back.
  const other = await started()
  other.files.set(TWO, doc([]))
  await other.run(TWO)
  other.files.delete('archive/20261220-100000-aaaaaaaa.claimed-bbbbbbbb.md')
  const before = other.files.get(TWO)
  await other.run(TWO)
  expect([other.files.get(TWO), (await other.book(TWO)).facts.length, other.problems]).toEqual([before, 4, []])
})

const CLAIMED = 'archive/20261220-110000-bbbbbbbb.claimed-cccccccc.md'
/** Three sessions; the third one claims a handoff that leaves F1 to F3 in its book, F1 being only there and in the first one. */
async function third () {
  const folder = await started()
  folder.files.set(TWO, doc(['{tests} De la segunda.', 'retire F2: ya no']))
  await folder.run(TWO)
  folder.claim(TWO, 'cccccccc')
  folder.files.set(THREE, doc(['De la tercera.']))
  return folder
}

test('a handoff written by a version without books, after resuming a short one, gets the whole list back', async () => {
  for (const isRetired of [false, true]) {
    const folder = await third()
    // What 0.8.5 does: every line of the catalog is a fact for it, and the number of a new one may be of another in the book.
    const old = (lines: string[]) => carry(doc(lines), [folder.files.get(CLAIMED)!], '2026-12-20 cccccccc').text
    const text = old(['De la vieja.', 'retire F4: Israel ya no firma', ...(isRetired ? ['retire F6, F7, F8, F9: no son hechos'] : [])])
    expect(itemsOf(text).filter(item => item.includes('(book ') && item.startsWith('retired') === isRetired).length).toBe(3)
    folder.files.set(THREE, text)
    folder.claim(THREE, 'dddddddd')
    const last = '20261220-130000-dddddddd.md'
    folder.files.set(last, doc([]))
    await folder.run(last)
    const book = await folder.book(last)
    expect(book.facts.map(({ text }) => text)).toEqual(['La caja no tiene red.', 'En la caja faltan 2 pruebas.', 'De la segunda.', 'De la vieja.'])
    expect(folder.problems).toEqual([])
    expect(book.topics.size).toBe(2)
    expect(book.retired.filter(line => !line.includes('no son hechos'))).toEqual(
      ['- retired F2: ya no (was: Las pruebas tardan 4 s.)', '- retired F4: Israel ya no firma (was: Israel firma los commits.)'])
    expect(book.body).not.toContain('(book ')
    expect(book.body).not.toContain('###')
  }
})

test('for a book that is missing, cut or edited, the books before it give their facts, and what has no text is told', async () => {
  const path = `${FOLDER}/${bookRef(TWO)}`
  const start = async (change: (file: string) => string | undefined, isAlone = false) => {
    const folder = await third()
    const file = change(folder.files.get(bookRef(TWO))!)
    if (file === undefined) folder.files.delete(bookRef(TWO))
    else folder.files.set(bookRef(TWO), file)
    if (isAlone) folder.files.delete(bookRef(ONE))
    await folder.run(THREE)
    return folder
  }
  const texts = ['La caja no tiene red.', 'En la caja faltan 2 pruebas.', 'Israel firma los commits.', 'De la segunda.', 'De la tercera.']
  const factsOf = async (folder: Folder) => (await folder.book(THREE)).facts.map(({ text }) => text).filter(text => !text.startsWith('(book '))
  const missing = await start(() => undefined)
  expect(await factsOf(missing)).toEqual(texts) // F2, which the second one retired, does not come back
  expect(missing.problems).toEqual([`the book ${path} is missing. Its facts were looked for in what comes before it: ${FOLDER}/${bookRef(ONE)}. Every number it had has its text. Tell the user before you go on`])
  const edited = await start(file => file.replace('La caja', 'Una caja'))
  expect(await factsOf(edited)).toEqual(texts)
  expect(edited.problems[0]).toContain(`the book ${path} was cut or edited (it fails its check). `)

  const gone = await start(() => undefined, true)
  expect(await factsOf(gone)).toEqual(texts.slice(2))
  expect(gone.problems[0]).toContain('These have no text: F1, F3. Tell the user before you go on')
  // The way to the book stays, and with the file back so do its facts.
  expect(gone.files.get(THREE)).toContain(`word for word in ${path}`)
  const whole = await third()
  for (const session of ['dddddddd', 'eeeeeeee']) {
    const [last] = [...gone.files.keys()].filter(ref => !ref.includes('/'))
    gone.claim(last!, session)
    const next = `20261220-140000-${session}.md`
    gone.files.set(next, doc([]))
    if (session === 'eeeeeeee') gone.files.set(bookRef(TWO), whole.files.get(bookRef(TWO))!)
    await gone.run(next)
    const { facts } = (await gone.book(next))
    expect(facts.filter(({ text }) => !text.startsWith('(book ')).map(({ text }) => text).sort()).toEqual((session === 'eeeeeeee' ? texts : texts.slice(2)).toSorted())
    expect(gone.problems.length).toBe(session === 'eeeeeeee' ? 0 : 1)
  }

  const damaged = await start(file => file.replace('La caja', 'Una caja'), true)
  expect(await factsOf(damaged)).toEqual([texts[0]!.replace('La', 'Una'), ...texts.slice(1)])
  expect(damaged.problems[1]).toBe('the text of F1, F3 comes from a book that fails its check, so it may be cut or changed')
})

test('its own book, cut or missing, is not trusted: the whole list goes to the handoff, or the book is made again', async () => {
  const folder = await third()
  await folder.run(THREE)
  const [text, book] = [folder.files.get(THREE)!, folder.files.get(bookRef(THREE))!]
  folder.files.set(bookRef(THREE), book.slice(0, -40))
  const bound = (await folder.run(THREE))!
  expect(bound.why).toContain('was cut or edited')
  expect(folder.files.get(bookRef(THREE))).toBe(book.slice(0, -40))
  for (const { text: fact } of (await readBook(book, 'x')).book.facts) expect(folder.files.get(THREE)).toContain(`] ${fact}\n`)

  folder.files.set(THREE, text)
  folder.files.delete(bookRef(THREE))
  await folder.run(THREE)
  expect([folder.files.get(THREE), folder.files.get(bookRef(THREE))]).toEqual([text, book])
  expect(folder.problems[0]).toContain('was missing: it is written again')

  folder.files.delete(bookRef(THREE))
  folder.files.delete(CLAIMED)
  const alone = (await folder.run(THREE))!
  expect(alone.why).toContain('is missing, and no text was found for F1, F3')
  expect(folder.files.get(THREE)).toContain('(book 20261220-120000-cccccccc) Not here')
  expect(folder.files.has(bookRef(THREE))).toBe(false)
})

test('a book that the text of a handoff names is one more source, without what was retired since', async () => {
  const folder = await third()
  const other = '20261219-100000-99999999.md'
  folder.files.set(other, doc(['De otro trabajo.']))
  await folder.run(other)
  folder.files.set(CLAIMED, folder.files.get(CLAIMED)!.replace('- none', `- ver ${FOLDER}/${bookRef(other)} y \`${FOLDER}/${bookRef(ONE)}\`, no /x/claude-handoffs/-other/facts/20.md`))
  await folder.run(THREE)
  expect((await folder.book(THREE)).facts.map(({ text }) => text)).toEqual(
    ['La caja no tiene red.', 'En la caja faltan 2 pruebas.', 'Israel firma los commits.', 'De la segunda.', 'De otro trabajo.', 'De la tercera.'])
  expect(folder.problems).toEqual([])
  // Two sessions later: what retired F2 is no longer in the handoff, but in its book.
  folder.files.set(THREE, folder.files.get(THREE)!.replace('- none', `- ver ${FOLDER}/${bookRef(ONE)}`))
  folder.claim(THREE, 'dddddddd')
  const last = '20261220-130000-dddddddd.md'
  folder.files.set(last, doc([]))
  await folder.run(last)
  expect((await folder.book(last)).facts.map(({ id }) => id)).toEqual([1, 3, 4, 5, 6, 7])
})

test('with the option off, the books that the text of a handoff names are read only when it has one, or a catalog, of its own', async () => {
  const folder = await third()
  const other = '20261219-100000-99999999.md'
  folder.files.set(other, doc(['De otro trabajo.']))
  await folder.run(other)
  const [book, naming] = [bookRef(TWO), `- ver ${FOLDER}/${bookRef(other)} y ${FOLDER}/facts/no-esta.md`]
  const short = folder.files.get(CLAIMED)!.replace('- none', naming)
  const plain = doc(['Israel firma.']).replace('- none', naming)
  const look = async (text: string, isOn = false) => {
    const { texts, problems } = await gather(TWO, text, FOLDER, folder.read, isOn ? folder.claimedBy : undefined)
    return [texts.some(text => text.includes('De otro trabajo.')), problems.some(problem => problem.includes('no-esta.md, which the text'))]
  }
  expect([await look(short), await look(plain)]).toEqual([[true, true], [true, true]]) // its book is there
  folder.files.set(book, folder.files.get(book)!.slice(0, -40))
  expect([await look(short), await look(plain)]).toEqual([[true, true], [true, true]])
  folder.files.delete(book)
  expect([await look(short), await look(plain), await look(plain, true)]).toEqual([[true, true], [false, false], [true, true]])
})

test('a claimed handoff is filled again as if there had been no book, and the topics come back after a while without them', async () => {
  const folder = await third()
  const claimed = folder.files.get(CLAIMED)!
  const [source] = await folder.sources('cccccccc')
  const filled = fillBack(claimed, source!, '2026-12-20 cccccccc')
  expect(hasCatalog(claimed)).toBe(true)
  expect(hasCatalog(filled)).toBe(false)
  expect(listOf(filled)).toBe((await folder.book(TWO)).body)
  expect(filled.replace(/## Lasting facts[^]*?\n\n(?=## )/, '')).toBe(claimed.replace(/## Lasting facts[^]*?\n\n(?=## )/, ''))
  folder.files.set(CLAIMED, filled)
  // Two sessions with the option off, then one with it on.
  folder.files.set(THREE, carry(doc([]), [filled], '2026-12-20 cccccccc').text)
  folder.claim(THREE, 'dddddddd')
  const [off, on] = ['20261220-130000-dddddddd.md', '20261220-140000-eeeeeeee.md']
  folder.files.set(off, carry(doc(['Sin libro.']), [folder.files.get('archive/20261220-120000-cccccccc.claimed-dddddddd.md')!], '2026-12-20 dddddddd').text)
  folder.claim(off, 'eeeeeeee')
  folder.files.set(on, doc([], 'srt'))
  for (let pass = 0; pass < 2; pass++) {
    await folder.run(on)
    const book = await folder.book(on)
    expect(book.facts.map(({ id }) => id)).toEqual([1, 3, 4, 5, 6])
    expect(book.topics.size).toBe(2)
    expect(held(folder, on)).toEqual([1, 3, 4, 6])
  }
})

/** Numbers from 0 to 1, the same for the same seed. */
function dice (seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { under: (n: number) => Math.floor(next() * n), is: (chance: number) => next() < chance }
}

/**
 * Sessions that add, reword, retire, tag, renumber and join handoffs, the same in two folders, one with books and one without;
 * in the first one some have the option off.
 */
async function live (seed: number, sessions = 7) {
  const { under, is } = dice(seed)
  const [on, off] = [new Folder(true), new Folder(false)]
  const words = ['caja', 'red', 'prueba', 'panel']
  const ever = new Map<string, Set<string>>() // the facts that each handoff, or one before it, ever had
  const bookless = new Set<string>() // the handoffs with a session with the option off before them, or of one
  const open: string[] = []
  let made = 0
  for (let session = 0; session < sessions; session++) {
    const sid = `s${String(seed % 10_000).padStart(4, '0')}${String(session).padStart(3, '0')}`
    let name = `20261220-${String(100_000 + session)}-${sid}.md`
    const seen = new Set<string>()
    const hasBook = is(0.75)
    if (!hasBook) bookless.add(name)
    const top = () => Math.max(1, ...itemsOf(off.files.get(name) ?? '').map(item => Number(/^F(\d+) /.exec(item)?.[1] ?? 0)))
    const number = () => `F${1 + under(top() + 2)}`
    const claim = () => {
      const [source] = open.splice(under(open.length), 1)
      if (!source) return
      for (const text of ever.get(source)!) seen.add(text)
      if (bookless.has(source)) bookless.add(name)
      for (const folder of [on, off]) folder.claim(source, sid)
      return true
    }
    /** With the option off, a claimed handoff is as if there had never been books. */
    const isFilled = async () => {
      if (hasBook) return true
      await on.fill(sid)
      const read = (folder: Folder, source: string) => folder.files.get(`archive/${source}`)!.replace('facts\nNone\n', 'facts\n')
      return on.claimedBy(sid).every(source => read(on, source) === read(off, source))
    }
    const text = () => `${words[under(4)]} dato ${seed}.${made++}${is(0.2) ? `, ver ${number()}` : ''}${is(0.15) ? '\n  - con detalle\n  ```' : ''}${is(0.1) ? ' (was: 3)' : ''}`
    /** The lines that a model may write in one go: what the folder without books gets, and the one with them. */
    const lines = () => {
      const both = Array.from({ length: under(4) }, () => {
        const fact = text()
        if (is(0.15)) return [`F${top() + under(4)} [2026-12-20 ${sid}] ${fact}`, undefined] as const
        return is(0.7) ? [fact, `{${is(0.8) ? words[under(4)] : `${words[under(4)]}, always`}} ${fact}`] as const : [fact, undefined] as const
      })
      const retired = is(0.4) ? [[`retire ${number()}${is(0.3) ? `, ${number()}` : ''}: ya no`, undefined] as const] : []
      const plainLines = [...both, ...retired]
      const topics = [
        ...(is(0.4) ? [`topic ${words[under(4)]}: ${words[under(4)]}, ${words[under(4)]}${under(9)}*`] : []),
        ...(is(0.3) ? [`tag ${number()}-${number()}, ${number()}: ${words[under(4)]}`] : [])
      ]
      return { off: plainLines.map(([line]) => `- ${line}\n`).join(''), on: [...plainLines.map(([line, marked]) => marked ?? line), ...topics].map(line => `- ${line}\n`).join('') }
    }
    if (open.length) claim()
    if (open.length && is(0.4)) claim()
    if (!await isFilled()) return `seed ${seed}, session ${session}: a claimed handoff was not filled as it would be without books`
    const step = `Seguir con ${words[under(4)]} y ${number()}.`
    const first = lines()
    off.files.set(name, doc([], step).replace('None\n', () => first.off || 'None\n'))
    on.files.set(name, doc([], step).replace('None\n', () => (hasBook ? first.on : first.off) || 'None\n'))
    for (let edit = 0; edit < 3; edit++) {
      const why = (await on.run(name, hasBook))!.why
      await off.run(name)
      if (!hasBook && on.files.get(name) !== off.files.get(name)) return `seed ${seed}, session ${session}, edit ${edit}: with the option off the handoff is not the same`
      const body = listOf(off.files.get(name)!)
      if (why) return `seed ${seed}, session ${session}, edit ${edit}: no book, because ${why}`
      const book = on.files.has(bookRef(name)) ? await on.book(name) : { body: hasBook ? '' : body, facts: [] }
      if (book.body !== body) return `seed ${seed}, session ${session}, edit ${edit}: the book has\n${book.body}\nand without it there would be\n${body}`
      // Without books, a fact that its own session takes out again leaves no trace.
      for (const line of hasBook || edit === 2 ? body.split(/\n(?=- )/) : []) if (line.startsWith('- F')) seen.add(line.replace(/^- F\d+ \[[^\]]*\] /, ''))
      const file = on.files.get(bookRef(name)) ?? ''
      // What a session without books retires stays where it was: in the books and the handoffs before it.
      const where = bookless.has(name) ? [...on.files.values()].join('\n') : file
      for (const fact of seen) if (!where.includes(fact)) return `seed ${seed}, session ${session}, edit ${edit}: no trace of "${fact}"`
      const before = on.files.get(name)!
      for (const { id, line } of book.facts) if (!before.includes(line) && !/\(book /.test(before)) return `seed ${seed}: F${id} is not in the handoff, and no catalog says so`
      await on.run(name, hasBook)
      if (on.files.get(name) !== before || (on.files.get(bookRef(name)) ?? '') !== file) return `seed ${seed}, session ${session}, edit ${edit}: a second run changed something`
      if (edit === 2) break
      // The model goes on: new lines, a fact of its own that it rewords or takes out, another handoff that it claims.
      const more = lines()
      const own = new RegExp(`^- F\\d+ \\[2026-12-20 ${sid}\\] .*\\n(?:  .*\\n)*`, 'gm')
      const mine = [...off.files.get(name)!.matchAll(own)].map(([line]) => line)
      const [line, by] = [mine[under(mine.length || 1)], is(0.5) ? `cambiado ${made++}` : undefined]
      for (const [folder, added] of [[on, hasBook ? more.on : more.off], [off, more.off]] as const) {
        let now = folder.files.get(name)!.replace('## Lasting facts\n', () => `## Lasting facts\n${added}`)
        if (line && edit === 0) now = now.replace(line, () => by ? line.replace(/dato/, by) : '')
        folder.files.set(name, now)
      }
      if (edit === 1 && open.length && is(0.3) && claim() && !await isFilled()) return `seed ${seed}, session ${session}: a late handoff was not filled as it would be without books`
    }
    // It may write its handoff again under another name, from the one before it or from nothing.
    if (is(0.2)) {
      const [again, more, isCopy] = [`20261220-${String(200_000 + session)}-${sid}.md`, lines(), is(0.5)]
      for (const [folder, added] of [[on, hasBook ? more.on : more.off], [off, more.off]] as const) {
        const last = folder.files.get(name)!
        folder.files.set(`archive/${name}`, last)
        folder.files.delete(name)
        folder.files.set(again, isCopy ? last.replace('## Lasting facts\n', () => `## Lasting facts\n${added}`) : doc([], step).replace('None\n', () => added || 'None\n'))
        await folder.run(again, hasBook)
      }
      const body = listOf(off.files.get(again)!)
      const now = on.files.has(bookRef(again)) ? (await on.book(again)).body : listOf(on.files.get(again)!)
      if (now !== body) return `seed ${seed}, session ${session}, written again: the book has\n${now}\nand without it there would be\n${body}`
      if (bookless.has(name)) bookless.add(again)
      name = again
      for (const line of body.split(/\n(?=- )/)) if (line.startsWith('- F')) seen.add(line.replace(/^- F\d+ \[[^\]]*\] /, ''))
    }
    ever.set(name, seen)
    open.push(name)
  }
  return undefined
}

for (const first of [1, 101, 201, 301]) {
  test(`in any sequence of sessions the book has what the handoff would have without it, and every fact there ever was (${first})`, async () => {
    for (let seed = first; seed < first + 6; seed++) {
      const wrong = await live(seed)
      if (wrong) throw new Error(wrong)
    }
  })
}

test('the topics of a book are found by its words', async () => {
  const book = await (await started()).book(ONE)
  expect(topicsIn(book, 'cd plugins/agent-box && ls')).toEqual(['agent-box'])
  expect(topicsIn(book, 'encajar atestado')).toEqual([])
  expect(topicsIn(book, 'Pruébalo en la Caja')).toEqual(['agent-box', 'tests'])
})
