import { expect, test } from 'claude-code/testing'

test('/sessions runs the bundled script and shows its output only to the person', async ($, on) => {
  const calls: { argv: readonly string[]; columns?: string }[] = []
  on('process.run', (_, e) => {
    calls.push({ argv: e.argv, columns: e.init?.env?.COLUMNS })
    return { value: { exitCode: 0, stdout: 'Claude sessions · 2 open\n', stderr: '' } }
  })
  on('command.register', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const result = await $.command.run({ command: 'sessions', args: '-s --offline' })
  expect(result.text).toBe('Claude sessions · 2 open')
  expect(calls.length).toBe(1)
  expect(calls[0].argv.slice(0, 1)).toEqual(['python3'])
  expect(calls[0].argv[1].endsWith('/bin/claude-sessions')).toBe(true)
  expect(calls[0].argv.slice(2)).toEqual(['--color', 'never', '-s', '--offline'])
  expect(calls[0].columns).toBe('120') // no terminal measured in a test
})

test('/sessions leaves a blank line before a table', async ($, on) => {
  const table = '| Session | handoff |\n| ------- | ------- |\n|         | 0.7.0   |\n| a · B   | 0.5.0 ⟳ |'
  on('process.run', () => ({ value: { exitCode: 0, stdout: `${table}\n`, stderr: '' } }))
  on('command.register', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const result = await $.command.run({ command: 'sessions', args: '-o' })
  expect(result.text).toBe(`\n\n${table}`)
})

test('/sessions asks for the width that Claude Code draws: a table gets 9 columns less, the rest 6', async ($, on) => {
  const asked: (string | undefined)[] = []
  on('process.run', (_, e) => {
    asked.push(e.init?.env?.COLUMNS)
    return { value: { exitCode: 0, stdout: '', stderr: '' } }
  })
  on('command.register', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const widths = async (args: string) => {
    asked.length = 0
    for (const columns of [62, 80, 140]) {
      await $.command.run({ command: 'sessions', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns } })
    }
    await $.command.run({ command: 'sessions', args }) // no terminal measured
    return [...asked]
  }
  for (const table of ['-p', '--plugins', '-o', '--outdated']) {
    expect(await widths(`${table} --offline`)).toEqual(['60', '71', '131', '120'])
  }
  for (const lines of ['-s', '-u', '--usage']) {
    expect(await widths(`${lines} --offline`)).toEqual(['60', '74', '134', '120'])
  }
})

test('/sessions names an unknown option instead of ignoring it, and runs nothing', async ($, on) => {
  let ran = false
  on('process.run', () => {
    ran = true
    return { value: { exitCode: 0, stdout: '', stderr: '' } }
  })
  on('command.register', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const result = await $.command.run({ command: 'sessions', args: '--ofline' })
  expect(result.text).toBe('Unknown option --ofline. Use: -s | --short, -l | --long, -p | --plugins, -o | --outdated, -u | --usage, --project, --offline')
  expect(ran).toBe(false)
})
