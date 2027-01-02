import { expect, test } from 'claude-code/testing'
import { isBoxRun, isNoticeOf, runsBox } from './boxes'

/** Shows only the ones that are judged wrong. */
const all = (commands: readonly string[], is: boolean) => expect(commands.filter(command => runsBox(command) !== is)).toEqual([])

test('a command runs a box whatever comes before it, and with what only prints or reads behind', () => {
  all([
    'agent-box run srt /tmp/task.md', 'agent-box wait 20270101-120000-abcdef', ' agent-box run podman "/tmp/a; b & c.md" --minutes 90 --resume x\n',
    'cd X && agent-box run srt f --minutes 90 > out 2>&1; echo "exit $?"; tail -c 300 out',
    'mkdir -p d && agent-box run srt f', 'sleep 2 && agent-box run srt f', 'make; cp a b\nagent-box run srt f',
    'S=/tmp/x; agent-box run srt "$S/f" 2>&1 | tee "$S/out"; exit ${pipestatus[1]}',
    'agent-box run srt f < /dev/null', 'agent-box run srt f </dev/null >out 2>err; rc=$?; echo "rc=$rc"; exit $rc',
    'agent-box run srt f; agent-box show srt b > f; grep -n x f', 'agent-box run srt f > o; agent-box runs --json | jq -r ".[0].state"',
    'agent-box run srt a; agent-box run podman b; agent-box wait x',
    '"$HOME"/.local/bin/agent-box run srt f &> out', "'/my tools/agent-box' run srt f", '~/bin/agent-box \\\n  run srt \\\n  f',
    'FOO=1 timeout -k 5 90m agent-box run srt f', 'bash ~/x/bin/agent-box run srt f', 'agent-box run srt "$(ls -t d | head -1)"',
    '(cd X && agent-box run srt f) 2>&1 | tail -5', '{ agent-box run srt f; echo "$?"; } > out 2>&1', 'out=$(agent-box run srt f); echo "$out"',
    'if agent-box run srt f; then echo ok; else echo "no: $?"; fi', 'agent-box run srt f || { tail -5 err; exit 1; }',
    't=$SECONDS; agent-box run srt f; echo "$((SECONDS - t)) s, $(date) $(wc -l < out)"',
    'until [ -e go ]; do sleep 5; done; agent-box run srt f', 'case $x in a) make;; esac; agent-box run srt f', 'diff <(make a) <(make b); agent-box run srt f',
    'agent-box run srt f # and then; make &', 'agent-box run srt f > >(tee out)', 'agent-box run srt f |& cut -c1-200',
    'agent-box run srt f; command -v make; [ -s out ] && sed -n "1,5p;$p" out; test -e x || true', "echo $'it\\'s; a & b' \"a & b\"; agent-box run srt f; printf '%s & %s\\n' a b",
    'cat f | agent-box run srt g'
  ], true)
})

test('with anything else behind it, or a lone `&` anywhere, it is a doubt', () => {
  all([
    'agent-box run srt f; make', 'agent-box run srt f && ./deploy', 'agent-box run srt f || make', 'agent-box run srt f\nmake', 'agent-box run srt f | sh', 'agent-box run srt f | bash -s', 'agent-box run srt f; bash x.sh',
    'agent-box run srt f; agent-box publish srt b c', 'agent-box run srt f; agent-box stop x', 'agent-box run srt a; make; agent-box run srt b',
    'agent-box run srt f; echo "$(make)"', 'agent-box run srt f; echo `make`', 'agent-box run srt f; tail "`make`"', 'agent-box run srt f; cat <(make)',
    'agent-box run srt f > >(make)', 'agent-box run srt f <(make; echo)', 'make | agent-box run srt f',
    'agent-box run srt f; command make', 'agent-box run srt f; env A=1 make', 'agent-box run srt f; A=1 make', 'agent-box run srt f; > out make', 'agent-box run srt f; timeout 5 make',
    "agent-box run srt f; bash -c 'make'", "agent-box run srt f; sed -i 's/a/b/' x.ts", 'agent-box run srt f; sed -ni.bak p x.ts', 'agent-box run srt f; if make; then echo; fi',
    'agent-box run srt f; (make)', 'agent-box run srt f; { make; }', 'agent-box run srt f; ${X:-make}', 'for f in a b; do make; agent-box run srt $f; done',
    'server & agent-box run srt f', '(server &); agent-box run srt f', 'agent-box run srt f & echo', 'agent-box run srt f &', 'agent-box run srt f; echo x &',
    'agent-box run srt f; echo "$(tail -f x &)"', 'agent-box run srt f > >(tee a & tee b)', 'agent-box run srt f; echo $((1<<2)); make', 'agent-box run srt f; echo $(case x in x) echo;; esac); make'
  ], false)
})

