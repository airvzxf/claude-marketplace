import type { SessionContextBreakdown } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import {
  closingAt, compacted, endRows, isAllRead, isResumeRun, loadedOf, NO_REPORT, NO_STEPS, questionsForLater, reportIn, seenAt, sizeText, startOf, startRows,
  type Stats, statsOf, stepAt, stepName, type Steps, timeText, windowText
} from './report'
import type { Loaded, Report } from '../types'

const NOW = Date.parse('2026-12-27T12:00:00.000Z')
const FIVE = NOW + 3_600_000
const WEEK = NOW + 50 * 3_600_000
const windowsAt = (five: number, week: number) => [{ kind: 'five_hour', percent: five, resetsAt: FIVE }, { kind: 'seven_day', percent: week, resetsAt: WEEK }]
const LOADED: Loaded = {
  total: 25_016,
  parts: { system_prompt: 3700, system_tools: 9200, mcp_tools: 200, mcp_instructions: 90, custom_agents: 0, memory_files: 6600, skills: 2700, messages: 2612 },
  plugins: { 'second-opinion': 600, handoff: 340, meter: 580, 'agent-box': 400 },
  skills: 7,
  tools: 2
}
const CLAIMED: Stats = { file: '20261227-064000-286c08d3.claimed-1bb03656.md', bytes: 212_100, lines: 542, facts: 451, factBytes: 201_500 }
const LIMITS = { warn: 200_000, hard: 250_000, largeWarn: 350_000, largeHard: 400_000 }

/** The start report of the README, with other figures. */
const startWith = (over: Partial<Parameters<typeof startRows>[0]> = {}) => startRows({
  tokens: 136_200, window: 1_000_000, limits: LIMITS, report: { loaded: LOADED, skillTokens: 8228 }, claimed: [CLAIMED], read: 96_100, others: 0, isWhole: true,
  ms: 100_000, at: NOW, windows: windowsAt(16.9, 80), questions: [], ...over
})
const START = [
  'Session start: 136.2k tokens, 14% of the 1M window; 63.8k left before the first context notice (200k)',
  '  Loaded before the first prompt: 25.0k (system 3.7k, tools 9.2k, MCP 0.3k, CLAUDE.md and memory 6.6k, skills 2.7k, hooks and other notes 2.6k)',
  '  Of that, plugins: 1.9k in 7 skills and 2 MCP tools (agent-box 0.4k, handoff 0.3k, meter 0.6k, second-opinion 0.6k)',
  '  The handoff skill and the prompt: 8.2k',
  '  Reading the handoff: 96.1k = 20261227-064000-286c08d3.md, 212 KB, 542 lines, 451 lasting facts (95% of the file)',
  '  Other steps until here: 6.9k',
  '  In 1m 40s; 5-hour limit 16%, weekly 80%'
]

test('report: the start report, whole', async () => {
  expect(startWith()).toEqual(START)
  const before = { session: 'x', start: 132_100, tokens: 274_400, ms: 2_590_000 }
  expect(startWith({ before })).toEqual([...START, '  The session before it: 132.1k to 274.4k tokens in 43m 10s'])
  expect(startWith({ before: { ...before, start: undefined } }).at(-1)).toBe('  The session before it: 274.4k tokens in 43m 10s')
})

test('report: a row without a figure that is known, or whose figure would be a zero, is left out of the start report', async () => {
  const [head, loaded, plugins, skill, reading, , time] = START
  expect(startWith({ tokens: 129_400 }).slice(1)).toEqual([loaded, plugins, skill, reading, time]) // 56 tokens of other steps
  expect(startWith({ report: { loaded: { ...LOADED, plugins: {}, skills: 0, tools: 0 } }, tokens: 121_150 }).slice(1)).toEqual([loaded, reading, time])
  expect(startWith({ report: {} })).toEqual([head, reading, '  What was loaded, and other steps until here: 40.1k', time])
  expect(startWith({ windows: [] }).at(-1)).toBe('  In 1m 40s')
  expect(startWith({ claimed: [{ ...CLAIMED, facts: 0, factBytes: 0 }] })[4]).toBe('  Reading the handoff: 96.1k = 20261227-064000-286c08d3.md, 212 KB, 542 lines')
})

