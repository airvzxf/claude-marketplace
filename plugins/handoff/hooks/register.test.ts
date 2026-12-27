import type { On, SessionRateLimit } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import { CHANGED_NOTE, FORCED_RULE } from './quota'
import { bind, bookText, gather } from './book'
import { register, resume } from './register'

const NOW = Date.parse('2026-12-05T12:00:00.000Z')
const FOLDER = '/state/claude-handoffs/-work-app'

function world (
  on: On, context: { tokens?: number; rateLimits?: SessionRateLimit[] }, logs: string[] = [], root = '/work/app', files?: Record<string, string>, isFrozen = true,
  env: Record<string, string> = {}, ages: Record<string, number> = {}, reads: string[] = [],
  listed?: (path: string) => Promise<void> // waited for once the names are read
) {
  mock.env(on, { HOME: '/home/me', XDG_STATE_HOME: '/state', ...env })
  // The project root, where the session started; `/link/app` is a symbolic link to `/work/app`.
  on('session.root', () => ({ value: root }))
  const versions: string[] = [] // a file is as new as its text
  on('fs.stat', (_, e) => {
    const text = files?.[e.path]
    if (text !== undefined && !versions.includes(text)) versions.push(text)
    const mtimeMs = text === undefined ? 0 : versions.indexOf(text) + 1
    return { value: { kind: 'dir', size: 0, mtimeMs, isLink: e.path === '/link/app', realPath: e.path === '/link/app' ? '/work/app' : e.path } }
  })
  on('fs.exists', (_, e) => ({ value: files !== undefined && e.path in files }))
  if (isFrozen) on('clock.now', () => ({ value: NOW })) // else the test brings its own clock
  on('session.usage', () => {
    const { rateLimits = [], ...size } = context
    return { value: { startedAt: NOW, context: { window: 1_000_000, ...size }, rateLimits } }
  })
  on('ui.log', (_, e) => {
    logs.push(e.text)
    return { value: undefined }
  })
  on('fs.list', async (_, e) => {
    if (files) {
      const names = Object.keys(files).filter(path => path.slice(0, path.lastIndexOf('/')) === e.path).map(path => path.slice(path.lastIndexOf('/') + 1))
      await listed?.(e.path)
      return { value: names.map(name => ({ name, kind: 'file' as const, size: 1, mtimeMs: NOW - (ages[name] ?? 0), isLink: false })) }
    }
    if (e.path !== FOLDER) throw new Error('ENOENT')
    return {
      value: [
        { name: '20261205-114800-aaaaaaaa.md', kind: 'file', size: 10, mtimeMs: NOW - 12 * 60_000, isLink: false },
        { name: '20261120-100000-dddddddd.md', kind: 'file', size: 10, mtimeMs: NOW - 15 * 24 * 3_600_000, isLink: false },
        { name: 'archive', kind: 'dir', size: 0, mtimeMs: 0, isLink: false }
      ]
    }
  })
  on('fs.read', (_, e) => {
    reads.push(e.path)
    return { value: files?.[e.path] ?? '# Ship the guard\n\n- Date: today\n' }
  })
  // No settings hook beneath: each classic event answers nothing of its own.
  for (const event of ['PostToolUse', 'UserPromptSubmit', 'Stop', 'SessionStart'] as const) on(`classic.${event}`, () => ({}))
  on('skill.prompt', (_, e) => ({ text: e.text }))
  on('session.measure', (_, e) => ({ changed: e.changed }))
  return logs
}
/** A reading that has just come to the engine, by itself or with a response: the one that `session.usage` answers, not this event. */
const arrive = ($: any, changed = ['rateLimits']) => $.session.measure({ context: { window: 1_000_000 }, rateLimits: [], changed })

test('the model is told once per level, and again after the context drops', async ($, on) => {
  const context = { tokens: 90_000 }
  world(on, context)
  const ask = async () => (await $.classic.PostToolUse({ tool_name: 'Bash', tool_input: {}, tool_response: '', tool_use_id: 't' } as never)).additionalContext ?? []

  expect(await ask()).toEqual([])
  context.tokens = 101_000
  expect((await ask())[0]).toContain('~101k tokens (warning at 100k)')
  expect(await ask()).toEqual([])
  context.tokens = 151_000
  expect((await ask())[0]).toContain('past the 150k hard limit')
  context.tokens = 40_000 // compacted
  expect(await ask()).toEqual([])
  context.tokens = 102_000
  expect((await ask())[0]).toContain('warning at 100k')
})

test('a subagent\'s tool calls are not measured', async ($, on) => {
  world(on, { tokens: 160_000 })
  const result = await $.classic.PostToolUse({ tool_name: 'Read', tool_input: {}, tool_response: '', tool_use_id: 't', agent_id: 'a1' } as never)
  expect(result.additionalContext ?? []).toEqual([])
})

test('the limits come from the options, and 0 turns one off', { options: { warnTokens: 0, hardTokens: 200_000 } }, async ($, on) => {
  const context = { tokens: 150_000 }
  world(on, context)
  expect((await $.classic.UserPromptSubmit({ prompt: 'go' } as never)).additionalContext ?? []).toEqual([])
  context.tokens = 200_000
  expect(((await $.classic.UserPromptSubmit({ prompt: 'go' } as never)).additionalContext ?? [])[0]).toContain('past the 200k hard limit')
})

test('the person is told once per level when a turn ends', async ($, on) => {
  const context = { tokens: 120_000 }
  const logs = world(on, context)
  await $.classic.Stop({ stop_hook_active: false } as never)
  await $.classic.Stop({ stop_hook_active: false } as never)
  context.tokens = 155_000
  await $.classic.Stop({ stop_hook_active: false } as never)
  expect(logs).toEqual([
    'Context ~120k tokens (warning at 100k). Plan a /handoff at the end of the current task.',
    'Context ~155k tokens (hard limit 150k). Run /handoff, then /clear and type: continue.'
  ])
})

const LARGE = { warnTokens: 200_000, hardTokens: 250_000, largeWarnTokens: 350_000, largeHardTokens: 400_000 }
/** A world with a context, and what its model and its person are told: `told` runs a tool call and ends a turn. */
function largeWorld (on: On, $: any) {
  const context = { tokens: 0 }
  const logs = world(on, context)
  const told = async (tokens: number) => {
    context.tokens = tokens
    const result = await $.classic.PostToolUse({ tool_name: 'Bash', tool_input: {}, tool_response: '', tool_use_id: 't' })
    await $.classic.Stop({ stop_hook_active: false })
    return { model: result.additionalContext ?? [], person: logs.splice(0) }
  }
  return told
}
const NOTHING = { model: [], person: [] }

test('with a large task, the model and the person are told each of the four levels once, and again after the context drops', { options: LARGE }, async ($, on) => {
  const told = largeWorld(on, $)
  const levels = [
    [200_000, '~200k tokens (warning at 200k). Go on with the task in progress, and only with it', '(warning at 200k)'],
    [250_000, '~250k tokens, past the 250k limit of a small task', '(limit of a small task: 250k)'],
    [350_000, '~350k tokens, past the 350k warning of a large task', '(warning of a large task: 350k)'],
    [400_000, '~400k tokens, past the 400k hard limit', '(hard limit 400k)']
  ] as const
  for (const before of [199_999, 40_000]) { // the second time, after a compaction
    expect(await told(before)).toEqual(NOTHING)
    for (const [tokens, toModel, toPerson] of levels) {
      const { model, person } = await told(tokens)
      expect([model.length, person.length]).toEqual([1, 1])
      expect(model[0]).toContain(toModel)
      expect(person[0]).toContain(toPerson)
      expect(await told(tokens + 1000)).toEqual(NOTHING)
    }
  }
})

test('a context that jumps over several limits is told only of the last one', { options: LARGE }, async ($, on) => {
  const told = largeWorld(on, $)
  expect(await told(199_000)).toEqual(NOTHING)
  const { model, person } = await told(360_000)
  expect([model.length, person.length]).toEqual([1, 1])
  expect(model[0]).toContain('~360k tokens, past the 350k warning of a large task')
  expect(person[0]).toContain('(warning of a large task: 350k)')
  expect(await told(361_000)).toEqual(NOTHING)
})

test('a warning of a large task below the hard limit stops nothing there, and no note names it', { options: { largeWarnTokens: 110_000, largeHardTokens: 300_000 } }, async ($, on) => {
  const told = largeWorld(on, $)
  expect((await told(101_000)).model[0]).toContain('A small task should end before 150k; a large one can go on until 300k.')
  expect(await told(125_000)).toEqual(NOTHING)
  const { model, person } = await told(151_000)
  expect(model[0]).toContain('this session has until 300k. In both cases')
  expect(person[0]).toContain('(limit of a small task: 150k)')
})

test('after a /clear the model gets the rule, the previous session\'s handoff, and the old one in the last line', async ($, on) => {
  world(on, {})
  await $.classic.SessionStart({ source: 'startup', session_id: 'aaaaaaaa-0000', cwd: '/work/app' } as never)
  const [text] = (await $.classic.SessionStart({ source: 'clear', session_id: 'bbbbbbbb-0000', cwd: '/work/app' } as never)).additionalContext ?? []
  expect(text).toContain('Handoff rule (handoff plugin): at every task boundary')
  expect(text).toContain(`The previous session in this terminal left a handoff: ${FOLDER}/20261205-114800-aaaaaaaa.md ("Ship the guard", 12 min ago).`)
  expect(text?.split('\n').at(-1)).toContain(
    `Not counted above: 1 handoff of this directory older than 7 days, ${FOLDER}/20261120-100000-dddddddd.md ("Ship the guard", 15 days ago).`)
})

const DAY = 24 * 3_600_000
/** With these files in the folder (name and age): the lines of the notice after a /clear, if any, and the files read for it. */
async function noticeWith ($: any, on: On, ages: Record<string, number>) {
  const files = Object.fromEntries(Object.keys(ages).map(name => [`${FOLDER}/${name}`, `# Title of ${name}\n`]))
  const reads: string[] = []
  world(on, {}, [], '/work/app', files, true, {}, ages, reads)
  await $.classic.SessionStart({ source: 'startup', session_id: 'aaaaaaaa-0000', cwd: '/work/app' })
  reads.length = 0
  const [text] = (await $.classic.SessionStart({ source: 'clear', session_id: 'bbbbbbbb-0000', cwd: '/work/app' })).additionalContext
  return { lines: text.split('\n\n')[1]?.split('\n') as string[] | undefined, reads }
}

test('several old handoffs, and none recent, give one line, and only the newest is read', async ($, on) => {
  const { lines = [], reads } = await noticeWith($, on, {
    '20261110-100000-cccccccc.md': 25 * DAY,
    '20261121-100000-eeeeeeee.md': 14 * DAY - 1,
    '20261120-100000-dddddddd.md': 15 * DAY
  })
  expect(lines.length).toBe(2)
  expect(lines[0]).toContain('Do not read any handoff unless the user asks to continue.')
  expect(lines[1]).toContain(`Not counted above: 3 handoffs of this directory older than 7 days, the newest of them ${FOLDER}/20261121-100000-eeeeeeee.md ("Title of 20261121-100000-eeeeeeee.md", 13 days ago).`)
  expect(reads).toEqual([`${FOLDER}/20261121-100000-eeeeeeee.md`])
})

test('an old file without the name of a handoff is not counted, not even when it is the newest', async ($, on) => {
  const { lines = [], reads } = await noticeWith($, on, { 'design.md': 8 * DAY, '20261120-100000-dddddddd.md': 15 * DAY })
  expect(lines.at(-1)).toContain(`Not counted above: 1 handoff of this directory older than 7 days, ${FOLDER}/20261120-100000-dddddddd.md (`)
  expect(reads).toEqual([`${FOLDER}/20261120-100000-dddddddd.md`])
})

test('old files without the name of a handoff, alone, give no notice', async ($, on) => {
  const { lines, reads } = await noticeWith($, on, {
    'design.md': 8 * DAY, '20261120-design.md': 15 * DAY, '20261120-100000-DDDDDDDD.md': 15 * DAY, '20261120-100000-dddddddd-2.md': 15 * DAY
  })
  expect(lines).toBe(undefined)
  expect(reads).toEqual([])
})

test('the previous session\'s handoff, when it is old, is one more old one', async ($, on) => {
  const { lines = [] } = await noticeWith($, on, { '20261125-100000-aaaaaaaa.md': 10 * DAY, '20261120-100000-dddddddd.md': 15 * DAY })
  expect(lines.length).toBe(2)
  expect(lines[0]).toContain('Do not read any handoff')
  expect(lines[1]).toContain(`Not counted above: 2 handoffs of this directory older than 7 days, the newest of them ${FOLDER}/20261125-100000-aaaaaaaa.md (`)
})

