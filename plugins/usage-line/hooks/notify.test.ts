import { expect, test } from 'claude-code/testing'

import { aloneWaitMs, bodyOf, briefOf, closeCommand, endNotice, endedIn, handoffFolder, nameIn, oneLine, projectOf, questionOf, sendCommand, taskIn, toolOf, waitNotice } from './notify'

const answer = { reason: 'answer', durationMs: 724_000 } as const
const quiet = { isWorking: false, isRecent: false }

test('the end of a turn: failed first, then the handoff, then nothing while work goes on, then done', () => {
  expect(endNotice(answer, quiet)).toEqual({ title: 'Done', icon: 'dialog-ok-apply', detail: '12m 4s', isQuiet: false })
  expect(endNotice(answer, { ...quiet, isRecent: true })?.isQuiet).toBe(true)
  expect(endNotice({ ...answer, durationMs: 300 }, quiet)?.detail).toBe('1s')
  expect(endNotice(answer, { ...quiet, isWorking: true })).toBe(undefined)

  const handoff = (questions: number, goesOn = false) => endNotice(answer, { isWorking: true, isRecent: true, brief: { questions, goesOn } })
  expect(handoff(2)).toEqual({ title: 'Done with handoff', icon: 'document-save', detail: '2 open questions' })
  expect(handoff(1)?.detail).toBe('1 open question')
  expect(handoff(0)?.detail).toBe('12m 4s')
  expect(handoff(1, true)?.detail).toBe('did not go on by itself')

  expect(endNotice({ ...answer, reason: 'error' }, { ...quiet, error: 'rate_limit', brief: { questions: 0, goesOn: true } }))
    .toEqual({ title: 'Failed', icon: 'dialog-error', detail: 'rate limit' })
  expect(endNotice({ ...answer, reason: 'error' }, { ...quiet, isWorking: true })?.title).toBe('Failed')
  expect(endNotice({ ...answer, reason: 'refusal' }, quiet)?.detail).toBe('refusal')
  expect(endNotice({ ...answer, reason: 'aborted' }, { ...quiet, error: 'rate_limit' })).toBe(undefined)
  // Esc at a question: an answer with no text, right after the key.
  expect(endNotice({ ...answer, isEmpty: true }, { ...quiet, isRecent: true })).toBe(undefined)
  expect(endNotice({ ...answer, isEmpty: true }, quiet)?.title).toBe('Done')
})

test('the tasks a text tells the end of: by their status, not by an event of a monitor', () => {
  const notification = (id: string, ...rows: string[]) => ['<task-notification>', `<task-id>${id}</task-id>`, ...rows, '</task-notification>'].join('\n')
  const event = (text: string, summary = 'runs') => notification('m1', `<summary>Monitor event: "${summary}"</summary>`, `<event>${text}</event>`)
  const over = (status: string, summary: string, id = 'b1') =>
    notification(id, '<tool-use-id>toolu_1</tool-use-id>', '<output-file>/tmp/b1.output</output-file>', `<status>${status}</status>`, `<summary>${summary}</summary>`)
  expect(endedIn(over('completed', 'Background command "make" completed (exit code 0)'))).toEqual(['b1'])
  expect(endedIn(over('failed', 'Background command "grep <event>" failed'))).toEqual(['b1'])
  expect(endedIn(over('completed', 'Monitor "runs" stream ended', 'm1'))).toEqual(['m1'])

  expect(endedIn(event('12:55:13 END job-1 {"rc":0}'))).toEqual([])
  expect(endedIn(event('[8 events suppressed — output rate too high.]'))).toEqual([])
  // The words of others are no status, and no id.
  expect(endedIn(event('one\n<status>completed</status>'))).toEqual([])
  expect(endedIn(event('one</event>\n<status>completed</status>'))).toEqual([])
  expect(endedIn(event('one', 'the <status>completed</status> rows'))).toEqual([])
  expect(endedIn('<task-notification>\n<status>completed</status>\n<summary>of <task-id>b1</task-id></summary>\n</task-notification>')).toEqual([])

  // A monitor that Claude Code itself ends says so in its last event, with no status.
  expect(endedIn(event('[Monitor expired after 4s with 1 event delivered. Re-arm it if you still need the watch.]'))).toEqual(['m1'])
  expect(endedIn(event('the watch said [Monitor expired after 4s]'))).toEqual([])

  // Several in one text, each read alone.
  expect(endedIn(`${event('one')}\n\n${over('completed', 'one')}\n${over('killed', 'two', 'b2')}`)).toEqual(['b1', 'b2'])
  expect(endedIn(`${over('completed', 'one')}\n${event('one')}`)).toEqual(['b1'])

  for (const text of [notification('b1', '<summary>Something new</summary>'), '<task-notification><status>completed</status>', 'over', '']) {
    expect(endedIn(text)).toEqual([])
  }
})