test('report: one plugin, one skill, and a category of a later engine', async () => {
  const one = { total: 5000, parts: { system_prompt: 4000, magic: 1000, custom_agents: 40 }, plugins: { handoff: 300, tiny: 9 }, skills: 1, tools: 0 }
  expect(startWith({ report: { loaded: one } }).slice(1, 3)).toEqual([
    '  Loaded before the first prompt: 5.0k (system 4.0k, other 1.0k)', '  Of that, plugins: 0.3k in 1 skill (handoff 0.3k)'
  ])
})

test('report: the start report says how many other calls are in the size of the handoff, and whether it comes late', async () => {
  const [head, , , , reading] = START
  const row = (over: object) => startWith(over)[4]!.replace(/2026.*/, '')
  expect([0, NaN].map(others => startWith({ others })[4])).toEqual([reading, reading])
  expect(row({ others: 1 })).toBe('  Reading the handoff: 96.1k with 1 other call = ')
  expect(row({ others: 2 })).toBe('  Reading the handoff: 96.1k with 2 other calls = ')
  expect(row({ others: 2, isWhole: false })).toBe('  Reading the handoff: 96.1k with 2 other calls, only the part read with the Read tool; ')
  for (const read of [96_100, undefined]) expect(startWith({ read, isWhole: false })[0]).toBe(head!.replace('Session start', 'Session so far'))
  expect(startWith({ report: { loaded: { ...LOADED, total: 60, parts: {} } } })[1]).toBe('  Loaded before the first prompt: 0.1k (other 0.1k)')
})

test('report: the start report counts to the lowest limit that is on', async () => {
  const head = (limits: object, tokens = 136_200) => startWith({ tokens, limits: { ...LIMITS, ...limits } })[0]!.split('; ')[1]
  expect(head({ warn: 0 })).toBe('113.8k left before the first context notice (250k)')
  expect(head({ warn: 0, hard: 0, largeWarn: 0, largeHard: 0 })).toBe(undefined)
  expect([head({}, 199_999), head({}, 200_000)]).toEqual(['0.0k left before the first context notice (200k)', 'past the first context notice (200k)'])
})

/** A handoff with these open questions, each one with a line of its own below it. */
const asking = (alone: string | undefined, ...questions: string[]) => ['# Go on', '', ...alone === undefined ? [] : [`- Continue alone: ${alone}`], '',
  '## Open questions', ...questions.length ? questions.flatMap((text, i) => [`- **Q${i + 1}** (blocks: nothing): ${text}`, '  - Options: A) sí · B) no']) : ['None'],
  '', '## Next step', 'Task 2.'].join('\n')
const LOGO = ['¿Cómo se cobra el envío?', '¿En qué inglés va el menú?', 'Qué estilo quiere la dueña para el logo.']
const later = (...handoffs: string[]) => questionsForLater(handoffs).map(({ id, text }) => `${id} ${text}`)

test('report: the questions left for later are the open ones of the handoffs that could go on alone', async () => {
  const all = LOGO.map((text, i) => `Q${i + 1} ${text}`)
  expect(later(asking('yes', ...LOGO))).toEqual(all)
  expect(later(asking('**yes** (task 2 was asked for)', ...LOGO))).toEqual(all)
  expect([asking('no (Q1)', ...LOGO), asking('yes | no (<why>)', ...LOGO), asking(undefined, ...LOGO), asking('yes')].flatMap(text => later(text))).toEqual([])
  expect(later(asking('yes', ...LOGO).replace('B) no', 'B) no\n  → Answer: A'))).toEqual(all.slice(1))
  expect(later(asking('yes', LOGO[0]!).replace('B) no', 'B) no\n  → Respuesta: A'))).toEqual([])
  // Several handoffs, one after another, each one with its own `yes` or `no`.
  expect(later(asking('yes', ...LOGO), asking('no', 'Not this one?'), asking('yes', 'The last one?'))).toEqual([...all, 'Q1 The last one?'])
})

