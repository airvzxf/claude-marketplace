import type { On, SessionContextBreakdown, SessionCost, SessionRateLimit } from 'claude-code'
import { expect, mock, type MockClock, test } from 'claude-code/testing'
import { CHANGED_NOTE, FORCED_RULE } from './quota'
import { bind, bookText, gather } from './book'
import { register, report, resume } from './register'
import { lookNote } from './rotate'

const NOW = Date.parse('2026-12-05T12:00:00.000Z')
const FOLDER = '/state/claude-handoffs/-work-app'

/** What `session.usage` answers; `breakdown` is a getter in a world that counts how many times it is asked for. */
type Context = { tokens?: number; rateLimits?: SessionRateLimit[]; startedAt?: number; cost?: SessionCost; breakdown?: SessionContextBreakdown; debug?: string[]; broken?: string }

function world (
  on: On, context: Context, logs: string[] = [], root = '/work/app', files?: Record<string, string>, isFrozen = true,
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
  on('session.usage', (_, e) => {
    if (e.breakdown && context.broken === 'breakdown') return { deny: 'EIO' } as never
    const { rateLimits = [], startedAt = NOW, cost, tokens } = context
    const size = { ...tokens === undefined ? {} : { tokens }, ...e.breakdown ? { breakdown: context.breakdown } : {} }
    return { value: { startedAt, context: { window: 1_000_000, ...size }, rateLimits, ...cost ? { cost } : {} } }
  })
  on('ui.log', (_, e) => {
    if (context.broken === 'log') return { deny: 'EIO' } as never
    (e.to === 'debug' ? context.debug : logs)?.push(e.text)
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
  for (const event of ['PostToolUse', 'PostToolUseFailure', 'UserPromptSubmit', 'Stop', 'StopFailure', 'SessionStart'] as const) on(`classic.${event}`, () => ({}))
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
  const ages: Record<string, number> = {}
  const now = { draft: over.draft ?? '', session: 'aaaaaaaa-0000', drop: false, deny: false, reading: async () => {} }
  const clock = mock.clock(on, { now: NOW - 60_000 }) // the turn starts a minute before the handoff
  const files: Record<string, string> = { [PATH]: over.handoff ?? HANDOFF, ...over.files }
  const context = { rateLimits: over.rateLimits }
  const logs = world(on, context, [], '/work/app', files, false, {}, ages)
  on('session.id', () => ({ value: now.session }))
  on('prompt.read', async () => {
    await now.reading()
    return { value: { text: now.draft, cursor: 0 } }
  })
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
  on('prompt.submit', (_, e) => now.drop ? { drop: 'no' } : { text: e.text })
  on('tool.call', () => (now.deny ? { deny: 'no' } : { result: '', text: 'ran' }) as never)
  return { calls, logs, clock, files, context, ages, now }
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

/** The handoff with that `User looks first`, and the notes after a tool call of its session. */
const looking = (line: string, mode = 'yes') => HANDOFF.replace('- Continue alone: yes', `- User looks first: ${line}\n- Continue alone: ${mode}`)
const after = ($: any, tool_name: string, over = {}) => call($, 'aaaaaaaa-0000', { tool_name, ...over })

for (const tool of ['Write', 'Edit', 'Bash']) {
  test(`alone: a handoff left by ${tool} that goes on with nothing to look at has the model decide that line again, once for each file`, alone, async ($, on) => {
    const w = idleWorld(on, { handoff: looking('at nothing, 3 tasks left') })
    expect(await after($, tool)).toEqual([lookNote(PATH)])
    expect(await after($, tool)).toEqual([])
    w.files[PATH] = looking('at nothing, 2 tasks left')
    expect([...await after($, tool), ...await after($, 'Bash')]).toEqual([])
    // Another handoff of the session, with the first one in the archive.
    const next = PATH.replace('114800', '115900')
    w.files[PATH.replace(FOLDER, `${FOLDER}/archive`)] = w.files[PATH]!
    delete w.files[PATH]
    w.files[next] = looking('at nothing')
    expect(await after($, tool)).toEqual([lookNote(next)])
  })
}

test('alone: two calls that end at once bring that note once', alone, async ($, on) => {
  idleWorld(on, { handoff: looking('at nothing') })
  expect((await Promise.all([after($, 'Write'), after($, 'Bash')])).flat()).toEqual([lookNote(PATH)])
})

test('alone: that note comes also when the lasting facts cannot be completed', alone, async ($, on) => {
  idleWorld(on, { handoff: looking('at nothing'), files: { [`${FOLDER}/archive/20261204-120000-bbbbbbbb.claimed-aaaaaaaa.md`]: '# Go\n\n## Lasting facts\n- F1 [2026-12-04 bbbbbbbb] x\n' } })
  on('fs.write', () => ({ deny: 'EIO' }) as never)
  const [failed, ...rest] = await after($, 'Write')
  expect(failed).toContain('[handoff] The plugin could not complete "Lasting facts"')
  expect(rest).toEqual([lookNote(PATH)])
})

test('alone: a handoff that asks to look after that note stops, for the person to check in', alone, async ($, on) => {
  const w = idleWorld(on, { handoff: looking('at nothing') })
  await $.classic.SessionStart({ source: 'startup', session_id: 'aaaaaaaa-0000', cwd: '/work/app' } as never)
  expect(await after($, 'Write')).toEqual([lookNote(PATH)])
  w.files[PATH] = looking('at "the intro", ~/intro.mp4')
  expect(await after($, 'Edit')).toEqual([])
  await turn($)
  await w.clock.advance(20_000)
  expect(w.calls).toEqual([])
  expect(w.logs).toEqual([`Handoff ready, waiting for you: you look first at what was finished: "the intro", ~/intro.mp4. ${PATH}`])
  expect(await comesBack($, 'bbbbbbbb-0000')).toBe('first')
})

for (const [what, handoff] of [
  ['without that line', HANDOFF], ['that does not go on alone', looking('at nothing', 'no (Q1)')], ['that waits for the plan', looking('at nothing, plan first')],
  ['that asks to look', looking('at "the intro", ~/intro.mp4')]
] as const) {
  test(`alone: a handoff ${what} brings no such note`, alone, async ($, on) => {
    idleWorld(on, { handoff })
    expect([...await after($, 'Write'), ...await after($, 'Bash')]).toEqual([])
  })
}

for (const [what, name, line, isTold] of [
  ['when the handoff it claimed waited for it too', '20261204-120000-bbbbbbbb.claimed-aaaaaaaa.md', 'at nothing, plan first', true],
  ['when the one before of its session waited for it too', '20261205-110000-aaaaaaaa.md', 'at nothing, plan first', true],
  ['but not when the one it claimed did not wait for it', '20261204-120000-bbbbbbbb.claimed-aaaaaaaa.md', 'at nothing, 2 tasks left', false],
  ['but not when it was one that it does not go on from', '20261204-120000-bbbbbbbb.claimed-cccccccc.md', 'at nothing, plan first', false]
] as const) {
  test(`alone: a handoff that waits for the plan brings that note ${what}`, alone, async ($, on) => {
    idleWorld(on, { handoff: looking('at nothing, plan first'), files: { [`${FOLDER}/archive/${name}`]: looking(line) } })
    expect([...await after($, 'Write'), ...await after($, 'Bash')]).toEqual(isTold ? [lookNote(PATH)] : [])
  })
}

test('alone: nor does a claimed handoff, one of another session, a call of a subagent, or one that only reads', alone, async ($, on) => {
  const w = idleWorld(on, { handoff: looking('at nothing') })
  expect([...await after($, 'Write', { agent_id: 'a1' }), ...await after($, 'Read'), ...await call($, 'cccccccc-0000', { tool_name: 'Bash' })]).toEqual([])
  w.files[`${FOLDER}/archive/20261205-114800-aaaaaaaa.claimed-bbbbbbbb.md`] = w.files[PATH]!
  delete w.files[PATH]
  expect(await call($, 'bbbbbbbb-0000', { tool_name: 'Bash' })).toEqual([])
})

test('off by default: a handoff with nothing to look at brings no such note', async ($, on) => {
  idleWorld(on, { handoff: looking('at nothing') })
  expect([...await after($, 'Write'), ...await after($, 'Bash')]).toEqual([])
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
const state = () => ({ enabled: true, max: 10, delayMs: 0, moves: 0, background: 0, areBoxes: true, boxes: new Set<string>(), rotations: 1 })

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

/**
 * The person comes back after a /clear, or a restart, and types "continue" in the session `id`: whether the notice and the text of the
 * skill, which say the same, put the open questions of the handoff first or leave them for later. The plugin still goes on alone or not.
 */
async function comesBack ($: any, id: string, { source = 'clear', mode = 'on' } = {}): Promise<'first' | 'later'> {
  const [notice] = (await $.classic.SessionStart({ source, session_id: id, cwd: '/work/app' })).additionalContext
  await $.prompt.submit({ text: 'continue', wait: false, origin: { kind: 'composer' } })
  const text = "d='@HANDOFF_FOLDER@'\nArguments: `resume`\n   @HANDOFF_QUESTIONS@ open questions come before any work. Alone: @HANDOFF_ALONE@."
  const skill = (await $.skill.prompt({ skill: 'handoff', text, pluginName: 'handoff' })).text
  expect(skill).toContain(`open questions come before any work. Alone: ${mode}.`)
  const areFirst = [notice.includes('ask its open questions before doing any work, and talk to the user in'), skill.includes('\n   Without it, open questions come')]
  const areLater = [
    notice.includes('ask its open questions before doing any work, unless its header says `Continue alone: yes`: then, only those that'),
    skill.includes('\n   Without it, look at `Continue alone` in the header of the handoff. A `yes`\n')
  ]
  expect([areFirst, areLater]).toContainEqual([true, true])
  expect([areFirst, areLater]).toContainEqual([false, false])
  return areLater[0] ? 'later' : 'first'
}

test('alone: a person who comes back to a handoff after a restart does not get its questions first', alone, async ($, on) => {
  idleWorld(on)
  expect(await comesBack($, 'cccccccc-0000', { source: 'startup' })).toBe('later')
})

test('off by default: a resumed handoff starts with its questions', async ($, on) => {
  idleWorld(on)
  expect(await comesBack($, 'cccccccc-0000', { source: 'startup', mode: 'off' })).toBe('first')
})

test('alone: after a stop for too many sessions, a /clear and a typed "continue", the questions come first', { options: { ...alone.options, maxAutoSessions: 0 } }, async ($, on) => {
  const w = idleWorld(on)
  await turn($)
  expect(w.logs[0]).toContain('0 session(s) in a row without you')
  expect(await comesBack($, 'bbbbbbbb-0000')).toBe('first')
  await turn($, 'aborted') // nothing is decided
  expect(await comesBack($, 'cccccccc-0000')).toBe('first')
})

test('alone: at the limit of sessions the questions come first also when the last one ended with an error', { options: { ...alone.options, maxAutoSessions: 0 } }, async ($, on) => {
  const w = idleWorld(on)
  await turn($, 'error')
  expect(w.logs[0]).toContain('waiting for you: the turn ended with: error.')
  expect(await comesBack($, 'bbbbbbbb-0000')).toBe('first')
})

test('alone: after a wait for the usage the questions are left for later', alone, async ($, on) => {
  const w = idleWorld(on, { files: { [LOGIN]: login('a-1'), '/proc/self': '' }, rateLimits: used(96) })
  await turn($)
  expect(w.logs[0]).toContain('Handoff ready. The 5-hour limit is 96% used')
  expect(await comesBack($, 'bbbbbbbb-0000')).toBe('later')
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
function byHand (options: Record<string, unknown>, clock?: MockClock) {
  const timers = new Set<object>()
  type Hook = (...args: unknown[]) => Promise<any>
  const hooks: Record<string, Hook[]> = {} // a call of a tool is not for here: its hooks are for some tools each
  register(((event: string, ...rest: unknown[]) => { (hooks[event] ??= []).push(rest.at(-1) as Hook) }) as never, options as never)
  const files: Record<string, string> = { [LOGIN]: login('a-1'), [PATH]: HANDOFF }
  const env: Record<string, string> = { HOME: '/home/me', XDG_STATE_HOME: '/state' }
  const world = { id: 'aaaaaaaa-0000', rateLimits: used(50) as SessionRateLimit[], pause: () => {}, loading: async () => {}, reading: async () => {} }
  const [runs, logs, toasts]: [string[], string[], string[]] = [[], [], []]
  /** When each file was last written, and the answers of the next runs of a command that fail. */
  const [times, refusals]: [Record<string, number>, Error[]] = [{}, []]
  let answer = (_: string) => {}
  const opened = new Promise<string>(resolve => { answer = resolve })
  const $ = {
    clock: clock ? timersOf(clock, timers) : { now: async () => NOW, after: (_: number, run: () => void) => { world.pause = run }, every: () => ({ cancel: () => {} }) },
    command: {
      run: async ({ args }: { args: string }) => {
        const refusal = refusals.shift()
        if (refusal) throw refusal
        runs.push(args)
        answer(args)
      }
    },
    env: { get: async (name: string) => env[name] },
    fs: {
      exists: async () => false,
      list: async (folder: string) => Object.keys(files).filter(path => path.startsWith(`${folder}/`))
        .map(path => ({ name: path.slice(folder.length + 1), kind: 'file', mtimeMs: times[path] ?? NOW })),
      read: async (path: string) => files[path],
      stat: async (path: string) => ({ mtimeMs: times[path] ?? NOW })
    },
    prompt: {
      read: async () => {
        await world.reading()
        return { text: '' }
      },
      fill: async () => ({ isFilled: true })
    },
    session: {
      id: async () => world.id,
      load: async () => {
        await world.loading()
        return { id: world.id = clock ? `bbbbbbb${runs.length}-0000` : 'bbbbbbbb-0000' }
      },
      root: async () => '/work/app',
      usage: async () => ({ context: {}, rateLimits: world.rateLimits })
    },
    ui: {
      log: async (text: string, { to }: { to?: string } = {}) => {
        if (to !== 'debug') logs.push(text)
        answer(text)
      },
      notify: async () => {},
      toast: (text: string) => { toasts.push(text) }
    }
  }
  const fire = (event: string, e: object = {}, below: object = {}): Promise<any> =>
    hooks[event]!.reduceRight<() => Promise<unknown>>((next, hook) => () => hook($, e, next), async () => below)()
  /** The notes at a prompt that enters the session, written by the person or by the plugin. */
  const enter = async (kind: string): Promise<string[]> => {
    await fire('prompt.submit', { origin: { kind } })
    return (await fire('classic.UserPromptSubmit', { prompt: 'go', session_id: world.id })).additionalContext ?? []
  }
  return { world, files, opened, fire, enter, runs, logs, toasts, times, refusals, timers }
}
/** The timers of the engine, on the clock of a test; `alive` has those that did not end. */
function timersOf (clock: MockClock, alive = new Set<object>()) {
  const timer = (ms: number, run: () => void, isOnce: boolean) => {
    const one = { cancel: () => { alive.delete(one) } }
    alive.add(one)
    void (async () => {
      while (alive.has(one)) {
        await clock.sleep(ms)
        if (!alive.has(one)) return
        if (isOnce) alive.delete(one)
        run()
      }
    })()
    return one
  }
  return {
    now: async () => clock.now(),
    sleep: (ms: number) => clock.sleep(ms),
    after: (ms: number, run: () => void) => timer(ms, run, true),
    every: (ms: number, run: () => void) => timer(ms, run, false)
  }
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

test('alone: a rotation, a wait for the usage, or a stop below the limit of sessions takes back that the last stop was for the person to check in', async () => {
  const { world, files, fire } = byHand({ ...alone.options, maxAutoSessions: 2, showReport: false })
  const $ = {
    classic: { SessionStart: (e: object) => fire('classic.SessionStart', e) },
    prompt: { submit: (e: object) => fire('prompt.submit', e) },
    skill: { prompt: (e: { text: string }) => fire('skill.prompt', e, { text: e.text }) }
  }
  /** The session `id` ends a turn that wrote its handoff, and the pause passes: whether another session was opened. */
  const ends = async (id: string, step: string, reason = 'answer') => {
    world.id = id
    files[`${FOLDER}/20261205-120000-${id.slice(0, 8)}.md`] = HANDOFF.replace('Task 2.', step)
    await fire('turn.start')
    await fire('session.measure', { changed: ['rateLimits'] })
    await fire('turn.complete', { reason })
    world.pause = () => {}
    await fire('session.state', { status: 'idle' })
    world.pause()
    for (let i = 0; i < 100 && world.id === id; i++) await Promise.resolve()
    return world.id !== id
  }
  expect(await ends('aaaaaaaa-0000', 'Task 2.')).toBe(true)
  expect(await comesBack($, 'bbbbbbbb-0000')).toBe('later')

  // The same step again.
  expect(await ends('bbbbbbb1-0000', 'Task 3.')).toBe(true)
  expect(await ends('bbbbbbb2-0000', 'Task 3.')).toBe(false)
  expect(await comesBack($, 'cccccccc-0000')).toBe('first')
  expect(await ends('cccccccc-0000', 'Task 4.')).toBe(true)
  expect(await comesBack($, 'dddddddd-0000')).toBe('later')

  // The same step again, and then an error.
  expect([await ends('ddddddda-0000', 'Task 4.'), await ends('dddddddb-0000', 'Task 4.')]).toEqual([true, false])
  expect(await comesBack($, 'dddddddc-0000')).toBe('first')
  expect(await ends('dddddddc-0000', 'Task 4.', 'error')).toBe(false)
  expect(await comesBack($, 'dddddddd-0000')).toBe('later')

  // Too many sessions, and then no usage left.
  expect([await ends('ddddddd1-0000', 'Task 5.'), await ends('ddddddd2-0000', 'Task 6.'), await ends('ddddddd3-0000', 'Task 7.')]).toEqual([true, true, false])
  // What the person types counts the sessions anew, and could go on now, but that handoff was already told.
  await $.prompt.submit({ origin: { kind: 'composer' } })
  await fire('session.state', { status: 'idle' })
  expect(await comesBack($, 'eeeeeeee-0000')).toBe('first')
  world.rateLimits = used(96)
  expect(await ends('eeeeeeee-0000', 'Task 8.')).toBe(false)
  expect(await comesBack($, 'ffffffff-0000')).toBe('later')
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

type Idle = ReturnType<typeof idleWorld>
const ID = 'aaaaaaaa-0000'
/** What the plugin says of the handoff; the lines of the usage guard are not of these tests. */
const said = (w: Idle) => w.logs.filter(line => line.startsWith('Handoff ready'))
const waitsForYou = (why: string, path = PATH) => `Handoff ready, waiting for you: ${why}. ${path}`
const DONE_AFTER = waitsForYou('work was done after the handoff was written')
/** The last response used that much of the 5-hour limit, which resets that many minutes later. */
const spend = (w: Idle, percent: number, minutes = 125) => { w.context.rateLimits = used(percent, new Date(w.clock.now() + minutes * MIN).toISOString()) }
/** The session writes its handoff now, in that file. */
function write (w: Idle, path = PATH, text = HANDOFF) {
  w.files[path] = text
  w.ages[path.slice(FOLDER.length + 1)] = NOW - w.clock.now()
}
/** A turn ends, with that much background work alive; after an answer alone do the Stop hooks run, and after an API `error` those of a failure. */
async function endTurn ($: any, { turnId = 't1', reason = 'answer', error = '', background = 0, isIdle = true } = {}) {
  await arrive($)
  if (reason === 'answer') await $.classic.Stop({ stop_hook_active: false, session_id: ID, background_tasks: Array(background).fill({}) })
  if (error) await $.classic.StopFailure({ error, session_id: ID })
  await $.turn.complete({ turnId, answer: 'done', durationMs: 1, isAborted: reason === 'aborted', reason })
  if (isIdle) await $.session.state({ status: 'idle' })
}
/** A turn of a minute that the person opened, and that wrote the handoff a second before its end. */
async function works ($: any, w: Idle, end: Parameters<typeof endTurn>[1] & { text?: string } = {}) {
  await $.prompt.submit(message('composer'))
  await $.session.state({ status: 'busy' })
  await $.turn.start({ text: 'go', turnId: 't1' })
  await w.clock.advance(MIN)
  write(w, PATH, end.text)
  await w.clock.advance(1000)
  await endTurn($, end)
}
/** A prompt as the engine tells of it: an idle notice of another session, unless another `kind` is given. */
const message = (kind = 'unclassified', isMeta = false, turnId?: string, text = 'x') =>
  ({ text, wait: false, origin: { kind }, ...isMeta ? { isMeta } : {}, ...turnId ? { turnId } : {} }) as never
type Notice = Parameters<typeof endTurn>[1] & { prompt?: object; ms?: number; during?: () => unknown }
/** The whole turn that an automatic message opens, in the order of the engine; `during` it, the session does something. */
async function notice ($: any, w: Idle, { prompt = message('unclassified', true), ms = 500, during, ...end }: Notice = {}) {
  await $.session.state({ status: 'busy' })
  await $.prompt.submit(prompt)
  await $.turn.start({ text: 'x', turnId: 'n1' })
  await w.clock.advance(ms)
  await during?.()
  await endTurn($, { turnId: 'n1', ...end })
}
/** A tool call, of the main loop or of a subagent. */
async function act ($: any, tool: string, agentId?: string) {
  await $.tool.call({ tool, ...tool === 'Bash' ? { command: 'ls' } : { file_path: '/work/app/a.py' }, ...agentId ? { agentId } : {} })
  await after($, tool, { tool_input: { file_path: '/work/app/a.py' }, ...agentId ? { agent_id: agentId } : {} })
}

/** The four times at which a prompt can come: in the pause before going on or in a wait for usage, alone or with its turn. */
const MOMENTS = [[50, false], [50, true], [96, false], [96, true]] as const

for (const [kind, isMeta] of [['task-notification', false], ['peer', false], ['peer-send-message', false], ['unclassified', true]] as const) {
  test(`notice: one of kind ${kind} stops neither the pause nor a wait for usage`, alone, async ($, on) => {
    const w = idleWorld(on)
    for (const [percent, hasTurn] of MOMENTS) {
      const at = `${percent}% ${hasTurn ? 'with its turn' : 'alone'}`
      w.calls.length = 0
      spend(w, percent)
      const reset = w.clock.now() + 125 * MIN
      await works($, w)
      await w.clock.advance(1000)
      if (hasTurn) await notice($, w, { prompt: message(kind, isMeta) })
      else await $.prompt.submit(message(kind, isMeta))
      // It goes on a pause after the turn, or a minute after the reset and a pause.
      if (percent === 50) await w.clock.advance(hasTurn ? 2900 : 1900)
      else await w.clock.set(reset + MIN)
      expect([at, ...w.calls]).toEqual([at])
      await w.clock.advance(percent === 50 ? 200 : MIN + 3100)
      expect([at, ...w.calls]).toEqual([at, 'load'])
      await w.clock.advance(20 * MIN)
      expect([at, ...w.calls]).toEqual([at, 'load'])
    }
  })
}

for (const kind of ['composer', 'bridge', 'channel', 'sdk', 'plugin', 'scheduled-trigger', 'auto-continuation', 'coordinator', 'slack-ping', 'projects-relay', 'unclassified', 'none']) {
  const but = { unclassified: ' without `isMeta`', 'auto-continuation': ' that is not of a usage limit' }[kind] ?? ''
  test(`notice: ${kind === 'none' ? 'a turn without a prompt' : `a prompt of kind ${kind}${but}`} is no notice, and stops both`, alone, async ($, on) => {
    const w = idleWorld(on)
    for (const [percent, hasTurn] of MOMENTS) {
      if (kind === 'none' && !hasTurn) continue
      spend(w, percent)
      await works($, w)
      await w.clock.advance(1000)
      if (kind !== 'none') await $.prompt.submit(message(kind))
      if (hasTurn) {
        await $.session.state({ status: 'busy' })
        await $.turn.start({ text: 'x', turnId: 'n1' })
        await endTurn($, { turnId: 'n1' })
      }
      await w.clock.advance(200 * MIN)
      expect([percent, hasTurn, ...w.calls]).toEqual([percent, hasTurn])
      // Nor does a notice that comes later bring it back.
      await notice($, w)
      await w.clock.advance(200 * MIN)
      expect([percent, hasTurn, ...w.calls]).toEqual([percent, hasTurn])
    }
  })
}

test('notice: right after the turn that wrote the handoff, before anything was decided, it leaves it as it was', alone, async ($, on) => {
  const w = idleWorld(on)
  await works($, w, { isIdle: false })
  await w.clock.advance(62)
  await notice($, w)
  await w.clock.advance(3100)
  expect(w.calls).toEqual(['load'])
  // The session had gone idle, and the decision was on its way.
  await works($, w, { isIdle: false })
  const deciding = $.session.state({ status: 'idle' })
  await notice($, w, { ms: 5000 })
  await deciding
  await w.clock.advance(2900)
  expect(w.calls).toEqual(['load'])
  await w.clock.advance(20_000)
  expect(w.calls).toEqual(['load', 'load'])
})

test('notice: several in a row leave it as it was too', alone, async ($, on) => {
  const w = idleWorld(on)
  await works($, w)
  await notice($, w)
  await w.clock.advance(2000)
  await notice($, w, { isIdle: false })
  await notice($, w, { isIdle: false })
  await notice($, w)
  await w.clock.advance(2900)
  expect(w.calls).toEqual([])
  await w.clock.advance(20_000)
  expect(w.calls).toEqual(['load'])
})

test('notice: the session is not cleared while its turn runs, or is about to, also when the pause or the wait ends then', alone, async ($, on) => {
  const w = idleWorld(on)
  for (const [percent, ms] of [[50, 10_000], [96, 130 * MIN]] as const) {
    w.calls.length = 0
    // The pause ends in the turn.
    spend(w, percent)
    await works($, w)
    await notice($, w, { ms, during: () => expect([percent, ...w.calls]).toEqual([percent]) })
    await w.clock.advance(2900)
    expect([percent, ...w.calls]).toEqual([percent])
    await w.clock.advance(200)
    expect([percent, ...w.calls]).toEqual([percent, 'load'])
    // It ends before the turn starts, and even before its prompt.
    spend(w, percent)
    await works($, w)
    await $.session.state({ status: 'busy' })
    await w.clock.advance(ms)
    await $.prompt.submit(message('peer'))
    await w.clock.advance(ms)
    await $.turn.start({ text: 'x', turnId: 'n1' })
    await endTurn($, { turnId: 'n1' })
    expect([percent, ...w.calls]).toEqual([percent, 'load'])
    await w.clock.advance(20 * MIN)
    expect([percent, ...w.calls]).toEqual([percent, 'load', 'load'])
  }
})

test('notice: a session that is busy, or waits on its person, and has no turn goes on once it is idle again', alone, async ($, on) => {
  const w = idleWorld(on)
  for (const status of ['busy', 'waiting'] as const) {
    w.calls.length = 0
    await works($, w)
    await $.session.state({ status })
    await w.clock.advance(20_000)
    expect([status, ...w.calls]).toEqual([status])
    await $.session.state({ status: 'idle' })
    await w.clock.advance(2900)
    expect([status, ...w.calls]).toEqual([status])
    await w.clock.advance(20_000)
    expect([status, ...w.calls]).toEqual([status, 'load'])
  }
  // A wait says nothing again, as nobody wrote below its line.
  spend(w, 96)
  w.logs.length = 0
  await works($, w)
  await $.session.state({ status: 'busy' })
  await $.session.state({ status: 'idle' })
  await w.clock.advance(5 * MIN)
  expect(said(w).length).toBe(1)
})

test('notice: what came while the handoff was being decided on is seen, and the same state told twice starts no second pause', alone, async ($, on) => {
  const w = idleWorld(on)
  const busy = async () => {
    w.now.reading = async () => {}
    await $.session.state({ status: 'busy' })
  }
  // At the end of the turn, and at that of the pause.
  w.now.reading = busy
  await works($, w)
  await w.clock.advance(20_000)
  expect(w.calls).toEqual([])
  await $.session.state({ status: 'idle' })
  w.now.reading = busy
  await w.clock.advance(20_000)
  expect(w.calls).toEqual([])
  await $.session.state({ status: 'idle' })
  await w.clock.advance(2000)
  await $.session.state({ status: 'idle' })
  await w.clock.advance(1100)
  expect(w.calls).toEqual(['load'])
  await w.clock.advance(20_000)
  expect(w.calls).toEqual(['load'])
  // Nothing is said in the turn either.
  spend(w, 96)
  w.logs.length = 0
  w.now.reading = busy
  await works($, w)
  expect(said(w)).toEqual([])
  await $.session.state({ status: 'idle' })
  expect(said(w).length).toBe(1)
})

test('notice: a turn whose `busy` was not told is seen by its start', alone, async ($, on) => {
  const w = idleWorld(on)
  await works($, w)
  await $.prompt.submit(message('peer'))
  await $.turn.start({ text: 'x', turnId: 'n1' })
  await w.clock.advance(10_000)
  expect(w.calls).toEqual([])
  await endTurn($, { turnId: 'n1' })
  await w.clock.advance(2900)
  expect(w.calls).toEqual([])
  await w.clock.advance(20_000)
  expect(w.calls).toEqual(['load'])
})

test('notice: a turn that began while the session was being cleared, which the engine then refuses, stops nothing; any other refusal does', async (_, on) => {
  for (const hasTurn of [true, false]) {
    const w = chain(on)
    await w.reach(50)
    w.world.loading = async () => {
      w.world.loading = async () => {}
      if (hasTurn) {
        await w.fire('prompt.submit', message('peer'))
        await w.fire('turn.start', { turnId: 'n' })
      }
      throw new Error('a turn or a dialog')
    }
    await w.ends('Task 2.')
    await w.clock.advance(20_000)
    expect([hasTurn, w.runs.length, ...w.logs]).toEqual([hasTurn, 0, ...hasTurn ? [] : [expect.stringContaining('waiting for you: Error: a turn or a dialog')]])
    await w.fire('turn.complete', { reason: 'answer' })
    await w.fire('session.state', { status: 'idle' })
    await w.clock.advance(20_000)
    expect([hasTurn, w.runs.length, w.logs.length]).toEqual([hasTurn, hasTurn ? 1 : 0, hasTurn ? 0 : 1])
  }
})

test('notice: a session has one timer at most, in the pause and in the wait', async (_, on) => {
  const w = chain(on)
  await w.reach(50)
  await w.ends('Task 2.')
  await w.fire('session.state', { status: 'idle' })
  expect(w.timers.size).toBe(1)
  await w.notice()
  await w.notice()
  expect(w.timers.size).toBe(1)
  await w.reach(96)
  await w.clock.advance(5000)
  expect([w.runs.length, w.logs.length, w.timers.size]).toEqual([0, 1, 1])
  await w.notice()
  await w.notice()
  expect([w.runs.length, w.logs.length, w.timers.size]).toEqual([0, 3, 1])
  await w.clock.advance(130 * MIN)
  expect([w.runs.length, w.logs.length, w.timers.size]).toEqual([1, 3, 0])
})

test('notice: the 12 hours of a wait count from its last line, which says them', alone, async ($, on) => {
  const w = idleWorld(on, { files: signedIn, rateLimits: weekly(99) })
  await works($, w)
  await w.clock.advance(6 * 60 * MIN)
  await notice($, w)
  await w.clock.advance(12 * 60 * MIN - MIN)
  expect(said(w)).toEqual(Array(2).fill(expect.stringContaining('only if you change account in the next 12 h')))
  await w.clock.advance(2 * MIN)
  expect(said(w).slice(2)).toEqual([waitsForYou('it waited 12 h for the usage limit')])
})

test('notice: a wait that a person ended is not given up later, in the middle of their work', alone, async ($, on) => {
  const w = idleWorld(on, { files: signedIn, rateLimits: weekly(99) })
  await works($, w)
  await w.clock.advance(11 * 60 * MIN)
  await $.prompt.submit(message('composer'))
  await $.turn.start({ text: 'go', turnId: 't2' })
  await w.clock.advance(2 * 60 * MIN)
  await endTurn($, { turnId: 't2' })
  expect(said(w)).toEqual([expect.stringContaining('only if you change account in the next 12 h')])
})

test('notice: after its turn a wait for usage says its line again, with one look a minute, and names the handoff there is', alone, async ($, on) => {
  let looks = 0
  on('clock.every', { ms: MIN }, (_, e, next) => {
    looks++
    return next(e)
  })
  const w = idleWorld(on, { files: signedIn, rateLimits: used(96) })
  const line = (left: string, path = PATH) => HELD.replace('2 h 6 min', left).replace(PATH, path)
  await works($, w)
  await $.session.state({ status: 'idle' })
  expect(said(w)).toEqual([line('2 h 5 min')])
  await w.clock.set(NOW + 65 * MIN)
  await notice($, w)
  await $.session.state({ status: 'idle' })
  expect(said(w)).toEqual([line('2 h 5 min'), line('1 h 0 min')])
  await notice($, w, { prompt: message('peer'), reason: 'error' })
  const next = PATH.replace('114800', '130500')
  await notice($, w, { during: () => {
    delete w.files[PATH]
    write(w, next)
  } })
  expect(said(w).slice(2)).toEqual([line('1 h 0 min'), line('1 h 0 min', next)])
  looks = 0
  await w.clock.advance(20 * MIN)
  expect(looks).toBe(20)
  expect(said(w).length).toBe(4)
  await w.clock.set(NOW + 127 * MIN)
  expect(w.calls).toEqual(['load'])
})

test('notice: it does not bring back a handoff that the person was told about, or that an interrupted turn left; one written again counts', alone, async ($, on) => {
  const w = idleWorld(on)
  const again = { during: () => write(w) }
  for (const stops of ['a text in the box', 'an interruption']) {
    w.calls.length = 0
    w.now.draft = stops === 'an interruption' ? '' : 'wait'
    await works($, w, stops === 'an interruption' ? { reason: 'aborted' } : {})
    w.now.draft = ''
    await notice($, w)
    await notice($, w)
    await w.clock.advance(20_000)
    expect([stops, ...w.calls]).toEqual([stops])
    await notice($, w, again)
    await w.clock.advance(20_000)
    expect([stops, ...w.calls]).toEqual([stops, 'load'])
  }
  expect(said(w)).toEqual([waitsForYou('there is text in the prompt box'), waitsForYou('a dialog is open'), waitsForYou('a dialog is open')])
})

for (const [what, tool, agentId] of [
  ['Bash', 'Bash', undefined], ['SendMessage', 'SendMessage', undefined], ['Edit', 'Edit', undefined], ['Bash of a subagent', 'Bash', 'a1'], ['a call that was refused', 'Bash', undefined]
] as const) {
  test(`notice: a turn of one that did something after the handoff stops the work, and says so: ${what}`, alone, async ($, on) => {
    const w = idleWorld(on)
    w.now.deny = what.includes('refused')
    for (const percent of [50, 96]) {
      w.logs.length = 0
      spend(w, percent)
      await works($, w)
      await notice($, w, { during: () => act($, tool, agentId), isIdle: percent === 96 })
      if (percent === 50) await notice($, w) // another that does nothing, before anything was decided
      await w.clock.advance(200 * MIN)
      expect([percent, ...w.calls]).toEqual([percent])
      expect(said(w).slice(percent === 50 ? 0 : 1)).toEqual([DONE_AFTER])
    }
  })
}

test('notice: a turn of one that only read does not stop the work, and the turn of a person is looked at as ever', alone, async ($, on) => {
  const w = idleWorld(on)
  await works($, w)
  await notice($, w, { during: async () => {
    for (const tool of ['Read', 'Grep', 'Glob', 'ToolSearch', 'ListAgents']) await act($, tool)
    await act($, 'Read', 'a1')
  } })
  await w.clock.advance(20_000)
  expect(w.calls).toEqual(['load'])
  // A command after the handoff, such as its check, in the turn that wrote it.
  await works($, w, { isIdle: false })
  await act($, 'Bash')
  await $.session.state({ status: 'idle' })
  await notice($, w)
  await w.clock.advance(20_000)
  expect(w.calls).toEqual(['load', 'load'])
})

test('notice: with the handoff written again in its turn, the rules are those of any turn', alone, async ($, on) => {
  const w = idleWorld(on)
  const again = async (tool: string) => {
    await act($, 'Bash')
    write(w)
    await w.clock.advance(1000)
    await act($, tool)
  }
  await works($, w)
  await notice($, w, { during: () => again('Bash') })
  await w.clock.advance(1000)
  await notice($, w)
  await w.clock.advance(20_000)
  expect(w.calls).toEqual(['load'])

  await works($, w)
  await notice($, w, { during: () => again('Bash') })
  await notice($, w, { during: () => act($, 'Bash') })
  await works($, w)
  await notice($, w, { during: () => again('Edit') })
  await w.clock.advance(20_000)
  expect(w.calls).toEqual(['load'])
  expect(said(w).slice(1)).toEqual([DONE_AFTER, waitsForYou('files changed after the handoff was written')])
})

test('notice: a person stops the work before, during and after its turn', alone, async ($, on) => {
  const w = idleWorld(on)
  const person = (turnId?: string) => $.prompt.submit(message('composer', false, turnId))
  for (const percent of [50, 96]) {
    for (const [when, run] of [
      ['before', async () => { await person(); await notice($, w) }],
      ['during', () => notice($, w, { during: () => person('n1') })],
      ['during, with the handoff written again before', () => notice($, w, { during: async () => { write(w); await w.clock.advance(1000); await person('n1') } })],
      ['during, and then another notice', async () => { await notice($, w, { during: () => person('n1') }); await notice($, w) }],
      ['after', async () => { await notice($, w); await person() }],
      ['with Esc', () => notice($, w, { reason: 'aborted' })],
      ['with Esc, and then another notice', async () => { await notice($, w, { reason: 'aborted', isIdle: false }); await notice($, w) }]
    ] as const) {
      spend(w, percent)
      await works($, w)
      await run()
      await w.clock.advance(200 * MIN)
      expect([percent, when, ...w.calls]).toEqual([percent, when])
    }
  }
  expect(said(w).filter(line => line.includes('waiting for you'))).toEqual([])
  // What the session writes for that person counts.
  spend(w, 50)
  await works($, w)
  await notice($, w, { during: async () => { await person('n1'); await w.clock.advance(1000); write(w) } })
  await w.clock.advance(20_000)
  expect(w.calls).toEqual(['load'])
})

test('notice: what a person writes in the middle of any other turn changes nothing, as ever', alone, async ($, on) => {
  const w = idleWorld(on)
  await works($, w, { isIdle: false })
  await $.prompt.submit(message('composer', false, 't1'))
  await endTurn($)
  await notice($, w)
  await w.clock.advance(20_000)
  expect(w.calls).toEqual(['load'])
})

for (const reason of ['error', 'refusal']) {
  test(`notice: a turn of one that ended with ${reason} is as if it had not come, unless it did something`, alone, async ($, on) => {
    const w = idleWorld(on)
    await works($, w)
    await notice($, w, { reason })
    await w.clock.advance(20_000)
    expect(w.calls).toEqual(['load'])
    spend(w, 96)
    w.logs.length = 0
    await works($, w)
    await notice($, w, { reason })
    expect(said(w).map(line => line.slice(0, 43))).toEqual(Array(2).fill('Handoff ready. The 5-hour limit is 96% used'))
    await w.clock.advance(130 * MIN)
    expect(w.calls).toEqual(['load', 'load'])

    spend(w, 50)
    w.logs.length = 0
    await works($, w)
    await notice($, w, { reason, during: () => act($, 'Bash') })
    await works($, w)
    await notice($, w, { reason, during: () => write(w) })
    // The turn that wrote the handoff had ended so, and the person was not told yet.
    await works($, w, { reason, isIdle: false })
    await notice($, w)
    await w.clock.advance(20_000)
    expect(w.calls).toEqual(['load', 'load'])
    expect(said(w)).toEqual([DONE_AFTER, ...Array(2).fill(waitsForYou(`the turn ended with: ${reason}`))])
  })
}

test('notice: background work stops the work at the end of its turn, and its own notice starts nothing', alone, async ($, on) => {
  const w = idleWorld(on)
  const done = { prompt: message('task-notification') }
  await works($, w)
  await notice($, w, { background: 2 })
  await notice($, w, done)
  await works($, w, { background: 1 })
  await notice($, w, done)
  // With an agent alive the session does not go idle: nobody was told, and the handoff does not know what the agent did.
  await works($, w, { background: 1, isIdle: false })
  await notice($, w, done)
  await w.clock.advance(20_000)
  expect(w.calls).toEqual([])
  expect(said(w)).toEqual([waitsForYou('2 background task(s) still running'), waitsForYou('1 background task(s) still running'), DONE_AFTER])
  // Once it knows, it goes on.
  await works($, w, { background: 1, isIdle: false })
  await notice($, w, { ...done, during: () => write(w) })
  await w.clock.advance(20_000)
  expect(w.calls).toEqual(['load'])
})

test('notice: one that did not enter, or that came into a turn, opens none, and the next turn without a prompt is of nobody known', alone, async ($, on) => {
  const w = idleWorld(on)
  for (const isDropped of [true, false]) {
    await works($, w, { isIdle: isDropped })
    w.now.drop = isDropped
    await $.prompt.submit(message('peer', false, isDropped ? undefined : 't1'))
    w.now.drop = false
    if (!isDropped) await endTurn($)
    await $.turn.start({ text: '', turnId: 't2' })
    await endTurn($, { turnId: 't2' })
    await w.clock.advance(20_000)
    expect([isDropped, ...w.calls]).toEqual([isDropped])
  }
})

test('notice: in another session of the terminal it starts nothing with an old handoff of that one', alone, async ($, on) => {
  const w = idleWorld(on)
  const start = (session_id: string) => $.classic.SessionStart({ source: 'resume', session_id, cwd: '/work/app' } as never)
  await start(ID)
  await works($, w, { isIdle: false })
  w.now.session = 'bbbbbbbb-0000'
  write(w, PATH.replace('aaaaaaaa', 'bbbbbbbb'))
  await start(w.now.session)
  await w.clock.advance(1000)
  await notice($, w)
  await w.clock.advance(20_000)
  expect(w.calls).toEqual([])
})

const GO_ON = 'Continue the task you were working on when the limit was reached; do not repeat work that is already complete.'
/** The two prompts with which Claude Code goes on by itself after a usage limit. */
const AFTER_LIMIT = [`Your claude.ai usage limit has reset. ${GO_ON}`, `Your claude.ai usage is available again before the usage-limit reset. ${GO_ON}`] as const
const afterLimit = (turnId?: string, text: string = AFTER_LIMIT[0]) => message('auto-continuation', true, turnId, text)
/** Others of that kind, which follow an action of the person: the first ones, a command that they allowed after the turn had ended. */
const ALLOWED = [
  'Permission granted for this exact command only, as one whole string: "gh pr merge 48 --squash --delete-branch"',
  'Permission granted for these exact commands only, each as one whole string: "git push", "echo \'Your claude.ai usage limit has reset.\'"',
  'You can continue now. Continue the task you were working on when the usage limit was reached; do not repeat work that is already complete.'
]
/** How a turn ends that a usage limit cuts. */
const CUT = { reason: 'error', error: 'rate_limit' }
/**
 * Claude Code goes on by itself with this conversation, as there is usage again: what the engine tells, in its order, and whether the
 * prompt entered. Without `isBusy`, as a burst of states may be told as its last one, nothing but the prompt is.
 */
async function goesOn ($: any, w: Idle, { isBusy = true, turnId = undefined as string | undefined, text = '' } = {}): Promise<'dropped' | 'entered'> {
  if (isBusy) await $.session.state({ status: 'busy' })
  const { drop } = await $.prompt.submit(afterLimit(turnId, text || undefined))
  if (drop !== undefined) expect(drop).toContain('the next session')
  else if (!turnId) {
    await $.turn.start({ text: 'x', turnId: 'c1' })
    await w.clock.advance(500)
    await endTurn($, { turnId: 'c1' })
  }
  if (isBusy && !turnId) await $.session.state({ status: 'idle' })
  return drop === undefined ? 'entered' : 'dropped'
}
/** The line of a wait for the 5-hour limit. */
const WAITS = expect.stringMatching(/^Handoff ready\. The 5-hour limit is 96% used: the next session starts by itself when it resets, in \d+ min \(/)

for (const [what, end] of [['after its turn ended', {}], ['whose turn that limit cut after it was written', CUT]] as const) {
  test(`reset: a handoff ${what} waits, and once Claude Code says that there is usage it goes on, right then and once, and the old conversation does not`, alone, async ($, on) => {
    const w = idleWorld(on)
    for (const isBusy of [true, false]) {
      w.calls.length = w.logs.length = 0
      spend(w, 96, 10)
      const reset = w.clock.now() + 10 * MIN
      await works($, w, end)
      expect([isBusy, ...said(w)]).toEqual([isBusy, WAITS])
      await w.clock.set(reset + 20_000)
      expect([isBusy, ...w.calls]).toEqual([isBusy])
      expect([isBusy, await goesOn($, w, { isBusy, text: AFTER_LIMIT[isBusy ? 0 : 1] })]).toEqual([isBusy, 'dropped'])
      await w.clock.advance(2900)
      expect([isBusy, ...w.calls]).toEqual([isBusy])
      await w.clock.advance(200)
      expect([isBusy, ...w.calls]).toEqual([isBusy, 'load'])
      await w.clock.advance(20 * MIN)
      expect([isBusy, ...w.calls]).toEqual([isBusy, 'load'])
    }
  })
}

for (const [when, percent, text] of [
  ['in the pause of its handoff', 50, HANDOFF], ['while its handoff waits for usage', 96, HANDOFF], ['once its handoff waits for them', 50, HANDOFF.replace('yes', 'no (Q1)')]
] as const) {
  test(`reset: what the person allows after the session closed is done, ${when}, and leaves that handoff behind until it is written again`, alone, async ($, on) => {
    const w = idleWorld(on)
    for (const allowed of ALLOWED) {
      for (const isWritten of [false, true]) {
        const at = `${allowed.slice(0, 40)}, ${isWritten ? 'written' : 'not written'} again`
        w.calls.length = w.logs.length = 0
        spend(w, percent, 10)
        await works($, w, { text })
        const lines = said(w)
        expect([at, lines.length]).toEqual([at, percent === 50 && text === HANDOFF ? 0 : 1])
        await w.clock.advance(2000)
        await $.session.state({ status: 'busy' })
        expect([at, (await $.prompt.submit(message('auto-continuation', true, undefined, allowed))).drop]).toEqual([at, undefined])
        await $.turn.start({ text: allowed, turnId: 'c1' })
        await act($, 'Bash')
        await w.clock.advance(5000)
        if (isWritten) write(w)
        await endTurn($, { turnId: 'c1' })
        await w.clock.advance(20 * MIN)
        expect([at, ...w.calls]).toEqual([at, ...isWritten ? ['load'] : []])
        if (!isWritten) expect([at, ...said(w)]).toEqual([at, ...lines])
      }
    }
  })
}

for (const [what, prompt] of [['a person', message('composer')], ['a notice', message('peer')]] as const) {
  test(`reset: the prompt of Claude Code that enters behind one of ${what}, which came while it was decided on, leaves the turn of that one as it is`, alone, async ($, on) => {
    const w = idleWorld(on)
    spend(w, 96, 10)
    await works($, w)
    // A notice alone does not keep the session from closing; a file edited since does.
    if (what === 'a notice') await after($, 'Edit', { tool_input: { file_path: '/work/app/a.py' } })
    await w.clock.advance(11 * MIN)
    w.calls.length = w.logs.length = 0
    w.now.reading = async () => {
      w.now.reading = async () => {}
      await $.prompt.submit(prompt)
      await $.turn.start({ text: 'go', turnId: 't2' })
    }
    await $.session.state({ status: 'busy' })
    expect((await $.prompt.submit(afterLimit())).drop).toBeUndefined()
    await w.clock.advance(1000)
    write(w)
    await w.clock.advance(1000)
    await endTurn($, { turnId: 't2' })
    await w.clock.advance(3100)
    expect(w.calls).toEqual(['load'])
  })
}

test('reset: of a prompt of a person and that of Claude Code, each while the other enters, only the one of the person brings facts', { options: { factBook: true, autoContinue: true } }, async ($, on) => {
  let during = async () => {}
  await talk($, on, { listed: async path => {
    const run = during
    if (path === FOLDER) during = async () => {}
    if (path === FOLDER) await run()
  } })
  const heard = async (prompt: string) => ((await $.classic.UserPromptSubmit({ prompt } as never)).additionalContext ?? []).length
  // The person writes while the other one is decided on.
  during = async () => {
    await $.prompt.submit(message('composer'))
    expect(await heard('x')).toBe(1)
  }
  await $.prompt.submit(afterLimit())
  expect(await heard(AFTER_LIMIT[0])).toBe(0)
  // The other one comes while that of the person enters.
  let free = () => {}
  const freed = new Promise<void>(resolve => { free = resolve })
  const reached = new Promise<void>(resolve => {
    during = async () => {
      resolve()
      await freed
    }
  })
  await $.prompt.submit(message('composer'))
  const other = $.prompt.submit(afterLimit())
  await reached
  expect(await heard('x')).toBe(1)
  free()
  await other
  expect(await heard(AFTER_LIMIT[0])).toBe(0)
})

test('reset: a handoff whose turn a usage limit cut goes on by itself too, a minute after the reset or with another account', alone, async ($, on) => {
  const w = idleWorld(on, { files: signedIn })
  for (const ending of ['the reset', 'another account']) {
    w.calls.length = w.logs.length = 0
    w.files[LOGIN] = login('a-1')
    spend(w, 96, 10)
    const reset = w.clock.now() + 10 * MIN
    await works($, w, CUT)
    expect([ending, ...said(w)]).toEqual([ending, WAITS])
    if (ending === 'the reset') await w.clock.set(reset + 50_000)
    else {
      await w.clock.advance(5 * MIN)
      w.files[LOGIN] = login('b-2')
    }
    expect([ending, ...w.calls]).toEqual([ending])
    await w.clock.advance(MIN + 10_000)
    expect([ending, ...w.calls]).toEqual([ending, 'load'])
  }
})

test('reset: any other error, or the limit of a subagent, stops as ever', alone, async ($, on) => {
  const w = idleWorld(on)
  spend(w, 96, 10)
  const stops = waitsForYou('the turn ended with: error')
  for (const error of ['', 'overloaded', 'server_error', 'unknown', 'billing_error']) {
    w.logs.length = 0
    await works($, w, { reason: 'error', error })
    expect([error, ...said(w)]).toEqual([error, stops])
  }
  w.logs.length = 0
  await works($, w, { isIdle: false })
  await $.classic.StopFailure({ error: 'rate_limit', agent_id: 'a1' })
  await $.turn.complete({ turnId: 't1', answer: '', durationMs: 1, isAborted: false, reason: 'error' })
  await $.session.state({ status: 'idle' })
  expect(said(w)).toEqual([stops])
  // Nobody goes on from there, and Claude Code neither.
  w.logs.length = 0
  await w.clock.advance(11 * MIN)
  expect(await goesOn($, w)).toBe('dropped')
  await w.clock.advance(20_000)
  expect([...w.calls, ...said(w)]).toEqual([])
})

test('reset: a turn that did something after the handoff and was then cut did not close: the person hears it, and the old conversation goes on', alone, async ($, on) => {
  const w = idleWorld(on)
  /** The turn goes on for a second after the handoff with a call of that tool. */
  const acts = async (tool: string, file_path = '/work/app/a.py') => {
    w.logs.length = w.calls.length = 0
    spend(w, 96, 10)
    await $.prompt.submit(message('composer'))
    await $.turn.start({ text: 'go', turnId: 't1' })
    await w.clock.advance(1000)
    write(w)
    await w.clock.advance(1000)
    await $.tool.call({ tool, command: 'ls', file_path } as never)
    await endTurn($, CUT)
    const lines = said(w)
    await w.clock.advance(10 * MIN)
    const how = await goesOn($, w)
    await w.clock.advance(20_000)
    return [...lines, how, ...w.calls]
  }
  for (const tool of ['Bash', 'Edit', 'SendMessage']) expect([tool, ...await acts(tool)]).toEqual([tool, DONE_AFTER, 'entered'])
  // It only read, or it was still at its handoff.
  expect(await acts('Read')).toEqual([WAITS, 'dropped', 'load'])
  expect(await acts('Write', PATH)).toEqual([WAITS, 'dropped', 'load'])
})

for (const [why, { text = HANDOFF, draft = '', background = 0 }] of [
  ['Q1: the license', { text: HANDOFF.replace('yes', 'no (Q1: the license)') }],
  ['you look first at what was finished: "the intro", ~/intro.mp4', { text: looking('at "the intro", ~/intro.mp4') }],
  ['the next step depends on an open question', { text: HANDOFF.replace('Task 2.', 'After Q1: publish.') }],
  ['the next step is not part of what you asked for', { text: HANDOFF.replace('- Continue', '- Next step serves: nothing\n- Continue') }],
  ['there is text in the prompt box', { draft: 'wait' }],
  ['2 background task(s) still running', { background: 2 }]
] as [string, { text?: string; draft?: string; background?: number }][]) {
  test(`reset: a handoff that waits for the person waits, and neither it nor the old conversation goes on: ${why}`, alone, async ($, on) => {
    const w = idleWorld(on)
    for (const end of background ? [{ background }] : [{}, CUT]) {
      w.logs.length = 0
      spend(w, 96, 10)
      w.now.draft = draft
      await works($, w, { ...end, text })
      expect(said(w)).toEqual([waitsForYou(why)])
      w.now.draft = ''
      await w.clock.advance(11 * MIN)
      for (const isBusy of [true, false]) expect(await goesOn($, w, { isBusy })).toBe('dropped')
      await w.clock.advance(20 * MIN)
      expect([...w.calls, ...said(w)]).toEqual([waitsForYou(why)])
    }
  })
}

test('reset: after the last session that it may start alone, neither the handoff nor the old conversation goes on', { options: { ...alone.options, maxAutoSessions: 0 } }, async ($, on) => {
  const w = idleWorld(on)
  spend(w, 96, 10)
  await works($, w)
  await w.clock.advance(11 * MIN)
  expect(await goesOn($, w)).toBe('dropped')
  await w.clock.advance(20 * MIN)
  expect([...w.calls, ...said(w)]).toEqual([waitsForYou('0 session(s) in a row without you')])
})

test('reset: without a handoff to go on from, or with one that was left behind, the old conversation goes on as ever', alone, async ($, on) => {
  const w = idleWorld(on)
  const claimed = PATH.replace(FOLDER, `${FOLDER}/archive`).replace('.md', '.claimed-bbbbbbbb.md')
  for (const [what, run] of [
    ['none was written', async () => { delete w.files[PATH] }],
    ['another session claimed it', async () => { delete w.files[PATH]; w.files[claimed] = HANDOFF }],
    ['a file was edited', () => after($, 'Edit', { tool_input: { file_path: '/work/app/a.py' } })],
    ['a notice had it do something', () => notice($, w, { during: () => act($, 'Bash') })],
    ['the person interrupted a notice', () => notice($, w, { reason: 'aborted' })],
    ['the person wrote', () => $.prompt.submit(message('composer'))],
    ['the person went on', async () => {
      await $.prompt.submit(message('composer'))
      await $.turn.start({ text: 'go', turnId: 't2' })
      await endTurn($, { turnId: 't2', ...CUT })
    }],
    ['a turn that nobody knows who opened went on', async () => {
      await $.turn.start({ text: '', turnId: 't2' })
      await endTurn($, { turnId: 't2', ...CUT })
    }]
  ] as [string, () => Promise<unknown>][]) {
    w.calls.length = 0
    spend(w, 96, 10)
    await works($, w)
    await w.clock.advance(1000)
    await run()
    await w.clock.advance(10 * MIN - 62_000)
    expect([what, await goesOn($, w)]).toEqual([what, 'entered'])
    await w.clock.advance(20 * MIN)
    expect([what, ...w.calls]).toEqual([what])
  }
  // Nor did a turn close that the person interrupted, or that still goes on.
  await works($, w, { reason: 'aborted' })
  expect(await goesOn($, w)).toBe('entered')
  await works($, w, { isIdle: false })
  await $.turn.start({ text: 'go', turnId: 't2' })
  write(w)
  expect(await goesOn($, w, { turnId: 't2' })).toBe('entered')
})

test('reset: off by default, the old conversation goes on', async ($, on) => {
  const w = idleWorld(on)
  spend(w, 96, 10)
  await works($, w)
  await w.clock.advance(11 * MIN)
  expect(await goesOn($, w)).toBe('entered')
  await w.clock.advance(20 * MIN)
  expect([...w.calls, ...said(w)]).toEqual([])
})

test('reset: what a person writes enters before, during and after it, and keeps the session', alone, async ($, on) => {
  const w = idleWorld(on)
  for (const kind of ['composer', 'bridge', 'channel']) {
    const person = async () => expect((await $.prompt.submit(message(kind))).drop).toBeUndefined()
    for (const [when, how, run] of [
      ['before', 'entered', async () => { await person(); return goesOn($, w) }],
      ['while it is decided on', 'entered', async () => {
        w.now.reading = async () => {
          w.now.reading = async () => {}
          await person()
        }
        return goesOn($, w)
      }],
      ['in the pause', 'dropped', async () => {
        const how = await goesOn($, w)
        await w.clock.advance(2000)
        await person()
        return how
      }]
    ] as const) {
      spend(w, 96, 10)
      await works($, w)
      await w.clock.advance(10 * MIN - 50_000)
      expect([kind, when, await run()]).toEqual([kind, when, how])
      await w.clock.advance(20 * MIN)
      expect([kind, when, ...w.calls]).toEqual([kind, when])
    }
  }
})

test('reset: in the turn of a notice it does not enter either, and the handoff goes on when that turn ends, unless it did something', alone, async ($, on) => {
  const w = idleWorld(on)
  for (const turnId of ['n1', undefined]) {
    for (const hasActed of [false, true]) {
      w.calls.length = w.logs.length = 0
      spend(w, 96, 10)
      const reset = w.clock.now() + 10 * MIN
      await works($, w, CUT)
      await w.clock.set(reset - 10_000)
      await notice($, w, { ms: 20_000, during: async () => {
        expect((await $.prompt.submit(afterLimit(turnId))).drop).toContain('the next session')
        await w.clock.advance(5000)
        if (hasActed) await act($, 'Bash')
      } })
      expect([turnId, hasActed, ...w.calls]).toEqual([turnId, hasActed])
      await w.clock.advance(3100)
      expect([turnId, hasActed, ...w.calls]).toEqual([turnId, hasActed, ...hasActed ? [] : ['load']])
      await w.clock.advance(20 * MIN)
      expect([turnId, hasActed, ...w.calls]).toEqual([turnId, hasActed, ...hasActed ? [] : ['load']])
      if (hasActed) expect(said(w)).toEqual([WAITS, DONE_AFTER])
    }
  }
})

/**
 * Sessions that go on one after another, on the clock of the test: `ends` is the turn in which the open one writes its handoff, with
 * that next step, at that much of the 5-hour limit; `tell` says to it how much that is before, as a note or as the text of the skill.
 */
function chain (on: On, options: Record<string, unknown> = {}) {
  const clock = mock.clock(on, { now: NOW })
  const h = byHand({ ...alone.options, showReport: false, ...options }, clock)
  let resetsAt = ''
  const read = async (limits: SessionRateLimit[]) => {
    h.world.rateLimits = limits
    await h.fire('session.measure', { changed: ['rateLimits'] })
  }
  const reach = (percent: number, minutes = 125) => {
    resetsAt = new Date(clock.now() + minutes * MIN).toISOString()
    return read(used(percent, resetsAt))
  }
  const note = async () => (await h.fire('classic.PostToolUse', { tool_name: 'Read', tool_input: {}, session_id: h.world.id })).additionalContext ?? []
  const skill = async (args: string) => {
    const e = resuming(args) as { text: string }
    return (await h.fire('skill.prompt', e, { text: e.text })).text as string
  }
  const writes = (step: string) => {
    const path = `${FOLDER}/20261205-120000-${h.world.id.slice(0, 8)}.md`
    h.files[path] = HANDOFF.replace('Task 2.', step)
    h.times[path] = clock.now()
    return path
  }
  const notice = async (during?: () => unknown) => {
    await h.fire('session.state', { status: 'busy' })
    await h.fire('prompt.submit', message('peer'))
    await h.fire('turn.start', { turnId: 'n' })
    await clock.advance(1000)
    await during?.()
    await h.fire('turn.complete', { reason: 'answer' })
    await h.fire('session.state', { status: 'idle' })
    await clock.settle()
  }
  const ends = async (step: string, { reason = 'answer', error = '' } = {}) => {
    await h.fire('turn.start', { turnId: 't' })
    await clock.advance(1000)
    writes(step)
    await clock.advance(1000)
    if (error) await h.fire('classic.StopFailure', { error })
    await h.fire('turn.complete', { reason })
    await h.fire('session.state', { status: 'idle' })
    await clock.settle()
  }
  /** Claude Code goes on by itself with this conversation, as in `goesOn`: whether the prompt entered. */
  const continues = async (isBusy = true, text?: string): Promise<'dropped' | 'entered'> => {
    if (isBusy) await h.fire('session.state', { status: 'busy' })
    const { drop } = await h.fire('prompt.submit', afterLimit(undefined, text))
    if (isBusy) await h.fire('session.state', { status: 'idle' })
    await clock.settle()
    return drop === undefined ? 'entered' : 'dropped'
  }
  /** The first session goes on to the second one, which has the same next step; what that one uses says nothing of the pace of the first. */
  const begin = async () => {
    await reach(50)
    await ends('Task 2.')
    await clock.advance(21 * MIN)
    expect(h.runs.length).toBe(1)
  }
  const signIn = (id: string) => {
    h.files[LOGIN] = login(id)
    h.times[LOGIN] = (h.times[LOGIN] ?? NOW) + 1 // it is read again only when it changed
  }
  /** Five more sessions are open until the function that it answers closes them: the level falls by itself to none. */
  const crowd = () => {
    const paths = [11, 12, 13, 14, 15].map(pid => {
      open(h.files, pid)
      return `/home/me/.claude/sessions/${pid}.json`
    })
    return async () => {
      for (const path of paths) delete h.files[path]
      await clock.advance(2 * MIN) // they are counted once a minute
      expect(await skill(' /h/1.md unattended')).not.toContain('% used')
    }
  }
  /** The next look at the handoff stops halfway, with what it had read: `reached` tells that it did, and `free` lets it go on. */
  const halt = () => {
    let free = () => {}
    const freed = new Promise<void>(resolve => { free = resolve })
    const reached = new Promise<void>(reach => {
      h.world.reading = async () => {
        h.world.reading = async () => {}
        reach()
        await freed
      }
    })
    return { reached, free: async () => { free(); await clock.settle() } }
  }
  return { ...h, clock, read, reach, note, skill, writes, notice, ends, continues, begin, signIn, crowd, halt, resetsAt: () => resetsAt }
}
const SAME = 'the next step is the same as in the previous handoff'

for (const [how, percent] of [['by the note', 91], ['by the skill', 91], ['by the skill, and then past the closing point', 96]] as const) {
  test(`usage: a session told of it ${how} that closes with the same step waits for the reset, and the next one is a loop`, async (_, on) => {
    const w = chain(on)
    await w.begin()
    await w.reach(91)
    if (how === 'by the note') expect((await w.note())[0]).toContain('91% used')
    else expect(await w.skill(' /h/1.md unattended')).toContain('91% used')
    w.world.rateLimits = used(percent, w.resetsAt())
    await w.ends('Task 2.')
    await w.clock.advance(20_000)
    expect(w.runs.length).toBe(1)
    expect(w.logs).toEqual([expect.stringContaining(`Handoff ready. The 5-hour limit is ${percent}% used: the next session starts by itself when it resets, in 2 h 5 min (${w.resetsAt()}), or when you change account.`)])
    await w.clock.set(Date.parse(w.resetsAt()) + 50_000)
    expect(w.runs.length).toBe(1)
    await w.clock.advance(MIN + 10_000)
    expect(w.runs.length).toBe(2)
    // It was told nothing.
    await w.reach(5)
    await w.ends('Task 2.')
    await w.clock.advance(20 * MIN)
    expect(w.runs.length).toBe(2)
    expect(w.logs.slice(1)).toEqual([expect.stringContaining(SAME)])
  })
}

test('usage: that wait ends with another account, whatever that one has left', async (_, on) => {
  const w = chain(on)
  await w.begin()
  w.signIn('b-2')
  await w.reach(92, 200)
  await w.note()
  w.signIn('a-1')
  await w.clock.advance(1000)
  await w.reach(91)
  await w.note()
  await w.ends('Task 2.')
  await w.clock.advance(5 * MIN)
  expect([w.runs.length, w.logs.length]).toEqual([1, 1])
  w.signIn('b-2')
  await w.clock.advance(MIN + 10_000)
  expect(w.runs.length).toBe(2)
})

for (const how of ['by the note', 'by the skill']) {
  test(`usage: a session told of it ${how} waits for that reset, or for another account, also when the level fell by itself before it closed`, async (_, on) => {
    for (const ending of ['the reset', 'another account']) {
      const w = chain(on)
      const leave = w.crowd()
      await w.begin()
      await w.reach(70)
      if (how === 'by the note') expect((await w.note())[0]).toContain('70% used')
      else expect(await w.skill(' /h/1.md unattended')).toContain('70% used')
      await leave()
      await w.ends('Task 2.')
      await w.clock.advance(20_000)
      const line = `Handoff ready. The 5-hour limit is 70% used: the next session starts by itself when it resets, in 2 h 3 min (${w.resetsAt()}), or when you change account.`
      expect([ending, w.runs.length, ...w.logs]).toEqual([ending, 1, expect.stringContaining(line)])
      if (ending === 'the reset') {
        await w.clock.set(Date.parse(w.resetsAt()) + 50_000)
        expect(w.runs.length).toBe(1)
      } else w.signIn('b-2')
      await w.clock.advance(MIN + 10_000)
      expect([ending, w.runs.length, w.logs.length]).toEqual([ending, 2, 1])
    }
  })
}

test('usage: it waits for the window that the session was told about, also when another one is closer to its limit, or when that one left the reading', async (_, on) => {
  for (const isThere of [true, false]) {
    const w = chain(on)
    await w.begin()
    await w.reach(91)
    await w.note()
    await w.read([...isThere ? used(91, w.resetsAt()) : [], ...weekly(98)])
    await w.ends('Task 2.')
    await w.clock.advance(20_000)
    expect([isThere, w.runs.length, ...w.logs]).toEqual([isThere, 1, expect.stringContaining('The 5-hour limit is 91% used: the next session starts by itself when it resets')])
    await w.clock.set(Date.parse(w.resetsAt()) + 2 * MIN)
    expect([isThere, w.runs.length]).toEqual([isThere, 2])
  }
})

test('usage: of two windows that it was told about, the one that resets later counts', async (_, on) => {
  const w = chain(on)
  await w.begin()
  await w.reach(91)
  await w.note()
  await w.read([...used(91, w.resetsAt()), ...weekly(98)])
  expect((await w.note())[0]).toContain('weekly limit is 98% used')
  await w.ends('Task 2.')
  expect(w.logs).toEqual([expect.stringContaining('The weekly limit is 98% used: the next session starts by itself only if you change account')])
})

test('usage: a window that is told without the time of its reset stops, also when the level fell by itself', async (_, on) => {
  const w = chain(on)
  const leave = w.crowd()
  await w.begin()
  await w.read([{ kind: 'five_hour', percentUsed: 70 }])
  expect((await w.note())[0]).toContain('70% used')
  await leave()
  await w.ends('Task 2.')
  await w.clock.advance(20_000)
  expect([w.runs.length, ...w.logs]).toEqual([1, expect.stringContaining('waiting for you: the 5-hour limit is 70% used.')])
})

test('usage: what a session was told counts for that account, and with one that it was not told about it goes on at once', async (_, on) => {
  for (const [last, isTold, waits] of [['b-2', false, undefined], ['b-2', true, '92%'], ['a-1', true, '91%']] as const) {
    const w = chain(on)
    await w.begin()
    await w.reach(91)
    await w.note()
    const before = w.world.rateLimits
    w.signIn('b-2')
    await w.clock.advance(1000)
    await w.reach(92, 200)
    if (isTold) expect((await w.note())[0]).toContain('92% used')
    if (last === 'a-1') {
      w.signIn('a-1')
      await w.read(before)
    }
    await w.ends('Task 2.')
    await w.clock.advance(20_000)
    expect([last, isTold, w.runs.length, ...w.logs]).toEqual([last, isTold, waits ? 1 : 2, ...waits ? [expect.stringContaining(`Handoff ready. The 5-hour limit is ${waits} used`)] : []])
  }
})

test('usage: with the login of another account and no reading of it, nor of the one before, it goes on at once', async (_, on) => {
  const w = chain(on)
  await w.begin()
  await w.reach(91)
  await w.note()
  w.signIn('b-2')
  w.world.rateLimits = []
  await w.ends('Task 2.')
  await w.clock.advance(5000)
  expect([w.runs.length, ...w.logs]).toEqual([2])
})

test('usage: with the window that it was told about over, and nothing known of the next one, it goes on at once', async (_, on) => {
  const w = chain(on)
  await w.begin()
  await w.reach(91, 30)
  await w.note()
  await w.clock.advance(30 * MIN)
  await w.ends('Task 2.')
  await w.clock.advance(5000)
  expect([w.runs.length, ...w.logs]).toEqual([2])
})

test('notice: a wait whose window is over when its turn ends is no loop, also in a session that was told nothing', async (_, on) => {
  const w = chain(on)
  await w.begin()
  await w.skill(' /h/1.md --forced')
  await w.reach(96)
  await w.ends('Task 2.')
  expect(w.logs).toEqual([expect.stringContaining('Handoff ready. The 5-hour limit is 96% used')])
  await w.clock.set(Date.parse(w.resetsAt()) + 20_000)
  await w.notice()
  await w.clock.advance(2 * MIN)
  expect(w.runs.length).toBe(2)
  expect(w.logs.filter(line => line.includes('waiting for you'))).toEqual([])
})

test('usage: with the limit reset, or another account, by the time it closes, it goes on at once, and then the same step is a loop', async (_, on) => {
  for (const other of [false, true]) {
    const w = chain(on)
    await w.begin()
    await w.reach(91)
    await w.skill(' /h/1.md unattended')
    if (other) w.signIn('b-2')
    await w.clock.advance(1000)
    await w.reach(3, 300)
    await w.ends('Task 2.')
    await w.clock.advance(5000)
    expect([other, w.runs.length, ...w.logs]).toEqual([other, 2])
    await w.ends('Task 2.')
    await w.clock.advance(5000)
    expect([other, w.runs.length, ...w.logs]).toEqual([other, 2, expect.stringContaining(SAME)])
  }
})

test('usage: near the limit, the same step of a session that was not told is a loop, and another step goes on at once', async (_, on) => {
  const untold = chain(on)
  await untold.begin()
  await untold.reach(91)
  await untold.ends('Task 2.')
  await untold.clock.advance(200 * MIN)
  expect(untold.runs.length).toBe(1)
  expect(untold.logs).toEqual([expect.stringContaining(SAME)])

  const told = chain(on)
  await told.begin()
  await told.reach(91)
  await told.note()
  await told.ends('Task 3.')
  await told.clock.advance(5000)
  expect([told.runs.length, ...told.logs]).toEqual([2])
})

test('usage: a session told to go on whatever the usage was told nothing of it', async (_, on) => {
  for (const before of [false, true]) {
    const w = chain(on)
    await w.begin()
    await w.reach(91)
    if (before) await w.note()
    await w.skill(' /h/1.md --forced')
    await w.note()
    await w.ends('Task 2.')
    await w.clock.advance(200 * MIN)
    expect([before, w.runs.length, ...w.logs]).toEqual([before, 1, expect.stringContaining(SAME)])
  }
})

test('usage: what the skill says near the limit does not take the place of the note', async ($, on) => {
  usageWorld(on, 91)
  await arrive($)
  expect((await $.skill.prompt(resuming(' /h/1.md unattended'))).text).toContain('91% used')
  expect((await call($))[0]).toContain('91% used')
  expect(await call($)).toEqual([])
})

test('notice: in the wait of a session that closed with the same step, one written again with it waits too, also once there is more usage left for each', async (_, on) => {
  const w = chain(on)
  const others = [11, 12, 13, 14, 15]
  for (const pid of others) open(w.files, pid)
  await w.begin()
  await w.reach(70)
  expect((await w.note())[0]).toContain('70% used')
  await w.ends('Task 2.')
  await w.clock.advance(20_000)
  const first = `Handoff ready. The 5-hour limit is 70% used: the next session starts by itself when it resets, in`
  expect(w.logs).toEqual([expect.stringContaining(first)])
  await w.notice(() => w.writes('Task 2.'))
  await w.clock.advance(20_000)
  expect(w.logs).toEqual(Array(2).fill(expect.stringContaining(first)))
  for (const pid of others) delete w.files[`/home/me/.claude/sessions/${pid}.json`]
  await w.clock.advance(10 * MIN)
  await w.notice()
  await w.clock.advance(20_000)
  expect(w.logs).toEqual(Array(3).fill(expect.stringContaining(first)))
  expect(w.runs.length).toBe(1)
  await w.clock.set(Date.parse(w.resetsAt()) + 2 * MIN)
  expect(w.runs.length).toBe(2)
  expect(w.logs.length).toBe(3)
})

test('notice: in the wait, one written again with another step goes on at once near the limit', async (_, on) => {
  const w = chain(on)
  await w.begin()
  await w.reach(91)
  await w.note()
  await w.ends('Task 2.')
  await w.notice(() => w.writes('Task 3.'))
  await w.clock.advance(5000)
  expect([w.runs.length, w.logs.length]).toEqual([2, 1])
  await w.clock.advance(200 * MIN)
  expect([w.runs.length, w.logs.length]).toEqual([2, 1])
})

/** The look after the turn of a notice and the one of the minute timer, both halfway at the same wait; `change` comes between them. */
async function twoLooks (w: ReturnType<typeof chain>, change = () => {}) {
  const idle = w.halt()
  const turn = w.notice()
  await idle.reached
  change()
  const timer = w.halt()
  await w.clock.advance(MIN)
  await timer.reached
  return { idle, timer, turn }
}

for (const first of ['idle', 'timer'] as const) {
  test(`notice: two looks at once at the same wait say its line once, and it goes on once, with that of the ${first} the first to end`, async (_, on) => {
    const w = chain(on)
    await w.reach(96)
    await w.ends('Task 2.')
    const { turn, ...looks } = await twoLooks(w)
    await looks[first].free()
    await looks[first === 'idle' ? 'timer' : 'idle'].free()
    await turn
    expect([w.runs.length, w.logs.length, w.timers.size]).toEqual([0, 2, 1])
    await w.clock.set(Date.parse(w.resetsAt()) + 50_000)
    expect([w.runs.length, w.logs.length, w.timers.size]).toEqual([0, 2, 1])
    await w.clock.advance(2 * MIN)
    expect([w.runs.length, w.logs.length, w.timers.size]).toEqual([1, 2, 0])
  })

  for (const ending of ['another account', 'the reset']) {
    test(`notice: ${ending} that only the second of two looks at once saw ends the wait, and the next session starts once, with that of the ${first} the first to end`, async (_, on) => {
      const w = chain(on)
      await w.reach(96)
      await w.ends('Task 2.')
      if (ending === 'the reset') await w.clock.set(Date.parse(w.resetsAt()) - 30_000)
      const { turn, ...looks } = await twoLooks(w, () => { if (ending === 'another account') w.signIn('b-2') })
      await looks[first].free()
      await looks[first === 'idle' ? 'timer' : 'idle'].free()
      await turn
      await w.clock.advance(5000)
      expect([w.runs.length, w.logs.length, w.timers.size]).toEqual([1, 1, 0])
      await w.clock.advance(200 * MIN)
      expect([w.runs.length, w.logs.length, w.timers.size]).toEqual([1, 1, 0])
    })
  }
}

test('hold: a look from before the wait, still on its way when another account ends it, does not bring it back', async (_, on) => {
  const w = chain(on)
  await w.reach(96)
  const before = w.halt()
  const turn = w.ends('Task 2.')
  await before.reached
  await w.fire('session.state', { status: 'idle' }) // told twice, and this look decides
  expect([w.runs.length, w.logs.length, w.timers.size]).toEqual([0, 1, 1])
  w.signIn('b-2')
  const timer = w.halt()
  await w.clock.advance(MIN)
  await timer.reached
  await before.free()
  await timer.free()
  await turn
  await w.clock.advance(5000)
  expect([w.runs.length, w.logs.length, w.timers.size]).toEqual([1, 1, 0])
})

for (const isSpent of [true, false]) {
  test(`notice: a wait that was given up while the look after its turn was on its way is told once, and ${isSpent ? 'does not begin again' : 'nothing goes on'}`, async (_, on) => {
    const w = chain(on)
    await w.read(weekly(99))
    await w.ends('Task 2.')
    await w.clock.advance(12 * 60 * MIN - 30_000)
    const look = w.halt()
    const turn = w.notice(() => isSpent ? undefined : w.read(used(5)))
    await look.reached
    await w.clock.advance(MIN)
    const lines = [expect.stringContaining('only if you change account in the next 12 h'), expect.stringContaining('waiting for you: it waited 12 h for the usage limit')]
    expect(w.logs).toEqual(lines)
    await look.free()
    await turn
    expect([w.timers.size, ...w.logs]).toEqual([0, ...lines])
    await w.clock.advance(5 * MIN)
    expect([w.runs.length, w.timers.size, ...w.logs]).toEqual([0, 0, ...lines])
  })
}

for (const end of [{}, CUT]) {
  const what = end === CUT ? 'cut by the limit' : 'that ended'
  test(`reset: after a turn ${what}, one next session opens, whatever was going on when Claude Code went on by itself`, async (_, on) => {
    for (const isBusy of [true, false]) {
      for (const [when, run] of [
        ['the handoff was being decided on', async w => {
          const look = w.halt()
          const turn = w.ends('Task 2.', end)
          await look.reached
          const how = await w.continues(isBusy)
          await look.free()
          await turn
          return how
        }],
        ['the minute look was on its way', async w => {
          await w.ends('Task 2.', end)
          await w.clock.set(Date.parse(w.resetsAt()) + 50_000)
          const look = w.halt()
          await w.clock.advance(MIN)
          await look.reached
          const how = await w.continues(isBusy)
          await look.free()
          return how
        }],
        ['the pause had begun', async w => {
          await w.ends('Task 2.', end)
          await w.clock.set(Date.parse(w.resetsAt()) + MIN)
          while (w.timers.size && !w.toasts.length) await w.clock.advance(1000)
          await w.clock.advance(1000)
          return w.continues(isBusy)
        }],
        ['the pause had ended, and the session was about to be cleared', async w => {
          await w.ends('Task 2.', end)
          await w.clock.set(Date.parse(w.resetsAt()) + MIN)
          while (!w.toasts.length) await w.clock.advance(1000)
          const look = w.halt()
          await w.clock.advance(3000)
          await look.reached
          const how = await w.continues(isBusy)
          await look.free()
          return how
        }],
        ['it had done so a second before', async w => {
          await w.ends('Task 2.', end)
          await w.clock.set(Date.parse(w.resetsAt()) + 20_000)
          await w.continues(isBusy)
          await w.clock.advance(1000)
          return w.continues(isBusy)
        }],
        ['it did so twice at once', async w => {
          await w.ends('Task 2.', end)
          await w.clock.set(Date.parse(w.resetsAt()) + 20_000)
          const both = await Promise.all([w.continues(isBusy), w.continues(isBusy)])
          return both[0] === both[1] ? both[0] : 'entered'
        }]
      ] as [string, (w: ReturnType<typeof chain>) => Promise<string>][]) {
        const at = `${when}, ${isBusy ? 'with' : 'without'} its states`
        const w = chain(on)
        await w.reach(96, 10)
        expect([at, await run(w), w.timers.size]).toEqual([at, 'dropped', 1])
        await w.clock.advance(3100)
        expect([at, w.runs.length, w.timers.size]).toEqual([at, 1, 0])
        await w.clock.advance(20 * MIN)
        expect([at, w.runs.length, w.timers.size, ...w.logs.filter(line => line.includes('waiting for you'))]).toEqual([at, 1, 0])
      }
    }
  })
}

test('reset: a change of account at the same time opens one next session too, whatever that account had left', async (_, on) => {
  for (const isBusy of [true, false]) {
    const w = chain(on)
    w.signIn('b-2')
    await w.reach(97, 30)
    w.signIn('a-1')
    await w.clock.advance(1000)
    await w.reach(96, 10)
    await w.ends('Task 2.')
    await w.clock.advance(10 * MIN + 30_000)
    w.signIn('b-2')
    expect([isBusy, await w.continues(isBusy)]).toEqual([isBusy, 'dropped'])
    await w.clock.advance(3100)
    expect([isBusy, w.runs.length, w.logs.length]).toEqual([isBusy, 1, 1])
    await w.clock.advance(20 * MIN)
    expect([isBusy, w.runs.length, w.timers.size, w.logs.length]).toEqual([isBusy, 1, 0, 1])
  }
})

test('reset: usage that is back before the reset counts at once, and the next session is not told of the one before', async (_, on) => {
  for (const end of [{}, CUT]) {
    const w = chain(on)
    await w.reach(100, 30)
    expect(await w.skill(' /h/1.md unattended')).toContain('100% used')
    await w.ends('Task 2.', end)
    await w.clock.advance(10 * MIN + 30_000)
    expect(await w.continues(true, AFTER_LIMIT[1])).toBe('dropped')
    await w.clock.advance(3100)
    expect([w.runs.length, w.logs.length]).toEqual([1, 1])
    expect(await w.skill(' /h/1.md unattended')).not.toContain('% used')
    // What comes from then on counts.
    await w.reach(97, 60)
    expect(await w.skill(' /h/1.md unattended')).toContain('97% used')
  }
})

test('reset: with another window that leaves nothing to start with, the next session still waits for that one', async (_, on) => {
  const w = chain(on)
  const reset = new Date(w.clock.now() + 10 * MIN).toISOString()
  await w.read([...used(100, reset), ...weekly(99)])
  await w.ends('Task 2.', CUT)
  await w.clock.set(Date.parse(reset) + 20_000)
  expect(await w.continues()).toBe('dropped')
  await w.clock.advance(20 * MIN)
  expect([w.runs.length, w.timers.size, ...w.logs]).toEqual([0, 1, ...Array(2).fill(expect.stringContaining('The weekly limit is 99% used: the next session starts by itself only if you change account'))])
  w.signIn('b-2')
  await w.clock.advance(MIN + 5000)
  expect([w.runs.length, w.timers.size, w.logs.length]).toEqual([1, 0, 2])
})

for (const [why, options, prepare, end] of [
  ['the turn ended with: error', { sessionPoints: 0 }, () => {}, CUT],
  ['the 5-hour limit is 96% used', {}, w => w.read([{ kind: 'five_hour', percentUsed: 96 }]), {}],
  ['the 5-hour limit is 96% used', {}, w => w.read([{ kind: 'five_hour', percentUsed: 96 }]), CUT],
  ['it waited 12 h for the usage limit', {}, w => w.read(weekly(99)), {}]
] as [string, Record<string, unknown>, (w: ReturnType<typeof chain>) => unknown, object][]) {
  test(`reset: a handoff that only a limit stopped, as the person was told, goes on once there is usage${end === CUT ? ', also one of a turn that it cut' : ''}: ${why}`, async (_, on) => {
    for (const isPersonBack of [false, true]) {
      const w = chain(on, options)
      await prepare(w)
      await w.ends('Task 2.', end)
      await w.clock.advance(13 * 60 * MIN)
      // Until then it is of the person, as any other.
      await w.notice()
      await w.clock.advance(20_000)
      const told = expect.stringContaining(`waiting for you: ${why}.`)
      expect([w.runs.length, ...w.logs.slice(-1)]).toEqual([0, told])
      const lines = w.logs.length
      if (isPersonBack) await w.fire('prompt.submit', message('composer'))
      expect(await w.continues()).toBe(isPersonBack ? 'entered' : 'dropped')
      await w.clock.advance(20_000)
      expect([isPersonBack, w.runs.length, w.logs.length, w.timers.size]).toEqual([isPersonBack, isPersonBack ? 0 : 1, lines, 0])
    }
  })
}

test('reset: the same step again is no loop in a session that a limit closed', async (_, on) => {
  for (const [options, end, line] of [
    [{}, {}, 'Handoff ready. The 5-hour limit is 96% used'], [{}, CUT, 'Handoff ready. The 5-hour limit is 96% used'],
    [{ sessionPoints: 0 }, CUT, 'waiting for you: the turn ended with: error']
  ] as const) {
    const w = chain(on, options)
    await w.begin()
    await w.reach(96, 10)
    await w.ends('Task 2.', end)
    expect(w.logs).toEqual([expect.stringContaining(line)])
    await w.clock.set(Date.parse(w.resetsAt()) + 20_000)
    expect(await w.continues()).toBe('dropped')
    await w.clock.advance(3100)
    expect([w.runs.length, w.logs.length]).toEqual([2, 1])
  }
})

test('reset: a prompt for the old conversation does not enter the next session, which opened meanwhile; one for that session does', async (_, on) => {
  const w = chain(on)
  await w.fire('classic.SessionStart', { source: 'startup', session_id: w.world.id })
  await w.reach(50)
  let old: Promise<{ drop?: string }> | undefined
  let look: ReturnType<typeof w.halt> | undefined
  w.world.loading = async () => {
    w.world.loading = async () => {}
    look = w.halt()
    old = w.fire('prompt.submit', afterLimit())
    await look.reached
  }
  await w.ends('Task 2.')
  await w.clock.advance(3100)
  expect(w.runs.length).toBe(1)
  await w.fire('classic.SessionStart', { source: 'clear', session_id: w.world.id })
  await w.fire('prompt.submit', message('plugin'))
  await w.fire('turn.start', { turnId: 't' })
  await look?.free()
  expect((await old)?.drop).toContain('the next session')
  // That limit cuts the new session too, before it wrote a handoff.
  await w.fire('classic.StopFailure', CUT)
  await w.fire('turn.complete', CUT)
  await w.fire('session.state', { status: 'idle' })
  expect(await w.continues()).toBe('entered')
  await w.clock.advance(20 * MIN)
  expect([w.runs.length, ...w.logs]).toEqual([1])
})

test('reset: an error of the plugin does not hide the old conversation, or is told', async (_, on) => {
  const fail = (w: ReturnType<typeof chain>, skip: number) => {
    let reads = 0
    w.world.reading = async () => { if (++reads > skip) throw new Error('EIO') }
  }
  for (const [skip, how, lines] of [[0, 'entered', []], [1, 'dropped', [expect.stringContaining('waiting for you: Error: EIO')]]] as const) {
    const w = chain(on)
    await w.reach(96, 10)
    await w.ends('Task 2.')
    await w.clock.set(Date.parse(w.resetsAt()) + 20_000)
    fail(w, skip)
    expect(await w.continues(false)).toBe(how)
    expect(w.logs.slice(1)).toEqual([...lines])
    w.world.reading = async () => {}
    await w.clock.advance(20 * MIN)
    expect([skip, w.runs.length, w.timers.size]).toEqual([skip, 0, 0])
  }
})

test('notice: in the new session, before it resumes the handoff, it is not that session going on, nor the person', async (_, on) => {
  for (const [what, prompt, reason, resumes] of [
    ['a notice', message('unclassified', true), 'answer', true], ['a failed one', message('peer'), 'error', true],
    ['one that the person interrupts', message('peer'), 'aborted', false], ['a person', message('composer'), 'answer', false]
  ] as const) {
    const w = chain(on)
    w.refusals.push(new Error('busy'))
    await w.reach(50)
    await w.ends('Task 2.')
    await w.clock.advance(3000)
    expect([what, w.world.id.slice(0, 7), w.runs.length]).toEqual([what, 'bbbbbbb', 0]) // refused once: it tries again in a second
    await w.fire('session.state', { status: 'busy' })
    await w.fire('prompt.submit', prompt)
    await w.fire('turn.start', { turnId: 'n' })
    await w.fire('turn.complete', { reason })
    await w.fire('session.state', { status: 'idle' })
    await w.clock.advance(20_000)
    expect([what, ...w.runs, ...w.logs]).toEqual([what, ...resumes ? [`resume ${FOLDER}/20261205-120000-aaaaaaaa.md unattended`] : []])
  }
})

const STARTS = { options: { ...LARGE, startTokens: 136_000, maxStartTokens: 300_000 } }
const CLAIMED = `${FOLDER}/archive/${OLD}.claimed-bbbbbbbb.md`
/** A `Read` of these lines of the handoff that the session claimed. */
const paged = (startLine: number, numLines: number, file_path = CLAIMED, totalLines: number | undefined = 900) => ({
  tool_name: 'Read', tool_input: { file_path }, tool_response: { type: 'text', file: { filePath: file_path, content: '', startLine, numLines, totalLines } }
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
const KEPT = { first: 30_000, added: 170_000, read: { [`${OLD}.claimed-bbbbbbbb.md`]: 900 }, lines: { [`${OLD}.claimed-bbbbbbbb.md`]: 900 } }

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
    if (e.key !== 'start') return read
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
    if (e.key === 'start') kept.push([e.plugin, e.key, e.value, e.lasts])
    return next(e)
  })
  const w = startWorld(on, $)
  await w.resumeAt(200_000)
  const { first, read, lines } = KEPT
  expect(kept).toEqual([{ first, added: 0, read: {} }, { first, added: 0, open: 31_000, read, lines }, KEPT].map(value => ['handoff', 'start', value, 'transcript']))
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

for (const options of [{ ...LARGE, showReport: false }, { ...LARGE, showReport: false, startTokens: 0, maxStartTokens: 300_000 }]) {
  test(`start: without a usual one, or reports, nothing is read or written, and the limits are fixed${'startTokens' in options ? ', also with a largest one' : ''}`, { options }, async ($, on) => {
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

// The session reports.

const MIN_MS = 60_000
/** A handoff of 3 lines and its facts, of 28 KB each one: a real one is as long, and its size tells how many tokens it has. */
const written = (facts: number) =>
  `# Go on\n\n## Lasting facts\n${Array.from({ length: facts }, (_, i) => `${`- F${i + 1} [2026-12-05 aaaaaaaa] Dato ${i + 1}: `.padEnd(27_998, 'abcde ')}.\n`).join('')}`
/** A `Read` of these lines of the claimed handoff, which has 11 unless told otherwise. */
const part = (startLine: number, numLines: number, path = CLAIMED, total = 11) => paged(startLine, numLines, path, total)
const WINDOW = { five: '2026-12-05T14:00:00.000Z', week: '2026-12-09T00:00:00.000Z' }
const limitsAt = (five: number, week: number, resets = WINDOW): SessionRateLimit[] =>
  [{ kind: 'five_hour', percentUsed: five, resetsAt: resets.five }, { kind: 'seven_day', percentUsed: week, resetsAt: resets.week }]
const breakdownOf = (totalTokens: number, over: object = {}) => ({
  totalTokens,
  categories: [
    ['system_prompt', 3700], ['system_tools', 9200], ['mcp_tools', 200], ['mcp_instructions', 100], ['custom_agents', 0], ['memory_files', 6600],
    ['skills', 2700], ['messages', totalTokens - 22_500], ['free_space', 900_000, 'free'], ['mcp_tools_deferred', 5000, 'deferred']
  ].map(([id, tokens, kind = 'used']) => ({ id, tokens, kind, name: String(id), color: '', isDeferred: kind === 'deferred' })),
  mcpTools: [
    { name: 'a', serverName: 'plugin:meter:x', tokens: 200, isLoaded: true }, { name: 'b', serverName: 'plugin:meter:x', tokens: 999, isLoaded: false },
    { name: 'c', serverName: 'other', tokens: 50, isLoaded: true }
  ],
  skills: { skillFrontmatter: [
    { name: 'h', pluginName: 'handoff', tokens: 300 }, { name: 'm', pluginName: 'meter', tokens: 400 }, { name: 'own', tokens: 2000 }
  ] },
  ...over
}) as unknown as SessionContextBreakdown

/**
 * The session `bbbbbbbb` with its files, its clock and what it keeps, which a /clear empties. `respond`, `ask` and `end` are as in
 * `startWorld`; `fail` is a call that failed, and `skill` a run of the skill with these arguments.
 */
function reportWorld (on: On, $: any, over: { files?: Record<string, string>; env?: Record<string, string>; kept?: Record<string, unknown>; broken?: string } = {}) {
  let now = NOW
  let session_id = 'bbbbbbbb-0000'
  let total = 25_000
  let newest = 0
  const asked = { breakdowns: 0, reads: 0, writes: [] as unknown[] }
  const read: string[] = [] // the files
  const told: string[] = [] // to the model, but for what a session starts with
  const ages: Record<string, number> = {}
  const state: Record<string, unknown> = { ...over.kept }
  const versions: Record<string, number> = {}
  const files: Record<string, string> = {
    [CLAIMED]: written(8), '/home/me/.claude.json': JSON.stringify({ oauthAccount: { accountUuid: 'one' } }), ...over.files
  }
  const context: Context = {
    rateLimits: limitsAt(16, 80), startedAt: NOW, cost: { usd: 100 }, debug: [], broken: over.broken,
    get breakdown () { asked.breakdowns++; return breakdownOf(total) }
  }
  on('clock.now', () => ({ value: now }))
  on('session.id', () => ({ value: session_id }))
  on('fs.write', (_, e) => {
    files[e.path] = String(e.text)
    ages[e.path.slice(e.path.lastIndexOf('/') + 1)] = newest -= 1000
    return { value: undefined } as never
  })
  on('state.get', (_, e) => {
    asked.reads++
    return (over.broken === 'state.get' ? { deny: 'EIO' } : { value: { value: state[e.key], version: versions[e.key] ?? 0 } }) as never
  })
  on('state.set', (_, e) => {
    const version = versions[e.key] ?? 0
    if (over.broken === 'state.set') return { deny: 'EIO' } as never
    if (over.broken === 'every write' || (e.ifVersion ?? version) !== version) return { value: { isSet: false, version } }
    state[e.key] = JSON.parse(JSON.stringify(e.value))
    asked.writes.push([e.plugin, e.key, e.lasts])
    return { value: { isSet: true, version: versions[e.key] = version + 1 } }
  })
  const logs = world(on, context, [], '/work/app', files, false, over.env, ages, read)
  const respond = async (tokens: number, ...calls: object[]): Promise<string[]> => {
    context.tokens = tokens
    const results = await Promise.all((calls.length ? calls : [{}]).map(call => $.classic.PostToolUse({
      tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: '', tool_use_id: 't', session_id, ...call
    })))
    told.push(...results.flatMap(result => result.additionalContext ?? []))
    return logs.splice(0)
  }
  const fail = async (tokens: number, call: object) => {
    context.tokens = tokens
    await $.classic.PostToolUseFailure({ tool_use_id: 't', error: 'exit 1', session_id, ...call })
  }
  const ask = async () => {
    told.push(...(await $.classic.UserPromptSubmit({ prompt: 'go', session_id })).additionalContext ?? [])
    return logs.splice(0)
  }
  const end = async (tokens: number) => {
    context.tokens = tokens
    await $.classic.Stop({ stop_hook_active: false, session_id })
    return logs.splice(0)
  }
  const begin = async (source: string, id = session_id) => {
    session_id = id
    if (source === 'clear') { delete state.start; delete state.report }
    if (source !== 'resume' && source !== 'fork') delete context.tokens
    if (source === 'startup' || source === 'clear') context.startedAt = now
    await $.classic.SessionStart({ source, session_id, cwd: '/work/app' })
  }
  const skill = async (args: string, size = 25_000) => {
    total = size
    await $.skill.prompt({ skill: 'handoff', text: `d='@HANDOFF_FOLDER@'\nArguments: \`${args}\`\n`, pluginName: 'handoff' })
  }
  /** Writes the handoff of the session; each time it is newer. */
  const write = (text: string, name = `20261205-130000-${session_id.slice(0, 8)}.md`) => {
    files[`${FOLDER}/${name}`] = text
    ages[name] = newest -= 1000
  }
  /** A session that opens and resumes the handoff, until right before it reads it. */
  const open = async () => {
    await begin('startup')
    await ask()
    await skill('resume')
    now += 40_000
    return respond(33_200, { tool_input: { command: 'mv a b', description: 'Claim the handoff' } })
  }
  return { respond, fail, ask, end, begin, skill, write, open, context, files, state, asked, read, told, pass: (ms: number) => { now += ms } }
}

const REPORTS = { options: { ...LARGE, startTokens: 136_000 } }
const isReport = (line: string) => /^(Session (start|so far|end)| )/.test(line)
/** The row of a report that begins like this, without its margin. */
const row = (lines: string[], start: string) => lines.find(line => line.startsWith(`  ${start}`))?.trim()
const STARTED = [
  'Session start: 136.2k tokens, 14% of the 1M window; 63.8k left before the first context notice (200k)',
  '  Loaded before the first prompt: 25.0k (system 3.7k, tools 9.2k, MCP 0.3k, CLAUDE.md and memory 6.6k, skills 2.7k, hooks and other notes 2.5k)',
  '  Of that, plugins: 0.9k in 2 skills and 1 MCP tool (handoff 0.3k, meter 0.6k)',
  '  The handoff skill and the prompt: 8.2k',
  '  Reading the handoff: 102.2k = 20261220-120000-aaaaaaaa.md, 224 KB, 11 lines, 8 lasting facts (100% of the file)',
  '  Other steps until here: 0.8k',
  '  In 40s; 5-hour limit 16%, weekly 80%'
]
const described = (description: string) => ({ tool_input: { command: 'x', description } })

test('report: when the handoff has been read, the next call shows what the context is made of, once', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  expect(await w.open()).toEqual([])
  expect(await w.respond(34_000, part(1, 11))).toEqual([])
  expect(await w.respond(136_200)).toEqual(STARTED)
  expect([await w.respond(137_000, {}, {}), await w.respond(138_000, part(1, 11)), await w.respond(140_000), await w.end(150_000), await w.ask()].flat()).toEqual([])
  expect([w.asked.breakdowns, w.told]).toEqual([2, []])
})

test('report: two calls that end at once show one start report', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  await w.open()
  await w.respond(34_000, part(1, 11))
  expect(await w.respond(136_200, {}, {}, {})).toEqual(STARTED)
})

test('report: without a call after the reading, it comes when the turn ends, after the other lines', { options: { ...LARGE, warnTokens: 100_000 } }, async ($, on) => {
  const w = reportWorld(on, $)
  await w.open()
  await w.respond(34_000, part(1, 11))
  const [first, ...others] = await w.end(136_200)
  expect(first).toBe('Context ~136k tokens (warning at 100k). Plan a /handoff at the end of the current task.')
  expect(others).toEqual([STARTED[0]!.replace(/;.*/, '; past the first context notice (100k)'), ...STARTED.slice(1)])
})

test('report: a handoff read in pages is told only after the last one, in one response or in several', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  await w.open()
  await w.respond(34_000, part(1, 4))
  expect(await w.respond(60_000)).toEqual([])
  await w.respond(60_500, part(8, 4), part(5, 3))
  const lines = await w.respond(136_200)
  expect(row(lines, 'Reading')).toContain('101.7k = 20261220') // 26k, and then 75.7k
  expect(row(lines, 'Other')).toBe('Other steps until here: 1.3k')
})

test('report: a turn that ends with only a part read tells that part', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  await w.open()
  await w.respond(34_000, part(1, 4))
  expect(await w.respond(60_000)).toEqual([])
  const files = w.read.length
  await w.respond(60_500)
  expect(w.read.length).toBe(files) // no more was read of it: it is not looked at again
  expect(row(await w.end(61_000), 'Reading')).toContain('26.0k, only the part read with the Read tool; 20261220-120000-aaaaaaaa.md, 224 KB')
})

test('report: lines that the engine did not say count as all of them', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  await w.open()
  await w.respond(34_000, { tool_name: 'Read', tool_input: { file_path: CLAIMED } })
  expect(await w.respond(136_200)).toEqual(STARTED)
})

/** The answer of the user that the skill puts in the claimed handoff, often right after its last page was read. */
const answered = (w: ReturnType<typeof reportWorld>) => { w.files[CLAIMED] += '  → Answer: A\n' }

test('report: an answer written in the handoff right after it was read does not make it one read in part', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  await w.open()
  await w.respond(34_000, part(1, 6))
  await w.respond(80_000, part(7, 5))
  answered(w)
  const lines = await w.respond(136_200, { tool_name: 'Edit', tool_input: { file_path: CLAIMED } })
  expect(lines[0]).toBe(STARTED[0])
  expect(row(lines, 'Reading')).toContain('102.2k = 20261220-120000-aaaaaaaa.md, 224 KB, 12 lines')
})

test('report: that the last page was read is kept, for a second look and for after a reload', REPORTS, async ($, on) => {
  const name = `${OLD}.claimed-bbbbbbbb.md`
  const w = reportWorld(on, $, { kept: { start: { first: 33_200, added: 0, open: 34_000, read: { [name]: 11 }, lines: { [name]: 11 } }, report: { isResume: true } } })
  answered(w)
  w.context.tokens = 34_000
  expect(await w.ask()).toEqual([])
  expect((await w.respond(136_200))[0]).toBe(STARTED[0])
})

test('report: a page that the engine says is not the last one waits, whatever the file has now', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  await w.open()
  await w.respond(34_000, part(1, 11, CLAIMED, 14))
  expect(await w.respond(136_200)).toEqual([])
  await w.respond(136_300, part(12, 3, CLAIMED, 14))
  expect((await w.respond(137_000))[0]).toContain('Session start: 137.0k')
})

test('report: without its lines from the engine, a handoff is compared with the ones it has now', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  await w.open()
  const page = (startLine: number, numLines: number) => ({ ...part(1, 1), tool_response: { file: { startLine, numLines } } })
  await w.respond(34_000, page(1, 10))
  expect(await w.respond(136_000)).toEqual([])
  await w.respond(136_000, page(11, 1))
  expect((await w.respond(136_200))[0]).toBe(STARTED[0])
})

test('report: the other calls of the responses that read the handoff are told with its size', REPORTS, async ($, on) => {
  const other = { tool_name: 'Read', tool_input: { file_path: '/work/app/a.ts' } }
  const w = reportWorld(on, $)
  await w.open()
  await w.respond(34_000, {}, part(1, 4), other)
  await w.respond(60_000, part(5, 3), part(8, 4))
  await w.fail(130_000, { tool_name: 'Bash', tool_input: { command: 'no' } }) // nobody looks at the start then, so it is in the size too
  const lines = await w.respond(136_200, {}, {})
  expect(row(lines, 'Reading')).toContain('Reading the handoff: 102.2k with 3 other calls = 20261220-120000-aaaaaaaa.md')
})

test('report: the calls that come before a page, or after it was measured, are not told with it', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  await w.open()
  await w.respond(34_000, part(1, 4), {})
  await w.respond(60_000, {}, {})
  await w.respond(61_000, part(1, 4), {}) // the same page again adds nothing to the start
  await w.respond(62_000, part(5, 7))
  expect(row(await w.respond(136_200), 'Reading')).toContain('Reading the handoff: 100.2k with 1 other call = ')
})

test('report: after a reload in the middle of the reading nothing is said of other calls', REPORTS, async ($, on) => {
  const name = `${OLD}.claimed-bbbbbbbb.md`
  const w = reportWorld(on, $, { kept: { start: { first: 33_200, added: 0, open: 34_000, read: { [name]: 4 }, lines: { [name]: 11 } }, report: { isResume: true } } })
  await w.respond(60_000, part(5, 7), {}, {})
  expect(row(await w.respond(136_200), 'Reading')).toContain('Reading the handoff: 102.2k = ')
})

test('report: what was kept before a reload shows no start report again, and the steps say that they are not all', REPORTS, async ($, on) => {
  const kept = {
    start: { first: 33_200, added: 102_200, read: { [`${OLD}.claimed-bbbbbbbb.md`]: 11 } },
    report: { skillTokens: 8200, isResume: true, started: { tokens: 136_200, handoffs: 1, bytes: 224_026, facts: 8, read: 102_200 } }
  }
  const w = reportWorld(on, $, { kept })
  expect([await w.respond(150_000, described('One')), await w.respond(160_000)].flat()).toEqual([])
  w.write(written(8))
  const lines = await w.end(161_000)
  expect(lines[0]).toContain('Session end: 161.0k tokens')
  expect(row(lines, 'Start')).toBe('Start 136.2k + work and closing 24.8k')
  expect(row(lines, 'Heaviest')).toBe('Heaviest steps of the work (since the plugin was reloaded): 10.0k Bash "One" · 1.0k Bash ls')
})

test('report: in a session that worked before it resumed, that work is in the other steps', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  await w.begin('startup')
  await w.ask()
  await w.respond(26_000)
  await w.end(90_000)
  await w.ask()
  await w.skill('resume', 91_000)
  await w.respond(99_200)
  await w.respond(100_000, part(1, 11))
  const lines = await w.respond(202_200)
  expect(row(lines, 'Loaded')).toContain('25.0k (')
  expect(row(lines, 'The handoff skill')).toBe('The handoff skill and the prompt: 8.2k')
  expect(row(lines, 'Reading')).toContain('102.2k = ')
  expect(row(lines, 'Other')).toBe('Other steps until here: 66.8k')
})

test('report: when the model runs the skill, its own call does not count as the response that has the text', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  await w.begin('startup')
  await w.ask()
  await w.skill('resume', 25_500) // while its response is still arriving
  await w.respond(25_300, { tool_name: 'Skill', tool_input: { skill: 'handoff:handoff' } })
  await w.respond(33_700, part(1, 11))
  expect(row(await w.respond(136_200), 'The handoff skill')).toBe('The handoff skill and the prompt: 8.2k')
})

test('report: a handoff read with a command is told when the turn ends, without its size', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  await w.open()
  expect([await w.respond(34_000, { tool_input: { command: `cat ${CLAIMED}` } }), await w.respond(136_200)].flat()).toEqual([])
  const lines = await w.end(136_500)
  expect(row(lines, 'Reading')).toBe('Reading the handoff: not measured, as no Read of the claimed file was seen: it is in the other steps; ' +
    '20261220-120000-aaaaaaaa.md, 224 KB, 11 lines, 8 lasting facts (100% of the file)')
  expect(row(lines, 'Other')).toBe('Other steps until here: 103.3k')
  expect(lines[0]).toBe('Session so far: 136.5k tokens, 14% of the 1M window; 63.5k left before the first context notice (200k)')
  expect(await w.end(137_000)).toEqual([])
})

for (const [what, call, start] of [
  ['read with a command', { tool_input: { command: 'cat' } }, '33.2k + work 166.8k'], ['read only in part', part(1, 4), '59.2k + work 140.8k']
] as const) {
  test(`report: with a handoff ${what}, a session of one turn has at its end the start that is known`, REPORTS, async ($, on) => {
    const w = reportWorld(on, $)
    await w.open()
    await w.respond(34_000, call)
    await w.respond(60_000, described('Work'))
    await w.respond(190_000)
    w.write(written(8))
    await w.respond(200_000)
    const lines = (await w.end(205_000)).filter(isReport)
    expect(lines.filter(line => line.startsWith('Session')).map(line => line.split(' tokens')[0])).toEqual(['Session so far: 205.0k', 'Session end: 205.0k'])
    expect(row(lines, 'Start')).toBe(`Start ${start} + closing 5.0k`)
    expect(row(lines, 'Heaviest')).toContain('Heaviest steps of the work: 130.0k Bash "Work"')
  })
}

test('report: a turn that ends before anything was claimed, or in a session that resumed nothing, shows nothing', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  delete w.files[CLAIMED]
  await w.open()
  expect(await w.end(35_000)).toEqual([])
  w.files[CLAIMED] = written(8)
  await w.begin('clear', 'cccccccc-0000')
  await w.ask()
  await w.respond(26_000)
  expect(await w.end(30_000)).toEqual([])
})

test('report: with two handoffs claimed it waits for both, and tells their sums', REPORTS, async ($, on) => {
  const other = CLAIMED.replace('aaaaaaaa', 'cccccccc')
  const w = reportWorld(on, $, { files: { [other]: written(2) } })
  await w.open()
  await w.respond(34_000, part(1, 11))
  expect(await w.respond(86_000)).toEqual([])
  await w.respond(86_100, part(1, 5, other, 5))
  const lines = await w.respond(136_200)
  expect(row(lines, 'Reading')).toBe('Reading the handoff: 102.1k = 2 handoffs, 280 KB, 16 lines, 10 lasting facts (100% of the files)')
  w.write(written(12))
  const { report } = w.state as { report: { started: object } }
  expect(report.started).toEqual({ tokens: 136_200, handoffs: 2, bytes: 280_052, facts: 10, read: 102_100 })
  expect(row(await w.end(140_000), 'Handoff')).toBe('Handoff written: 20261205-130000-bbbbbbbb.md, 336 KB, about 123k tokens, 12 lasting facts')
})

for (const [what, begin] of [
  ['the plugin was loaded later', async () => {}],
  ['the conversation began elsewhere', async w => { await w.begin('resume') }],
  ['the first prompt still has the size of the session before', async w => {
    w.context.tokens = 270_000
    await w.begin('startup')
    w.context.tokens = 270_000
  }]
] as [string, (w: ReturnType<typeof reportWorld>) => Promise<void>][]) {
  test(`report: when ${what}, nothing is said of what was loaded`, REPORTS, async ($, on) => {
    const w = reportWorld(on, $)
    await begin(w)
    await w.ask()
    await w.skill('resume')
    await w.respond(33_200)
    await w.respond(34_000, part(1, 11))
    const lines = await w.respond(136_200)
    expect(lines.slice(1)).toEqual([STARTED[3], STARTED[4], '  What was loaded, and other steps until here: 25.8k', '  In 0s; 5-hour limit 16%, weekly 80%'])
    w.write(written(8))
    const last = await w.end(140_000)
    expect(row(last, 'The next session')).toBe(undefined)
    expect(row(last, '5-hour')).toBe('5-hour limit 16%, weekly 80%, all sessions included')
  })
}

test('report: the session before is told when it showed its end report in this terminal', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  const next = 'cccccccc-0000'
  const claim = CLAIMED.replace('claimed-bbbbbbbb', 'claimed-cccccccc')
  w.files[claim] = written(8)
  await w.open()
  await w.respond(34_000, part(1, 11))
  await w.respond(136_200)
  w.pass(43 * MIN_MS)
  w.write(written(8))
  await w.end(274_400)
  await w.begin('clear', next)
  await w.open()
  await w.respond(34_000, part(1, 11, claim))
  const lines = await w.respond(136_200)
  expect(lines).toEqual([...STARTED, '  The session before it: 136.2k to 274.4k tokens in 43m 40s'])
  // The one after a session without an end report says nothing of the one before that.
  const last = CLAIMED.replace('claimed-bbbbbbbb', 'claimed-dddddddd')
  w.files[last] = written(8)
  await w.begin('clear', 'dddddddd-0000')
  await w.open()
  await w.respond(34_000, part(1, 11, last))
  expect(await w.respond(136_200)).toEqual(STARTED)
})