test('a handoff of exactly 7 days is still a recent one, whatever its name', async ($, on) => {
  const { lines = [] } = await noticeWith($, on, { 'notes.md': 7 * DAY, '20261128-115959-cccccccc.md': 7 * DAY + 1 })
  expect(lines[1]).toBe(`- ${FOLDER}/notes.md ("Title of notes.md", 168 h ago)`)
  expect(lines.at(-1)).toContain(`Not counted above: 1 handoff of this directory older than 7 days, ${FOLDER}/20261128-115959-cccccccc.md ("Title of 20261128-115959-cccccccc.md", 7 days ago)`)
})

test('a resumed session gets nothing; a compacted one gets the rule alone', async ($, on) => {
  world(on, {})
  expect((await $.classic.SessionStart({ source: 'resume', cwd: '/work/app' } as never)).additionalContext ?? []).toEqual([])
  const [text] = (await $.classic.SessionStart({ source: 'compact', cwd: '/work/app' } as never)).additionalContext ?? []
  expect(text).toContain('Handoff rule')
  expect(text).not.toContain('handoff:')
})

test('a folder with no handoffs gives the rule alone', async ($, on) => {
  world(on, {}, [], '/elsewhere')
  const [text] = (await $.classic.SessionStart({ source: 'startup', cwd: '/elsewhere' } as never)).additionalContext ?? []
  expect(text).toContain('Handoff rule')
  expect(text).not.toContain('Open handoffs')
})

test('the handoffs are listed from the project root, not from the shell\'s directory', async ($, on) => {
  world(on, {})
  const [text] = (await $.classic.SessionStart({ source: 'startup', session_id: 'cccccccc-0000', cwd: '/work/app/sub' } as never)).additionalContext ?? []
  expect(text).toContain(`${FOLDER}/20261205-114800-aaaaaaaa.md ("Ship the guard"`)
})

test('the handoff skill gets this session\'s folder, links resolved', async ($, on) => {
  world(on, {}, [], '/link/app')
  const skill = { skill: 'handoff', text: "d='@HANDOFF_FOLDER@'\ncd sub", pluginName: 'handoff' } as never
  expect((await $.skill.prompt(skill)).text).toBe(`d='${FOLDER}'\ncd sub`)
  const other = { skill: 'commit', text: 'Write the commit.' } as never
  expect((await $.skill.prompt(other)).text).toBe('Write the commit.')
})

const boxed = { skill: 'handoff', text: "d='@HANDOFF_FOLDER@'\nnext.@HANDOFF_BOX@", pluginName: 'handoff' } as never
const boxesOn = { options: { useAgentBox: true } }

test('the skill says nothing of boxes unless `useAgentBox` is on', async ($, on) => {
  world(on, {})
  expect((await $.skill.prompt(boxed)).text).toBe(`d='${FOLDER}'\nnext.`)
})

test('with `useAgentBox` on, the skill says when a step goes to a box', boxesOn, async ($, on) => {
  world(on, {})
  expect((await $.skill.prompt(boxed)).text).toContain('next.\n\n   Boxes are on in this session: ')
})

test('inside a box the skill says nothing of boxes', boxesOn, async ($, on) => {
  world(on, {}, [], '/work/app', undefined, true, { AGENT_BOX: 'srt-1' })
  expect((await $.skill.prompt(boxed)).text).toBe(`d='${FOLDER}'\nnext.`)
})

test('the tool call that writes the handoff gets the facts of the one it claimed, once', async ($, on) => {
  const files: Record<string, string> = {
    [`${FOLDER}/20261221-120000-bbbbbbbb.md`]: '# Go on\n\n## Lasting facts\n- Una nueva.\n\n## Pitfalls\n- none\n',
    [`${FOLDER}/archive/20261220-120000-aaaaaaaa.claimed-bbbbbbbb.md`]: '# Before\n\n## Lasting facts\n- F1 [2026-12-20 aaaaaaaa] Una vieja.\n',
    [`${FOLDER}/archive/20261220-110000-cccccccc.claimed-dddddddd.md`]: '# Other\n\n## Lasting facts\n- F1 [2026-12-20 cccccccc] De otra sesión.\n'
  }
  on('fs.write', (_, e) => {
    files[e.path] = e.text
    return { value: undefined }
  })
  world(on, {}, [], '/work/app', files)
  const write = async (over = {}) => (await $.classic.PostToolUse({
    tool_name: 'Bash', tool_input: {}, tool_response: '', tool_use_id: 't', session_id: 'bbbbbbbb-0000', ...over
  } as never)).additionalContext ?? []

  expect(await write({ agent_id: 'a1' })).toEqual([])
  expect((await write())[0]).toContain('1 carried, 1 new (F2), 0 retired')
  expect(files[`${FOLDER}/20261221-120000-bbbbbbbb.md`]).toContain(
    '## Lasting facts\n- F1 [2026-12-20 aaaaaaaa] Una vieja.\n- F2 [2026-12-21 bbbbbbbb] Una nueva.\n\n## Pitfalls')
  expect(await write()).toEqual([])
})

const books = { options: { factBook: true } }
const OLD = '20261220-120000-aaaaaaaa'
const MINE = '20261221-120000-bbbbbbbb'
const BOOK = `${FOLDER}/facts/${MINE}.md`
/** Two facts, one of a topic, of a session that had books. */
const FIRST = '# Before\n\n## Lasting facts\n- {red} La caja no tiene red.\n- Israel firma los commits.\n- topic red: red, internet\n'

/** The folder of the session `bbbbbbbb`, with files that change; `kept` says what a write leaves in one: undefined, it fails. */
function bookWorld (on: On, files: Record<string, string>, kept: (path: string, text: string) => string | undefined = (_, text) => text, listed?: (path: string) => Promise<void>) {
  const logs: string[] = []
  const writes: string[] = []
  const put = async (path: string, text: string) => {
    const left = kept(path, text)
    if (left === undefined) throw new Error('EROFS')
    await Promise.resolve() // a write takes a while: another call may go on meanwhile
    writes.push(path)
    files[path] = left
  }
  on('fs.write', async (_, e) => {
    await put(e.path, String(e.text))
    return { value: undefined } as never
  })
  on('fs.rename', async (_, e) => {
    await put(e.to, files[e.from]!)
    delete files[e.from]
    return { value: undefined }
  })
  on('session.id', () => ({ value: 'bbbbbbbb-0000' }))
  world(on, {}, logs, '/work/app', files, true, {}, {}, [], listed)
  return { logs, writes }
}
/** A handoff that leaves two of its four facts in its book, the book, and the handoff as it would be without it. */
async function shortHandoff () {
  const name = `${OLD}.md`
  const before = `# Goal\n\n## Lasting facts\n${[1, 2, 3].map(i => `- F${i} [2026-12-18 77777777] Dato ${i}.\n`).join('')}- F4 [2026-12-18 77777777] Israel firma.\n`
  const source = await gather('20261219-100000-99999999.md', before, FOLDER, async () => undefined)
  const first = bind({ name: 'x-99999999.md', text: '# Goal\n\n## Lasting facts\n- topic a: palabra\n- tag F1-F2: a\n', folder: FOLDER, sources: [source], own: undefined, stamp: '2026-12-19 99999999' })
  const again = await gather('x-99999999.md', first.text, FOLDER, async () => bookText(first.book!, FOLDER))
  const bound = bind({ name, text: '# Goal\n', folder: FOLDER, sources: [again], own: undefined, stamp: '2026-12-20 aaaaaaaa' })
  return { handoff: bound.text, book: await bookText(bound.book!, FOLDER), whole: before }
}
/** The notes after a tool call of a session that may have written its handoff. */
const wrote = async ($: any, session = 'bbbbbbbb') => (await $.classic.PostToolUse({
  tool_name: 'Bash', tool_input: {}, tool_response: '', tool_use_id: 't', session_id: `${session}-0000`
})).additionalContext ?? [] as string[]
/** The first session writes its handoff with its book, and the second one claims it and writes its own. */
async function secondSession ($: any, files: Record<string, string>, mine: string) {
  files[`${FOLDER}/${OLD}.md`] = FIRST
  await wrote($, 'aaaaaaaa')
  files[`${FOLDER}/archive/${OLD}.claimed-bbbbbbbb.md`] = files[`${FOLDER}/${OLD}.md`]!
  delete files[`${FOLDER}/${OLD}.md`]
  files[`${FOLDER}/${MINE}.md`] = mine
}

test('with `factBook`, the handoff holds the facts of its next step, and its book all of them; doing it again changes nothing', books, async ($, on) => {
  const files: Record<string, string> = {}
  const { writes } = bookWorld(on, files)
  await secondSession($, files, '# Go on\n\n## Lasting facts\n- Una nueva.\n')
  writes.length = 0
  const [note] = await wrote($)
  // The book is whole at its name before the handoff gets any shorter.
  expect(writes).toEqual([`${BOOK}.tmp`, BOOK, `${FOLDER}/${MINE}.md`])
  expect(note).toContain(`2 carried, 1 new (F3), 0 retired. All of them are word for word in its book, ${BOOK}; the handoff holds the 2 that its next step needs.`)
  expect(files[`${FOLDER}/${MINE}.md`]).toContain('## Lasting facts\n- F2 [2026-12-20 aaaaaaaa] Israel firma los commits.\n- F3 [2026-12-21 bbbbbbbb] Una nueva.\n\n### Facts in the book\n')
  expect(files[BOOK]).toContain('## Lasting facts\n- F1 [2026-12-20 aaaaaaaa] La caja no tiene red.\n- F2 [2026-12-20 aaaaaaaa] Israel firma los commits.\n- F3 [2026-12-21 bbbbbbbb] Una nueva.\n')
  expect(Object.keys(files).filter(path => path.endsWith('.tmp'))).toEqual([])
  const before = { ...files }
  writes.length = 0
  expect(await wrote($)).toEqual([])
  expect([files, writes]).toEqual([before, []])
})

test('with `factBook`, two calls that end at once do the work once, one after the other', books, async ($, on) => {
  const files: Record<string, string> = {}
  bookWorld(on, files)
  await secondSession($, files, '# Go on\n\n## Lasting facts\n- Una nueva.\n')
  const notes = await Promise.all([wrote($), wrote($)])
  expect(notes.map(list => list.length)).toEqual([1, 0])
})

test('with `factBook`, a book that cannot be written leaves the whole list in the handoff, and the model hears why', books, async ($, on) => {
  const files: Record<string, string> = {}
  let isBroken = false
  bookWorld(on, files, (path, text) => isBroken && path.includes('/facts/') ? undefined : text)
  await secondSession($, files, '# Go on\n\n## Lasting facts\n- {red} Una nueva.\n')
  isBroken = true
  const [note] = await wrote($)
  expect(note).toContain('The whole list is in the handoff, without a book: it could not be written (')
  expect(files[`${FOLDER}/${MINE}.md`]).toBe('# Go on\n\n## Lasting facts\n- F1 [2026-12-20 aaaaaaaa] La caja no tiene red.\n- F2 [2026-12-20 aaaaaaaa] Israel firma los commits.\n- F3 [2026-12-21 bbbbbbbb] {red} Una nueva.\n')
  expect(BOOK in files).toBe(false)
  expect(await wrote($)).toEqual([])
  // Once it can be written, the topics that the model gave are still there.
  isBroken = false
  expect((await wrote($))[0]).toContain(`word for word in its book, ${BOOK}`)
  expect(files[BOOK]).toContain('- F3: red (given by this session)\n')
})

test('with `factBook`, a book that is not read back as it was written is not trusted', books, async ($, on) => {
  const files: Record<string, string> = {}
  bookWorld(on, files, (path, text) => path === BOOK ? text.slice(0, -30) : text)
  await secondSession($, files, '# Go on\n\n## Lasting facts\n- Una nueva.\n')
  expect((await wrote($))[0]).toContain('what was read back is not what was written')
  expect(files[`${FOLDER}/${MINE}.md`]).toContain('] La caja no tiene red.\n')
})

test('without `factBook`, the facts that a claimed handoff left in its book are put back in it as soon as it is claimed', async ($, on) => {
  const files: Record<string, string> = {}
  const { writes } = bookWorld(on, files)
  const claimed = `${FOLDER}/archive/${OLD}.claimed-bbbbbbbb.md`
  const short = (await shortHandoff())
  files[`${FOLDER}/facts/${OLD}.md`] = short.book
  files[`${FOLDER}/archive/20261220-110000-cccccccc.claimed-dddddddd.md`] = short.handoff
  // The command that claims it runs, and it may end in an error.
  on('tool.call', (_, e) => {
    if ((e as { command?: string }).command === 'mv') files[claimed] = short.handoff
    return { result: '', text: '', isError: true } as never
  })
  const run = (command: string, agentId?: string) => $.tool.call({ tool: 'Bash', command, agentId } as never) as Promise<{ context?: string[] }>
  expect((await run('ls')).context).toBe(undefined)
  expect((await run('mv', 'a1')).context).toBe(undefined)
  expect(files[claimed]).toBe(short.handoff)
  expect((await run('mv')).context?.[0]).toContain(`[handoff] The plugin put back in ${claimed} the lasting facts that were only in its book: read it now`)
  expect(files[claimed]).toBe(short.whole)
  expect(writes).toEqual([claimed])
  expect((await run('ls')).context).toBe(undefined)
  // And the next handoff has the whole list, without a book.
  files[`${FOLDER}/${MINE}.md`] = '# Go on\n'
  expect((await wrote($))[0]).toContain('4 carried, 0 new, 0 retired. Do not copy them yourself.')
  expect(files[`${FOLDER}/${MINE}.md`]).toContain('- F3 [2026-12-18 77777777] Dato 3.\n- F4 [2026-12-18 77777777] Israel firma.\n')
  expect(BOOK in files).toBe(false)
})

