import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const NOW = Date.parse('2026-12-05T12:00:00.000Z')
const FOLDER = '/state/claude-handoffs/-work-app'

function world (on: On, context: { tokens?: number }, logs: string[] = [], root = '/work/app', files?: Record<string, string>) {
  mock.env(on, { HOME: '/home/me', XDG_STATE_HOME: '/state' })
  // The project root, where the session started; `/link/app` is a symbolic link to `/work/app`.
  on('session.root', () => ({ value: root }))
  on('fs.stat', (_, e) => ({
    value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: e.path === '/link/app', realPath: e.path === '/link/app' ? '/work/app' : e.path }
  }))
  on('clock.now', () => ({ value: NOW }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000, ...context }, rateLimits: [] } }))
  on('ui.log', (_, e) => {
    logs.push(e.text)
    return { value: undefined }
  })
  on('fs.list', (_, e) => {
    if (files) {
      const names = Object.keys(files).filter(path => path.slice(0, path.lastIndexOf('/')) === e.path).map(path => path.slice(path.lastIndexOf('/') + 1))
      return { value: names.map(name => ({ name, kind: 'file' as const, size: 1, mtimeMs: NOW, isLink: false })) }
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
  on('fs.read', (_, e) => ({ value: files?.[e.path] ?? '# Ship the guard\n\n- Date: today\n' }))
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

test('after a /clear the model gets the rule and the previous session\'s handoff, not the stale one', async ($, on) => {
  world(on, {})
  await $.classic.SessionStart({ source: 'startup', session_id: 'aaaaaaaa-0000', cwd: '/work/app' } as never)
  const [text] = (await $.classic.SessionStart({ source: 'clear', session_id: 'bbbbbbbb-0000', cwd: '/work/app' } as never)).additionalContext ?? []
  expect(text).toContain('Handoff rule (handoff plugin): at every task boundary')
  expect(text).toContain(`The previous session in this terminal left a handoff: ${FOLDER}/20261205-114800-aaaaaaaa.md ("Ship the guard", 12 min ago).`)
  expect(text).not.toContain('dddddddd')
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