const AND_ALONE = { ...REPORTS.options, ...alone.options }
/** A claimed handoff with two open questions, and one with an answer. */
const withQuestions = (mode: string) => written(8).replace('\n\n', `\n\n- Continue alone: ${mode}\n\n## Open questions\n` +
  '- **Q1** (blocks: nothing): ¿Cómo se cobra el envío?\n- **Q2** (blocks: nothing): ¿Va\u001b[31m en rojo?\n- **Q3** (discussion): El logo.\n  → Answer: azul\n\n')
/** What the person sees, from the time on, of a session that resumes that handoff, and what the model is told. */
async function resumed (w: ReturnType<typeof reportWorld>, mode = 'yes') {
  w.files[CLAIMED] = withQuestions(mode)
  await w.open()
  await w.respond(34_000, part(1, 11))
  const lines = await w.respond(136_200)
  expect(w.told).toEqual([])
  return lines.slice(lines.findIndex(line => line.startsWith('  In ')) + 1)
}
const LEFT = '  Open questions: 2, left for later unless the next step waits on one; say so to have them now: Q1 ¿Cómo se cobra el envío? · Q2 ¿Va [31m en rojo?'

test('report: a session that resumes a handoff with a `yes` shows in the transcript the questions left for later', { options: AND_ALONE }, async ($, on) => {
  expect(await resumed(reportWorld(on, $))).toEqual([LEFT])
})

