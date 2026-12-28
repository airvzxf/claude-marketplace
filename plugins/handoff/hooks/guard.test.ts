import { expect, test } from 'claude-code/testing'
import {
  DEFAULT_LIMITS, fillSkill, handoffNotice, handoffRoot, isForcedResume, isPastLargest, isStartTold, type Level, type Limits, levelOf, limitsFrom,
  limitsOf, modelNote, personNote, projectSlug, resumeWords, riseOf, section, startNote, startPersonNote, titleOf
} from './guard'

test('the folder of a working directory replaces every character but letters and digits', async () => {
  expect(projectSlug('/home/me/my_proj.v2')).toBe('-home-me-my-proj-v2')
  expect(projectSlug('C:\\Users\\me')).toBe('C--Users-me')
})

test('the skill\'s placeholders become the folder, quoted for single quotes, and the mode', async () => {
  expect(fillSkill("d='@HANDOFF_FOLDER@' @HANDOFF_ALONE@", '/state/claude-handoffs/-work-app', true)).toBe("d='/state/claude-handoffs/-work-app' on")
  expect(fillSkill("d='@HANDOFF_FOLDER@'", "/home/o'neil/.local/state/claude-handoffs/x", false)).toBe("d='/home/o'\\''neil/.local/state/claude-handoffs/x'")
  expect(fillSkill('no placeholder', '/x', false)).toBe('no placeholder')
  expect(fillSkill('@HANDOFF_FOLDER@ @HANDOFF_ALONE@', undefined, false)).toBe('@HANDOFF_FOLDER@ off')
})

test('the rule of the boxes is in the skill only when they are on', async () => {
  const text = 'the handoff does not ask it.@HANDOFF_BOX_WHO@\n5. With...\nwhat is next.@HANDOFF_BOX@\n\n## Mode 2'
  expect(fillSkill(text, '/x', true)).toBe('the handoff does not ask it.\n5. With...\nwhat is next.\n\n## Mode 2')
  const on = fillSkill(text, '/x', true, true)
  expect(on).toContain('what is next.\n\n   Boxes are on in this session: ')
  expect(on).toContain('the id of its session.\n\n## Mode 2')
  expect(on).toContain('does not ask it.\n   Say there too who writes the next step, a box or this session')
  expect(on).not.toContain('@HANDOFF')
})

const POINT_5 = `mismatch you cannot explain.

   @HANDOFF_QUESTIONS@ open questions come before any work. If "Open questions" lists
   anything other than \`None\`:
   - Ask every question`

test('the open questions of a resumed handoff come first, word for word as always, also when the plugin goes on alone', async () => {
  const today = `mismatch you cannot explain.

   Without it, open questions come before any work. If "Open questions" lists
   anything other than \`None\`:
   - Ask every question`
  for (const alone of [false, true]) expect(fillSkill(POINT_5, '/x', alone, true, 'Usage.', true)).toBe(today)
})

test('with the questions for later, only those that matter to the next step come first in a handoff with a `yes`, word for word', async () => {
  expect(fillSkill(POINT_5, '/x', true, false, '', false, true)).toBe(`mismatch you cannot explain.

   Without it, look at \`Continue alone\` in the header of the handoff. A \`yes\`
   says that the work was going on by itself: what stopped it (the usage, a
   restart) was not a question, and the user who resumes it by hand has not
   asked for them. So ask now, as below, only those that the next step waits
   on or whose answer would change what it does. Carry the rest unchanged to
   the next handoff, while nobody answers them, and go to point 6.

   With a \`no\`, without that line in the header, or when the user asks for the
   questions when resuming, open questions come before any work. If "Open questions" lists
   anything other than \`None\`:
   - Ask every question`)
})

test('the rule of the usage takes no room when there is none', async () => {
  const text = '## Mode 1\n\n@HANDOFF_QUOTA@When the first argument'
  expect(fillSkill(text, '/x', true)).toBe('## Mode 1\n\nWhen the first argument')
  expect(fillSkill(text, '/x', true, false, 'Usage: $& left.\n\n')).toBe('## Mode 1\n\nUsage: $& left.\n\nWhen the first argument')
})