test('report: the row of the questions left for later comes after the time, and only when there are some', async () => {
  const row = '  Open questions: 3, left for later unless the next step waits on one; say so to have them now: Q1 ¿Cómo se cobra el envío? · ' +
    'Q2 ¿En qué inglés va el menú? · Q3 Qué estilo quiere la dueña para el logo.'
  const questions = questionsForLater([asking('yes', ...LOGO)])
  expect(startWith({ questions })).toEqual([...START, row])
  const before = { session: 'x', start: 132_100, tokens: 274_400, ms: 2_590_000 }
  expect(startWith({ questions, before })).toEqual([...START, row, '  The session before it: 132.1k to 274.4k tokens in 43m 10s'])
})

test('report: six questions left for later are told at most, each one cut, and none controls the terminal', async () => {
  const list = (...questions: string[]) => startWith({ questions: questionsForLater([asking('yes', ...questions)]) }).at(-1)!
  const many = (count: number) => list(...Array.from({ length: count }, (_, i) => `n${i + 1}?`))
  const six = 'Q1 n1? · Q2 n2? · Q3 n3? · Q4 n4? · Q5 n5? · Q6 n6?'
  expect(many(1)).toBe('  Open questions: 1, left for later unless the next step waits on one; say so to have them now: Q1 n1?')
  expect(many(6)).toBe(`  Open questions: 6, left for later unless the next step waits on one; say so to have them now: ${six}`)
  expect(many(8)).toBe(`  Open questions: 8, left for later unless the next step waits on one; say so to have them now: ${six} · and 2 more`)
  expect(list('é'.repeat(60), '🙂'.repeat(61))).toContain(`: Q1 ${'é'.repeat(60)} · Q2 ${'🙂'.repeat(59)}…`)
  // Cut after the characters of control are out: they take no room, and none is left.
  const wild = list(`\u001b[31mRed\u001b[0m\u0007 or\tblue? ${'x'.repeat(60)}`)
  expect(wild).toContain(`: Q1 ${'[31mRed [0m or blue? '.padEnd(59, 'x')}…`)
  expect(/\p{Cc}/u.test(wild)).toBe(false)
})

const STEPS: Steps = {
  ...NO_STEPS, tokens: 274_400, from: 33_244,
  list: [
    ['Bash "Before the start"', 90_000, 136_200], ['Read register.ts', 38_200, 174_400], ['Bash ls', 1000, 175_400], ['Edit a.ts', 5000, 180_400],
    ['Bash "Search the mod API types"', 21_000, 201_400], ['Bash "Run the tests" and 2 more', 12_400, 213_800], ['last reply and your message', 6000, 219_800],
    ['Write b.ts', 7000, 264_600], ['Write handoff.md', 9000, 273_600]
  ].map(([name, tokens, at]) => ({ name, tokens, at })) as Steps['list']
}
const REPORT: Report = {
  loaded: LOADED, skillTokens: 8228, closing: 264_600, usage: { account: 'one', windows: windowsAt(16.9, 80), cost: 3 },
  started: { tokens: 136_200, handoffs: 1, bytes: 212_100, facts: 451, read: 96_100 }
}
const WRITTEN: Stats = { file: '20261227-113000-1bb03656.md', bytes: 218_000, lines: 560, facts: 459, factBytes: 207_000 }
const endWith = (over: Partial<Parameters<typeof endRows>[0]> = {}) => endRows({
  tokens: 274_400, window: 1_000_000, limits: LIMITS, usual: 136_000, largest: 300_000, report: REPORT, first: 33_244, steps: STEPS, written: WRITTEN,
  ms: 2_590_000, at: NOW, windows: windowsAt(41, 83.4), account: 'one', cost: 15.4, ...over
})
const END = [
  'Session end: 274.4k tokens, 27% of the 1M window, in 43m 10s',
  '  Start 136.2k + work 128.4k + closing 9.8k',
  '  Heaviest steps of the work: 38.2k Read register.ts · 21.0k Bash "Search the mod API types" · 12.4k Bash "Run the tests" and 2 more · 7.0k Write b.ts · 6.0k last reply and your message',
  '  Handoff written: 20261227-113000-1bb03656.md, 218 KB (+5.9 KB), about 99k tokens, 459 lasting facts (+8)',
  '  The next session will start at about 132k tokens, 68.0k before its first context notice (200k)',
  '  5-hour limit 16% to 41%, weekly 80% to 83%, all sessions included; about 12.40 USD at API prices'
]