test('report: with a `no` no question is left for later', { options: AND_ALONE }, async ($, on) => {
  expect(await resumed(reportWorld(on, $), 'no (Q1)')).toEqual([])
})

test('report: without going on alone no question is left for later', REPORTS, async ($, on) => {
  expect(await resumed(reportWorld(on, $))).toEqual([])
})

test('report: with `showReport` off, nor are the questions left for later shown', { options: { ...AND_ALONE, showReport: false } }, async ($, on) => {
  const w = reportWorld(on, $)
  w.files[CLAIMED] = withQuestions('yes')
  await w.open()
  await w.respond(34_000, part(1, 11))
  expect([await w.respond(136_200), await w.end(137_000), w.told].flat()).toEqual([])
})

test('report: with two handoffs, the questions left for later are of those with a `yes`', { options: AND_ALONE }, async ($, on) => {
  const [second, third] = ['cccccccc', 'dddddddd'].map(id => CLAIMED.replace('aaaaaaaa', id))
  const files = { [second!]: withQuestions('no'), [third!]: withQuestions('yes').replace('¿Cómo se cobra', '¿Quién paga') }
  const w = reportWorld(on, $, { files })
  w.files[CLAIMED] = withQuestions('yes')
  await w.open()
  await w.respond(34_000, part(1, 11), part(1, 11, second), part(1, 11, third))
  expect(row(await w.respond(136_200), 'Open')).toBe(LEFT.trim().replace('2,', '4,') + ' · Q1 ¿Quién paga el envío? · Q2 ¿Va [31m en rojo?')
})

