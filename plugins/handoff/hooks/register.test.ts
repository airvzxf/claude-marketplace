import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import { resume } from './register'

const NOW = Date.parse('2026-12-05T12:00:00.000Z')
const FOLDER = '/state/claude-handoffs/-work-app'

function world (
  on: On, context: { tokens?: number }, logs: string[] = [], root = '/work/app', files?: Record<string, string>, isFrozen = true,
  env: Record<string, string> = {}, ages: Record<string, number> = {}, reads: string[] = []
) {
  mock.env(on, { HOME: '/home/me', XDG_STATE_HOME: '/state', ...env })
  // The project root, where the session started; `/link/app` is a symbolic link to `/work/app`.
  on('session.root', () => ({ value: root }))
  on('fs.stat', (_, e) => ({
    value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: e.path === '/link/app', realPath: e.path === '/link/app' ? '/work/app' : e.path }
  }))
  if (isFrozen) on('clock.now', () => ({ value: NOW })) // else the test brings its own clock
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000, ...context }, rateLimits: [] } }))
  on('ui.log', (_, e) => {
    logs.push(e.text)
    return { value: undefined }
  })
  on('fs.list', (_, e) => {
    if (files) {
      const names = Object.keys(files).filter(path => path.slice(0, path.lastIndexOf('/')) === e.path).map(path => path.slice(path.lastIndexOf('/') + 1))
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
  return logs
}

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

const alone = { options: { autoContinue: true, autoDelaySeconds: 3 } }
const PATH = `${FOLDER}/20261205-114800-aaaaaaaa.md`
const HANDOFF = '# Ship it\n\n- Date: today\n- Continue alone: yes\n\n## Next step\nTask 2.\n'

/** The session `aaaaaaaa` ends a turn that wrote its handoff; `run` answers the resume command. */
function idleWorld (on: On, over: { handoff?: string; draft?: string } = {}) {
  const calls: string[] = []
  const clock = mock.clock(on, { now: NOW - 60_000 }) // the turn starts a minute before the handoff
  const files = { [PATH]: over.handoff ?? HANDOFF }
  const logs = world(on, {}, [], '/work/app', files, false)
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
  return { calls, logs, clock, files }
}
/** A turn of the main loop that ends, and the session going idle. */
async function turn ($: any, reason = 'answer') {
  await $.turn.start({ text: 'go', turnId: 't1' })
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