test('without `factBook`, a book that the text of a handoff without one names is only text', async ($, on) => {
  const files: Record<string, string> = { [`${FOLDER}/facts/${OLD}.md`]: (await shortHandoff()).book }
  bookWorld(on, files)
  const before = '- F1 [2026-12-20 cccccccc] Israel firma.\n'
  files[`${FOLDER}/archive/20261220-110000-cccccccc.claimed-bbbbbbbb.md`] =
    `# Before\n\n## Status\nVer ${FOLDER}/facts/${OLD}.md y ${FOLDER}/facts/no-esta.md\n\n## Lasting facts\n${before}`
  files[`${FOLDER}/${MINE}.md`] = '# Go on\n'
  const [note] = await wrote($)
  expect(note).toContain('1 carried, 0 new, 0 retired.')
  expect(note).not.toContain('Check:')
  expect(files[`${FOLDER}/${MINE}.md`]).toBe(`# Go on\n\n## Lasting facts\n${before}`)
})

type Call = { tool: string; [input: string]: unknown }
type Answer = { deny?: string; text?: string }
const FACT = {
  caja: '- F1 [2026-12-18 77777777] La caja no tiene red, ver F3.', red: '- F2 [2026-12-18 77777777] El puerto es 8417.', cited: '- F3 [2026-12-18 77777777] Sin IPv6.',
  always: '- F4 [2026-12-18 77777777] Israel firma.'
}

/**
 * The session `bbbbbbbb` resumes a handoff that leaves F1 (of the topic `caja`), F2 (`red`) and F3 (`v6`, cited by F1) in its
 * book. `request` is a response of the model with its calls, one after the other; each result joins the conversation at once,
 * a refusal too, as in the engine.
 */
async function talk ($: any, on: On, over: { isClaimed?: boolean; book?: (text: string) => string; deaf?: () => boolean; listed?: (path: string) => Promise<void> } = {}) {
  const name = `${OLD}.md`
  const facts = [FACT.caja, FACT.red, FACT.cited, FACT.always].join('\n')
  const source = await gather('20261219-100000-99999999.md', `# G\n\n## Lasting facts\n${facts}\n`, FOLDER, async () => undefined)
  const marks = '# G\n\n## Lasting facts\n- topic caja: caja\n- topic red: red, puerto\n- topic v6: ipv6\n- tag F1: caja\n- tag F2: red\n- tag F3: v6\n'
  const first = bind({ name: 'x-99999999.md', text: marks, folder: FOLDER, sources: [source], own: undefined, stamp: '2026-12-19 99999999' })
  const again = await gather('x-99999999.md', first.text, FOLDER, async () => bookText(first.book!, FOLDER))
  const bound = bind({ name, text: '# G\n', folder: FOLDER, sources: [again], own: undefined, stamp: '2026-12-20 aaaaaaaa' })
  const claimed = `${FOLDER}/archive/${OLD}.claimed-bbbbbbbb.md`
  const files: Record<string, string> = { [`${FOLDER}/facts/${name}`]: (over.book ?? (text => text))(await bookText(bound.book!, FOLDER)) }
  const open = `${FOLDER}/${name}`
  files[over.isClaimed === false ? open : claimed] = bound.text
  const { logs } = bookWorld(on, files, undefined, over.listed)
  const messages: { role: string; content: unknown[] }[] = [{ role: 'user', content: [{ type: 'text', text: 'go' }] }]
  let reads = 0
  on('session.messages', () => {
    reads++
    return { value: JSON.parse(JSON.stringify(messages)) } as never
  })
  on('turn.step', async function * (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'tool_use', usage: null }
  })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('tool.call', (_, e) => {
    const { tool, command, file_path: path } = e as unknown as Call
    if (command === 'mv') {
      files[claimed] = files[open]!
      delete files[open]
    }
    return { result: '', text: tool === 'Read' ? files[String(path)]!.split('\n').map((line, i) => `${String(i + 1).padStart(6)}\t${line}`).join('\n') : 'ran' } as never
  })
  const say = (text: string) => { if (!over.deaf?.()) messages.push({ role: 'user', content: [{ type: 'tool_result', content: text }] }) }
  const step = async (agentId?: string) => {
    const stream = $.turn.step({ turnId: 't', index: 0, model: 'm', messageCount: 1, agentId })
    for await (const _ of stream) { /* drained */ }
    await stream.result
  }
  const call = async (input: Call): Promise<Answer> => {
    const answer = await $.tool.call(input) as Answer
    say(answer.deny ? `<tool_use_error>${answer.deny}</tool_use_error>` : answer.text ?? '') // as the engine wraps it
    return answer
  }
  /** A response with these calls; the refusal of each one, undefined for those that ran. */
  const request = async (...calls: Call[]) => {
    await step()
    const refusals: (string | undefined)[] = []
    for (const input of calls) refusals.push((await call(input)).deny)
    return refusals
  }
  return { files, logs, messages, request, step, call, claimed, reads: () => reads }
}
const bash = (command: string) => ({ tool: 'Bash', command })
const read = (file_path: string) => ({ tool: 'Read', file_path })

test('facts: the first call that acts brings those of any task, and one that touches a topic its own, word for word; the repeated call passes', books, async ($, on) => {
  const w = await talk($, on)
  const [any] = await w.request(bash('ls'))
  expect(any).toBe('[handoff] This call did NOT run: it needs lasting facts of this work that you did not have. Read them all, then repeat the call as it is, or change it if a fact says so.\n\n' + `${FACT.always}\n\n(End of the facts.)`)
  expect(await w.request(bash('ls'))).toEqual([undefined])
  const [caja] = await w.request(bash('abrir la caja'))
  expect(caja).toBe('[handoff] This call did NOT run: it needs lasting facts of this work that you did not have (topic: caja). Read them all, then repeat the call as it is, ' +
    `or change it if a fact says so.\n\n${FACT.caja}\n${FACT.cited}\n\n(End of the facts.)`)
  expect(await w.request(bash('abrir la caja'), bash('ls'))).toEqual([undefined, undefined])
  expect(await w.request(read(w.claimed), { tool: 'Skill', skill: 'red' }, { tool: 'Write', file_path: `${FOLDER}/${MINE}.md`, content: 'red' })).toEqual([undefined, undefined, undefined])
})

for (const input of [{ tool: 'AskUserQuestion', questions: [{ question: '¿Qué puerto?' }] }, { tool: 'mcp__x__red' }, { tool: 'Write', file_path: '/work/app/red.md', content: '' }]) {
  test(`facts: a call of ${input.tool} waits for those of its topic`, books, async ($, on) => {
    const w = await talk($, on)
    expect((await w.request(input))[0]).toContain('(topic: red)')
    expect(await w.request(input)).toEqual([undefined])
  })
}

test('facts: a prompt for a subagent, or a command that opens a box, hears that they do not get them', books, async ($, on) => {
  const w = await talk($, on)
  for (const input of [{ tool: 'Agent', prompt: 'mira la caja' }, bash('agent-box run x')]) {
    expect((await w.request(input))[0]).toContain('A subagent or a box does not get these facts: its prompt must say the ones it needs.')
    w.messages.pop()
  }
  expect((await w.request(bash('ls')))[0]).not.toContain('A subagent')
})

test('facts: what came beside a call, in the same response, was not read when it was written', books, async ($, on) => {
  const w = await talk($, on)
  const [first, second, third] = await w.request(bash('abrir la caja'), bash('cerrar la caja'), bash('la caja y el puerto'))
  expect(first).toContain(FACT.caja)
  expect(second).toBe('[handoff] This call did NOT run: the lasting facts that it needs (topic: caja) came beside it, in this same response, so it was written without them. ' +
    'Read them, then repeat the call as it is, or change it if a fact says so.')
  expect(third).toContain('Others that it needs came beside it, in this same response: read them too.\n\n' + FACT.red)
  expect(third).not.toContain(FACT.caja)
  expect(await w.request(bash('cerrar la caja'), bash('la caja y el puerto'))).toEqual([undefined, undefined])
  // The handoff itself, read beside a command.
  w.messages.length = 1
  const [none, beside] = await w.request(read(w.claimed), bash('git status'))
  expect([none, beside]).toEqual([undefined, expect.stringContaining('came beside it') as never])
  expect(await w.request(bash('git status'))).toEqual([undefined])
})

test('facts: two calls that run at the same time bring them once', books, async ($, on) => {
  const w = await talk($, on)
  await w.step()
  const answers: Answer[] = await Promise.all([$.tool.call(bash('abrir la caja') as never), $.tool.call(bash('cerrar la caja') as never)]) as never
  expect(answers.filter(({ deny }) => deny?.includes(FACT.caja)).length).toBe(1)
  expect(answers.filter(({ deny }) => deny?.includes('came beside it')).length).toBe(1)
})

test('facts: gone from the conversation, they are handed over again', books, async ($, on) => {
  const w = await talk($, on)
  await w.request(bash('la caja'))
  expect(await w.request(bash('la caja'))).toEqual([undefined])
  for (let i = 0; i < 3; i++) {
    w.messages.length = 1 // compacted, or rewound
    expect((await w.request(bash('la caja')))[0]).toContain(FACT.caja)
    await w.request(read(w.claimed)) // it does not ask for them, but they did arrive
  }
  expect(await w.request(bash('la caja'))).toEqual([undefined])
})

test('facts: a subagent is never stopped, nor its requests looked at', books, async ($, on) => {
  const w = await talk($, on)
  await w.step('a1')
  expect(w.reads()).toBe(0)
  expect((await w.call({ ...bash('abrir la caja'), agentId: 'a1' })).deny).toBe(undefined)
})

test('facts: a session without books is not looked at once that is known, and the one it claims counts from then on', books, async ($, on) => {
  const w = await talk($, on, { isClaimed: false })
  expect(await w.request(bash('la caja'))).toEqual([undefined])
  const reads = w.reads()
  expect(await w.request(bash('la caja'), { tool: 'Edit', file_path: '/work/app/caja' })).toEqual([undefined, undefined])
  expect(w.reads()).toBe(reads)
  // Claimed by a command, with the handoff read and another command in the same response.
  const [claim, whole, status] = await w.request(bash('mv'), read(w.claimed), bash('git status'))
  expect([claim, whole]).toEqual([undefined, undefined])
  expect(status).toContain('came beside it')
  expect(await w.request(bash('git status'))).toEqual([undefined])
  expect((await w.request(bash('la caja')))[0]).toContain(FACT.caja)
})

test('facts: a fact that never arrives as it is in the book stops two calls, and the person hears it once', books, async ($, on) => {
  const w = await talk($, on, { deaf: () => true })
  for (let i = 0; i < 2; i++) expect((await w.request(bash('la caja')))[0]).toContain(FACT.caja)
  for (let i = 0; i < 2; i++) expect(await w.request(bash('la caja'))).toEqual([undefined])
  expect(w.logs.length).toBe(1)
  expect(w.logs[0]).toContain('3 lasting fact(s), such as "- F4 [2026-12-18 77777777] Israel firma.", were handed to Claude twice')
})

test('facts: a book that cannot be read stops one call, which names it', books, async ($, on) => {
  const w = await talk($, on, { book: text => text.slice(0, -30) })
  expect((await w.request(bash('ls')))[0]).toContain(`${FOLDER}/facts/${OLD}.md was cut or edited (it fails its check)`)
  expect(await w.request(bash('la caja'))).toEqual([undefined])
})

test('facts: an error of the plugin stops one call, which says it', books, async ($, on) => {
  const w = await talk($, on)
  w.messages.push({ role: 'user', content: [{ type: 'tool_result', content: { not: 'a list' } }] })
  const [deny] = await w.request(bash('ls'))
  expect(deny).toContain('the plugin could not find out which lasting facts it needs (TypeError')
  expect(deny).toContain(w.claimed)
  expect(await w.request(bash('ls'))).toEqual([undefined])
})