for (const [what, maxAutoSessions, mode, reason, left] of [
  ['a stop for the person to check in, no question is', 0, 'yes', '0 session(s) in a row without you', []],
  ['a stop for the person to look at what was finished, no question is', 10, 'yes\n- User looks first: at "the intro", ~/intro.mp4',
    'waiting for you: you look first at what was finished: "the intro", ~/intro.mp4. /', []],
  ['any other stop, the questions are', 10, 'no (Q1)', 'waiting for you: Q1.', [LEFT]]
] as const) {
  test(`report: after ${what} left for later`, { options: { ...AND_ALONE, maxAutoSessions } }, async ($, on) => {
    const w = reportWorld(on, $)
    on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
    on('session.state', (_, e) => ({ status: e.status }))
    on('turn.start', (_, e) => ({ turnId: e.turnId }))
    on('turn.complete', (_, e) => ({ text: e.answer }))
    await w.begin('startup', 'eeeeeeee-0000')
    w.write(HANDOFF.replace('yes', mode))
    await turn($)
    expect((await w.end(30_000)).some(line => line.includes(reason))).toBe(true)
    await w.begin('clear', 'bbbbbbbb-0000')
    expect(await resumed(w)).toEqual([...left, '  The session before it: 30.0k to 30.0k tokens in 0s'])
  })
}