test('report: the end report, whole', async () => {
  expect(endWith()).toEqual(END)
})

test('report: the next session has the limits of its own start', async () => {
  const next = (over: object) => endWith({ written: { ...WRITTEN, bytes: 300_000 }, ...over })[4]
  expect(next({})).toBe('  The next session will start at about 169k tokens, 64.0k before its first context notice (233k)')
  expect(next({ usual: 0 })).toBe('  The next session will start at about 169k tokens, 30.8k before its first context notice (200k)')
  expect(next({ largest: 140_000 })).toBe('  The next session will start at about 169k tokens, 34.8k before its first context notice (204k)')
  expect(next({ limits: { warn: 0, hard: 0, largeWarn: 0, largeHard: 0 } })).toBe('  The next session will start at about 169k tokens')
  for (const lost of ['loaded', 'skillTokens']) expect(endWith({ report: { ...REPORT, [lost]: undefined } }).some(line => line.includes('next session'))).toBe(false)
})

test('report: the new handoff is measured as the one that was read, and compared with it only when it was one', async () => {
  const started = REPORT.started!
  const row = (now: object, over: object = {}) => endWith({ report: { ...REPORT, started: { ...started, ...now } }, ...over })[3]!.replace(/.*56\.md, /, '')
  expect(row({ handoffs: 2 })).toBe('218 KB, about 99k tokens, 459 lasting facts')
  expect(row({ read: undefined })).toBe('218 KB (+5.9 KB), about 87k tokens, 459 lasting facts (+8)')
  expect(row({ read: 0 })).toContain('about 87k tokens')
  // A text has from 1.5 to 5 bytes in a token: outside, the reading had something else, or was not of all of it.
  expect([141_401, 141_400, 42_420, 42_419].map(read => /about (\d+)k/.exec(row({ read }))?.[1])).toEqual(['87', '145', '44', '87'])
  expect(row({ bytes: 1_300_000, facts: 460, read: undefined })).toBe('218 KB (-1.1 MB), about 87k tokens, 459 lasting facts (-1)')
  expect(row({ bytes: 217_990, facts: 459, read: undefined })).toBe('218 KB, about 87k tokens, 459 lasting facts')
  expect(row({}, { written: { ...WRITTEN, facts: 0 } })).toBe('218 KB (+5.9 KB), about 99k tokens')
})

test('report: the parts of the end are only those that are known and add up', async () => {
  const split = (over: object, more: object = {}) => endWith({ report: { ...REPORT, ...over }, ...more })[1]
  expect(split({ closing: undefined })).toBe('  Start 136.2k + work and closing 138.2k')
  expect(split({ closing: 136_210 })).toBe('  Start 136.2k + closing 138.2k')
  expect(split({ closing: 100_000 })).toBe('  Start 136.2k + work and closing 138.2k') // before the start
  expect(split({ closing: 280_000 })).toBe('  Start 136.2k + work and closing 138.2k') // before a rewind
  expect(split({ started: undefined })).toBe('  Start 33.2k + work 231.4k + closing 9.8k')
  expect(split({ isCompacted: true })).toBe('  No start, work and closing: this is the size after a compaction')
  expect(split({}, { tokens: 100_000 })).toContain('Heaviest steps')
  expect(split({ started: undefined }, { first: undefined })).toContain('Heaviest steps')
})