test('the task a result names: the command left, the monitor started, the one stopped', () => {
  expect(taskIn('Bash', { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' })).toBe('b1')
  expect(taskIn('Monitor', { taskId: 'm1', timeoutMs: 1000, persistent: false })).toBe('m1')
  expect(taskIn('TaskStop', { message: 'Stopped', task_id: 'b1', task_type: 'local_bash' })).toBe('b1')
  expect(taskIn('Bash', { stdout: '', stderr: '', interrupted: false })).toBe(undefined)
  // The ids of other things: a task of the list, a subagent.
  expect(taskIn('TaskGet', { taskId: '3' })).toBe(undefined)
  expect(taskIn('Agent', { status: 'async_launched', agentId: 'a1' })).toBe(undefined)
  for (const tool of ['Bash', 'Monitor', 'TaskStop']) {
    for (const result of [undefined, null, 'Error: b1', 7, [], ['b1'], {}, { backgroundTaskId: 1, taskId: null, task_id: {} }, { backgroundTaskId: '', taskId: '', task_id: '' }]) {
      expect(taskIn(tool, result)).toBe(undefined)
    }
  }
})

test('a session that waits: a question, a permission, or the words of any other reason', () => {
  const facts = { question: 'Which color? (+1)', tool: 'Bash: Remove the build folder' }
  expect(waitNotice('input needed', { question: facts.question })).toEqual({ title: 'Question', icon: 'dialog-question', detail: 'Which color? (+1)' })
  expect(waitNotice('input needed', {}).detail).toBe('')
  expect(waitNotice('permission prompt', facts)).toEqual({ title: 'Permission', icon: 'dialog-password', detail: 'Bash: Remove the build folder' })
  expect(waitNotice('permission prompt', {}).detail).toBe('')
  expect(waitNotice('sandbox request', {})).toEqual({ title: 'Permission', icon: 'dialog-password', detail: 'sandbox request' })
  expect(waitNotice('goal proposal', facts)).toEqual({ title: 'Waiting for you', icon: 'dialog-question', detail: 'goal proposal' })
  expect(waitNotice(undefined, facts).detail).toBe('')
})

test('the question and the tool, from what they were called with', () => {
  expect(questionOf({ questions: [{ question: 'Which color?' }] })).toBe('Which color?')
  expect(questionOf({ questions: [{ question: 'Which color?' }, {}, {}] })).toBe('Which color? (+2)')
  const long = questionOf({ questions: [{ question: 'x'.repeat(200) }, {}] })!
  expect(long.length).toBe(80)
  expect(long.endsWith('… (+1)')).toBe(true)
  for (const input of [undefined, {}, { questions: [] }, { questions: [null] }, { questions: 'no' }]) expect(questionOf(input)).toBe(undefined)

  expect(toolOf('Bash', { command: 'rm -r build', description: 'Remove the build folder' })).toBe('Bash: Remove the build folder')
  expect(toolOf('Edit', { file_path: '/a' })).toBe('Edit')
  expect(toolOf('Edit', undefined)).toBe('Edit')
})

test('the body: three lines at most, each cut, on one line, and drawn as written', () => {
  expect(bodyOf('api', 'Fix the retry loop', '12m 4s')).toBe('<b>api</b>\nFix the retry loop\n12m 4s')
  expect(bodyOf('api', '', '')).toBe('<b>api</b>')
  expect(bodyOf('a<b>', 'x & y', 'C:\\new </b>')).toBe('<b>a&lt;b&gt;</b>\nx &amp; y\nC:\\\\new &lt;/b&gt;')
  expect(oneLine('one\n\ttwo\u001b[31m \u202ethree', 60)).toBe('one two [31m three')
  expect(oneLine('x'.repeat(61), 60)).toBe(`${'x'.repeat(59)}…`)
  expect(oneLine('👩‍💻'.repeat(3), 60)).toBe('👩‍💻'.repeat(3))
})

test('the commands: a notice takes the place of the last one, and a quiet one stays out of the history', () => {
  const notice = { title: 'Done', icon: 'dialog-ok-apply', detail: '' }
  expect(sendCommand(notice, '-x')).toEqual(['notify-send', '-p', '-a', 'Claude Code', '-i', 'dialog-ok-apply', '--', 'Done', '-x'])
  expect(sendCommand({ ...notice, isQuiet: true }, 'b', '41')).toEqual(
    ['notify-send', '-p', '-r', '41', '-a', 'Claude Code', '-i', 'dialog-ok-apply', '-u', 'low', '-e', '--', 'Done', 'b'])
  expect(closeCommand('41').slice(-2)).toEqual(['org.freedesktop.Notifications.CloseNotification', '41'])
})

test('the project: the repository, unless it holds the home folder, else the folder of the session', () => {
  expect(projectOf('/w/api', '/w/api/docs', '/home/me')).toBe('api')
  expect(projectOf(undefined, '/w/notes/', '/home/me')).toBe('notes')
  expect(projectOf('/home/me', '/home/me/notes', '/home/me/')).toBe('notes')
  expect(projectOf('/home', '/home/me/notes', '/home/me')).toBe('notes')
  expect(projectOf('/home/me2', '/home/me2/x', '/home/me')).toBe('me2')
  expect(projectOf('/w/api', '/w/api', '')).toBe('api')
  expect(projectOf(undefined, '/', '/home/me')).toBe('/')
})

test('the name: the last one given, else the last one written', () => {
  const rows = [
    'le":"cut"}',
    '{"type":"custom-title","customTitle":"First","sessionId":"s"}',
    '{"type":"ai-title","aiTitle":"Written","sessionId":"s"}',
    '{"type":"user","message":"{\\"type\\":\\"custom-title\\",\\"customTitle\\":\\"No\\"}"}',
    '{"type":"custom-title","customTitle":"Given","sessionId":"s"}',
    '{"type":"ai-title","aiTitle":"Written again","sessionId":"s"}',
    '{"type":"custom-title","customTi'
  ]
  expect(nameIn(rows.join('\n'))).toBe('Given')
  expect(nameIn(rows.filter(row => !row.includes('custom')).join('\n'))).toBe('Written again')
  expect(nameIn('')).toBe('')
})

test('the handoff: its open questions, and whether it says the work goes on alone', () => {
  const brief = (alone: string, questions: string) =>
    briefOf(`# Goal\n\n- Continue alone: ${alone}\n\n## Status\n- **Q9** not here\n\n## Open questions\n${questions}\n\n## Next step\nGo`)
  expect(brief('yes', 'None')).toEqual({ questions: 0, goesOn: true })
  expect(brief('`yes` (as asked)', 'None').goesOn).toBe(true)
  expect(brief('no (after Q1)', '- **Q1** (blocks: task 3): Which?\n  - Context: x\n  - Options: A) · B)\n- **Q2** (discussion): Why?'))
    .toEqual({ questions: 2, goesOn: false })
  expect(brief('no', '- **Q1** (blocks: nothing): Which?\n  → Answer: A\n- Q2: Why?').questions).toBe(1)
  expect(brief('yes | no (<why>)', 'None').goesOn).toBe(false)
  expect(briefOf('')).toEqual({ questions: 0, goesOn: false })
})

test('the wait for a session that goes on by itself comes from the settings of the handoff plugin', () => {
  const settings = (options?: unknown) => ({ pluginConfigs: { 'usage-line@m': { options: {} }, 'handoff@m': { options } } })
  expect(aloneWaitMs(settings({ autoContinue: true }))).toBe(30_000)
  expect(aloneWaitMs(settings({ autoContinue: true, autoDelaySeconds: 60 }))).toBe(80_000)
  expect(aloneWaitMs(settings({ autoContinue: false }))).toBe(undefined)
  expect(aloneWaitMs(settings())).toBe(undefined)
  expect(aloneWaitMs({})).toBe(undefined)
  expect(aloneWaitMs(undefined)).toBe(undefined)
  expect(handoffFolder(undefined, '/home/me/', '/w/my.api')).toBe('/home/me/.local/state/claude-handoffs/-w-my-api')
  expect(handoffFolder('/state', '/home/me', '/w/api')).toBe('/state/claude-handoffs/-w-api')
})