test('report: a fork goes on with the start and the steps of its conversation', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  await w.open()
  await w.respond(34_000, part(1, 11))
  await w.respond(136_200, described('One'))
  await w.respond(150_000)
  await w.begin('fork', 'cccccccc-0000')
  await w.ask()
  await w.respond(151_000)
  w.write(written(8))
  const lines = await w.end(152_000)
  expect(lines[1]).toBe('  Start 136.2k + work and closing 15.8k')
  expect(lines[2]).toContain('  Heaviest steps of the work: 13.8k Bash "One"')
})

/** A session that read its handoff, worked until 264.6k and ran the skill to write its own; what its end shows once `edit` ran. */
async function toTheEnd (w: ReturnType<typeof reportWorld>, edit: () => unknown = () => {}) {
  await w.open()
  await w.respond(34_000, part(1, 11))
  await w.respond(136_200, { tool_name: 'Read', tool_input: { file_path: '/work/app/register.ts' } })
  await w.respond(174_400, described('Search the mod API types'))
  await w.respond(195_400, described('Run the tests'), {}, {})
  await w.respond(207_800, {})
  await w.respond(264_600)
  await w.skill('')
  await w.respond(269_000)
  w.pass(42 * MIN_MS)
  w.write(written(10))
  w.context.rateLimits = limitsAt(41.6, 83)
  w.context.cost = { usd: 112.4 }
  await edit()
  return (await w.end(274_400)).filter(isReport)
}
const ENDED = [
  'Session end: 274.4k tokens, 27% of the 1M window, in 42m 40s',
  '  Start 136.2k + work 128.4k + closing 9.8k',
  '  Heaviest steps of the work: 56.8k Bash ls · 38.2k Read register.ts · 21.0k Bash "Search the mod API types" · 12.4k Bash "Run the tests" and 2 more',
  '  Handoff written: 20261205-130000-bbbbbbbb.md, 280 KB (+56 KB), about 128k tokens, 10 lasting facts (+2)',
  '  The next session will start at about 161k tokens, 64.0k before its first context notice (224k)',
  '  5-hour limit 16% to 41%, weekly 80% to 83%, all sessions included; about 12.40 USD at API prices'
]