test('report: the heaviest steps are five of the work, and say when the first ones were lost', async () => {
  const row = (over: Partial<Steps>, report: object = {}) => endWith({ steps: { ...STEPS, ...over }, report: { ...REPORT, ...report } })[2]
  expect(row({}, { closing: undefined })).toContain(' · 9.0k Write handoff.md · 7.0k Write b.ts')
  expect(row({ from: 150_000 })).toContain('  Heaviest steps of the work (since the plugin was reloaded): 38.2k')
  expect(row({ from: 150_000, isAnew: true })).toContain('  Heaviest steps of the work: 38.2k')
  expect(row({ from: 136_200 })).toContain('  Heaviest steps of the work: 38.2k')
  expect(row({ list: [] })).toBe(END[3])
})

test('report: only the usage of both moments is compared, and an account is not compared with another', async () => {
  const row = (over: object, usage: object = {}) => endWith({ report: { ...REPORT, usage: { ...REPORT.usage!, ...usage } }, ...over }).at(-1)
  expect(row({ account: 'two' })).toBe('  5-hour limit 41%, weekly 83%, all sessions included; about 12.40 USD at API prices')
  expect(row({}, { windows: [{ kind: 'five_hour', percent: 90, resetsAt: FIVE - 3_600_000 }, windowsAt(0, 80)[1]] })).toContain('  5-hour limit 41%, weekly 80% to 83%,')
  expect(row({}, { windows: [] })).toContain('  5-hour limit 41%, weekly 83%,')
  expect(row({ windows: [windowsAt(0, 83)[1]!, { kind: 'five_hour', percent: 7 }] })).toContain('  5-hour limit 7%, weekly 80% to 83%,')
  expect(row({ at: FIVE })).toContain('  weekly 80% to 83%,')
  expect(row({ cost: 3.009 })).toBe('  5-hour limit 16% to 41%, weekly 80% to 83%, all sessions included')
  expect(row({}, { cost: undefined })).toBe('  5-hour limit 16% to 41%, weekly 80% to 83%, all sessions included')
  expect(row({ windows: [] })).toBe('  about 12.40 USD at API prices')
  expect(row({ windows: windowsAt(16.2, 80.9), cost: undefined })).toBe('  5-hour limit 16%, weekly 80%, all sessions included')
  expect(row({ windows: [], cost: undefined })).toBe(END[4])
})

test('report: sizes, windows and times', async () => {
  expect([1_000_000, 200_000, 1_500_000].map(windowText)).toEqual(['1M', '200k', '1.5M'])
  expect([0, 402, 5900, 9949, 9950, 212_400, 999_499, 999_500, 1_240_000].map(sizeText))
    .toEqual(['0.0 KB', '0.4 KB', '5.9 KB', '9.9 KB', '10 KB', '212 KB', '999 KB', '1.0 MB', '1.2 MB'])
  expect([-5, 0, 40_400, 59_600, 100_000, 2_590_000, 3_599_600, 7_500_000, 90_000_000].map(timeText))
    .toEqual(['0s', '0s', '40s', '1m 0s', '1m 40s', '43m 10s', '1h 0m', '2h 5m', '25h 0m'])
})

test('report: the name of a step', async () => {
  const name = (tool_name: string | undefined, tool_input?: unknown) => stepName({ session_id: 'x', tool_name, tool_input })
  expect(name(undefined)).toBe(undefined)
  for (const tool of ['Read', 'Edit', 'Write']) expect(name(tool, { file_path: '/work/app/a b.ts', description: 'no' })).toBe(`${tool} a b.ts`)
  expect(name('Read', { file_path: 'C:\\work\\a.ts' })).toBe('Read a.ts')
  expect(name('Bash', { command: 'npm test', description: 'Run the tests' })).toBe('Bash "Run the tests"')
  expect(name('Bash', { command: ' npm\n\ttest  --all\n' })).toBe('Bash npm test --all')
  expect(name('Agent', { description: 'Review the diff', prompt: 'no' })).toBe('Agent "Review the diff"')
  expect(name('Skill', { skill: 'handoff:handoff' })).toBe('Skill handoff:handoff')
  expect(name('mcp__meter__ask', { description: 'no', file_path: '/no' })).toBe('mcp__meter__ask')
  for (const input of [undefined, null, 'x', {}, { file_path: 7, description: ['x'], command: {}, skill: null }]) {
    for (const tool of ['Read', 'Bash', 'Agent', 'Skill']) expect(name(tool, input)).toBe(tool)
  }
})