test('the rules of the fact book are in the skill only when it is on', async () => {
  const text = 'of\n   this work.@HANDOFF_BOOK@\n   A usage\nalready says.@HANDOFF_BOOK_MARKS@\n\nThe section'
  expect(fillSkill(text, '/x', true)).toBe('of\n   this work.\n   A usage\nalready says.\n\nThe section')
  const on = fillSkill(text, '/x', true, false, '', true)
  expect(on).toContain('did not run. Read them all, then repeat it, or\n   change it if one of them says so.\n   A usage')
  expect(on).toContain('\n    - tag F12, F20-F25: agent-box, tests\n')
  expect(on.replace(/\s+/g, ' ')).toContain('Write the handoff with the Write tool, not with a command, which would bring the facts of every topic that it names.')
  expect(on).not.toContain('@HANDOFF')
})

test('the words after `resume` come from the line of the arguments alone', async () => {
  expect(resumeWords('d=1\n\nArguments: `resume /h/a b.md --forced`\n\n## Language\nresume --other')).toEqual(['/h/a', 'b.md', '--forced'])
  expect(resumeWords('Arguments: `resume`\n`x --forced`')).toEqual([])
  expect(resumeWords('Arguments: `resume --forced\nmore`')).toEqual(['--forced'])
  expect(resumeWords('Arguments: `resumed --forced`')).toBe(undefined)
  expect(resumeWords('Arguments: ``')).toEqual([])
})

test('a prompt that forces a resume is told from any other', async () => {
  for (const prompt of ['/handoff resume --forced', '/handoff:handoff resume /h/a b.md --forced', '/handoff resume --forced /h/1.md']) {
    expect(isForcedResume(prompt)).toBe(true)
  }
  for (const prompt of ['/handoff resume', '/handoff resume /h/--forced.md', '/handoff --forced', '/handoff resume\n--forced',
    '/handoff resume /h/1.md\n--forced', 'run /handoff resume --forced', '/other resume --forced']) {
    expect(isForcedResume(prompt)).toBe(false)
  }
})

test('handoffs live under XDG_STATE_HOME, else ~/.local/state', async () => {
  expect(handoffRoot('/state', '/home/me')).toBe('/state/claude-handoffs')
  expect(handoffRoot(undefined, '/home/me/')).toBe('/home/me/.local/state/claude-handoffs')
  expect(handoffRoot('', '/home/me')).toBe('/home/me/.local/state/claude-handoffs')
})

test('levels start at each limit, and a limit of 0 is off', async () => {
  expect(levelOf(99_999, DEFAULT_LIMITS)).toBe(0)
  expect(levelOf(100_000, DEFAULT_LIMITS)).toBe(1)
  expect(levelOf(150_000, DEFAULT_LIMITS)).toBe(2)
  expect(levelOf(500_000, { ...DEFAULT_LIMITS, warn: 0, hard: 0 })).toBe(0)
  expect(levelOf(120_000, { ...DEFAULT_LIMITS, warn: 0 })).toBe(0)
  expect(levelOf(160_000, { ...DEFAULT_LIMITS, warn: 0 })).toBe(2)
})

test('the notes name the size and the limit in thousands', async () => {
  expect(modelNote(1, 101_500, DEFAULT_LIMITS)).toContain('~101k tokens (warning at 100k)')
  expect(modelNote(2, 152_000, DEFAULT_LIMITS)).toContain('past the 150k hard limit. Do not start the next task.')
  expect(personNote(1, 101_500, DEFAULT_LIMITS)).toBe('Context ~101k tokens (warning at 100k). Plan a /handoff at the end of the current task.')
  expect(personNote(2, 152_000, DEFAULT_LIMITS)).toBe('Context ~152k tokens (hard limit 150k). Run /handoff, then /clear and type: continue.')
})

