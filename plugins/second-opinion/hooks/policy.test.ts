import { expect, test } from 'claude-code/testing'
import {
  isAskCommand, isHandoffSkill, isHandoffStep, isIrreversibleCommand, isIrreversibleMcpTool, isProjectEdit, matchesOffTools, modelsOf
} from './policy'

test('irreversible shell steps are recognised wherever they sit in a command line', async () => {
  for (const command of [
    'git push', 'git push -u origin feat/x', 'git -C /repo push origin main', 'git fetch && git push',
    'git tag -s v1.2.3 -m "v1.2.3" && git push origin v1.2.3', 'gh pr create --title x --body y',
    'gh pr merge 12 --squash', 'gh release create v1.0.0', 'gh repo archive owner/repo --yes',
    'cargo publish', 'npm publish', 'podman push img', 'cd /repo; gh issue comment 3 --body ok',
    'GIT_SSH_COMMAND=ssh git push', 'git -c push.default=current --no-pager push', 'timeout 60 git push',
    'agent-box publish srt fix/x 1a2b3c4 --title "x" --body /tmp/b.md', 'cd /repo && agent-box  publish podman fix/x 1a2b3c4',
    'plugins/agent-box/bin/agent-box publish srt fix/x 1a2b3c4', '~/bin/agent-box publish srt fix/x 1a2b3c4',
    "'/home/my dir/agent-box' publish srt fix/x 1a2b3c4", '"$HOME/bin/agent-box" publish srt fix/x 1a2b3c4',
    'bash "/home/my dir/agent-box" publish srt fix/x 1a2b3c4', '"agent-box" publish srt fix/x 1a2b3c4',
    '"$HOME"/bin/agent-box publish srt fix/x 1a2b3c4', '/home/my\\ dir/agent-box publish srt fix/x 1a2b3c4',
    'agent-box publish srt fix/x 1a2b3c4 --dry-run', 'agent-box publish'
  ]) expect([command, isIrreversibleCommand(command)]).toEqual([command, true])
})

test('ordinary commands pass', async () => {
  for (const command of [
    'git status', 'git log --oneline -5', 'gh pr view 12', 'gh pr checks 12 --watch', 'gh run watch 1',
    'echo "git push later"', 'grep -n push README.md', 'git commit -m "push the guard"', 'cargo build',
    'git -C push status', 'gitk push', 'git pushx', 'agent-box show srt publish', 'agent-box open srt "publish it"',
    'agent-box build', 'agent-box check podman', 'agent-box --help', 'my-agent-box publish', 'cat bin/agent-box publish',
    'echo "agent-box publish later"', 'ls agent-box/publish', '"/home/my agent-box" publish',
    '"agent-box publish" pushes the branch', "'/x/agent-box publish'", 'agent-box publish-check', 'agent-box/x publish'
  ]) expect([command, isIrreversibleCommand(command)]).toEqual([command, false])
})

test('text in quotes is not a step, however it reads', async () => {
  for (const command of [
    "grep -rn 'git push\\|npm publish' plugins", 'grep -nE "x|npm publish|git push origin" README.md',
    "rg 'a;git push origin main' .", 'git commit -m "fix: the gate\n\ngit push origin is not run here"',
    "git commit -m 'a && gh pr merge 1'", 'echo "it\\"s; npm publish now" && ls', "printf '%s' \"a\n'b'; git push x\"",
    "echo $'it\\'s; npm publish now'", 'ls # then; git push origin main', "jq '.a | .b' f.json"
  ]) expect([command, isIrreversibleCommand(command)]).toEqual([command, false])
})