test('report: when the session wrote its handoff, the end of the turn shows what it was spent on', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  expect(await toTheEnd(w)).toEqual(ENDED)
  expect(w.asked.breakdowns).toBe(2)
  expect(w.told.every(note => note.startsWith('[context-guard]'))).toBe(true)
  expect([await w.end(275_000), await w.ask(), await w.respond(276_000), await w.end(277_000)].flat().filter(isReport)).toEqual([])
})

test('report: a handoff written again gets another report, whose closing begins when the skill ran again', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  await toTheEnd(w)
  w.write(written(11))
  expect(row(await w.end(280_000), 'Start')).toBe('Start 136.2k + work and closing 143.8k')
  await w.respond(290_000)
  await w.skill('another note')
  w.write(written(12), '20261205-140000-bbbbbbbb.md')
  const lines = await w.end(296_000)
  expect(row(lines, 'Start')).toBe('Start 136.2k + work 153.8k + closing 6.0k')
  expect(row(lines, 'Handoff')).toContain('20261205-140000-bbbbbbbb.md, 336 KB (+112 KB), about 153k tokens, 12 lasting facts (+4)')
  expect(w.asked.breakdowns).toBe(2)
})

test('report: a session that resumed nothing starts with its first response, and the skill that writes tells the size of the next one', { options: LARGE }, async ($, on) => {
  const w = reportWorld(on, $)
  delete w.files[CLAIMED]
  await w.begin('startup')
  await w.ask()
  await w.respond(26_000, described('One'))
  await w.respond(50_000)
  await w.skill('', 51_000)
  await w.respond(59_200)
  w.write(written(8))
  const lines = await w.end(60_000)
  expect(lines[1]).toBe('  Start 26.0k + work 24.0k + closing 10.0k')
  expect(lines[2]).toBe('  Heaviest steps of the work: 24.0k Bash "One"')
  expect(row(lines, 'Handoff')).toBe('Handoff written: 20261205-130000-bbbbbbbb.md, 224 KB, about 90k tokens, 8 lasting facts')
  expect(row(lines, 'The next')).toBe('The next session will start at about 123k tokens, 77.2k before its first context notice (200k)')
})