const LARGE: Limits = { warn: 200_000, hard: 250_000, largeWarn: 350_000, largeHard: 400_000 }
const NAMES = ['warn', 'hard', 'largeWarn', 'largeHard'] as const
/** The options in every order of the four limits, each one also with any of them at 0; `order` is of those above 0. */
const OPTIONS = NAMES.flatMap(a => NAMES.flatMap(b => NAMES.flatMap(c => NAMES.map(d => [a, b, c, d]))))
  .filter(order => new Set(order).size === 4)
  .flatMap(order => Array.from({ length: 16 }, (_, zeros) => {
    const options = { ...LARGE }
    for (const [i, name] of order.entries()) options[name] = zeros >> i & 1 ? 0 : [200_000, 250_000, 350_000, 400_000][i]!
    return { options, order: order.filter(name => options[name] > 0).join(' ') }
  }))

test('the limits of a large task count only in their order, above the hard limit, whatever the warning', async () => {
  expect(OPTIONS.length).toBe(24 * 16)
  for (const { options, order } of OPTIONS) {
    const above = options.hard ? order.split('hard').slice(1).join('hard') : order // `largeHard` has a capital
    const isLarge = above.includes('largeHard')
    const isWarned = /largeWarn.*largeHard/.test(above)
    expect(limitsOf(options)).toEqual({ ...options, largeWarn: isWarned ? options.largeWarn : 0, largeHard: isLarge ? options.largeHard : 0 })
  }
  expect(limitsOf(LARGE)).toEqual(LARGE)
  expect(limitsOf(DEFAULT_LIMITS)).toEqual(DEFAULT_LIMITS)
})

test('a limit of a large task that is equal to its neighbour does not count, nor does one below 0', async () => {
  expect(limitsOf({ ...LARGE, largeHard: 250_000 })).toEqual({ ...LARGE, largeWarn: 0, largeHard: 0 })
  expect(limitsOf({ ...LARGE, largeWarn: 250_000 })).toEqual({ ...LARGE, largeWarn: 0 })
  expect(limitsOf({ ...LARGE, largeWarn: 400_000 })).toEqual({ ...LARGE, largeWarn: 0 })
  expect(limitsOf({ warn: -4, hard: -3, largeWarn: -2, largeHard: -1 })).toEqual({ warn: 0, hard: 0, largeWarn: 0, largeHard: 0 })
  expect(limitsOf({ ...LARGE, hard: -3, largeWarn: -2 })).toEqual({ ...LARGE, hard: 0, largeWarn: 0 })
})

test('with a large task there are four levels, each from its limit on', async () => {
  for (const [i, name] of NAMES.entries()) {
    expect([-1, 0, 1].map(more => levelOf(LARGE[name] + more, LARGE))).toEqual([i, i + 1, i + 1])
  }
  expect(levelOf(399_999, { ...LARGE, largeWarn: 0 })).toBe(2)
  expect(levelOf(350_000, { ...LARGE, hard: 0 })).toBe(3)
  expect(levelOf(300_000, { ...LARGE, warn: 300_000 })).toBe(2)
  expect(levelOf(400_000, { ...LARGE, warn: 500_000 })).toBe(4)
})

const WARNING = (size: number, warn: number) => `[context-guard] The main context is ~${size}k tokens (warning at ${warn}k). ` +
  'Keep going, but at the next task boundary (the current task finished and validated) run the handoff skill instead of starting ' +
  'the next task. Delegate heavy reading to subagents that return short summaries.'
const STOP = (size: number, hard: number) => `[context-guard] The main context is ~${size}k tokens, past the ${hard}k hard limit. ` +
  'Do not start the next task. If the task in progress needs only a few more steps, finish and validate it; otherwise stop at a ' +
  "clean point. Then run the handoff skill without asking, and tell the user to run /clear and type 'continue'. An explicit user " +
  'instruction to stay in this session overrides this note.'
const PERSON_WARNING = (size: number, warn: number) =>
  `Context ~${size}k tokens (warning at ${warn}k). Plan a /handoff at the end of the current task.`