test('report: the name of a step has 40 characters at most, and none that controls a terminal', async () => {
  const name = (tool_name: string, tool_input: object) => stepName({ session_id: 'x', tool_name, tool_input })!
  const long = name('Bash', { description: '😀'.repeat(60) })
  expect(long).toBe(`Bash "${'😀'.repeat(32)}…"`)
  expect([...long].length).toBe(40)
  for (const [tool, input] of [['Read', { file_path: `/${'a'.repeat(300)}` }], ['Bash', { command: 'a '.repeat(3000) }], ['mcp__'.repeat(20), {}]] as const) {
    expect([...name(tool, input)].length).toBe(40)
    expect(name(tool, input).endsWith('…')).toBe(true)
  }
  expect(name('Bash', { description: 'a\u001b]0;x\u0007b\u0000\r\n\u2028c\u202e\u200b\u0085d' })).toBe('Bash "a ]0;x b c d"')
  expect(name('Read', { file_path: '/x/\u001b[2J.ts' })).toBe('Read [2J.ts')
})

test('report: a step is what the size grew, with the calls right before it', async () => {
  let steps = NO_STEPS
  const look = (tokens: number, call?: string, more = {}) => { steps = stepAt(steps, tokens, { call, ...more }) }
  look(30_000, 'a')
  look(30_000, 'b')
  look(30_000, 'c')
  look(45_000, 'd')
  look(46_000)
  look(46_000, undefined, { isPrompt: true })
  look(48_000)
  look(48_000)
  look(50_000, 'e')
  look(50_999, 'f', { isPrompt: true }) // too small to tell; and the person wrote while it ran
  look(54_000)
  expect(steps).toEqual({
    tokens: 54_000, calls: [], pages: 0, others: 0, hasPrompt: false, isReading: undefined, from: 30_000, isAnew: false,
    list: [
      { name: 'a and 2 more', tokens: 15_000, at: 45_000 }, { name: 'd', tokens: 1000, at: 46_000 }, { name: 'last reply and your message', tokens: 2000, at: 48_000 },
      { name: 'no tool call', tokens: 2000, at: 50_000 }, { name: 'f', tokens: 3001, at: 54_000 }
    ]
  })
  look(20_000, 'g') // compacted, or rewound
  expect(steps).toMatchObject({ tokens: 20_000, calls: ['g'], from: 20_000, isAnew: true, list: [] })
  look(22_000)
  expect(steps).toMatchObject({ tokens: 22_000, calls: [], from: 20_000, isAnew: true, list: [{ name: 'g', tokens: 2000, at: 22_000 }] })
})

test('report: the calls that are in the size of a reading, and read something else', async () => {
  const [page, other] = [{ call: 'Read', isPage: true, isReading: true }, { call: 'Bash', isReading: false }]
  const after = (...looks: (readonly [number, object])[]) => looks.reduce((steps, [tokens, look]) => stepAt(steps, tokens, look), NO_STEPS).others
  const closed = [9000, { isReading: false }] as const
  expect(after([1000, page], closed)).toBe(0)
  expect(after([1000, other], [1000, page], [1000, other], [1000, page], closed)).toBe(2) // whichever ends first
  expect(after([1000, other], [2000, page], [3000, other], closed)).toBe(0)
  expect(after([1000, page], [1000, other], [2000, page], [2000, other], closed)).toBe(2)
  expect(after([1000, page], [2000, { call: 'Failed' }], closed)).toBe(1) // nobody knows whether the reading is open: it is
  expect(after([1000, page], [1000, other])).toBe(0) // not in the size yet
  expect(after([5000, page], [5000, other], [1000, {}])).toBe(0) // the size went down, and nothing was added
})