test('facts: what a person writes brings those it touches, and what a program writes does not', books, async ($, on) => {
  const w = await talk($, on)
  const write = async (prompt: string, kind: string) => {
    await $.prompt.submit({ text: prompt, wait: false, origin: { kind } } as never)
    return (await $.classic.UserPromptSubmit({ prompt } as never)).additionalContext ?? []
  }
  expect(await write('¿Y la caja?', 'task-notification')).toEqual([])
  const [note] = await write('¿Y la caja?', 'composer')
  expect(note).toContain(`for what the user wrote (caja). Read them all before you answer or act:\n\n${FACT.always}\n${FACT.caja}\n${FACT.cited}`)
  w.messages.push({ role: 'user', content: [{ type: 'text', text: `<system-reminder>\n${note}</system-reminder>` }] })
  expect(await write('¿Y la caja?', 'composer')).toEqual([])
  expect(await w.request(bash('la caja'))).toEqual([undefined])
})

test('facts: another session in the terminal starts from nothing', books, async ($, on) => {
  const w = await talk($, on)
  await $.classic.SessionStart({ source: 'startup', session_id: 'bbbbbbbb-0000', cwd: '/work/app' } as never)
  expect((await w.request(bash('la caja')))[0]).toContain(FACT.caja)
  delete w.files[w.claimed]
  await $.classic.SessionStart({ source: 'clear', session_id: 'eeeeeeee-0000', cwd: '/work/app' } as never)
  w.messages.length = 1
  expect(await w.request(bash('la caja'))).toEqual([undefined])
})

test('facts: a fork in this terminal goes on with the conversation, and still gets them', books, async ($, on) => {
  const w = await talk($, on)
  await $.classic.SessionStart({ source: 'startup', session_id: 'bbbbbbbb-0000', cwd: '/work/app' } as never)
  await w.request(bash('ls'))
  delete w.files[w.claimed] // the new id claimed nothing
  await $.classic.SessionStart({ source: 'fork', session_id: 'eeeeeeee-0000', cwd: '/work/app' } as never)
  expect((await w.request(bash('la caja')))[0]).toContain(FACT.caja)
})

/** Makes a look at the claimed handoffs wait once it has read their names: `reached` tells that it did, and `free` lets it go on. */
function slowLook () {
  let hold: { reach: () => void; freed: Promise<void> } | undefined
  return {
    listed: async (path: string) => {
      if (!hold || !path.endsWith('/archive')) return
      const { reach, freed } = hold
      hold = undefined
      reach()
      await freed
    },
    next: () => {
      let free = () => {}
      const reached = new Promise<void>(reach => { hold = { reach, freed: new Promise(resolve => { free = resolve }) } })
      return { reached, free }
    }
  }
}

test('facts: a slower call, which looked before the claim, does not undo what the one that claims found', books, async ($, on) => {
  const { listed, next } = slowLook()
  const w = await talk($, on, { isClaimed: false, listed })
  expect(await w.request(bash('ls'))).toEqual([undefined])
  const { reached, free } = next()
  const slow = $.tool.call(bash('ls') as never)
  await reached
  await $.tool.call(bash('mv') as never)
  free()
  await slow
  expect((await w.request(bash('la caja')))[0]).toContain(FACT.caja)
})

test('facts: nor does it hide that the other one failed: the next call looks again', books, async ($, on) => {
  const { listed, next } = slowLook()
  const w = await talk($, on, { listed })
  await w.request(bash('ls'))
  await w.step() // the facts of any task are there: the commands run
  const { reached, free } = next()
  const slow = $.tool.call(bash('ls') as never)
  await reached
  const late = `${FOLDER}/archive/20261220-130000-dddddddd.claimed-bbbbbbbb.md`
  Object.defineProperty(w.files, late, { configurable: true, enumerable: true, get: () => { throw new Error('EIO') } })
  await $.tool.call(bash('ls') as never)
  delete w.files[late]
  free()
  await slow
  expect((await w.request(bash('la caja')))[0]).toContain(FACT.caja)
})

test('facts: a command that writes the handoff hears once to use `Write`, and then gets them as any other', books, async ($, on) => {
  const w = await talk($, on)
  const writes = bash(`cat > ${FOLDER}/${MINE}.md <<'EOF'\nla caja\nEOF`)
  // Without one of the two it may write anything else.
  for (const command of [`ls ${FOLDER} # caja`, "cat > /work/app/x <<'EOF'\nla caja\nEOF"]) {
    expect((await w.request(bash(command)))[0]).toContain(FACT.caja)
    await w.request(read(w.claimed)) // it does not ask for them, but they did arrive
    w.messages.length = 1 // compacted
  }
  expect(await w.request(writes)).toEqual(['[handoff] This call did NOT run. If it writes the handoff, use the Write tool, which waits for nothing. ' +
    'If it does something else, repeat it, and it gets the lasting facts that it needs.'])
  expect((await w.request(writes))[0]).toContain(FACT.caja)
  expect(await w.request(writes)).toEqual([undefined])
  w.messages.length = 1 // compacted
  expect((await w.request(writes))[0]).toContain(FACT.caja)
})

test('without `factBook` no call is stopped, and no request looked at', async ($, on) => {
  const w = await talk($, on)
  expect(await w.request(bash('la caja'))).toEqual([undefined])
  expect(w.reads()).toBe(0)
})

test('the skill speaks of books only with `factBook`', books, async ($, on) => {
  world(on, {})
  const text = (await $.skill.prompt({ skill: 'handoff', text: "d='@HANDOFF_FOLDER@'\nthis work.@HANDOFF_BOOK@\nsays.@HANDOFF_BOOK_MARKS@\n", pluginName: 'handoff' } as never)).text
  expect(text).toContain('this work.\n   When its last lines say "Not here"')
  expect(text).toContain('says.\n\nGive each new fact the topics it belongs to')
})

const alone = { options: { autoContinue: true, autoDelaySeconds: 3 } }
const PATH = `${FOLDER}/20261205-114800-aaaaaaaa.md`
const HANDOFF = '# Ship it\n\n- Date: today\n- Continue alone: yes\n\n## Next step\nTask 2.\n'