test('a step is seen beside, after and inside quotes that run it', async () => {
  for (const command of [
    "grep 'a|b' f && git push", "echo 'it;s' ; git push origin", 'git commit -m "it\'s done" && git push',
    "git commit -m \"$(cat <<'EOF'\nfix: it's done\nEOF\n)\" && git push", "cat > b.md <<'X'\nIt doesn't work\nX\ngh pr create -F b.md",
    "cat <<-X\n\tit's\n\tX\ngit push", 'ls # it\'s here\ngit push # it\'s sent', "echo it's; git push origin",
    'out="$(cd r && git push origin main 2>&1)"', 'url=$(gh pr create --fill)', 'echo "`git push origin main`"', '(cd r && git push)',
    "bash -c 'cd r && git push origin main'", 'bash -lc "cd r; git push"', "ssh host 'cd r && git push origin main'",
    "timeout 60 /bin/sh -c 'git push'", "eval 'git push'", 'cd r && \\\n  git push', 'case $x in a) git push;; esac',
    'n=$((1<<2))\ngit push', "cat <<<'a' && git push", 'echo $(pwd)#tag; git push', 'echo `pwd`#tag; git push',
    'out="$(case $x in a) echo 1; git push;; esac)"', "git submodule foreach 'git add -A && git push origin'",
    "git rebase main --exec 'make && git push origin x'", 'echo "${x:-"it\'s"}" && git push # don\'t'
  ]) expect([command, isIrreversibleCommand(command)]).toEqual([command, true])
})

// Whether the text of a here-document should count is a separate decision: it still does.
test('a line of a here-document still counts', async () => {
  expect(isIrreversibleCommand("cat > run.sh <<'X'\ncd r\ngit push origin main\nX")).toBe(true)
})

test('long, crafted command lines are matched in linear time', async () => {
  const start = Date.now()
  const crafted = ['!== ', '-- -', ' -C --=!', 'a=b=', "timeout '", 'x '].map(piece => `git ${piece.repeat(5000)}`)
  crafted.push(...["'", '"', ''].map(quote => quote + '/agent-box'.repeat(5000)), `agent-box${' '.repeat(50000)}`,
    ...["''", '""', "'a'\"b\"", '\\ ', "a'"].map(piece => piece.repeat(20000)),
    ...['$(', '"$(', '`', '(', ')', '<<a ', '<<a\n', "<<a\na\n", '# ', "bash '", 'bash "\\"', "sh ''"].map(piece => piece.repeat(4000)))
  for (const command of crafted) {
    expect(isIrreversibleCommand(command)).toBe(false)
    expect(isAskCommand(command)).toBe(false)
  }
  expect(Date.now() - start).toBeLessThan(2000)
})

test('MCP tools that publish, send or merge are irreversible', async () => {
  expect(isIrreversibleMcpTool('mcp__claude-artifacts__publish_version')).toBe(true)
  expect(isIrreversibleMcpTool('mcp__github__merge_pull_request')).toBe(true)
  expect(isIrreversibleMcpTool('mcp__claude-artifacts__read_artifact')).toBe(false)
})

test('ask.sh counts when it runs, wherever it sits in a command line', async () => {
  const ask = '/home/me/.claude/plugins/cache/m/second-opinion/0.1.0/skills/second-opinion/ask.sh'
  for (const command of [
    `'${ask}' /tmp/b.md`, `${ask} /tmp/b.md gemini-4-neon-xhigh`, `"/home/my dir/second-opinion/ask.sh" b.md`,
    `bash '${ask}' b.md`, `timeout 700 '${ask}' b.md`, `cd /work && '${ask}' b.md 2>&1 | tail -20`,
    `SECOND=1 '${ask}' b.md`, `out="$('${ask}' b.md)"`, `bash -c "cd /work && '${ask}' b.md"`
  ]) expect([command, isAskCommand(command)]).toEqual([command, true])
})

test('reading ask.sh or naming it is not asking', async () => {
  const ask = '/home/me/.claude/plugins/cache/m/second-opinion/0.1.0/skills/second-opinion/ask.sh'
  for (const command of [
    `cat '${ask}'`, `sed -n 1,40p ${ask}`, `shellcheck ${ask}`, `grep -n agy "${ask}"`, `ls -l ${ask}`,
    `echo 'run ${ask} later'`, `echo 'first a; ${ask} b.md'`, './ask.sh brief.md', `bash -n ${ask}`, `bash -n '${ask}'`, `cp ${ask} /tmp/ask.sh.bak`
  ]) expect([command, isAskCommand(command)]).toEqual([command, false])
})