test('report: the closing begins at the first call that wrote the handoff, unless the skill ran for it', async () => {
  const started = REPORT.started!
  expect(closingAt({}, 9000)).toEqual({ closing: 9000 })
  expect(closingAt(REPORT, 270_000)).toBe(REPORT)
  expect(closingAt({ started, closing: started.tokens }, 270_000).closing).toBe(started.tokens)
  expect(closingAt({ started, closing: started.tokens - 1 }, 270_000)).toEqual({ started, closing: 270_000 }) // it ran to resume
  const small: Report = { started, closing: 60_000, isCompacted: true }
  expect(closingAt(small, 70_000)).toBe(small)
})

test('report: what the session started with', async () => {
  expect([startOf(REPORT, 9), startOf({}, 9), startOf({ ...REPORT, isCompacted: true }, 9)]).toEqual([136_200, 9, undefined])
})

test('report: the size of the skill is that of the first response after it, less what was there', async () => {
  const at = (report: Report, tokens: number, isSkill = false) => seenAt(report, tokens, [], isSkill)
  expect(at({ skill: { before: 25_016 } }, 33_244)).toEqual({ skillTokens: 8228 })
  const pending: Report = { skill: { before: 91_000, at: 90_000 } }
  expect(at(pending, 90_000)).toBe(pending)
  expect(at(pending, 90_500, true)).toEqual({ skill: { before: 91_000, at: 90_500 } }) // its own response, that came late
  expect(at(pending, 99_200)).toEqual({ skillTokens: 8200 })
  expect(at(pending, 80_000)).toEqual({}) // rewound: nobody knows
  expect(at(REPORT, 300_000)).toBe(REPORT)
})

test('report: the usage of the start is the first one known', async () => {
  const usage = { account: 'one', windows: [], cost: 3 }
  expect(seenAt({ usage }, 9, windowsAt(1, 2), false)).toEqual({ usage: { ...usage, windows: windowsAt(1, 2) } })
  for (const report of [{ usage }, {}]) expect(seenAt(report, 9, [], false)).toBe(report)
  expect(seenAt(REPORT, 9, windowsAt(1, 2), false)).toBe(REPORT)
})

test('report: a compaction leaves nothing half measured', async () => {
  const after = compacted({ ...REPORT, skill: { before: 9 } })
  const { closing, ...others } = REPORT
  expect(after).toEqual({ ...others, isCompacted: true })
  expect(compacted(after)).toBe(after)
  expect(compacted({ ...after, closing: 9 })).toEqual(after)
})

test('report: only a run whose arguments begin with `resume` is to resume', async () => {
  for (const [args, is] of [['resume', true], ['resume /a/b.md unattended', true], [' resume --forced', true], ['', false], ['do not resume', false], ['resumed work', false]] as const) {
    expect(isResumeRun(`# Session handoff\n\nArguments: \`${args}\`\n\nresume`)).toBe(is)
  }
})

test('report: what a handoff has', async () => {
  const text = '# Título\n\n## Lasting facts\n- F1 [2026-12-20 aaaaaaaa] Uno\n  - F9 no es otro\n- **F2** [2026-12-20 aaaaaaaa] Dos ñ\n- retired F3: ya no\n- nuevo\n\n## Key files\n- F4 no\n\n\n'
  const { file, bytes, lines, facts, factBytes } = statsOf('a.md', text)
  expect([file, bytes, lines, facts]).toEqual(['a.md', new TextEncoder().encode(text).length, 11, 3])
  expect(factBytes).toBe(new TextEncoder().encode(text.slice(text.indexOf('- F1'), text.indexOf('\n\n## Key'))).length)
  expect(statsOf('b.md', '# Only\n')).toEqual({ file: 'b.md', bytes: 7, lines: 1, facts: 0, factBytes: 0 })
})