/** The session `aaaaaaaa` ends a turn that wrote its handoff; `run` answers the resume command. */
function idleWorld (on: On, over: { handoff?: string; draft?: string; files?: Record<string, string>; rateLimits?: SessionRateLimit[] } = {}) {
  const calls: string[] = []
  const clock = mock.clock(on, { now: NOW - 60_000 }) // the turn starts a minute before the handoff
  const files: Record<string, string> = { [PATH]: over.handoff ?? HANDOFF, ...over.files }
  const context = { rateLimits: over.rateLimits }
  const logs = world(on, context, [], '/work/app', files, false)
  on('session.id', () => ({ value: 'aaaaaaaa-0000' }))
  on('prompt.read', () => ({ value: { text: over.draft ?? '', cursor: 0 } }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.notify', (_, e) => {
    calls.push(`notify ${e.text}`)
    return { value: { isSent: true, channel: 'test' } } as never
  })
  on('session.load', () => {
    calls.push('load')
    return { skip: 'a dialog is open' } // only the engine may answer a new session's id
  })
  on('session.state', (_, e) => ({ status: e.status }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  return { calls, logs, clock, files, context }
}
/** A turn of the main loop that ends, with the usage that its response told, and the session going idle. */
async function turn ($: any, reason = 'answer') {
  await $.turn.start({ text: 'go', turnId: 't1' })
  await arrive($)
  await $.turn.complete({ turnId: 't1', answer: 'done', durationMs: 1, isAborted: reason === 'aborted', reason })
  await $.session.state({ status: 'idle' })
}

test('a question that the new handoff no longer asks is told to the model once, from the handoff right before it', async ($, on) => {
  const asks = (questions: string) => `# Go on\n\n## Open questions\n${questions}\n\n## Next step\nTask 2.\n`
  const euros = '- **Q1** (blocks: next step): ¿El informe va en euros o en pesos?'
  const files: Record<string, string> = {
    [`${FOLDER}/20261221-120000-bbbbbbbb.md`]: asks('None'),
    [`${FOLDER}/archive/20261220-120000-aaaaaaaa.claimed-bbbbbbbb.md`]: asks(euros)
  }
  world(on, {}, [], '/work/app', files)
  const write = async () => (await $.classic.PostToolUse({
    tool_name: 'Bash', tool_input: {}, tool_response: '', tool_use_id: 't', session_id: 'bbbbbbbb-0000'
  } as never)).additionalContext ?? []

  expect((await write())[0]).toContain('- Q1 (it blocked work): ¿El informe va en euros o en pesos?')
  expect(await write()).toEqual([])
  // Written again in this session: compared with this session's earlier one.
  files[`${FOLDER}/archive/20261221-120000-bbbbbbbb.md`] = asks(`${euros}\n- **Q2** (discussion): ¿Borramos el archivo viejo?`)
  files[`${FOLDER}/20261221-130000-bbbbbbbb.md`] = asks(euros)
  delete files[`${FOLDER}/20261221-120000-bbbbbbbb.md`]
  const [note, ...rest] = await write()
  expect(note).toContain('- Q2: ¿Borramos el archivo viejo?')
  expect(note).not.toContain('Q1')
  expect(rest).toEqual([])
})

test('alone: after the pause it clears the session, and a refusal is told', alone, async ($, on) => {
  const w = idleWorld(on)
  await turn($)
  expect(w.calls).toEqual([])
  await w.clock.advance(20_000)
  expect(w.calls).toEqual(['load'])
  expect(w.logs).toEqual([`Handoff ready, waiting for you: a dialog is open. ${PATH}`])
})

test('alone: text typed in the box during the pause keeps the session', alone, async ($, on) => {
  const w = idleWorld(on, { draft: 'wait' })
  await turn($)
  await w.clock.advance(20_000)
  expect(w.calls).toEqual([])
  expect(w.logs).toEqual([`Handoff ready, waiting for you: there is text in the prompt box. ${PATH}`])
})

test('alone: a prompt during the pause keeps the session', alone, async ($, on) => {
  const w = idleWorld(on)
  await turn($)
  await $.prompt.submit({ text: 'wait', wait: false, origin: { kind: 'composer' } } as never)
  await w.clock.advance(20_000)
  expect(w.calls).toEqual([])
})

test('alone: a handoff that needs the person stops, once, and says why', alone, async ($, on) => {
  const w = idleWorld(on, { handoff: HANDOFF.replace('yes', 'no (falta elegir la licencia)') })
  await turn($)
  await $.session.state({ status: 'idle' })
  await w.clock.advance(20_000)
  expect(w.calls).toEqual([])
  expect(w.logs).toEqual([`Handoff ready, waiting for you: falta elegir la licencia. ${PATH}`])
})

test('alone: the same file, written again in a later turn, is looked at again', alone, async ($, on) => {
  const w = idleWorld(on, { handoff: HANDOFF.replace('yes', 'no (Q1)') })
  await turn($)
  w.files[PATH] = HANDOFF
  await turn($)
  await w.clock.advance(20_000)
  expect(w.calls).toEqual(['load'])
})

test('alone: the session limit stops it before the pause', { options: { ...alone.options, maxAutoSessions: 0 } }, async ($, on) => {
  const w = idleWorld(on)
  await turn($)
  await w.clock.advance(20_000)
  expect(w.calls).toEqual([])
  expect(w.logs[0]).toContain('0 session(s) in a row without you')
})

/** The new session: each run of a command answers the next of `answers`. */
function newSession (answers: (Error | undefined)[], draft = '', isFilled = true) {
  const calls: string[] = []
  const say = (what: string) => async (text: unknown) => {
    calls.push(`${what} ${typeof text === 'object' ? JSON.stringify(text) : text}`)
  }
  const $ = {
    clock: { sleep: say('sleep') },
    command: {
      run: async (c: { command: string; args: string }) => {
        calls.push(`/${c.command} ${c.args}`)
        const answer = answers.shift()
        if (answer) throw answer
      }
    },
    prompt: { fill: async (text: unknown) => (await say('fill')(text), { isFilled }), read: async () => ({ text: draft, cursor: 0 }) },
    ui: { log: say('log'), notify: say('notify') }
  }
  return { calls, $: $ as never }
}
const state = () => ({ enabled: true, max: 10, delayMs: 0, moves: 0, background: 0, rotations: 1 })

test('alone: the new session resumes the handoff, again if it was refused once', async () => {
  const w = newSession([new Error('busy'), undefined])
  await resume(w.$, state(), '/h/1.md')
  const command = '/handoff:handoff resume /h/1.md unattended'
  expect(w.calls).toEqual([command, 'log Could not resume the handoff: Error: busy', 'sleep 1000', command])
})

test('alone: a new session that keeps refusing gets the command in the box, with a notice', async () => {
  const no = new Error('no')
  const w = newSession([no, no, no])
  await resume(w.$, state(), '/h/1.md')
  expect(w.calls.filter(c => c.startsWith('/handoff')).length).toBe(3)
  expect(w.calls).toContain('fill {"text":"/handoff:handoff resume /h/1.md"}')
  expect(w.calls.at(-1)).toContain('press Enter to resume')
})

test('alone: when the person is writing in the new session, it neither starts nor replaces the text', async () => {
  const w = newSession([], 'hold on')
  await resume(w.$, state(), '/h/1.md')
  expect(w.calls.some(c => c.startsWith('/handoff') || c.startsWith('fill'))).toBe(false)
  expect(w.calls.at(-1)).toContain('type "continue" to resume')
})

test('alone: a box that takes no text is not said to hold the command', async () => {
  const no = new Error('a dialog is open')
  const w = newSession([no, no, no], '', false)
  await resume(w.$, state(), '/h/1.md')
  expect(w.calls.at(-1)).toContain('type "continue" to resume')
})

test('alone: an edit after the handoff stops it, a subagent\'s too; writing the handoff is not one', alone, async ($, on) => {
  const w = idleWorld(on)
  const edit = (file_path: string) => $.classic.PostToolUse({ tool_name: 'Edit', tool_input: { file_path }, tool_response: '', tool_use_id: 't', agent_id: 'a1' } as never)
  await $.turn.start({ text: 'go', turnId: 't1' } as never)
  await w.clock.advance(120_000) // past the handoff's own time
  await edit(PATH)
  await edit('C:\\state\\claude-handoffs\\x\\1.md')
  await $.turn.complete({ turnId: 't1', answer: 'done', durationMs: 1, isAborted: false, reason: 'answer' } as never)
  await $.session.state({ status: 'idle' })
  expect(w.logs).toEqual([]) // it is going on
  await edit('/work/app/a.py')
  await w.clock.advance(20_000)
  expect(w.calls).toEqual([])
  expect(w.logs[0]).toContain('files changed after the handoff was written')
})

test('off by default: a handoff changes nothing, and the rule says to run /clear', async ($, on) => {
  const w = idleWorld(on)
  await turn($)
  await w.clock.advance(20_000)
  expect(w.calls).toEqual([])
  expect(w.logs).toEqual([])
  const [text] = (await $.classic.SessionStart({ source: 'compact', cwd: '/work/app' } as never)).additionalContext ?? []
  expect(text).toContain('Then tell the user to run /clear')
})

const MIN = 60_000
const LOGIN = '/home/me/.claude.json'
const login = (id: string) => JSON.stringify({ oauthAccount: { accountUuid: id, emailAddress: 'ana@example.com' } })
const inMinutes = (minutes: number) => new Date(NOW + minutes * MIN).toISOString()
/** The 5-hour limit as a response reports it; it resets in 125 minutes. */
const used = (percentUsed: number, resetsAt = inMinutes(125)) => [{ kind: 'five_hour', percentUsed, resetsAt }]
const weekly = (percentUsed: number) => [{ kind: 'seven_day', percentUsed, resetsAt: inMinutes(3 * 24 * 60) }]

/** Puts the record of a session on disk, and its process unless it is dead. */
function open (files: Record<string, string>, pid: number, over: Record<string, unknown> = {}, isAlive = true) {
  files[`/home/me/.claude/sessions/${pid}.json`] = JSON.stringify({ pid, sessionId: `p${pid}`, status: 'busy', updatedAt: NOW, procStart: '77', ...over })
  if (isAlive) files[`/proc/${pid}/stat`] = `${pid} (a (b) c) S ${'0 '.repeat(18)}77 0`
}

/** A session alone on its machine, signed in as `a-1`; `context.rateLimits` is what its last response reported. */
function usageWorld (on: On, percent: number, env: Record<string, string> = {}) {
  const context = { rateLimits: used(percent) }
  const files: Record<string, string> = { [LOGIN]: login('a-1'), '/proc/self': '' }
  const reads: string[] = []
  const clock = mock.clock(on, { now: NOW })
  const logs = world(on, context, [], '/work/app', files, false, env, {}, reads)
  let id = 's1'
  on('session.id', () => ({ value: id }))
  return { context, files, reads, clock, logs, enter: (session: string) => { id = session } }
}
const notesOf = async (result: Promise<{ additionalContext?: string[] }>) => (await result).additionalContext ?? []
/** The notes after a tool call, and at a prompt, of a session. */
const call = ($: any, session_id = 's1', over = {}) => notesOf($.classic.PostToolUse(
  { tool_name: 'Read', tool_input: {}, tool_response: '', tool_use_id: 't', session_id, ...over }))
const ask = ($: any, session_id = 's1') => notesOf($.classic.UserPromptSubmit({ prompt: 'go', session_id }))
const stop = ($: any, session_id = 's1') => $.classic.Stop({ stop_hook_active: false, session_id })

test('usage: each level is told once per session and window, to the model, and level 2 to the person', async ($, on) => {
  const w = usageWorld(on, 89)
  expect(await call($)).toEqual([])
  w.context.rateLimits = used(90)
  expect((await call($))[0]).toContain('[quota-guard] The 5-hour limit is 90% used and grows ~0.3 points a minute, with 1 session open here.')
  expect([...await call($), ...await ask($)]).toEqual([])
  await stop($)
  expect(w.logs).toEqual([])
  await w.clock.advance(21 * MIN)
  w.context.rateLimits = used(95)
  const [note, ...rest] = await call($)
  expect(note).toContain('[quota-guard] The 5-hour limit is 95% used, past the 95% where this session has to close')
  expect(note).toContain('run the handoff skill without asking')
  expect(rest).toEqual([])
  await stop($)
  await stop($)
  expect(await call($)).toEqual([])
  expect(w.logs).toEqual(['The 5-hour limit is 95% used: this session starts nothing new, and closes with a handoff if it has work to pass on. ' +
    'It resets in 1 h 44 min. To go on here anyway, say so in your next prompt.'])
  expect((await ask($, 's2'))[0]).toContain('95% used')
  w.context.rateLimits = used(96, inMinutes(425))
  expect((await call($))[0]).toContain('96% used')
  await stop($)
  expect(w.logs.length).toBe(2)
})

test('usage: the two guards are independent, and their notes may come together', async ($, on) => {
  const w = usageWorld(on, 95)
  Object.assign(w.context, { tokens: 151_000 })
  const notes = await call($)
  expect(notes.map(note => note.split(' ')[0])).toEqual(['[context-guard]', '[quota-guard]'])
})

test('usage: in a box the session commits and reports, instead of a handoff', async ($, on) => {
  const w = usageWorld(on, 95, { AGENT_BOX: 'srt-1' })
  expect((await call($))[0]).toContain('commit what is done on the branch, and end with a report of what is left.')
  await stop($)
  expect(w.logs[0]).toContain('this session closes with a report.')
})

test('usage: a subagent gets no note, and nothing is read for it', async ($, on) => {
  const w = usageWorld(on, 99)
  expect(await call($, 's1', { agent_id: 'a1' })).toEqual([])
  expect(w.reads).toEqual([])
})

test('usage: with no rate limits nothing is read, and nothing changes', async ($, on) => {
  const w = usageWorld(on, 0)
  w.context.rateLimits = []
  expect([...await call($), ...await ask($)]).toEqual([])
  await stop($)
  expect((await $.skill.prompt(resuming(''))).text).toBe(`d='${FOLDER}'\nArguments: \`resume\`\nPick it.`)
  expect(w.reads).toEqual([])
  expect(w.logs).toEqual([])
})

test('usage: `sessionPoints` 0 turns the guard off', { options: { sessionPoints: 0 } }, async ($, on) => {
  const w = usageWorld(on, 99)
  expect([...await call($), ...await ask($)]).toEqual([])
  await stop($)
  expect((await $.skill.prompt(resuming(' --forced'))).text).toContain('\nPick it.')
  expect(w.logs).toEqual([])
  expect(w.reads).toEqual([])
})

test('usage: a plan where closing costs more closes sooner', { options: { sessionPoints: 20 } }, async ($, on) => {
  usageWorld(on, 80)
  expect((await call($))[0]).toContain('80% used, past the 79% where')
})

test('usage: after a change of login the figures are of the account before, until a response of the new one', async ($, on) => {
  const w = usageWorld(on, 95)
  await call($)
  w.files[LOGIN] = login('b-2')
  expect(await ask($, 's2')).toEqual([])
  expect(await call($, 's2')).toEqual([])
  w.context.rateLimits = used(97) // a response of the first one that was still on its way
  expect(await call($, 's2')).toEqual([])
  w.context.rateLimits = used(96, inMinutes(200))
  expect((await call($, 's2'))[0]).toContain('96% used')
  w.files[LOGIN] = login('a-1')
  expect((await ask($, 's2'))[0]).toContain('97% used')
})

test('usage: an account whose 5-hour limit resets with that of the one before is still another', async ($, on) => {
  const w = usageWorld(on, 97)
  w.context.rateLimits = [...used(97), ...weekly(50)]
  await call($)
  w.files[LOGIN] = login('b-2')
  w.context.rateLimits = [...used(96), { ...weekly(20)[0]!, resetsAt: inMinutes(9000) }]
  expect((await call($, 's2'))[0]).toContain('96% used')
})

test('usage: a login record that is half written, or has no account, changes nothing', async ($, on) => {
  const w = usageWorld(on, 95)
  await call($)
  for (const [n, record] of ['{"oauthAccount":{"accou', '{}', '{"oauthAccount":{}}', 'null'].entries()) {
    w.files[LOGIN] = record
    expect((await ask($, `half-${n}`))[0]).toContain('95% used')
  }
  w.files[LOGIN] = login('b-2')
  expect(await ask($, 's2')).toEqual([])
})

test('usage: what was read before the login record could be is of the account it names', async ($, on) => {
  const w = usageWorld(on, 95)
  w.files[LOGIN] = '{"oauth'
  expect((await call($))[0]).toContain('95% used')
  w.files[LOGIN] = login('a-1')
  expect((await ask($, 's2'))[0]).toContain('95% used')
})

test('usage: the login is read when the figures change or something starts, and parsed when the file changes', async ($, on) => {
  const w = usageWorld(on, 40)
  const parses = () => w.reads.filter(path => path === LOGIN).length
  await call($)
  w.files[LOGIN] = `${login('a-1')} `
  await call($)
  expect(parses()).toBe(1)
  await ask($)
  await ask($)
  expect(parses()).toBe(2)
  w.files[LOGIN] = `${login('a-1')}  `
  w.context.rateLimits = used(41)
  await call($)
  expect(parses()).toBe(3)
})

test('usage: a look that took longer does not put an older reading back', async ($, on) => {
  let isSlow = false
  let release = () => {}
  on('fs.stat', { path: LOGIN }, async (_, e, next) => {
    if (isSlow) {
      isSlow = false
      await new Promise<void>(resolve => { release = resolve })
    }
    return next(e)
  })
  const w = usageWorld(on, 70)
  await call($)
  await w.clock.advance(10 * MIN)
  w.context.rateLimits = used(81)
  isSlow = true
  const slow = call($)
  while (isSlow) await w.clock.settle()
  w.context.rateLimits = used(82)
  await call($)
  release()
  await slow
  expect((await ask($, 's2'))[0]).toContain('82% used and grows ~1.2 points a minute')
})

test('usage: the moved config folder has the login and the sessions', async ($, on) => {
  const w = usageWorld(on, 40, { CLAUDE_CONFIG_DIR: '/moved' })
  w.files['/moved/.claude.json'] = login('a-1')
  w.files['/moved/sessions/7.json'] = '{}'
  await call($)
  expect(w.reads).toEqual(['/moved/.claude.json', '/moved/sessions/7.json', '/proc/7/stat'])
})

test('usage: the open sessions are counted, without the dead and the idle ones, and no other file is read', async ($, on) => {
  const w = usageWorld(on, 86)
  const here = { pidDomain: 'here' }
  open(w.files, 10, { sessionId: 's1', status: 'idle', updatedAt: 0, ...here })
  open(w.files, 11, here)
  open(w.files, 12, {}, false)
  open(w.files, 13, { status: 'idle', updatedAt: NOW - 6 * MIN })
  open(w.files, 14, { status: 'idle', updatedAt: NOW - 4 * MIN })
  open(w.files, 15, { procStart: '78' }) // another process has its pid now
  open(w.files, 16, { updatedAt: NOW - 59 * MIN, pidDomain: 'container' }, false)
  open(w.files, 17, { updatedAt: NOW - 58 * MIN, pidDomain: 'container' }, false)
  open(w.files, 19, { updatedAt: NOW - 61 * MIN, pidDomain: 'container' })
  w.files['/home/me/.claude/sessions/18.json'] = '{"status":'
  w.files['/home/me/.claude/sessions/11.key'] = 'secret'
  expect((await call($))[0]).toContain('(5 sessions open here)') // 10, 11, 14, 16 and 17
  expect(w.reads.filter(path => path.endsWith('.key'))).toEqual([])
})

test('usage: where there is no /proc, a session counts for an hour', async ($, on) => {
  const w = usageWorld(on, 90)
  delete w.files['/proc/self']
  open(w.files, 11, { updatedAt: NOW - 59 * MIN }, false)
  open(w.files, 12, { updatedAt: NOW - 61 * MIN })
  open(w.files, 13, {}, false)
  expect((await call($))[0]).toContain('with 2 sessions open here')
})

test('usage: the sessions are counted again after a minute, not before', async ($, on) => {
  const w = usageWorld(on, 90)
  await call($)
  for (const pid of [11, 12, 13]) open(w.files, pid)
  await w.clock.advance(59_000)
  expect(await call($)).toEqual([])
  await w.clock.advance(1000)
  expect((await call($))[0]).toContain('(3 sessions open here)')
})

test('usage: the pace is measured up to the last response, not to the time of a prompt', async ($, on) => {
  const w = usageWorld(on, 70)
  await call($)
  await w.clock.advance(10 * MIN)
  w.context.rateLimits = used(82)
  expect((await call($))[0]).toContain('82% used and grows ~1.2 points a minute')
  await w.clock.advance(60 * MIN)
  expect((await ask($, 's2'))[0]).toContain('grows ~1.2 points a minute')
  // A response that nothing followed is first seen now: when it came is not known, so it says nothing of the pace.
  w.context.rateLimits = used(84)
  expect((await ask($, 's3'))[0]).toContain('84% used and grows ~1.2 points a minute')
})

test('usage: level 2 stays for the session, even when the others close', async ($, on) => {
  const w = usageWorld(on, 86)
  for (const pid of [11, 12, 13, 14, 15]) open(w.files, pid)
  await call($)
  for (const pid of [11, 12, 13, 14, 15]) delete w.files[`/home/me/.claude/sessions/${pid}.json`]
  await w.clock.advance(2 * MIN)
  expect(await ask($, 's2')).toEqual([])
  await stop($)
  expect(w.logs.length).toBe(1)
  expect((await $.skill.prompt(resuming(''))).text).toContain('Do not claim the handoff')
})

/** The skill called with `resume` and these other arguments. */
const resuming = (args: string) => ({
  skill: 'handoff', text: `d='@HANDOFF_FOLDER@'\nArguments: \`resume${args}\`\n@HANDOFF_QUOTA@Pick it.`, pluginName: 'handoff'
}) as never

test('usage: what the skill says before it resumes, at each level', async ($, on) => {
  const w = usageWorld(on, 50)
  const said = async (args = '') => (await $.skill.prompt(resuming(args))).text.split('`\n')[1]
  const spend = async (percent: number) => {
    await w.clock.advance(21 * MIN)
    w.context.rateLimits = used(percent)
    await call($, 's0')
  }
  expect(await said()).toBe('Pick it.')
  await spend(91)
  expect(await said()).toContain('the 5-hour limit is 91% used. At 95% (in ~13 min) this session has to close, so take from the next step only what fits')
  await spend(96)
  expect(await said()).toContain('The 5-hour limit is 96% used')
  expect(await said()).toContain('Do not claim the handoff nor start its work.')
  expect(await said(' /h/--forced.md')).toContain('Do not claim')
  expect(await said(' /h/1.md unattended')).toContain('take from the next step only what fits')
  expect(await said(' /h/1.md --forced')).toBe(`${FORCED_RULE}Pick it.`)
  // Asked to write one, it says nothing of resuming.
  expect((await $.skill.prompt({ skill: 'handoff', text: "d='@HANDOFF_FOLDER@'\nArguments: `note`\n@HANDOFF_QUOTA@Pick it.", pluginName: 'handoff' } as never)).text)
    .toContain('\nPick it.')
  // The model may run the skill again in that session, without the word.
  expect(await said()).toBe(`${FORCED_RULE}Pick it.`)
})

test('usage: a prompt that forces the resume brings no note, though it comes before the text of the skill', async ($, on) => {
  usageWorld(on, 97)
  await arrive($)
  const enter = (prompt: string, session_id: string) => notesOf($.classic.UserPromptSubmit({ prompt, session_id }))
  expect((await enter('/handoff resume /h/1.md', 's1'))[0]).toContain('97% used')
  expect(await enter('/handoff resume /h/1.md --forced', 's2')).toEqual([])
  expect(await call($, 's2')).toEqual([])
})

/** What only a session of the person is told at level 2. */
const LEAVE_IT = 'When all this session was asked is to resume a handoff and it has not claimed it yet, do not claim it nor write another'

test('usage: the first prompt of a session of the person says to leave a handoff that it did not claim', async ($, on) => {
  usageWorld(on, 96)
  await arrive($)
  const [note, ...rest] = await ask($)
  expect(note).toContain(LEAVE_IT)
  expect(rest).toEqual([])
})

/**
 * The module on an engine made by hand: the simulated one lets no hook answer the id of a new session, so there the plugin never
 * starts one. `fire` runs the module's hook of an event; `opened` is what the new session was started with, or why it was not.
 */
function byHand (options: Record<string, unknown>) {
  const hooks: Record<string, (...args: unknown[]) => Promise<any>> = {}
  register(((event: string, hook: never) => { hooks[event] = hook }) as never, options as never)
  const files: Record<string, string> = { [LOGIN]: login('a-1'), [PATH]: HANDOFF }
  const env: Record<string, string> = { HOME: '/home/me', XDG_STATE_HOME: '/state' }
  const world = { id: 'aaaaaaaa-0000', rateLimits: used(50), pause: () => {} }
  let answer = (_: string) => {}
  const opened = new Promise<string>(resolve => { answer = resolve })
  const $ = {
    clock: { now: async () => NOW, after: (_: number, run: () => void) => { world.pause = run } },
    command: { run: async ({ args }: { args: string }) => answer(args) },
    env: { get: async (name: string) => env[name] },
    fs: {
      exists: async () => false,
      list: async (folder: string) => Object.keys(files).filter(path => path.startsWith(`${folder}/`))
        .map(path => ({ name: path.slice(folder.length + 1), kind: 'file', mtimeMs: NOW })),
      read: async (path: string) => files[path],
      stat: async () => ({ mtimeMs: NOW })
    },
    prompt: { read: async () => ({ text: '' }) },
    session: {
      id: async () => world.id,
      load: async () => ({ id: world.id = 'bbbbbbbb-0000' }),
      root: async () => '/work/app',
      usage: async () => ({ context: {}, rateLimits: world.rateLimits })
    },
    ui: { log: async (text: string) => answer(text), notify: async () => {}, toast: () => {} }
  }
  const fire = (event: string, e: object = {}) => hooks[event]!($, e, async () => ({}))
  /** The notes at a prompt that enters the session, written by the person or by the plugin. */
  const enter = async (kind: string): Promise<string[]> => {
    await fire('prompt.submit', { origin: { kind } })
    return (await fire('classic.UserPromptSubmit', { prompt: 'go', session_id: world.id })).additionalContext ?? []
  }
  return { world, opened, fire, enter }
}

test('usage: a session that the plugin started by itself is not told to leave its handoff, until the person writes there', async () => {
  const { world, opened, fire, enter } = byHand(alone.options)
  await enter('composer')
  await fire('turn.start')
  await fire('session.measure', { changed: ['rateLimits'] })
  await fire('turn.complete', { reason: 'answer' })
  await fire('session.state', { status: 'idle' })
  world.pause()
  expect(await opened).toBe(`resume ${PATH} unattended`)
  world.rateLimits = used(96)
  await fire('session.measure', { changed: ['rateLimits'] })
  const [note, ...rest] = await enter('plugin')
  expect(note).toContain('run the handoff skill without asking')
  expect(note).not.toContain('claim')
  expect(rest).toEqual([])
  world.id = 'cccccccc-0000'
  expect((await enter('composer'))[0]).toContain(LEAVE_IT)
})

test('usage: `--forced` silences its session, and not the next', async ($, on) => {
  const w = usageWorld(on, 96)
  await arrive($)
  await $.skill.prompt(resuming(' --forced'))
  expect([...await ask($), ...await call($)]).toEqual([])
  await stop($)
  expect(w.logs).toEqual([])
  w.enter('s2')
  expect((await ask($, 's2'))[0]).toContain('96% used')
  expect((await $.skill.prompt(resuming(''))).text).toContain('Do not claim')
})

test('usage: `--forced` counts only for `resume`', async ($, on) => {
  usageWorld(on, 96)
  await $.skill.prompt({ skill: 'handoff', text: "d='@HANDOFF_FOLDER@'\nArguments: `note: say --forced`\n@HANDOFF_QUOTA@", pluginName: 'handoff' } as never)
  expect((await call($))[0]).toContain('96% used')
})

test('usage: a reading that came before any prompt is of the login of then, not of the one at the prompt', async ($, on) => {
  const w = usageWorld(on, 96)
  const resumed = async () => (await $.skill.prompt(resuming(''))).text.split('`\n')[1]
  await arrive($)
  w.files[LOGIN] = login('b-2')
  expect(await ask($)).toEqual([])
  expect(await resumed()).toBe('Pick it.')
  w.files[LOGIN] = login('a-1')
  expect(await resumed()).toContain('Do not claim the handoff')
})

test('usage: with the same login, the first prompt of a new process warns, and the skill refuses', async ($, on) => {
  usageWorld(on, 96)
  await arrive($)
  expect((await ask($))[0]).toContain('96% used, past the 95% where')
  expect((await $.skill.prompt(resuming(''))).text).toContain('Do not claim the handoff')
})

test('usage: a reading that was there before the module is of nobody known, until a response', async ($, on) => {
  usageWorld(on, 96)
  expect(await ask($)).toEqual([])
  expect((await $.skill.prompt(resuming(''))).text).toContain('`\nPick it.')
  expect(await ask($)).toEqual([])
  expect((await call($))[0]).toContain('96% used')
})

test('usage: at a prompt, a new reading that nobody saw arrive changes nothing of what is known of the login', async ($, on) => {
  const w = usageWorld(on, 91)
  await arrive($)
  w.context.rateLimits = used(97, inMinutes(200))
  expect((await ask($))[0]).toContain('91% used')
  expect((await call($))[0]).toContain('97% used')
})

/** Runs `answer` each time that the usage is asked for. */
const onUsage = (context: object, answer: () => unknown) => Object.defineProperty(context, 'rateLimits', { get: answer })

test('usage: only a measure that brings a reading looks at it', async ($, on) => {
  let asked = 0
  const w = usageWorld(on, 96)
  onUsage(w.context, () => (asked++, used(96)))
  expect(await arrive($, ['context', 'cost'])).toEqual({ changed: ['context', 'cost'] })
  expect([asked, w.reads]).toEqual([0, []])
  await arrive($, ['context', 'rateLimits'])
  expect([asked, w.reads]).toEqual([1, [LOGIN]]) // no session is counted
})

test('usage: with `sessionPoints` 0 a measure looks at nothing', { options: { sessionPoints: 0 } }, async ($, on) => {
  let asked = 0
  const w = usageWorld(on, 96)
  onUsage(w.context, () => (asked++, used(96)))
  await arrive($)
  expect([asked, w.reads]).toEqual([0, []])
})

test('usage: a measure goes on when its reading cannot be taken', async ($, on) => {
  onUsage(usageWorld(on, 96).context, () => { throw new Error('no usage') })
  expect(await arrive($)).toEqual({ changed: ['rateLimits'] })
})

test('usage: a change of login takes back a refusal that came with no note', async ($, on) => {
  const w = usageWorld(on, 96)
  await arrive($)
  expect((await $.skill.prompt(resuming(''))).text).toContain('Do not claim the handoff')
  expect(await call($)).toEqual([]) // it was told already
  w.files[LOGIN] = login('b-2')
  expect(await ask($)).toEqual([CHANGED_NOTE])
  expect([...await ask($), ...await call($)]).toEqual([])
})

test('usage: a change of login takes back what this session was told, once, and it is told again if the login goes back', async ($, on) => {
  const w = usageWorld(on, 96)
  expect((await call($))[0]).toContain('96% used')
  await stop($)
  w.files[LOGIN] = login('b-2')
  expect(await call($, 's1', { agent_id: 'a1' })).toEqual([])
  expect(await ask($, 's2')).toEqual([]) // it was told nothing
  expect(await ask($)).toEqual([
    '[quota-guard] The login changed to another account. What this session was told before about a usage limit (a note, a refusal to ' +
    'resume, the time of a reset) was about the account before and no longer holds: go on with what the user asked. If the new account ' +
    'gets close to a limit, a new note says so.'
  ])
  expect([...await ask($), ...await call($)]).toEqual([])
  w.files[LOGIN] = login('a-1')
  expect((await ask($))[0]).toContain('96% used')
  await stop($)
  expect(w.logs.length).toBe(2)
})

test('usage: after a tool call, the first response of the new account takes it back', async ($, on) => {
  const w = usageWorld(on, 96)
  await call($)
  w.files[LOGIN] = login('b-2')
  expect(await call($)).toEqual([]) // no new reading: the login is not read
  w.context.rateLimits = used(1, inMinutes(200))
  expect(await call($)).toEqual([CHANGED_NOTE])
  expect([...await call($), ...await ask($)]).toEqual([])
})

test('usage: the note of the new account, when it is close too, takes the place of the one that takes back', async ($, on) => {
  const w = usageWorld(on, 96)
  await call($)
  w.files[LOGIN] = login('b-2')
  w.context.rateLimits = used(97, inMinutes(200))
  const [note, ...rest] = await call($)
  expect(note).toContain('97% used')
  expect(rest).toEqual([])
  expect([...await call($), ...await ask($)]).toEqual([])
  w.files[LOGIN] = login('a-1')
  const again = await ask($)
  expect(again.length).toBe(1)
  expect(again[0]).toContain('96% used')
})

test('usage: with `--forced`, a change of login takes nothing back', async ($, on) => {
  const w = usageWorld(on, 96)
  await call($)
  await $.skill.prompt(resuming(' --forced'))
  w.files[LOGIN] = login('b-2')
  expect(await ask($)).toEqual([])
  w.context.rateLimits = used(1, inMinutes(200))
  expect(await call($)).toEqual([])
})

test('usage: an account that gets its name, or a record that cannot be read, is no change of login', async ($, on) => {
  const w = usageWorld(on, 96)
  w.files[LOGIN] = '{"oauth'
  expect((await call($))[0]).toContain('96% used')
  for (const record of [login('a-1'), '{"oauthAccount":{"accou', '{}']) {
    w.files[LOGIN] = record
    expect(await ask($)).toEqual([])
  }
  w.files[LOGIN] = login('b-2')
  expect(await ask($)).toEqual([CHANGED_NOTE])
})

test('usage: nor is it when the account gets its name while a slower look is on its way', async ($, on) => {
  let isSlow = true
  let release = () => {}
  on('fs.list', { path: '/home/me/.claude/sessions' }, async (_, e, next) => {
    if (isSlow) {
      isSlow = false
      await new Promise<void>(resolve => { release = resolve })
    }
    return next(e)
  })
  const w = usageWorld(on, 96)
  w.files[LOGIN] = '{"oauth'
  const slow = call($)
  while (isSlow) await w.clock.settle()
  w.files[LOGIN] = login('a-1')
  expect((await ask($, 's2'))[0]).toContain('96% used')
  release()
  expect((await slow)[0]).toContain('96% used')
  expect(await ask($)).toEqual([])
})

const HELD = `Handoff ready. The 5-hour limit is 96% used: the next session starts by itself when it resets, in 2 h 6 min (${inMinutes(125)}), ` +
  `or when you change account. Type anything to stay here, or /handoff resume --forced to go on now. ${PATH}`
const signedIn = { [LOGIN]: login('a-1'), '/proc/self': '' }

test('hold: with no usage left the next session waits, said once, until a minute after the reset', alone, async ($, on) => {
  const w = idleWorld(on, { files: signedIn, rateLimits: used(96) })
  await turn($)
  await $.session.state({ status: 'idle' })
  await w.clock.set(NOW + 125 * MIN + 30_000)
  expect(w.calls).toEqual([])
  expect(w.logs).toEqual([HELD])
  await w.clock.advance(2 * MIN)
  expect(w.calls).toEqual(['load'])
  await w.clock.advance(60 * MIN)
  expect(w.calls).toEqual(['load'])
})

test('hold: another account on disk ends it, a record that cannot be read does not', alone, async ($, on) => {
  const w = idleWorld(on, { files: signedIn, rateLimits: used(96) })
  await turn($)
  w.files[LOGIN] = '{"oauthAccount":{"acc'
  await w.clock.advance(5 * MIN)
  w.files[LOGIN] = '{}'
  await w.clock.advance(5 * MIN)
  expect(w.calls).toEqual([])
  w.files[LOGIN] = login('b-2')
  await w.clock.advance(2 * MIN)
  expect(w.calls).toEqual(['load'])
})

test('hold: an account that could not be read when it started is not another one', alone, async ($, on) => {
  const w = idleWorld(on, { files: { ...signedIn, [LOGIN]: '{' }, rateLimits: used(96) })
  await turn($)
  w.files[LOGIN] = login('a-1')
  await w.clock.advance(5 * MIN)
  expect(w.logs).toEqual([HELD])
  w.files[LOGIN] = login('b-2')
  await w.clock.advance(2 * MIN)
  expect(w.calls).toEqual(['load'])
})

test('hold: a new handoff before the next look takes the place of the first, and of its timer', alone, async ($, on) => {
  let looks = 0
  on('clock.every', { ms: MIN }, (_, e, next) => {
    looks++
    return next(e)
  })
  const w = idleWorld(on, { files: signedIn, rateLimits: used(96) })
  await turn($)
  await turn($)
  expect(w.logs).toEqual([HELD, HELD])
  looks = 0
  await w.clock.advance(20 * MIN)
  expect(looks).toBe(20)
})

test('hold: a prompt drops it', alone, async ($, on) => {
  const w = idleWorld(on, { files: signedIn, rateLimits: used(96) })
  await turn($)
  await $.prompt.submit({ text: 'wait', wait: false, origin: { kind: 'composer' } } as never)
  await w.clock.advance(200 * MIN)
  expect(w.calls).toEqual([])
  expect(w.logs).toEqual([HELD])
})

test('hold: another session in the terminal drops it', alone, async ($, on) => {
  const w = idleWorld(on, { files: signedIn, rateLimits: weekly(99) })
  await $.classic.SessionStart({ source: 'startup', session_id: 'aaaaaaaa-0000', cwd: '/work/app' } as never)
  await turn($)
  await $.classic.SessionStart({ source: 'clear', session_id: 'bbbbbbbb-0000', cwd: '/work/app' } as never)
  await w.clock.advance(13 * 60 * MIN)
  expect(w.logs.length).toBe(1)
  expect(w.logs[0]).toContain('Handoff ready. The weekly limit')
})

test('hold: a reset that is too far away is not waited for, and after 12 hours the person is told', alone, async ($, on) => {
  const w = idleWorld(on, { files: signedIn, rateLimits: weekly(99) })
  await turn($)
  expect(w.logs[0]).toContain('The weekly limit is 99% used: the next session starts by itself only if you change account in the next 12 h')
  await w.clock.advance(12 * 60 * MIN - MIN)
  expect(w.logs.length).toBe(1)
  await w.clock.advance(2 * MIN)
  expect(w.logs[1]).toBe(`Handoff ready, waiting for you: it waited 12 h for the usage limit. ${PATH}`)
  w.files[LOGIN] = login('b-2')
  await w.clock.advance(10 * MIN)
  expect(w.calls).toEqual([])
  expect(w.logs.length).toBe(2)
})

test('hold: a lower level does not end it', alone, async ($, on) => {
  const files: Record<string, string> = { ...signedIn }
  for (const pid of [11, 12, 13, 14, 15]) open(files, pid)
  const w = idleWorld(on, { files, rateLimits: used(86) })
  await turn($)
  expect(w.logs[0]).toContain('86% used')
  for (const pid of [11, 12, 13, 14, 15]) delete w.files[`/home/me/.claude/sessions/${pid}.json`]
  await w.clock.advance(100 * MIN)
  expect(w.calls).toEqual([])
})

test('hold: an account with no usage left either holds again, with one look a minute', alone, async ($, on) => {
  const w = idleWorld(on, { files: { ...signedIn, [LOGIN]: login('b-2') }, rateLimits: used(97, inMinutes(200)) })
  await call($)
  w.files[LOGIN] = login('a-1')
  w.context.rateLimits = used(96)
  await turn($)
  w.files[LOGIN] = login('b-2')
  await w.clock.advance(10 * MIN)
  expect(w.logs.map(line => line.slice(0, 43))).toEqual(['Handoff ready. The 5-hour limit is 96% used', 'Handoff ready. The 5-hour limit is 97% used'])
  await w.clock.set(NOW + 199 * MIN) // past the reset of the first one
  expect(w.calls).toEqual([])
  await w.clock.advance(5 * MIN)
  expect(w.calls).toEqual(['load'])
})

test('hold: the pause before going on ends in one when the usage ran out meanwhile', alone, async ($, on) => {
  const w = idleWorld(on, { files: signedIn, rateLimits: used(50) })
  await turn($)
  expect(w.logs).toEqual([])
  w.context.rateLimits = used(96)
  await w.clock.advance(20_000)
  expect(w.calls).toEqual([])
  expect(w.logs[0]).toContain('Handoff ready. The 5-hour limit is 96% used')
  await w.clock.set(NOW + 130 * MIN)
  expect(w.calls).toEqual(['load'])
})

test('hold: a session told to go on whatever the usage does not take the next one along', alone, async ($, on) => {
  const w = idleWorld(on, { files: signedIn, rateLimits: used(96) })
  await $.skill.prompt(resuming(' --forced'))
  await turn($)
  await w.clock.advance(20_000)
  expect(w.calls).toEqual([])
  expect(w.logs).toEqual([HELD])
})

test('hold: `sessionPoints` 0 goes on whatever the usage', { options: { ...alone.options, sessionPoints: 0 } }, async ($, on) => {
  const w = idleWorld(on, { files: signedIn, rateLimits: used(99) })
  await turn($)
  await w.clock.advance(20_000)
  expect(w.calls).toEqual(['load'])
})

const STARTS = { options: { ...LARGE, startTokens: 136_000, maxStartTokens: 300_000 } }
const CLAIMED = `${FOLDER}/archive/${OLD}.claimed-bbbbbbbb.md`
/** A `Read` of these lines of the handoff that the session claimed. */
const paged = (startLine: number, numLines: number, file_path = CLAIMED) => ({
  tool_name: 'Read', tool_input: { file_path }, tool_response: { type: 'text', file: { filePath: file_path, content: '', startLine, numLines, totalLines: 900 } }
})

/**
 * The session `bbbbbbbb`: `respond` is a response over a context of `tokens` with its calls, which end at the same time, and
 * answers what the model is told; `end` is the end of the turn, and answers what the person is told.
 */
function startWorld (on: On, $: any) {
  const context: { tokens?: number } = {}
  const logs = world(on, context)
  const session_id = 'bbbbbbbb-0000'
  const respond = async (tokens: number, ...calls: object[]): Promise<string[]> => {
    context.tokens = tokens
    const results = await Promise.all((calls.length ? calls : [{}]).map(call => $.classic.PostToolUse({
      tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: '', tool_use_id: 't', session_id, ...call
    })))
    return results.flatMap(result => result.additionalContext ?? [])
  }
  const ask = async (tokens: number): Promise<string[]> => {
    context.tokens = tokens
    return (await $.classic.UserPromptSubmit({ prompt: 'go', session_id })).additionalContext ?? []
  }
  const end = async (tokens: number) => {
    context.tokens = tokens
    await $.classic.Stop({ stop_hook_active: false, session_id })
    return logs.splice(0)
  }
  const begin = (source: string) => $.classic.SessionStart({ source, session_id, cwd: '/work/app' })
  /** A fresh session that resumes a handoff and has `size` tokens once it read it, in one page. */
  const resumeAt = async (size: number) => [...await respond(30_000), ...await respond(31_000, paged(1, 900)), ...await respond(size + 1000)]
  return { respond, ask, end, begin, resumeAt }
}
/** What is kept of a session that started with 200k. */
const KEPT = { first: 30_000, added: 170_000, read: { [`${OLD}.claimed-bbbbbbbb.md`]: 900 } }

test('start: in a session that started at 200k, each notice comes 64k later, with those figures', STARTS, async ($, on) => {
  const w = startWorld(on, $)
  expect(await w.resumeAt(200_000)).toEqual([])
  expect([await w.respond(263_999), await w.end(263_999)]).toEqual([[], []])
  const moved = ' This session started at ~200k, so its limits are 64k higher.'
  const levels = [
    [264_000, '~264k tokens (warning at 264k). Go on', 'A small task should end before 314k; a large one can go on until 464k.', '(warning at 264k)'],
    [314_000, 'past the 314k limit of a small task', 'this session has until 464k, with a warning at 414k', '(limit of a small task: 314k)'],
    [414_000, 'past the 414k warning of a large task', 'The hard limit is 464k.', '(warning of a large task: 414k)'],
    [464_000, 'past the 464k hard limit', 'Do not start the next task.', '(hard limit 464k)']
  ] as const
  for (const [tokens, reached, ahead, toPerson] of levels) {
    expect(await w.respond(tokens - 1)).toEqual([])
    const notes = await w.respond(tokens)
    expect(notes.length).toBe(1)
    expect(notes[0]).toContain(reached)
    expect(notes[0]).toContain(ahead)
    const lines = await w.end(tokens)
    expect(lines.length).toBe(1)
    expect(lines[0]).toContain(toPerson)
    expect(lines[0]!.endsWith(moved)).toBe(true)
  }
})

test('start: the last page moves the limits before its size is judged', STARTS, async ($, on) => {
  const w = startWorld(on, $)
  await w.respond(30_000)
  await w.respond(31_000, paged(1, 450))
  expect(await w.respond(180_000, paged(451, 450))).toEqual([])
  expect(await w.respond(230_000)).toEqual([]) // it started at 229k
  expect(await w.respond(292_999)).toEqual([])
  expect((await w.respond(293_000))[0]).toContain('(warning at 293k)')
})

test('start: the end of a turn, or a prompt, closes a reading as a call does', STARTS, async ($, on) => {
  const w = startWorld(on, $)
  await w.respond(30_000)
  await w.respond(31_000, paged(1, 450))
  expect(await w.end(201_000)).toEqual([])
  await w.respond(202_000, paged(451, 450))
  expect(await w.ask(252_000)).toEqual([]) // it started at 250k
  expect(await w.respond(313_999)).toEqual([])
  expect((await w.respond(314_000))[0]).toContain('(warning at 314k)')
})

test('start: a session that worked before it resumed a handoff hears of its limits as one that did not', STARTS, async ($, on) => {
  const w = startWorld(on, $)
  await w.respond(30_000)
  await w.respond(180_000, paged(1, 900))
  expect((await w.respond(286_000))[0]).toContain('~286k tokens, past the 250k limit of a small task') // 136k of start
  // With 50k more of handoff, the limits do move, by that.
  await w.respond(290_000, paged(1, 200, CLAIMED.replace('aaaaaaaa', 'cccccccc')))
  expect(await w.respond(340_000)).toEqual([])
  expect((await w.respond(400_000))[0]).toContain('past the 400k warning of a large task')
})

for (const [what, call] of [
  ['an open handoff', paged(1, 900, `${FOLDER}/${OLD}.md`)],
  ['one that another session claimed', paged(1, 900, CLAIMED.replace('claimed-bbbbbbbb', 'claimed-dddddddd'))],
  ['one that a subagent reads', { ...paged(1, 900), agent_id: 'a1' }],
  ['one read with a command', { tool_input: { command: `cat ${CLAIMED}` } }]
] as const) {
  test(`start: ${what} is not start, and the one that the session claimed and reads is`, STARTS, async ($, on) => {
    const w = startWorld(on, $)
    await w.respond(30_000)
    await w.respond(31_000, call)
    await w.respond(36_000, paged(1, 900))
    expect(await w.respond(230_000)).toEqual([]) // it started at 224k: the first 5k are not in it
    expect(await w.respond(287_999)).toEqual([])
    expect((await w.respond(288_000))[0]).toContain('(warning at 288k)')
  })
}

test('start: two handoffs read at the same time both count, and neither does again', STARTS, async ($, on) => {
  const w = startWorld(on, $)
  const other = CLAIMED.replace('aaaaaaaa', 'cccccccc')
  await w.respond(30_000)
  await w.respond(31_000, paged(1, 900), paged(1, 900, other))
  expect(await w.respond(201_000, paged(1, 900), paged(1, 900, other))).toEqual([]) // it started at 200k
  expect((await w.respond(264_000))[0]).toContain('(warning at 264k)')
})

test('start: of two calls that read the state before either writes it, none undoes what the other kept', STARTS, async ($, on) => {
  const other = CLAIMED.replace('aaaaaaaa', 'cccccccc')
  let waiting = 0
  let free = () => {}
  const both = new Promise<void>(resolve => { free = resolve })
  let isHeld = false
  on('state.get', async (_, e, next) => {
    const read = await next(e)
    if (isHeld && ++waiting === 2) free()
    if (isHeld) await both
    return read
  })
  const w = startWorld(on, $)
  await w.respond(30_000)
  isHeld = true
  await w.respond(31_000, paged(1, 900), paged(1, 900, other))
  expect(waiting).toBe(3) // the one that came second read it again
  // Neither of them is news any more: 200k of start, and not the 50k after it.
  await w.respond(201_000, paged(1, 900), paged(1, 900, other))
  await w.respond(251_000)
  expect((await w.respond(264_000))[0]).toContain('(warning at 264k)')
})

test('start: what is kept goes with the conversation, and is written only when it changes', STARTS, async ($, on) => {
  const kept: unknown[] = []
  on('state.set', (_, e, next) => {
    kept.push([e.plugin, e.key, e.value, e.lasts])
    return next(e)
  })
  const w = startWorld(on, $)
  await w.resumeAt(200_000)
  const { first, read } = KEPT
  expect(kept).toEqual([{ first, added: 0, read: {} }, { first, added: 0, open: 31_000, read }, KEPT].map(value => ['handoff', 'start', value, 'transcript']))
  await w.respond(210_000, paged(1, 900), {})
  await w.ask(220_000)
  await w.end(230_000)
  await w.begin('resume')
  await $.classic.SessionStart({ source: 'compact', agent_id: 'a1', session_id: 'bbbbbbbb-0000', cwd: '/work/app' } as never)
  expect(kept.length).toBe(3)
  await w.begin('compact')
  await w.begin('compact')
  expect(kept.slice(3)).toEqual([['handoff', 'start', { added: 0, read: {} }, 'transcript']])
})

test('start: after a compaction the limits are those of the settings, until the handoff is read again', STARTS, async ($, on) => {
  const w = startWorld(on, $)
  await w.resumeAt(200_000)
  await w.begin('compact')
  // The figure may still be that of before, and then the limits of the settings hold for it too.
  expect((await w.ask(263_000))[0]).toContain('past the 250k limit of a small task')
  expect(await w.respond(40_000)).toEqual([])
  expect((await w.respond(200_000))[0]).toContain('(warning at 200k)')
  await w.begin('compact')
  await w.respond(40_000)
  await w.respond(41_000, paged(1, 900))
  expect(await w.respond(211_000)).toEqual([]) // it started at 210k
  expect(await w.respond(273_999)).toEqual([])
  expect((await w.respond(274_000))[0]).toContain('(warning at 274k)')
})

// The kit cannot reload the module, nor raise the `state.set` with which the engine brings back what was kept: checked live.
test('start: a fresh copy of the module goes on with what was kept, and one put back by a rewind counts from the next look', STARTS, async ($, on) => {
  let value: unknown = KEPT
  on('state.get', () => ({ value: { value, version: 1 } }))
  const w = startWorld(on, $)
  await w.begin('resume')
  expect(await w.ask(263_999)).toEqual([])
  expect((await w.respond(264_000))[0]).toContain('(warning at 264k)')
  value = { first: 30_000, added: 0, read: {} } // rewound to before the handoff was read
  expect((await w.respond(201_000))[0]).toBe(undefined) // the warning was already told
  expect((await w.end(201_000))[0]).toBe('Context ~201k tokens (warning at 200k). Plan a /handoff at the end of the current task.')
  expect((await w.respond(250_000))[0]).toContain('past the 250k limit of a small task')
})

test('start: past the largest one, the model and the person hear it once, when the last page is counted', STARTS, async ($, on) => {
  const w = startWorld(on, $)
  await w.respond(30_000)
  await w.respond(31_000, paged(1, 450))
  expect(await w.respond(331_000, paged(451, 450))).toEqual([]) // 330k already, and a page to come
  expect(await w.respond(351_000)).toEqual([expect.stringContaining('[context-guard] This session started at ~350k tokens with the handoff it resumed, past the 300k where') as never])
  expect(await w.end(352_000)).toEqual(['Context: this session started at ~350k tokens, past the 300k where its limits stop going up. Each session of this work now has less room; see maxStartTokens in /config.'])
  expect([await w.respond(363_999), await w.end(363_999)]).toEqual([[], []])
  // The limits stopped at 164k more.
  expect((await w.respond(364_000))[0]).toContain('(warning at 364k)')
  expect(await w.end(364_000)).toEqual(['Context ~364k tokens (warning at 364k). Plan a /handoff at the end of the current task. This session started at ~350k, so its limits are 164k higher.'])
  // Not even when it is read again after a compaction.
  await w.begin('compact')
  expect(await w.resumeAt(340_000)).toEqual([])
  expect(await w.end(341_000)).toEqual([])
})

test('start: the notice of the largest one waits for the end of the reading, also at the end of a turn, and comes after that of a level', STARTS, async ($, on) => {
  const w = startWorld(on, $)
  await w.respond(30_000)
  await w.respond(31_000, paged(1, 450))
  await w.respond(371_000, paged(451, 450)) // 370k, past the warning at 364k
  expect(await w.end(371_000)).toEqual(['Context ~371k tokens (warning at 364k). Plan a /handoff at the end of the current task. This session started at ~370k, so its limits are 164k higher.'])
  expect(await w.respond(415_000)).toEqual([expect.stringContaining('past the 414k limit of a small task') as never, expect.stringContaining('started at ~414k tokens') as never])
  const lines = await w.end(415_000)
  expect(lines.map(line => line.slice(0, 22))).toEqual(['Context ~415k tokens (', 'Context: this session '])
})

test('start: until it is above the largest one in thousands nothing is told, to the model or to the person', STARTS, async ($, on) => {
  const w = startWorld(on, $)
  expect(await w.resumeAt(300_000)).toEqual([])
  expect(await w.end(301_000)).toEqual([])
  let context = 302_000
  for (const [line, more] of [[901, 200], [902, 799]] as const) { // it started at 300,200, and then at 300,999
    await w.respond(context, paged(line, 1))
    context += more
    expect([await w.respond(context), await w.end(context)]).toEqual([[], []])
  }
  await w.respond(context, paged(903, 1))
  expect((await w.respond(context + 1))[0]).toContain('started at ~301k tokens with the handoff it resumed, past the 300k where')
  expect((await w.end(context + 1))[0]).toContain('started at ~301k tokens, past the 300k where')
})

test('start: without a largest one the limits go up as far as the start, and nothing is told of it', { options: { ...LARGE, startTokens: 136_000 } }, async ($, on) => {
  const w = startWorld(on, $)
  expect(await w.resumeAt(320_000)).toEqual([])
  expect([await w.respond(383_999), await w.end(383_999)]).toEqual([[], []])
  expect((await w.respond(384_000))[0]).toContain('(warning at 384k)')
})

for (const options of [LARGE, { ...LARGE, startTokens: 0, maxStartTokens: 300_000 }]) {
  test(`start: without a usual one nothing is read or written, and the limits are fixed${'startTokens' in options ? ', also with a largest one' : ''}`, { options }, async ($, on) => {
    let calls = 0
    on('state.get', (_, e, next) => { calls++; return next(e) })
    on('state.set', (_, e, next) => { calls++; return next(e) })
    const w = startWorld(on, $)
    expect((await w.resumeAt(320_000))[0]).toContain('~321k tokens, past the 250k limit of a small task')
    expect(await w.end(321_000)).toEqual(['Context ~321k tokens (limit of a small task: 250k). A small task ends here: run /handoff, then /clear and type: continue. A large one can go on until 400k.'])
    await w.ask(322_000)
    await w.begin('compact')
    expect(calls).toBe(0)
  })
}

for (const [what, broken] of [
  ['cannot be read', (on: On) => on('state.get', () => ({ deny: 'EIO' }) as never)],
  ['answers nothing', (on: On) => on('state.get', () => ({ value: undefined }) as never)],
  ['refuses what is written', (on: On) => on('state.set', () => ({ deny: 'full' }))],
  ['never takes a write', (on: On) => on('state.set', () => ({ value: { isSet: false, version: 0 } }))]
] as const) {
  test(`start: when the state ${what}, the limits are those of the settings, and no notice is lost`, STARTS, async ($, on) => {
    broken(on)
    const w = startWorld(on, $)
    expect((await w.resumeAt(200_000))[0]).toContain('(warning at 200k)')
    expect(await w.end(201_000)).toEqual(['Context ~201k tokens (warning at 200k). Plan a /handoff at the end of the current task.'])
    expect((await w.begin('compact')).additionalContext[0]).toContain('Handoff rule')
    expect((await w.respond(250_000))[0]).toContain('past the 250k limit of a small task')
  })
}

test('start: a state that is kept but cannot be brought up to date does not move the limits with the work', STARTS, async ($, on) => {
  on('state.get', () => ({ value: { value: { ...KEPT, added: 0, open: 31_000 }, version: 1 } }))
  on('state.set', () => ({ deny: 'full' }))
  const w = startWorld(on, $)
  expect((await w.respond(201_000))[0]).toContain('(warning at 200k)')
  expect((await w.respond(400_000))[0]).toContain('past the 400k hard limit')
})

for (const value of [null, 7, 'x', [], {}, { ...KEPT, first: 'x' }, { ...KEPT, read: 3 }, { ...KEPT, added: -5 }]) {
  test(`start: ${JSON.stringify(value)} in the state is as nothing, and the next look starts anew`, STARTS, async ($, on) => {
    let isOdd = true
    on('state.get', (_, e, next) => isOdd ? { value: { value, version: 0 } } as never : next(e))
    const w = startWorld(on, $)
    expect((await w.respond(201_000))[0]).toContain('(warning at 200k)')
    isOdd = false
    await w.respond(30_000)
    await w.respond(31_000, paged(1, 900))
    expect(await w.respond(201_000)).toEqual([])
    expect((await w.respond(264_000))[0]).toContain('(warning at 264k)')
  })
}