const PERSON_STOP = (size: number, hard: number) =>
  `Context ~${size}k tokens (hard limit ${hard}k). Run /handoff, then /clear and type: continue.`

test('without the limits of a large task, the notes are the two of always, word for word', async () => {
  for (const [warn, hard] of [[100, 150], [200, 250], [250, 200], [100, 0], [0, 150]] as const) {
    const limits = { ...DEFAULT_LIMITS, warn: warn * 1000, hard: hard * 1000 }
    if (warn) {
      expect(modelNote(1, warn * 1000 + 1500, limits)).toBe(WARNING(warn + 1, warn))
      expect(personNote(1, warn * 1000 + 1500, limits)).toBe(PERSON_WARNING(warn + 1, warn))
    }
    if (hard) {
      expect(modelNote(2, hard * 1000 + 2000, limits)).toBe(STOP(hard + 2, hard))
      expect(personNote(2, hard * 1000 + 2000, limits)).toBe(PERSON_STOP(hard + 2, hard))
    }
  }
})

test('with a large task, what the model is told at each level, word for word', async () => {
  expect(modelNote(1, 201_500, LARGE)).toBe('[context-guard] The main context is ~201k tokens (warning at 200k). Go on with the task ' +
    'in progress, and only with it: the next one is for a new session, also when the user asked for both in one prompt or list. Say ' +
    'in one line which task is in progress and which one is left for the new session, if any. As soon as the one in progress is ' +
    'finished and validated, with its follow-up chain, run the handoff skill. A small task should end before 250k; a large one can ' +
    'go on until 400k. Delegate heavy reading to subagents that return short summaries.')
  expect(modelNote(1, 201_500, { ...LARGE, hard: 0 })).toBe(WARNING(201, 200))

  const small = (warning: string) => '[context-guard] The main context is ~252k tokens, past the 250k limit of a small task. From here ' +
    'on this session does only the task in progress: the next one is for a new session, also when the user asked for both in one ' +
    'prompt or list. Say in one line which task is in progress, which one is left for the new session, if any, and whether the one ' +
    'in progress is small or large, by what is left of it alone. Small (finished, or a few more steps finish it): finish and ' +
    'validate it. Large (more than that is left): go on with it here; this session has until 400k' + warning + '. In both cases, as ' +
    'soon as it is finished and validated, with its follow-up chain, run the handoff skill without asking, and tell the user to run ' +
    "/clear and type 'continue'. An explicit user instruction to stay in this session overrides this note."
  expect(modelNote(2, 252_000, LARGE)).toBe(small(', with a warning at 350k'))
  expect(modelNote(2, 252_000, { ...LARGE, largeWarn: 0 })).toBe(small(''))

  for (const limits of [LARGE, { ...LARGE, hard: 0 }]) {
    expect(modelNote(3, 351_000, limits)).toBe('[context-guard] The main context is ~351k tokens, past the 350k warning of a large ' +
      'task. Plan the handoff now: say in one line which is the next clean point of the task in progress (a part of it finished and ' +
      'checked; when its follow-up chain already began, the end of that chain), work only until there, and run the handoff skill ' +
      "without asking, and tell the user to run /clear and type 'continue'. Do it even if the task is not finished, unless a few " +
      'more steps finish it: the handoff says what is left. Do not start another task. The hard limit is 400k. An explicit user ' +
      'instruction to stay in this session overrides this note.')
    expect(modelNote(4, 403_000, limits)).toBe(STOP(403, 400))
  }
})

test('with a large task, what the person is told at each level, word for word', async () => {
  for (const limits of [LARGE, { ...LARGE, largeWarn: 0 }]) {
    expect(personNote(1, 201_500, limits)).toBe(PERSON_WARNING(201, 200))
    expect(personNote(2, 252_000, limits)).toBe('Context ~252k tokens (limit of a small task: 250k). A small task ends here: run ' +
      '/handoff, then /clear and type: continue. A large one can go on until 400k.')
    expect(personNote(4, 403_000, limits)).toBe(PERSON_STOP(403, 400))
  }
  expect(personNote(3, 351_000, LARGE)).toBe('Context ~351k tokens (warning of a large task: 350k). Plan a /handoff at its next clean point.')
})