test('report: all of the claimed handoffs is read when the last line of each one was', async () => {
  const other = { ...CLAIMED, file: 'other', lines: 10 }
  const isRead = (read: Record<string, number>, lines?: Record<string, number>) => isAllRead([CLAIMED, other], { first: 1, added: 1, read, ...lines && { lines } })
  expect(isRead({ [CLAIMED.file]: 542, other: 11 })).toBe(true)
  expect(isRead({ [CLAIMED.file]: 0, other: 10 })).toBe(true) // the engine did not say the lines
  for (const read of [{ [CLAIMED.file]: 541, other: 10 }, { [CLAIMED.file]: 542 }, {}]) expect(isRead(read as Record<string, number>)).toBe(false)
  // What the engine said counts more than the lines of now.
  expect(isRead({ [CLAIMED.file]: 540, other: 10 }, { [CLAIMED.file]: 540 })).toBe(true)
  expect(isRead({ [CLAIMED.file]: 542, other: 10 }, { [CLAIMED.file]: 543 })).toBe(false)
})

test('report: what is kept of the breakdown', async () => {
  const breakdown = {
    totalTokens: 1000,
    categories: [
      { id: 'skills', kind: 'used', tokens: 300 }, { id: 'messages', kind: 'used', tokens: 600 }, { kind: 'used', tokens: 100 },
      { id: 'free_space', kind: 'free', tokens: 9000 }, { id: 'mcp_tools_deferred', kind: 'deferred', tokens: 70 }, { id: 'autocompact_buffer', kind: 'buffer', tokens: 80 }
    ],
    mcpTools: [
      { serverName: 'plugin:meter:ledger', tokens: 20, isLoaded: true }, { serverName: 'plugin:meter:ledger', tokens: 30, isLoaded: false },
      { serverName: 'mine', tokens: 40, isLoaded: true }
    ],
    skills: { skillFrontmatter: [{ pluginName: 'meter', tokens: 5 }, { pluginName: 'constructor', tokens: 6 }, { tokens: 7 }] }
  } as unknown as SessionContextBreakdown
  const loaded = loadedOf(breakdown)
  expect(loaded).toEqual({ total: 1000, parts: { skills: 300, messages: 600 }, plugins: { meter: 25, constructor: 6 }, skills: 2, tools: 1 } as never)
  expect(reportIn({ loaded })).toEqual({ loaded })
  expect(loadedOf({ ...breakdown, skills: undefined, mcpTools: [] })).toEqual({ ...loaded, plugins: {}, skills: 0, tools: 0 })
})

test('report: what was kept counts only with the shape of a report', async () => {
  const whole: Report = { ...REPORT, skill: { before: 1, at: 2 }, isResume: true, ended: 'x 1', isCompacted: true }
  expect(reportIn(whole)).toBe(whole)
  expect(reportIn(NO_REPORT)).toEqual({})
  const { loaded, usage, started } = REPORT
  const bad: object[] = [
    ...['loaded', 'usage', 'skill', 'started'].flatMap(key => [null, 7, 'x', {}].map(value => ({ [key]: value }))),
    ...['skillTokens', 'closing'].flatMap(key => [-1, Infinity, '7', null].map(value => ({ [key]: value }))),
    ...['isResume', 'isCompacted'].map(key => ({ [key]: 'yes' })), { ended: 7 }, { skill: { before: 1, at: 'x' } },
    ...['total', 'skills', 'tools'].map(key => ({ loaded: { ...loaded, [key]: 'x' } })),
    ...['parts', 'plugins'].flatMap(key => [undefined, { a: 'x' }, { a: -1 }].map(value => ({ loaded: { ...loaded, [key]: value } }))),
    ...[{ account: 7 }, { cost: 'x' }, { windows: 3 }, { windows: [{ kind: 'five_hour' }] }, { windows: [{ kind: 5, percent: 1 }] }, { windows: [{ kind: 'x', percent: 1, resetsAt: 'x' }] }]
      .map(value => ({ usage: { ...usage, ...value } })),
    ...['tokens', 'handoffs', 'bytes', 'facts', 'read'].map(key => ({ started: { ...started, [key]: 'x' } }))
  ]
  for (const value of [null, undefined, 7, 'x', ...bad.map(one => ({ ...whole, ...one }))]) expect(reportIn(value)).toEqual({})
})
