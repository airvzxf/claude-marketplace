import { expect, test } from 'claude-code/testing'
import {
  DEFAULT_LIMITS, fillSkill, handoffNotice, handoffRoot, isForcedResume, levelOf, modelNote, personNote, projectSlug, resumeWords,
  section, titleOf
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
  expect(levelOf(500_000, { warn: 0, hard: 0 })).toBe(0)
  expect(levelOf(120_000, { warn: 0, hard: 150_000 })).toBe(0)
  expect(levelOf(160_000, { warn: 0, hard: 150_000 })).toBe(2)
})

test('the notes name the size and the limit in thousands', async () => {
  expect(modelNote(1, 101_500, DEFAULT_LIMITS)).toContain('~101k tokens (warning at 100k)')
  expect(modelNote(2, 152_000, DEFAULT_LIMITS)).toContain('past the 150k hard limit. Do not start the next task.')
  expect(personNote(1, 101_500, DEFAULT_LIMITS)).toBe('Context ~101k tokens (warning at 100k). Plan a /handoff at the end of the current task.')
  expect(personNote(2, 152_000, DEFAULT_LIMITS)).toBe('Context ~152k tokens (hard limit 150k). Run /handoff, then /clear and type: continue.')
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

test('a section ends at the next heading, and is empty when missing', async () => {
  const text = '# Goal\n\n## Next step\n\nTask 2.\n### Detail\nMore.\n\n## Verify\n`true`\n'
  expect(section(text, 'Next step')).toBe('Task 2.\n### Detail\nMore.')
  expect(section(text, 'Verify')).toBe('`true`')
  expect(section(text, 'Lasting facts')).toBe('')
})