test('whatever the limits, a note names the one that was reached, and of the others only those still to come', async () => {
  const told = new Set<Level>()
  const wrong: string[] = [] // one `expect` for each note would take seconds
  const all = new Map(OPTIONS.map(({ options }) => limitsOf(options)).map(limits => [JSON.stringify(limits), limits]))
  for (const limits of all.values()) {
    for (let tokens = 5000; tokens <= 455_000; tokens += 10_000) {
      const level = levelOf(tokens, limits)
      if (!level) continue
      told.add(level)
      for (const note of [modelNote(level, tokens, limits), personNote(level, tokens, limits)]) {
        const [size, reached, ...ahead] = [...note.matchAll(/(\d+)k\b/g)].map(([, figure]) => Number(figure) * 1000)
        const isRight = size === tokens && reached === limits[NAMES[level - 1]!] &&
          ahead.every(next => next > tokens && Object.values(limits).includes(next))
        if (!isRight || /\b0k\b|undefined|NaN/.test(note)) wrong.push(`${JSON.stringify(limits)} ${note}`)
      }
    }
  }
  expect(wrong).toEqual([])
  expect([...told].sort()).toEqual([1, 2, 3, 4])
})

const inK = (limits: Limits) => NAMES.map(name => limits[name] / 1000)

test('the limits go up with what the start is above the usual one, until the largest one', async () => {
  const table = [[undefined, 0], [0, 0], [30, 0], [135.999, 0], [136, 0], [137, 1], [200, 64], [299, 163], [300, 164], [301, 164], [320, 164], [900, 164]] as const
  for (const [start, rise] of table) {
    const tokens = start && start * 1000
    expect(inK(limitsFrom(LARGE, tokens, 136_000, 300_000))).toEqual([200 + rise, 250 + rise, 350 + rise, 400 + rise])
    expect(riseOf(tokens, 136_000, 300_000)).toBe(rise * 1000)
  }
})

test('a largest start that is off, or not above the usual one, stops nothing', async () => {
  for (const largest of [0, -1, 100_000, 135_999, 136_000]) {
    expect(inK(limitsFrom(LARGE, 320_000, 136_000, largest))).toEqual([384, 434, 534, 584])
    expect(isPastLargest(320_000, 136_000, largest)).toBe(false)
  }
  expect([299_999, 300_000, 300_001].map(start => isPastLargest(start, 136_000, 300_000))).toEqual([false, false, true])
})

test('a start past the largest one is told once the thousands show it, and the limits stop to the token', async () => {
  const told = (largest: number, ...starts: number[]) => starts.map(start => isStartTold(start, 136_000, largest))
  expect(told(300_000, 300_000, 300_001, 300_200, 300_999, 301_000, 320_000)).toEqual([false, false, false, false, true, true])
  expect(told(300_900, 300_950, 301_000)).toEqual([false, true])
  for (const largest of [0, 136_000]) expect(told(largest, 320_000)).toEqual([false])
  expect([299_999, 300_000, 300_001, 300_999, 301_000].map(start => riseOf(start, 136_000, 300_000))).toEqual([163_999, 164_000, 164_000, 164_000, 164_000])
})

test('without a usual start the limits are fixed', async () => {
  for (const usual of [0, -5]) {
    expect(limitsFrom(LARGE, 320_000, usual, 300_000)).toEqual(LARGE)
    expect(isPastLargest(320_000, usual, 300_000)).toBe(false)
  }
})