test('ask.sh --wait reads what was asked before, so it is not asking; anything asked beside it is', async () => {
  const ask = '/home/me/.claude/plugins/cache/m/second-opinion/0.5.0/skills/second-opinion/ask.sh'
  const name = '20270102-101500-abcdef12'
  for (const command of [
    `'${ask}' --wait ${name}`, `${ask}  --wait ${name} 2>&1 | tail -40`, `bash "${ask}" --wait ${name}`, `'${ask}' --wait`,
    `cd /work && '${ask}' \\\n  --wait ${name}`
  ]) expect([command, isAskCommand(command)]).toEqual([command, false])
  for (const command of [
    `'${ask}' --wait ${name}; '${ask}' b.md`, `'${ask}' --wait "$('${ask}' b.md)"`, `'${ask}' b.md --wait ${name}`,
    `'${ask}' --waiting.md`, `'${ask}' ./--wait`, `'${ask}' --wait ${name} && bash -c "${ask} b.md"`
  ]) expect([command, isAskCommand(command)]).toEqual([command, true])
})

test('handoff steps are recognised by the handoff folder', async () => {
  const d = '/home/me/.local/state/claude-handoffs/-work-app'
  expect(isHandoffStep('Bash', { command: `d='${d}'; sid8=abcd1234; mkdir -p "$d/archive"` })).toBe(true)
  expect(isHandoffStep('Write', { file_path: `${d}/20261211-090000-abcd1234.md` })).toBe(true)
  expect(isHandoffStep('Edit', { file_path: `${d}/20261211-090000-abcd1234.md` })).toBe(true)
  expect(isHandoffStep('Edit', { file_path: `${d}/archive/a.claimed-abcd1234.md` })).toBe(false)
  expect(isHandoffStep('Bash', { command: `ls ${d}; cat ${d}/a.md` })).toBe(false)
  expect(isHandoffSkill('Skill', { skill: 'handoff:handoff' })).toBe(true)
  expect(isHandoffSkill('Skill', { skill: 'handoff:handoff', args: 'resume a.md' })).toBe(false)
  expect(isHandoffSkill('Skill', { skill: 'commit' })).toBe(false)
  expect(isHandoffStep('Read', { file_path: `${d}/20261211-090000-abcd1234.md` })).toBe(false)
  expect(isHandoffStep('Bash', { command: 'git status --short' })).toBe(false)
  expect(isHandoffStep('Write', { file_path: '/work/app/docs/handoff.md' })).toBe(false)
})

test('only edits of project files count as work', async () => {
  expect(isProjectEdit('Edit', { file_path: '/work/app/src/main.rs' })).toBe(true)
  expect(isProjectEdit('NotebookEdit', { notebook_path: '/work/app/a.ipynb' })).toBe(true)
  expect(isProjectEdit('Write', { file_path: '/home/me/.local/state/claude-handoffs/x/a.md' })).toBe(false)
  expect(isProjectEdit('Write', { file_path: '/home/me/.claude/projects/p/memory/m.md' })).toBe(false)
  expect(isProjectEdit('Write', { file_path: '/tmp/claude-1000/s/1/scratchpad/brief.md' })).toBe(false)
  expect(isProjectEdit('Read', { file_path: '/work/app/src/main.rs' })).toBe(false)
})

test('the offTools pattern matches tool names and Skill:<name>, and empty or broken matches nothing', async () => {
  expect(matchesOffTools('^mcp__vault__', 'mcp__vault__read', {})).toBe(true)
  expect(matchesOffTools('^Skill:private-', 'Skill', { skill: 'private-notes' })).toBe(true)
  expect(matchesOffTools('^Skill:private-', 'Skill', { skill: 'second-opinion' })).toBe(false)
  expect(matchesOffTools('', 'mcp__vault__read', {})).toBe(false)
  expect(matchesOffTools('(', 'mcp__vault__read', {})).toBe(false)
})

test('a model setting is split on spaces; unsafe names are dropped and an empty one falls back', async () => {
  expect(modelsOf(' MiniMax-M4-medium   gemini-4-neon-high ', 'x')).toBe('MiniMax-M4-medium gemini-4-neon-high')
  expect(modelsOf('gemini-4-neon-high $(id) a;b -x `ls`', 'x')).toBe('gemini-4-neon-high')
  expect(modelsOf('', 'gemini-4-neon-high')).toBe('gemini-4-neon-high')
  expect(modelsOf(42, 'gemini-4-neon-high')).toBe('gemini-4-neon-high')
})