for (const [what, call] of [
  ['a Write', { tool_name: 'Write', tool_input: { file_path: `${FOLDER}/20261205-130000-bbbbbbbb.md` } }],
  ['an Edit', { tool_name: 'Edit', tool_input: { file_path: `${FOLDER}/20261205-130000-bbbbbbbb.md` } }],
  ['a command', { tool_input: { command: 'cat > handoff', description: 'Write it' } }]
] as const) {
  test(`report: without another run of the skill, the closing begins at ${what} that leaves the handoff new or changed`, REPORTS, async ($, on) => {
    const path = `${FOLDER}/20261205-130000-bbbbbbbb.md`
    const w = reportWorld(on, $)
    await w.open()
    await w.respond(34_000, part(1, 11))
    await w.respond(136_200, described('Work'))
    await w.respond(200_000, described('Look at the folder'))
    w.write('# Go on\n\n## Lasting facts\n- Uno nuevo.\n')
    const before = w.files[path]
    await w.respond(210_000, call)
    expect(w.files[path] === before).toBe(false) // the plugin wrote in it too
    await w.respond(220_000)
    await w.respond(225_000)
    const lines = (await w.end(230_000)).filter(isReport)
    expect(lines[1]).toBe('  Start 136.2k + work 73.8k + closing 20.0k')
    expect(lines[2]).toBe('  Heaviest steps of the work: 63.8k Bash "Work" · 10.0k Bash "Look at the folder"')
    // The next turns: what the plugin wrote after that call is no news, and a change of the handoff is.
    await w.ask()
    await w.respond(240_000)
    await w.respond(250_000)
    expect((await w.end(251_000)).filter(isReport)).toEqual([])
    await w.respond(260_000)
    w.write(`${w.files[path]}\n## Next step\nOther.\n`)
    await w.respond(270_000, call)
    expect((await w.end(271_500)).filter(isReport)[1]).toBe('  Start 136.2k + work 133.8k + closing 1.5k')
  })
}