test('whatever the options, those that are on go up by the same, in their order, and one that is off stays off', async () => {
  const wrong: string[] = []
  for (const limits of new Map(OPTIONS.map(({ options }) => limitsOf(options)).map(one => [JSON.stringify(one), one])).values()) {
    for (const start of [undefined, 0, 136_000, 136_001, 200_000, 300_000, 500_000]) {
      for (const largest of [0, 136_000, 300_000]) {
        const rise = riseOf(start, 136_000, largest)
        const moved = limitsFrom(limits, start, 136_000, largest)
        const isRight = rise >= 0 && NAMES.every(name => moved[name] === (limits[name] ? limits[name] + rise : 0))
        // Moved, they still count as they did: the order that `limitsOf` asks for is kept.
        if (!isRight || JSON.stringify(limitsOf(moved)) !== JSON.stringify(moved)) wrong.push(JSON.stringify([limits, start, largest, moved]))
      }
    }
  }
  expect(wrong).toEqual([])
})

test('the line of the person says, at each level, that the start moved the limits, and only then', async () => {
  const moved = limitsFrom(LARGE, 200_000, 136_000, 300_000)
  for (const [level, tokens] of [[1, 265_000], [2, 315_000], [3, 415_000], [4, 465_000]] as const) {
    const today = personNote(level, tokens, moved)
    expect(today).not.toContain('This session started')
    expect(personNote(level, tokens, moved, 200_000, 64_000)).toBe(`${today} This session started at ~200k, so its limits are 64k higher.`)
    // With less than a thousand, the figures of the limits do not change either.
    for (const rise of [0, 999]) expect(personNote(level, tokens, moved, 136_000 + rise, rise)).toBe(today)
  }
  expect(personNote(1, 265_000, moved, 200_000, 64_000)).toBe('Context ~265k tokens (warning at 264k). Plan a /handoff at the end of ' +
    'the current task. This session started at ~200k, so its limits are 64k higher.')
})

test('what is told of a start past the largest one, word for word', async () => {
  expect(startNote(320_500, 300_000)).toBe('[context-guard] This session started at ~320k tokens with the handoff it resumed, past the ' +
    '300k where its context limits stop going up with the start. This is not one of those limits: go on with the task as usual, and ' +
    'do not shorten, merge or retire any lasting fact because of this. Tell the user in one sentence of your final summary that the start passed ' +
    '300k, so from now on each session of this work has less room before its limits.')
  expect(startPersonNote(320_500, 300_000)).toBe('Context: this session started at ~320k tokens, past the 300k where its limits stop ' +
    'going up. Each session of this work now has less room; see maxStartTokens in /config.')
})

test('the title is the first top-level heading', async () => {
  expect(titleOf('intro\n## Status\n# Ship the guard\n# Later')).toBe('Ship the guard')
  expect(titleOf('')).toBe('(no title)')
})

test('the notice points at the previous session\'s handoff and lists the others newest first', async () => {
  const found = [
    { path: '/h/20261201-100000-bbbbbbbb.md', title: 'Old', ageMs: 30 * 3_600_000 },
    { path: '/h/20261205-100000-aaaaaaaa.md', title: 'Mine', ageMs: 12 * 60_000 },
    { path: '/h/20261204-100000-cccccccc.md', title: 'Other', ageMs: 5 * 3_600_000 }
  ]
  const notice = handoffNotice(found, 'aaaaaaaa-1111-2222-3333-444444444444') ?? ''
  const lines = notice.split('\n')
  expect(lines[0]).toBe('The previous session in this terminal left a handoff: /h/20261205-100000-aaaaaaaa.md ("Mine", 12 min ago). ' +
    'If the user asks to continue or resume, run the handoff skill with the arguments `resume /h/20261205-100000-aaaaaaaa.md`.')
  expect(lines[2]).toBe('- /h/20261204-100000-cccccccc.md ("Other", 5 h ago)')
  expect(lines[3]).toBe('- /h/20261201-100000-bbbbbbbb.md ("Old", 30 h ago)')
  expect(notice).toContain('in the language the handoff is written in')
})