test('a run in quotes, in the text of a here-document or in a comment is none, and what such a text says behind a run is no command', () => {
  all([
    'echo "agent-box run srt f"', "echo 'x; agent-box run srt f'", "git commit -m 'agent-box run srt f; then'", '# agent-box run srt f\nmake', 'echo agent-box run srt f',
    "cat > t.md <<'EOF'\nagent-box run srt f\nEOF", 'cat > t.md <<EOF; make\nagent-box run srt f\nEOF\n', "bash -c 'agent-box run srt f'",
    'agent-box open srt', 'agent-box runs', 'agent-box run', 'agent-box show srt b', 'agent-box publish srt b c', 'my-agent-box run srt f', 'agent-box-old run srt f', 'make', '',
    'agent-box run srt "f', "agent-box run srt 'f", "agent-box run srt $'f", 'agent-box run srt $(f', 'agent-box run srt f <<EOF\nmake', 'agent-box run srt f <<EOF'
  ], false)
  all([
    "cat > t.md <<'EOF'\nIt's \"text & more\nmake $(\nEOF\nagent-box run srt t.md", 'cat > t.md <<-"THE END"\n\tEOF\n\tTHE END\nagent-box run srt t.md; echo "$?"',
    "agent-box run srt f; cat <<'EOF'\nmake & deploy\nEOF\necho", 'cat <<A <<B; agent-box run srt f\nmake\nA\ndeploy &\nB\ntail out',
    "T=$(cat <<'EOF'\nmake & it's\nEOF\n); agent-box run srt f"
  ], true)
  all(["agent-box run srt f; cat <<'EOF'\ntext\nEOF\nmake", 'cat <<A; agent-box run srt f\nA\nmake'], false)
})

test('the engine gives the beginning of a long command, and that is a doubt', () => {
  const command = `agent-box run srt ${'x'.repeat(980)}`
  expect([isBoxRun({ type: 'shell', command }), isBoxRun({ type: 'shell', command: `${command}... [+120 chars]` })]).toEqual([true, false])
  expect([isBoxRun({ type: 'monitor', command }), isBoxRun({ type: 'shell' }), isBoxRun({})]).toEqual([false, false, false])
})

for (const part of [
  'x', ' ', '"', "'", '`', '\\', '$', '$(', '$((', '$((a', '$((a(b)', '${', '${a', "$'", '(', ')', '((', '<(', '<', '>', '2>', '&', '&>', '|', ';', '\n', '#', ' #', '<<a\n', '<<a\na\n',
  '<<-a\n\t', 'a=', 'a[', 'if ', 'env ', '-', '1 ', 'case x in x) ', 'case x)', '"$(', '"`', '; echo "$(echo', ' 2>x', 'agent-box run ', 'agent-box run srt f;', 'echo | '
]) {
  test(`a hostile text takes no time: ${JSON.stringify(part)} again and again`, () => {
    const text = part.repeat(Math.ceil(100_000 / part.length))
    for (const command of [text, `agent-box run srt f; ${text}`, `${text}; agent-box run srt f`]) expect(typeof runsBox(command)).toBe('boolean')
  })
}

test('a notice is of a box when every task that it names is one', () => {
  const notice = (...ids: string[]) => ids.map(id => `<task-notification>\n<task-id>${id}</task-id>\n</task-notification>`).join('\n')
  const is = (boxes: string[], text: string) => isNoticeOf(new Set(boxes), text)
  expect([is(['b1', 'b2'], notice('b1')), is(['b1', 'b2'], notice('b2', 'b1'))]).toEqual([true, true])
  expect([is(['b1'], notice('b1', 'm1')), is(['b1'], notice('m1')), is([], notice('b1')), is(['b1'], 'b1')]).toEqual([false, false, false, false])
})