test('report: a run of the skill to write is the beginning of the closing, also when a call writes the handoff later', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  await w.open()
  await w.respond(34_000, part(1, 11))
  await w.respond(136_200)
  await w.respond(200_000)
  await w.skill('')
  await w.respond(210_000)
  w.write(written(8))
  await w.respond(220_000, { tool_name: 'Write', tool_input: { file_path: `${FOLDER}/20261205-130000-bbbbbbbb.md` } })
  expect(row(await w.end(230_000), 'Start')).toBe('Start 136.2k + work 63.8k + closing 30.0k')
})

test('report: a handoff that no call was seen to write has its closing in the work, and says nothing of the next session', { options: LARGE }, async ($, on) => {
  const w = reportWorld(on, $)
  delete w.files[CLAIMED]
  await w.begin('startup')
  await w.ask()
  await w.respond(26_000)
  w.write('# Go on\n')
  await w.respond(30_000, { tool_name: 'Write', tool_input: {}, agent_id: 'a1' })
  const lines = await w.end(60_000)
  expect(lines[1]).toBe('  Start 26.0k + work and closing 34.0k')
  expect(row(lines, 'Handoff')).toBe('Handoff written: 20261205-130000-bbbbbbbb.md, 0.0 KB, about 0k tokens')
  expect(row(lines, 'The next')).toBe(undefined)
})

test('report: a run of the skill is a closing only when it is to write', { options: LARGE }, async ($, on) => {
  const w = reportWorld(on, $)
  // It says nothing of what it is for, and a handoff is read after it.
  await w.begin('startup')
  await w.ask()
  await w.respond(26_000)
  await w.skill('')
  await w.respond(33_200)
  await w.respond(34_000, part(1, 11))
  await w.respond(136_200)
  w.write(written(8))
  await w.respond(139_000)
  expect((await w.end(140_000))[1]).toBe('  Start 136.2k + work 2.8k + closing 1.0k')
  // It is to resume one, and there is none.
  await w.begin('clear', 'cccccccc-0000')
  await w.ask()
  await w.respond(26_000)
  await w.skill('resume')
  await w.respond(34_000)
  w.write(written(8))
  expect((await w.end(40_000))[1]).toBe('  Start 26.0k + work and closing 14.0k')
})

test('report: a compaction before the start report leaves none', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  await w.open()
  await w.respond(34_000, part(1, 11))
  await w.begin('compact')
  await w.respond(30_000, part(1, 11))
  expect([await w.respond(132_000), await w.end(133_000)].flat()).toEqual([])
})

test('report: a session that was compacted is told to the next one without its start', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  const claim = CLAIMED.replace('claimed-bbbbbbbb', 'claimed-cccccccc')
  w.files[claim] = written(8)
  await w.open()
  await w.respond(34_000, part(1, 11))
  await w.respond(136_200)
  await w.begin('compact')
  w.write(written(8))
  await w.end(50_000)
  await w.begin('clear', 'cccccccc-0000')
  await w.open()
  await w.respond(34_000, part(1, 11, claim))
  expect((await w.respond(136_200)).at(-1)).toBe('  The session before it: 50.0k tokens in 40s')
})

test('report: after a compaction the start is not shown again, and the end has no split', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  await w.open()
  await w.respond(34_000, part(1, 11))
  await w.respond(136_200, described('Before'))
  await w.respond(200_000)
  await w.begin('compact')
  const writes = w.asked.writes.length
  await w.begin('compact')
  expect(w.asked.writes.length).toBe(writes)
  await w.respond(40_000, part(1, 11))
  expect([await w.respond(100_000, described('After')), await w.respond(108_000)].flat()).toEqual([])
  await w.skill('')
  w.write(written(8))
  const lines = await w.end(110_000)
  expect(lines.slice(0, 3)).toEqual([
    'Session end: 110.0k tokens, 11% of the 1M window, in 40s', '  No start, work and closing: this is the size after a compaction',
    '  Heaviest steps of the work: 60.0k Read 20261220-120000-aaaaaaaa.claimed-b… · 8.0k Bash "After"'
  ])
})

for (const [what, edit, expected] of [
  ['another account', w => { w.files['/home/me/.claude.json'] = '{"oauthAccount":{"accountUuid":"two"}}' }, '5-hour limit 41%, weekly 83%, all sessions included; about 12.40 USD at API prices'],
  ['another reset', w => { w.context.rateLimits = limitsAt(5, 83, { ...WINDOW, five: '2026-12-05T19:00:00.000Z' }) }, '5-hour limit 5%, weekly 80% to 83%, all sessions included; about 12.40 USD at API prices'],
  ['a window that is over', w => { w.pass(3 * 60 * MIN_MS) }, 'weekly 80% to 83%, all sessions included; about 12.40 USD at API prices'],
  ['no usage', w => { w.context.rateLimits = [] }, 'about 12.40 USD at API prices'],
  ['a model without a price', w => { w.context.cost = { usd: 112.4, hasUnknownPrice: true } }, '5-hour limit 16% to 41%, weekly 80% to 83%, all sessions included'],
  ['a cost below a cent', w => { w.context.cost = { usd: 100.009 } }, '5-hour limit 16% to 41%, weekly 80% to 83%, all sessions included'],
  ['a cost that began anew', w => { w.context.cost = { usd: 3 } }, '5-hour limit 16% to 41%, weekly 80% to 83%, all sessions included']
] as [string, (w: ReturnType<typeof reportWorld>) => void, string][]) {
  test(`report: the usage at the end, with ${what}`, REPORTS, async ($, on) => {
    const w = reportWorld(on, $)
    expect((await toTheEnd(w, () => edit(w))).at(-1)).toBe(`  ${expected}`)
  })
}

test('report: a usage that is not known at the first prompt counts from the first response that tells it', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  w.context.rateLimits = []
  await w.begin('startup')
  await w.ask()
  w.context.rateLimits = limitsAt(20, 80)
  await w.respond(26_000)
  w.context.rateLimits = limitsAt(30, 81)
  w.write(written(8))
  expect(row(await w.end(27_000), '5-hour')).toContain('5-hour limit 20% to 30%, weekly 80% to 81%')
})

test('report: a failed call, one with a long description, and a message name their steps, and no control character gets out', { options: LARGE }, async ($, on) => {
  const w = reportWorld(on, $)
  await w.begin('startup')
  await w.ask()
  await w.respond(26_000, described('\u001b[31mRed\u0007\n\u202etext\u001b[0m'))
  await w.fail(30_000, { tool_name: 'Bash', tool_input: { command: 'npm\ttest\n--all' } })
  await w.respond(36_000, described('A description that is much longer than what fits in a row'))
  await w.end(43_000)
  await w.ask()
  await w.fail(48_000, { tool_name: 'Bash', tool_input: {}, agent_id: 'a1' }) // a size that only the subagent brings is not looked at
  await w.end(51_000)
  await w.end(56_000) // another plugin made the model go on
  w.write(written(8), '20261205-\u001b[2J-bbbbbbbb.md')
  const lines = await w.end(56_500)
  expect(row(lines, 'Heaviest')).toBe(
    'Heaviest steps of the work: 8.0k last reply and your message · 7.0k Bash "A description that is much longe…" · 6.0k Bash npm test --all · 5.0k no tool call · 4.0k Bash "[31mRed text [0m"')
  expect(row(lines, 'Handoff')).toContain('Handoff written: 20261205- [2J-bbbbbbbb.md, ')
  for (const line of lines) expect(/\p{C}/u.test(line)).toBe(false)
})

test('report: nothing is of a subagent', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  await w.open()
  const { reads } = w.asked
  const agent_id = 'a1'
  await w.respond(34_000, { ...part(1, 11), agent_id })
  await w.fail(35_000, { tool_name: 'Bash', tool_input: {}, agent_id })
  expect(w.asked.reads).toBe(reads)
  expect(await w.respond(136_200)).toEqual([])
})

test('report: it is the same inside a box', REPORTS, async ($, on) => {
  const w = reportWorld(on, $, { env: { AGENT_BOX: 'srt-1' } })
  expect(await toTheEnd(w)).toEqual(ENDED)
})

test('report: with `showReport` off, nothing is shown, kept or broken down', { options: { ...LARGE, showReport: false } }, async ($, on) => {
  const w = reportWorld(on, $)
  let failures = 0
  expect(await toTheEnd(w, () => { failures++ })).toEqual([])
  await w.begin('compact')
  await w.fail(20_000, {})
  expect([failures, w.asked]).toEqual([1, { breakdowns: 0, reads: 0, writes: [] }])
})

test('report: it moves no limit, keeps its state with the conversation, and writes only what changed', { options: LARGE }, async ($, on) => {
  const w = reportWorld(on, $)
  await w.open()
  await w.respond(34_000, part(1, 11))
  await w.respond(180_000)
  const { writes } = w.asked
  const count = writes.length
  expect(new Set(writes.map(write => JSON.stringify(write)))).toEqual(new Set(['["handoff","report","transcript"]', '["handoff","start","transcript"]']))
  for (const tokens of [181_000, 190_000, 199_999]) expect(await w.end(tokens)).toEqual([])
  expect(await w.end(200_000)).toEqual(['Context ~200k tokens (warning at 200k). Plan a /handoff at the end of the current task.'])
  expect(writes.length).toBe(count)
})

test('report: the context is broken down three times in a session at most', REPORTS, async ($, on) => {
  const w = reportWorld(on, $)
  await w.open()
  for (let i = 0; i < 4; i++) await w.skill('resume')
  expect(w.asked.breakdowns).toBe(3)
})

for (const [what, broken] of [
  ['cannot break the context down', 'breakdown'], ['cannot show a line', 'log'], ['cannot read what is kept', 'state.get'],
  ['cannot keep anything', 'state.set'], ['takes no write', 'every write']
] as const) {
  test(`report: an engine that ${what} costs no note to the model and no text to the skill, and is told only in the debug log`, { options: LARGE }, async ($, on) => {
    const w = reportWorld(on, $, { broken })
    await w.open()
    expect((await $.skill.prompt(resuming(''))).text).toContain(`d='${FOLDER}'`)
    await w.respond(34_000, part(1, 11))
    w.context.tokens = 200_000
    const call = { tool_name: 'Bash', tool_input: {}, tool_response: '', tool_use_id: 't', session_id: 'bbbbbbbb-0000' }
    expect((await $.classic.PostToolUse(call as never)).additionalContext?.[0]).toContain('~200k tokens (warning at 200k)')
    w.write(written(8))
    const lines = await w.end(201_000)
    // Without a breakdown there are reports still, with what is known. Without what is kept there is none, or each look would show it.
    expect(lines.filter(isReport).length).toBe(broken === 'breakdown' ? 9 : 0)
    expect(lines.length).toBe(broken === 'breakdown' ? 10 : broken === 'log' ? 0 : 1)
    if (broken !== 'log') expect(w.context.debug!.length > 0 && w.context.debug!.every(line => line.startsWith('Session report: '))).toBe(true)
  })
}

test('report: its work is done one at a time, and an error in it goes to the debug log or, when that fails too, nowhere', async () => {
  const guard = { reports: { isNew: false, steps: { calls: [], pages: 0, others: 0, list: [] }, breakdowns: 0, last: Promise.resolve() } }
  const done: string[] = []
  const log = (text: string, options?: object) => { done.push(`${text} ${JSON.stringify(options)}`) }
  const work = (name: string) => async () => {
    done.push(`${name} begins`)
    for (let i = 0; i < 9; i++) await Promise.resolve()
    done.push(`${name} ends`)
    if (name === 'a') throw new Error('EIO')
  }
  await Promise.all(['a', 'b'].map(name => report({ ui: { log } } as never, guard, work(name))))
  expect(done.filter(line => !line.startsWith('Session'))).toEqual(['a begins', 'a ends', 'b begins', 'b ends'])
  expect(done.filter(line => line.startsWith('Session'))).toEqual(['Session report: Error: EIO {"to":"debug"}'])
  await report({ ui: { log () { throw new Error('closed') } } } as never, guard, work('a'))
  await report({} as never, {}, work('c')) // with the reports off
  expect(done.at(-1)).toBe('a ends')
})