test('without a previous session every handoff is listed, and none gives no notice', async () => {
  const notice = handoffNotice([{ path: '/h/x-aaaaaaaa.md', title: 'T', ageMs: 0 }], undefined) ?? ''
  expect(notice.startsWith('Open handoffs from other sessions')).toBe(true)
  expect(handoffNotice([], 'aaaaaaaa')).toBe(undefined)
})

const DAY = 24 * 3_600_000
const NO_READ = 'Do not read any handoff unless the user asks to continue. When resuming one, ask its open questions before ' +
  'doing any work, and talk to the user in the language the handoff is written in.'
const newestOld = { path: '/h/20261122-100000-eeeeeeee.md', title: 'Stale', ageMs: 14 * DAY - 1 }
const THREE_OLD = 'Not counted above: 3 handoffs of this directory older than 7 days, the newest of them /h/20261122-100000-eeeeeeee.md ' +
  '("Stale", 13 days ago). If the user asks to continue or resume without naming a handoff, begin your reply with one sentence ' +
  'that mentions them, also when you resume another one; never resume any of them unless the user picks it.'

test('only old handoffs give the rule about reading them and one line, for one or for several', async () => {
  expect(handoffNotice([], undefined, { count: 3, newest: newestOld })).toBe(`${NO_READ}\n${THREE_OLD}`)
  expect(handoffNotice([], undefined, { count: 1, newest: newestOld })).toBe(`${NO_READ}\n` +
    'Not counted above: 1 handoff of this directory older than 7 days, /h/20261122-100000-eeeeeeee.md ("Stale", 13 days ago). ' +
    'If the user asks to continue or resume without naming a handoff, begin your reply with one sentence that mentions it, ' +
    'also when you resume another one; never resume it, not even as the only one, unless the user picks it.')
})

test('with recent handoffs, the old ones only add a last line to the notice', async () => {
  const mine = { path: '/h/20261205-100000-aaaaaaaa.md', title: 'Mine', ageMs: 12 * 60_000 }
  const other = { path: '/h/20261204-100000-cccccccc.md', title: 'Other', ageMs: 5 * 3_600_000 }
  const old = { count: 3, newest: newestOld }
  for (const [found, previous] of [[[other], undefined], [[mine], 'aaaaaaaa-1111'], [[other, mine], 'aaaaaaaa-1111']] as const) {
    const notice = handoffNotice(found, previous)
    expect(notice).toContain(found[0].path)
    expect(handoffNotice(found, previous, old)).toBe(`${notice}\n${THREE_OLD}`)
  }
})

test('with the questions for later, the notice says that a handoff with a `yes` does not start with them, and nothing else changes', async () => {
  const later = 'Do not read any handoff unless the user asks to continue. When resuming one, ask its open questions before doing any ' +
    'work, unless its header says `Continue alone: yes`: then, only those that its next step waits on or whose answer would change ' +
    'it, and the rest if the user asks for them. Talk to the user in the language the handoff is written in.'
  const mine = { path: '/h/20261205-100000-aaaaaaaa.md', title: 'Mine', ageMs: 12 * 60_000 }
  for (const [found, old] of [[[mine], undefined], [[], { count: 3, newest: newestOld }], [[mine], { count: 3, newest: newestOld }]] as const) {
    const first = handoffNotice(found, 'aaaaaaaa-1111', old, false) ?? ''
    expect(first.split('\n')).toContain(NO_READ)
    expect(handoffNotice(found, 'aaaaaaaa-1111', old)).toBe(first)
    expect(handoffNotice(found, 'aaaaaaaa-1111', old, true)).toBe(first.replace(NO_READ, () => later))
  }
  expect(handoffNotice([], undefined, undefined, true)).toBe(undefined)
})

test('a section ends at the next heading, and is empty when missing', async () => {
  const text = '# Goal\n\n## Next step\n\nTask 2.\n### Detail\nMore.\n\n## Verify\n`true`\n'
  expect(section(text, 'Next step')).toBe('Task 2.\n### Detail\nMore.')
  expect(section(text, 'Verify')).toBe('`true`')
  expect(section(text, 'Lasting facts')).toBe('')
})
