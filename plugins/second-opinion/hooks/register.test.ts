import type { On } from 'claude-code'
import { type Engine, expect, mock, test } from 'claude-code/testing'

const LONG = 'x'.repeat(2000)

function world (on: On, env: Record<string, string> = {}, marker = false) {
  mock.env(on, { HOME: '/home/me', ...env })
  on('session.root', () => ({ value: '/work/app' }))
  on('fs.stat', (_, e) => {
    if (!marker || e.path !== '/work/app/.claude/second-opinion.off') throw new Error('ENOENT')
    return { value: { kind: 'file', size: 0, mtimeMs: 0, isLink: false, realPath: e.path } }
  })
  // No settings hook beneath: each classic event answers nothing of its own.
  for (const event of ['SessionStart', 'PostToolUse', 'UserPromptSubmit', 'Stop'] as const) on(`classic.${event}`, () => ({}))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('tool.call', () => ({ result: 'ran' }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('skill.prompt', (_, e) => ({ text: e.text }))
}

// The engine raises both for every prompt, a background task's notification included, the classic one last.
const prompt = async ($: Engine, kind = 'composer', turnId?: string) => {
  await $.prompt.submit({ text: 'go', wait: false, origin: { kind }, turnId } as never)
  await $.classic.UserPromptSubmit({ prompt: 'go' } as never)
}
const stop = ($: Engine, message = LONG, active = false) =>
  $.classic.Stop({ stop_hook_active: active, last_assistant_message: message } as never)
const edit = ($: Engine, file_path = '/work/app/src/a.rs', agent_id?: string) =>
  $.classic.PostToolUse({ tool_name: 'Edit', tool_input: { file_path }, tool_response: '', tool_use_id: 't', agent_id } as never)
const ran = ($: Engine, command: string) =>
  $.classic.PostToolUse({ tool_name: 'Bash', tool_input: { command }, tool_response: '', tool_use_id: 't' } as never)
const bash = ($: Engine, command: string, agentId?: string) =>
  $.tool.call({ tool: 'Bash', command, agentId } as never) as Promise<{ deny?: string; text?: string }>
const write = ($: Engine, file_path: string) =>
  $.tool.call({ tool: 'Write', file_path, content: 'x' } as never) as Promise<{ deny?: string }>
const HANDOFFS = '/home/me/.local/state/claude-handoffs/-work-app'
const ASK = "'/p/skills/second-opinion/ask.sh'"

test('a substantial turn is sent back once, and the second stop goes through', async ($, on) => {
  world(on)
  await prompt($)
  expect((await stop($)).block).toContain('[second-opinion] Before ending this turn')
  expect((await stop($, LONG, true)).block).toBeUndefined()
  // A new prompt asks again.
  await prompt($)
  expect((await stop($)).block).toContain('[second-opinion]')
})

test('a short turn with no project edit ends quietly; an edit makes it substantial', async ($, on) => {
  world(on)
  await prompt($)
  expect((await stop($, 'Done.')).block).toBeUndefined()
  await prompt($)
  await edit($, '/home/me/.local/state/claude-handoffs/x/a.md')
  expect((await stop($, 'Handoff written.')).block).toBeUndefined()
  await prompt($)
  await edit($, '/work/app/src/a.rs', 'subagent-1')
  expect((await stop($, 'Done.')).block).toBeUndefined()
  await prompt($)
  await edit($)
  expect((await stop($, 'Done.')).block).toContain('[second-opinion]')
})

test('a prompt in which ask.sh ran is never interrupted', async ($, on) => {
  world(on)
  await prompt($)
  await ran($, "'/p/skills/second-opinion/ask.sh' /tmp/brief.md gemini-4-neon-high")
  expect((await bash($, 'git push')).deny).toBeUndefined()
  expect((await stop($)).block).toBeUndefined()
})

test('reading a slow answer with --wait is not a new opinion', async ($, on) => {
  world(on)
  await prompt($)
  await ran($, `${ASK} --wait 20270102-101500-abcdef12`)
  expect((await bash($, 'git push')).deny).toContain('[second-opinion]')
  await prompt($)
  await ran($, `${ASK} --wait 20270102-101500-abcdef12`)
  expect((await stop($)).block).toContain('[second-opinion]')
})

test('the first irreversible step of a prompt is denied once, then the stop is not sent back', async ($, on) => {
  world(on)
  await prompt($)
  expect((await bash($, 'git status')).deny).toBeUndefined()
  const first = await bash($, 'git push -u origin feat/x')
  expect(first.deny).toContain('one-time gate, not a refusal by the user')
  expect(first.deny).toContain('`git push -u origin feat/x`')
  expect((await bash($, 'git push -u origin feat/x')).deny).toBeUndefined()
  expect((await bash($, 'gh pr create --fill')).deny).toBeUndefined()
  expect((await stop($)).block).toBeUndefined()
  // A subagent's push is not gated.
  await prompt($)
  expect((await bash($, 'git push', 'subagent-1')).deny).toBeUndefined()
})

test('a background task that ends does not close the gate again', async ($, on) => {
  world(on)
  await prompt($)
  expect((await bash($, 'git push')).deny).toContain('one-time gate')
  // It ends while the turn runs, then once the session is idle.
  await prompt($, 'task-notification', 'turn-1')
  expect((await bash($, 'gh pr merge 12 --squash')).deny).toBeUndefined()
  expect((await stop($)).block).toBeUndefined()
  await prompt($, 'task-notification')
  expect((await bash($, 'git push origin v1.0.0')).deny).toBeUndefined()
  expect((await stop($)).block).toBeUndefined()
  await prompt($)
  expect((await bash($, 'git push')).deny).toContain('one-time gate')
})

test('a background task that ends keeps what the prompt had: the opinion asked, or the reminder still owed', async ($, on) => {
  world(on)
  await prompt($)
  await ran($, `${ASK} /tmp/brief.md`)
  await prompt($, 'task-notification')
  expect((await bash($, 'git push')).deny).toBeUndefined()
  await prompt($)
  expect((await stop($, 'Started.')).block).toBeUndefined()
  await prompt($, 'task-notification')
  expect((await bash($, 'git push')).deny).toContain('one-time gate')
})

test('every other prompt closes the gate again, whoever sent it', async ($, on) => {
  world(on)
  for (const kind of ['composer', 'bridge', 'sdk', 'plugin', 'peer', 'scheduled-trigger', 'auto-continuation', 'unclassified']) {
    await prompt($, kind)
    expect([kind, (await bash($, 'git push')).deny === undefined]).toEqual([kind, false])
  }
})

test('reading ask.sh does not count as asking', async ($, on) => {
  world(on)
  await prompt($)
  await ran($, `cat ${ASK}`)
  expect((await bash($, 'git push')).deny).toContain('one-time gate')
})

test('every gate and note keeps the points out of the reply', async ($, on) => {
  world(on)
  await prompt($)
  expect((await bash($, 'git push')).deny).toContain('goes in the file ask.sh names, not in the reply')
  await prompt($)
  expect((await stop($)).block).toContain('goes in the file ask.sh names, not in the reply')
})

test('after project edits, the first handoff step is denied once, so the opinion comes before the handoff', async ($, on) => {
  world(on)
  await prompt($)
  await edit($)
  const first = await bash($, `d='${HANDOFFS}'; mkdir -p "$d/archive"`)
  expect(first.deny).toContain('about to write a handoff')
  expect(first.deny).toContain('before the handoff and before your final reply')
  expect(first.deny).toContain('`<brief> gemini-4-neon-high`')
  expect((await bash($, `d='${HANDOFFS}'; mkdir -p "$d/archive"`)).deny).toBeUndefined()
  expect((await write($, `${HANDOFFS}/20261211-090000-abcd1234.md`)).deny).toBeUndefined()
  expect((await stop($, 'Run /clear and type continue.')).block).toBeUndefined()
  // Written with the Write tool, it is gated too.
  await prompt($)
  await edit($)
  expect((await write($, `${HANDOFFS}/20261211-090000-abcd1234.md`)).deny).toContain('about to write a handoff')
})

const look = ($: Engine, tool_name = 'Bash', tool_input: Record<string, unknown> = { command: 'git log' }) =>
  $.classic.PostToolUse({ tool_name, tool_input, tool_response: '', tool_use_id: 't' } as never)
const skill = ($: Engine, args?: string) =>
  $.tool.call({ tool: 'Skill', skill: 'handoff:handoff', args } as never) as Promise<{ deny?: string }>

test('work without a project edit is gated at its handoff too, with the models of the end of a turn', { options: { stopModel: 'MiniMax-M4-medium gemini-4-neon-high' } }, async ($, on) => {
  world(on)
  await prompt($)
  // Few calls: a handoff typed by a person goes on; one the model starts is asked about, below.
  for (let i = 0; i < 4; i++) await look($)
  await look($, 'Read', { file_path: `${HANDOFFS}/a.md` })
  expect((await bash($, `mkdir -p "${HANDOFFS}/archive"`)).deny).toBeUndefined()
  await look($)
  expect((await bash($, `ls ${HANDOFFS}/*.md 2>/dev/null; cat ${HANDOFFS}/a.md`)).deny).toBeUndefined()
  // Resuming one is not writing one, by the skill, by hand, or when an answer is noted in the claimed copy.
  expect((await skill($, 'resume /h/a.md unattended')).deny).toBeUndefined()
  expect((await bash($, `mv ${HANDOFFS}/a.md ${HANDOFFS}/archive/a.claimed-abcd1234.md`)).deny).toBeUndefined()
  expect((await skill($, 'note for later')).deny).toContain('`<brief> MiniMax-M4-medium gemini-4-neon-high`')
  expect((await skill($, 'note for later')).deny).toBeUndefined()
  await prompt($)
  expect((await skill($)).deny).toContain('about to write a handoff')
  // What a subagent found is work.
  await prompt($)
  await look($, 'Agent', { prompt: 'x' })
  expect((await bash($, `mkdir -p "${HANDOFFS}/archive"`)).deny).toContain('about to write a handoff')
})

test('nothing is asked after a handoff; looking at one does not close the work', async ($, on) => {
  world(on)
  await prompt($)
  await look($, 'Write', { file_path: `${HANDOFFS}/20261211-090000-abcd1234.md` })
  expect((await stop($)).block).toBeUndefined()
  await prompt($)
  await look($, 'Bash', { command: `cat > "${HANDOFFS}/$(date +%Y%m%d-%H%M%S)-abcd1234.md" <<'EOF'` })
  expect((await stop($)).block).toBeUndefined()
  // One written again from the last one, by a script.
  await prompt($)
  await look($, 'Bash', { command: `f="${HANDOFFS}/$b"; python3 - "$f" <<'E'\nimport sys\nopen(sys.argv[1], "x").write(s)\nE` })
  expect((await stop($)).block).toBeUndefined()
  await prompt($)
  await look($, 'Bash', { command: `ls ${HANDOFFS}/*.md 2>/dev/null` })
  await look($, 'Bash', { command: `python3 -c 'import sys; sys.stdout.write(open("${HANDOFFS}/a.md").read())'` })
  await look($, 'Skill', { skill: 'handoff:handoff' })
  expect((await stop($)).block).toContain('[second-opinion]')
  // A project edit after the handoff opens the work again.
  await prompt($)
  await look($, 'Write', { file_path: `${HANDOFFS}/20261211-090000-abcd1234.md` })
  await edit($)
  expect((await stop($, 'Done.')).block).toContain('[second-opinion]')
})

test('a handoff is not gated without project edits, nor after the opinion', async ($, on) => {
  world(on)
  // Resuming a handoff at the start of a prompt.
  await prompt($)
  expect((await bash($, `mv ${HANDOFFS}/a.md ${HANDOFFS}/archive/a.claimed-abcd1234.md`)).deny).toBeUndefined()
  await prompt($)
  await edit($)
  await ran($, `${ASK} /tmp/brief.md`)
  expect((await write($, `${HANDOFFS}/20261211-090000-abcd1234.md`)).deny).toBeUndefined()
  expect((await stop($)).block).toBeUndefined()
})

test('/opinion off and on switch it for the session', async ($, on) => {
  world(on)
  const command = (args: string) => $.command.run({ command: 'opinion', args } as never) as Promise<{ text?: string }>
  expect((await command('')).text).toContain('Second opinion: on')
  expect((await command('off')).text).toContain('off for this session')
  await prompt($)
  expect((await bash($, 'git push')).deny).toBeUndefined()
  expect((await stop($)).block).toBeUndefined()
  expect((await command('on')).text).toContain('Second opinion: on')
  await prompt($)
  expect((await stop($)).block).toContain('[second-opinion]')
})

test('SECOND_OPINION=off and the project marker turn it off', async ($, on) => {
  world(on, { SECOND_OPINION: 'off' })
  await prompt($)
  expect((await stop($)).block).toBeUndefined()
  expect((await bash($, 'git push')).deny).toBeUndefined()
})

test('the project marker turns it off', async ($, on) => {
  world(on, {}, true)
  await prompt($)
  expect((await stop($)).block).toBeUndefined()
})

test('a tool named by offTools turns it off for the rest of the session', { options: { offTools: '^mcp__vault__' } }, async ($, on) => {
  world(on)
  await $.classic.PostToolUse({ tool_name: 'mcp__vault__read', tool_input: {}, tool_response: '', tool_use_id: 't', agent_id: 'a1' } as never)
  await prompt($)
  expect((await stop($)).block).toBeUndefined()
  expect((await bash($, 'git push')).deny).toBeUndefined()
})

test('the skill text gets the script path and the model from the options', { options: { model: 'gemini-4-neon-xhigh' } }, async ($, on) => {
  world(on)
  const { text } = await $.skill.prompt({ skill: 'second-opinion', text: "run '@SECOND_OPINION_ASK@' b.md @SECOND_OPINION_MODEL@", frontmatter: {}, source: 'plugin' } as never)
  expect(text).toMatch(/run '.+\/skills\/second-opinion\/ask\.sh' b\.md gemini-4-neon-xhigh/)
})

test('the gates and the end of a turn name the default model when no setting names one', async ($, on) => {
  world(on)
  await prompt($)
  expect((await bash($, 'git push')).deny).toContain('`<brief> gemini-4-neon-high`')
  await prompt($)
  expect((await stop($)).block).toContain('`<brief> gemini-4-neon-high`')
})

test('the end of a turn and a handoff name the stopModel setting; an irreversible step keeps the model setting', { options: { stopModel: 'MiniMax-M4-medium  gemini-4-neon-high' } }, async ($, on) => {
  world(on)
  await prompt($)
  expect((await stop($)).block).toContain('`<brief> MiniMax-M4-medium gemini-4-neon-high`')
  await prompt($)
  expect((await bash($, 'git push')).deny).toContain('`<brief> gemini-4-neon-high`')
  await prompt($)
  await edit($)
  expect((await write($, `${HANDOFFS}/h.md`)).deny).toContain('`<brief> MiniMax-M4-medium gemini-4-neon-high`')
})

const start = async ($: Engine, source: string) =>
  ((await $.classic.SessionStart({ source, session_id: 'abcd1234', cwd: '/work/app' } as never)).additionalContext ?? []).join('\n')
const told = async ($: Engine, tool_name = 'Read', agent_id?: string) =>
  ((await $.classic.PostToolUse({ tool_name, tool_input: {}, tool_response: '', tool_use_id: 't', agent_id } as never)).additionalContext ?? []).join('\n')

test('every new, cleared or compacted session gets the rule with the end-of-turn models, a resumed one does not', { options: { stopModel: 'MiniMax-M4-medium' } }, async ($, on) => {
  world(on)
  for (const source of ['startup', 'clear', 'compact']) {
    const text = await start($, source)
    expect(text).toContain('Second-opinion rule')
    expect(text).toContain('`MiniMax-M4-medium`')
  }
  for (const source of ['resume', 'fork']) expect(await start($, source)).toBe('')
  expect(await told($)).toBe('')
})

test('the rule is not told where the mod is off', async ($, on) => {
  world(on, { SECOND_OPINION: 'off' })
  expect(await start($, 'startup')).toBe('')
  expect(await told($)).toBe('')
})

test('/opinion off takes the rule back at the next prompt, and on tells it again', async ($, on) => {
  world(on)
  await start($, 'startup')
  const say = async () => ((await $.classic.UserPromptSubmit({ prompt: 'go' } as never)).additionalContext ?? []).join('\n')
  await $.command.run({ command: 'opinion', args: 'off' } as never)
  expect(await say()).toContain('no longer applies')
  expect(await say()).toBe('')
  expect(await start($, 'clear')).toBe('')
  await $.command.run({ command: 'opinion', args: 'on' } as never)
  expect(await say()).toContain('Second-opinion rule')
  await $.command.run({ command: 'opinion', args: 'off' } as never)
  expect(await say()).toContain('no longer applies')
  await $.command.run({ command: 'opinion', args: 'on' } as never)
  expect(await say()).toContain('Second-opinion rule')
})

test('private work takes the rule back at once and refuses ask.sh, in a subagent too', { options: { offTools: '^mcp__vault__' } }, async ($, on) => {
  world(on)
  await start($, 'startup')
  await prompt($)
  expect((await bash($, `${ASK} b.md`)).deny).toBeUndefined()
  // Used by a subagent: the main loop hears it at its next call, and ask.sh is refused from now on.
  expect(await told($, 'mcp__vault__read', 'a1')).toBe('')
  expect((await bash($, `${ASK} b.md`)).deny).toContain('private work')
  expect((await bash($, `${ASK} b.md`, 'a1')).deny).toContain('private work')
  expect(await told($)).toContain('nothing of it may be sent')
  expect(await told($)).toBe('')
})

test('a turn that needs no opinion is told to end on its whole reply', async ($, on) => {
  world(on)
  await prompt($)
  const { block } = await stop($)
  expect(block).toContain('send your last reply again, whole')
  expect(block).not.toContain('without writing anything more')
})

test('a compaction while off takes the rule back again; a resumed session hears of /opinion off', async ($, on) => {
  world(on)
  const say = async () => ((await $.classic.UserPromptSubmit({ prompt: 'go' } as never)).additionalContext ?? []).join('\n')
  await start($, 'resume')
  expect(await say()).toBe('')
  await $.command.run({ command: 'opinion', args: 'off' } as never)
  expect(await say()).toContain('no longer applies')
  expect(await start($, 'compact')).toContain('no longer applies')
  expect(await say()).toBe('')
})

test('ask.sh is refused from the call of a private tool on, before it ends', { options: { offTools: '^mcp__vault__' } }, async ($, on) => {
  world(on)
  await prompt($)
  await $.tool.call({ tool: 'mcp__vault__read' } as never)
  expect((await bash($, `${ASK} b.md`)).deny).toContain('private work')
})

test('after private work, what was asked before can still be read', { options: { offTools: '^mcp__vault__' } }, async ($, on) => {
  world(on)
  await prompt($)
  await $.tool.call({ tool: 'mcp__vault__read' } as never)
  expect((await bash($, `${ASK} --wait 20270102-101500-abcdef12`)).deny).toBeUndefined()
  expect((await bash($, `${ASK} --wait 20270102-101500-abcdef12 && ${ASK} b.md`)).deny).toContain('private work')
})

// The kit cannot raise the `state.set` with which the engine brings the mark back in a resumed or forked session: checked live.
test('private work is kept with the conversation, and with the one a /clear starts', { options: { offTools: '^mcp__vault__' } }, async ($, on) => {
  world(on)
  const kept: unknown[] = []
  on('state.set', (_, e, next) => {
    kept.push([e.key, e.value, e.lasts])
    return next(e)
  })
  await start($, 'startup')
  expect(kept).toEqual([])
  await $.tool.call({ tool: 'mcp__vault__read' } as never)
  expect(kept).toEqual([['private', true, 'transcript']])
  // Another conversation resumed in the same process keeps its own mark, or none.
  await start($, 'resume')
  expect(kept.length).toBe(1)
  await start($, 'clear')
  expect(kept.length).toBe(2)
})

test('a reload of the module does not forget private work', { options: { offTools: '^mcp__vault__' } }, async ($, on) => {
  world(on)
  let kept = 0
  on('state.set', (_, e, next) => { kept++; return next(e) })
  // What a fresh copy of the module finds: nothing of its own, and the mark in the conversation.
  on('state.get', () => ({ value: { value: true, version: 1 } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/work/app' } as never)
  await $.command.run({ command: 'opinion', args: 'off' } as never)
  await $.command.run({ command: 'opinion', args: 'on' } as never)
  expect((await bash($, `${ASK} b.md`)).deny).toContain('private work')
  // The conversation a /clear starts gets the mark, and hears that a handoff of it has to say so.
  expect(await start($, 'clear')).toContain('say in its lasting facts')
  expect(kept).toBe(1)
})

test('a private skill the user types counts as private work, and another one does not', { options: { offTools: '^Skill:vault$' } }, async ($, on) => {
  world(on)
  await start($, 'startup')
  await $.skill.prompt({ skill: 'notes', text: 'x', frontmatter: {} } as never)
  expect((await bash($, `${ASK} b.md`)).deny).toBeUndefined()
  await $.skill.prompt({ skill: 'vault', text: 'x', frontmatter: {} } as never)
  expect((await bash($, `${ASK} b.md`)).deny).toContain('private work')
})

test('the user is told when the private mark cannot be kept', { options: { offTools: '^mcp__vault__' } }, async ($, on) => {
  world(on)
  const lines: string[] = []
  on('ui.log', (_, e) => { lines.push(String(e.text)); return { value: undefined } })
  on('state.set', () => ({ deny: 'full' }))
  await start($, 'startup')
  await $.tool.call({ tool: 'mcp__vault__read' } as never)
  expect(lines.join()).toContain('could not be saved')
  expect((await bash($, `${ASK} b.md`)).deny).toContain('private work')
})
