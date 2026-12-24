import { expect, mock, test } from 'claude-code/testing'
import type { AgentInfo, ProcessRunResult, SessionInfo, SessionState } from 'claude-code'

const NOW = Date.parse('2026-11-02T12:00:00.000Z')
const RESET_5H = new Date(NOW + 27 * 60_000 + 17_000).toISOString()
const RESET_WEEK = new Date(NOW + (6 * 24 + 19) * 3_600_000 + 60_000).toISOString()

/**
 * The store that every session shares, over `stored`, which a test writes to as another session would: the version of a
 * key changes with what it holds. Each write takes one of the `faults` first: `no lock` rejects it, and a function
 * is what another session writes right before it. Gives the keys read and written, in order; a read under way waits for
 * `slow` to tell what it found.
 */
function shareStore (on: Body[1], stored: Record<string, unknown>, faults: ('no lock' | (() => void))[] = []) {
  const store = { faults, read: [] as string[], written: [] as string[], slow: undefined as Promise<void> | undefined }
  const seen = new Map<string, { text: string; version: number }>()
  const versionOf = (key: string) => {
    const text = JSON.stringify(stored[key])
    if (text === undefined) return 0
    const last = seen.get(key)
    if (last?.text === text) return last.version
    seen.set(key, { text, version: (last?.version ?? 0) + 1 })
    return (last?.version ?? 0) + 1
  }
  on('store.get', async (_, e) => {
    const found = { value: stored[e.key], ...(e.isVersioned ? { version: versionOf(e.key) } : {}) }
    store.read.push(e.key)
    await store.slow
    return found
  })
  on('store.set', (_, e) => {
    const fault = faults.shift()
    if (fault === 'no lock') return { deny: 'no lock' }
    fault?.()
    if (e.ifVersion !== versionOf(e.key)) return { value: { isSet: false, version: versionOf(e.key) } }
    stored[e.key] = JSON.parse(JSON.stringify(e.value))
    store.written.push(e.key)
    return { value: { isSet: true, version: versionOf(e.key) } }
  })
  return store
}

test('a session holding a stale reading draws, and keeps, the newer one another session stored', async ($, on) => {
  // Another session measured 57% and stored it; this one still holds its own 40% from before.
  const usage = {
    limits: [
      { kind: 'five_hour', percentUsed: 57, resetsAt: RESET_5H, readAt: NOW - 60_000 },
      { kind: 'seven_day', percentUsed: 8, resetsAt: RESET_WEEK, readAt: NOW - 60_000 }
    ],
    readAt: NOW - 60_000
  }
  const stored: Record<string, unknown> = { usage }
  const store = shareStore(on, stored)
  on('clock.now', () => ({ value: NOW }))
  on('session.model', () => ({ value: 'claude-opus-5-5[1m]' }))
  on('session.usage', () => ({
    value: {
      startedAt: NOW,
      context: { tokens: 115_000, window: 1_000_000, percent: 12 },
      rateLimits: [{ kind: 'five_hour', percentUsed: 40, resetsAt: RESET_5H }]
    }
  }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  // The engine draws nothing beneath: the footer holds only this line.
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box />
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: false })

  const ui = await $.ui.mount({ plugin: 'usage-line', surface: 'terminal', component: 'SessionMode', props: { modes: [] } })
  const texts = (await ui.findAll({ type: 'Text' })).map(node => node.text).join('')
  expect(texts).toBe('Opus 5.5 | C 12% (115k/1m) | H 57% (27m 17s) | W 8% (6d 19h) | 1m 0s ago')
  expect(stored).toEqual({ usage })
  expect(store.written).toEqual([])
  await ui.unmount()
})

test('the effort comes from the settings, then from each request; the age counts from the last response', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  // Stored by a version that did not date its readings: it may be another account's.
  const limits = [{ kind: 'five_hour', percentUsed: 9, resetsAt: RESET_5H }]
  const stored: Record<string, unknown> = { limits }
  shareStore(on, stored)
  on('settings.read', () => ({ value: { effortLevel: 'high', modelSettings: { 'claude-opus-5-5': { effortLevel: 'xhigh' } } } }))
  on('session.model', () => ({ value: 'claude-opus-5-5[1m]' }))
  on('session.usage', () => ({
    value: { startedAt: NOW, context: { window: 1_000_000 }, rateLimits: [{ kind: 'five_hour', percentUsed: 9, resetsAt: RESET_5H }] }
  }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.step', async function * (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box />
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: false })
  const text = async () => {
    const ui = await $.ui.mount({ plugin: 'usage-line', surface: 'terminal', component: 'SessionMode', props: { modes: [] } })
    const texts = (await ui.findAll({ type: 'Text' })).map(node => node.text).join('')
    await ui.unmount()
    return texts
  }
  // No response yet: the effort the settings give this model, and no windows.
  expect(await text()).toBe('Opus 5.5 Xhigh')

  const step = $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', effort: 'medium', messageCount: 1 })
  for await (const _ of step) { /* drained */ }
  await step.result
  await clock.advance(20 * 60_000 + 5_000)
  expect(await text()).toBe('Opus 5.5 Medium | H 9% (7m 12s) | 20m 5s ago')
  // For the other sessions to show; the keys of the older versions are left as they were.
  expect(stored).toEqual({ limits, usage: { limits: [{ ...limits[0], readAt: NOW }], readAt: NOW } })
})

test('/effort changes the effort shown at once, before and between prompts', async ($, on) => {
  mock.clock(on, { now: NOW })
  mock.store(on)
  mock.env(on, { CLAUDE_EFFORT: 'medium' })
  // The default effort: the settings name none.
  on('settings.read', () => ({ value: {} }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000 }, rateLimits: [] } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.run', (_, e) => ({ text: `Set effort level to ${e.args} (this session only)` }))
  on('turn.step', async function * (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box />
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: false })
  const text = async () => {
    const ui = await $.ui.mount({ plugin: 'usage-line', surface: 'terminal', component: 'SessionMode', props: { modes: [] } })
    const texts = (await ui.findAll({ type: 'Text' })).map(node => node.text).join('')
    await ui.unmount()
    return texts
  }
  const effort = (args: string) =>
    $.command.run({ command: 'effort', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  const prompt = async (level: 'max' | 'xhigh') => {
    const step = $.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', effort: level, messageCount: 1 })
    for await (const _ of step) { /* drained */ }
    await step.result
  }

  expect(await text()).toBe('Opus 5.5 Medium')
  await effort('max')
  expect(await text()).toBe('Opus 5.5 Max')
  await prompt('max')
  expect(await text()).toBe('Opus 5.5 Max')
  await effort('xhigh')
  expect(await text()).toBe('Opus 5.5 Xhigh')
})

test('another login put on disk mid-session shows its own account and windows, never the ones before', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const stored: Record<string, unknown> = {}
  shareStore(on, stored)
  mock.env(on, { HOME: '/home/someone' })
  const ana = { oauthAccount: { accountUuid: 'a-1', emailAddress: 'ana.longname@example.com' } }
  const bob = {
    oauthAccount: { accountUuid: 'b-2', emailAddress: 'bob@example.org' },
    // What the login record kept of this account's windows when it was last in use.
    cachedUsageUtilization: {
      accountUuid: 'b-2',
      fetchedAtMs: NOW - 60_000,
      utilization: { five_hour: { utilization: 10, resets_at: RESET_5H }, seven_day: { utilization: 70, resets_at: RESET_WEEK } }
    }
  }
  let config: unknown = ana
  let mtimeMs = 1
  on('fs.stat', (_, e) => {
    expect(e.path).toBe('/home/someone/.claude.json')
    return { value: { kind: 'file', size: 1, mtimeMs, isLink: false } }
  })
  on('fs.read', () => ({ value: JSON.stringify(config) }))
  // The windows the engine holds: those the last response reported.
  let rateLimits: { kind: string; percentUsed: number; resetsAt: string }[] = []
  let percentUsed = 40
  on('settings.read', () => ({ value: {} }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000 }, rateLimits } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.step', async function * (_, e) {
    rateLimits = [{ kind: 'five_hour', percentUsed, resetsAt: RESET_5H }]
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box />
  })
  const text = async () => {
    const ui = await $.ui.mount({ plugin: 'usage-line', surface: 'terminal', component: 'SessionMode', props: { modes: [] } })
    const texts = (await ui.findAll({ type: 'Text' })).map(node => node.text).join('')
    await ui.unmount()
    return texts
  }
  const login = async (next: unknown) => {
    config = next
    mtimeMs += 1
    await clock.advance(2000)
  }
  const request = async () => {
    const step = $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', effort: 'medium', messageCount: 1 })
    for await (const _ of step) { /* drained */ }
    await step.result
    await clock.settle()
  }

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await request()
  expect(await text()).toBe('ana.longna*@example* | Opus 5.5 Medium | H 40% (27m 17s) | 0s ago')

  // The engine still holds ana's 40% until a response comes under bob.
  await login(bob)
  expect(await text()).toBe('bob@example* | Opus 5.5 Medium | H 10% (27m 15s) | W 70% (6d 19h) | 1m 2s ago')
  expect(stored['usage:a-1']).toEqual({ limits: [{ kind: 'five_hour', percentUsed: 40, resetsAt: RESET_5H, readAt: NOW }], readAt: NOW })

  percentUsed = 15
  await request()
  await clock.advance(2000)
  expect(await text()).toBe('bob@example* | Opus 5.5 Medium | H 15% (27m 13s) | W 70% (6d 19h) | 2s ago')

  await login(ana)
  expect(await text()).toBe('ana.longna*@example* | Opus 5.5 Medium | H 40% (27m 11s) | 6s ago')
})

test('usage set back mid-window shows once the higher one is over ten minutes old, and a failed request brings nothing old back', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  const stored: Record<string, unknown> = {}
  shareStore(on, stored)
  const week = (percentUsed: number, at: number, readAt = at) =>
    ({ usage: { limits: [{ kind: 'seven_day', percentUsed, resetsAt: RESET_WEEK, readAt: at }], readAt } })
  on('settings.read', () => ({ value: {} }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  let percentUsed = 99
  on('session.usage', () => ({
    value: { startedAt: NOW, context: { window: 1_000_000 }, rateLimits: [{ kind: 'seven_day', percentUsed, resetsAt: RESET_WEEK }] }
  }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  let stopReason: 'end_turn' | null = 'end_turn'
  on('turn.step', async function * (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason, usage: null }
  })
  const request = async () => {
    const step = $.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', effort: 'medium', messageCount: 1 })
    for await (const _ of step) { /* drained */ }
    await step.result
    await clock.advance(2000)
  }

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await request()
  expect(stored).toEqual(week(99, NOW))

  // A lower figure so soon is one read late, until the higher one is over ten minutes older.
  percentUsed = 2
  await request()
  expect(stored).toEqual(week(99, NOW, NOW + 2000))
  await clock.advance(10 * 60_000)
  await request()
  const setBackAt = NOW + 10 * 60_000 + 4000
  expect(stored).toEqual(week(2, setBackAt))

  // Another session read 3% since; this one's request fails, and its 2% stays as old as it was.
  Object.assign(stored, week(3, setBackAt + 1000))
  stopReason = null
  await request()
  expect(stored).toEqual(week(3, setBackAt + 1000))
})

test('a loop the host ended comes back at the next drawing, and a request follows the login on its own', async ($, on) => {
  // A clock of the test's own: while the machine sleeps the host refuses each period that comes due,
  // and a refused period ends the interval.
  let now = NOW
  let isAsleep = false
  let waits: { due: number, end: (isRefused: boolean) => void }[] = []
  on('clock.now', () => ({ value: now }))
  on('clock.every', (_, e) => new Promise((resolve, reject) => {
    waits.push({ due: now + e.ms, end: isRefused => (isRefused ? reject(new Error('the host refused the period')) : resolve({ value: undefined })) })
  }))
  on('classic.FileChanged', () => ({}))
  const settle = async () => {
    for (let i = 0; i < 1000; i++) await Promise.resolve()
  }
  const clock = {
    settle,
    advance: async (ms: number) => {
      const end = now + ms
      for (;;) {
        const due = waits.filter(w => w.due <= end).sort((a, b) => a.due - b.due)[0]
        if (due === undefined) break
        waits = waits.filter(w => w !== due)
        now = due.due
        due.end(isAsleep)
        await settle()
      }
      now = end
      await settle()
    }
  }
  mock.store(on)
  mock.env(on, { HOME: '/home/someone' })
  const ana = { oauthAccount: { accountUuid: 'a-1', emailAddress: 'ana@example.com' } }
  const bob = { oauthAccount: { accountUuid: 'b-2', emailAddress: 'bob@example.org' } }
  let config: unknown = ana
  let mtimeMs = 1
  on('fs.stat', () => ({ value: { kind: 'file', size: 1, mtimeMs, isLink: false } }))
  on('fs.read', () => ({ value: JSON.stringify(config) }))
  let rateLimits: { kind: string; percentUsed: number; resetsAt: string }[] = []
  let percentUsed = 40
  on('settings.read', () => ({ value: {} }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000 }, rateLimits } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.step', async function * (_, e) {
    rateLimits = [{ kind: 'five_hour', percentUsed, resetsAt: RESET_5H }]
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box />
  })
  const text = async () => {
    const ui = await $.ui.mount({ plugin: 'usage-line', surface: 'terminal', component: 'SessionMode', props: { modes: [] } })
    const texts = (await ui.findAll({ type: 'Text' })).map(node => node.text).join('')
    await ui.unmount()
    return texts
  }

  const request = async () => {
    const step = $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', effort: 'medium', messageCount: 1 })
    for await (const _ of step) { /* drained */ }
    await step.result
    await clock.settle()
  }

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await request()
  expect(await text()).toBe('ana@example* | Opus 5.5 Medium | H 40% (27m 17s) | 0s ago')

  isAsleep = true
  await clock.advance(10_000)
  isAsleep = false
  config = bob
  mtimeMs += 1
  await clock.advance(10_000)
  // The drawing finds the loop stopped and starts it again: the next beat reads the login on disk.
  await text()
  await clock.advance(2000)
  expect(await text()).toBe('bob@example* | Opus 5.5 Medium')

  // Stopped again, a request under ana still brings her account back, and its own windows.
  isAsleep = true
  await clock.advance(10_000)
  config = ana
  mtimeMs += 1
  percentUsed = 45
  await request()
  expect(await text()).toMatch(/^ana@example\* \| Opus 5\.5 Medium \| H 45% \(\d+m \d+s\)/)

  // Stopped once more, a change of a file it follows starts it: the next beats read the login with no drawing before.
  isAsleep = true
  await clock.advance(10_000)
  isAsleep = false
  await $.classic.FileChanged({ file_path: '/home/someone/.claude.json', event: 'change' })
  await clock.settle()
  config = bob
  mtimeMs += 1
  await clock.advance(3000)
  expect(await text()).toBe('bob@example* | Opus 5.5 Medium')
})

type Windows = { kind: string; percentUsed: number; resetsAt: string }[]

/** A session whose login on disk and whose engine's windows the test sets, the accounts' windows in `stored`. */
function accounts ($: Body[0], on: Body[1], stored: Record<string, unknown>, faults: Parameters<typeof shareStore>[2] = []) {
  const world = {
    clock: mock.clock(on, { now: NOW }),
    store: shareStore(on, stored, faults),
    /** The windows the engine holds. */
    rateLimits: [] as Windows,
    /** What a request comes to: the windows its headers bring, if any, and how it ends. */
    answer: { ends: 'response' } as { headers?: Windows; ends: 'response' | 'nothing' | 'throws' | 'cut'; until?: Promise<void> },
    /** What the next ask for the usage waits for: the windows it then tells. */
    slow: undefined as Promise<Windows> | undefined,
    login: { id: '', mtimeMs: 0 },
    /** The windows that the login record keeps of an account, and when it fetched them. */
    kept: undefined as { id: string; fiveHour: number; fetchedAtMs: number } | undefined,
    model: 'claude-opus-5-5',
    context: { window: 1_000_000 } as { window: number; tokens?: number; percent?: number },
    /** How many whole looks at the line there were: each asks for the model. */
    looks: 0,
    signIn: (id: string) => {
      world.login = { id, mtimeMs: world.login.mtimeMs + 1 }
    },
    request: async () => {
      const step = $.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', effort: 'medium', messageCount: 1 })
      const { ends } = world.answer
      try {
        for await (const _ of step) if (ends === 'cut') break
        if (ends !== 'cut') await step.result
      } catch { /* the request failed */ }
      await world.clock.settle()
    },
    /** A request that is out, its headers in, until the function this gives is called: then its response ends. */
    send: async (headers: Windows) => {
      let end = () => {}
      world.answer = { headers, ends: 'response', until: new Promise(resolve => (end = resolve)) }
      const request = world.request()
      await world.clock.settle()
      return async () => {
        end()
        await request
      }
    },
    /** The engine tells what it holds, as it does on its own. */
    measure: async () => {
      await $.session.measure({ context: { window: 1_000_000 }, rateLimits: world.rateLimits, changed: ['rateLimits'] } as never)
    },
    text: async () => {
      const ui = await $.ui.mount({ plugin: 'usage-line', surface: 'terminal', component: 'SessionMode', props: { modes: [] } })
      const texts = (await ui.findAll({ type: 'Text' })).map(node => node.text).join('')
      await ui.unmount()
      return texts
    }
  }
  mock.env(on, { HOME: '/home/someone' })
  on('fs.stat', () => ({ value: { kind: 'file', size: 1, mtimeMs: world.login.mtimeMs, isLink: false } }))
  on('fs.read', () => {
    const { login: { id }, kept } = world
    const cachedUsageUtilization = kept && {
      accountUuid: kept.id, fetchedAtMs: kept.fetchedAtMs, utilization: { five_hour: { utilization: kept.fiveHour, resets_at: RESET_5H } }
    }
    return { value: JSON.stringify({ oauthAccount: { accountUuid: id, emailAddress: `${id}@example.com` }, cachedUsageUtilization }) }
  })
  on('settings.read', () => ({ value: {} }))
  on('session.model', () => {
    world.looks++
    return { value: world.model }
  })
  on('session.usage', async () => {
    const { slow } = world
    world.slow = undefined
    return { value: { startedAt: NOW, context: world.context, rateLimits: slow ? await slow : world.rateLimits } }
  })
  on('session.measure', () => ({ changed: ['rateLimits'] }) as never)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.step', async function * (_, e) {
    const { headers, ends, until } = world.answer
    world.rateLimits = headers ?? world.rateLimits
    await until
    if (ends === 'cut') yield { kind: 'text', index: 0, text: 'Hel' }
    if (ends === 'throws') throw new Error('connection reset')
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: ends === 'response' ? 'end_turn' : null, usage: null }
  })
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box />
  })
  return world
}

// Two accounts, as measured: ana's week resets days after bob's, and is far less used.
const HOUR = 3_600_000
const RESET_ANA = new Date(NOW + 129 * HOUR + 60_000).toISOString()
const ANA = [
  { kind: 'five_hour', percentUsed: 40, resetsAt: RESET_5H },
  { kind: 'seven_day', percentUsed: 26, resetsAt: RESET_ANA }
]
const RESET_BOB = new Date(NOW + 35 * HOUR + 60_000).toISOString()
const bobs = (fiveHour: number, week: number) => [
  { kind: 'five_hour', percentUsed: fiveHour, resetsAt: RESET_5H },
  { kind: 'seven_day', percentUsed: week, resetsAt: RESET_BOB }
]
const dated = (limits: Windows, readAt: number) => limits.map(limit => ({ ...limit, readAt }))
/** An account's record as the store holds it: its windows, and when a response last reported them. */
const record = (limits: Windows, readAt: number) => ({ limits: dated(limits, readAt), readAt })

test('loaded again in a session left idle, the windows the engine holds are no one\'s until a response', async ($, on) => {
  const kept = { 'usage:bob': record(bobs(50, 84), NOW - 60_000) }
  const stored: Record<string, unknown> = { ...kept }
  const world = accounts($, on, stored)
  // The last response came under ana, before this module was loaded; the login on disk is bob's since.
  world.rateLimits = ANA
  world.signIn('bob')
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(await world.text()).toBe('bob@example* | Opus 5.5 | H 50% (27m 17s) | W 84% (1d 11h) | 1m 0s ago')
  await world.clock.advance(4000)
  await $.session.measure({ context: { window: 1_000_000 }, rateLimits: ANA, changed: ['rateLimits'] } as never)
  await world.clock.advance(4000)
  expect(await world.text()).toBe('bob@example* | Opus 5.5 | H 50% (27m 9s) | W 84% (1d 11h) | 1m 8s ago')
  expect(stored).toEqual(kept)

  world.answer = { headers: bobs(51, 85), ends: 'response' }
  await world.request()
  expect(await world.text()).toBe('bob@example* | Opus 5.5 Medium | H 51% (27m 9s) | W 85% (1d 11h) | 0s ago')
  expect(stored).toEqual({ 'usage:bob': record(bobs(51, 85), NOW + 8000) })
})

test('loaded again with nothing stored for the login on disk, it shows no windows until a response', async ($, on) => {
  const stored: Record<string, unknown> = {}
  const world = accounts($, on, stored)
  world.rateLimits = ANA
  world.signIn('bob')
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await world.clock.advance(4000)
  await $.session.measure({ context: { window: 1_000_000 }, rateLimits: ANA, changed: ['rateLimits'] } as never)
  expect(await world.text()).toBe('bob@example* | Opus 5.5')
  expect(stored).toEqual({})
})

test('a session with a response of its own draws, and keeps, the later one another session stored', async ($, on) => {
  const stored: Record<string, unknown> = {}
  const world = accounts($, on, stored)
  world.signIn('bob')
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  world.answer = { headers: bobs(50, 84), ends: 'response' }
  await world.request()
  expect(stored).toEqual({ 'usage:bob': record(bobs(50, 84), NOW) })

  // Less used than this session's own, and still what the store holds; the engine here holds the first.
  const later = { 'usage:bob': record(bobs(3, 70), NOW + 1000) }
  Object.assign(stored, later)
  await world.clock.advance(4000)
  expect(await world.text()).toBe('bob@example* | Opus 5.5 Medium | H 3% (27m 13s) | W 70% (1d 11h) | 3s ago')
  expect(stored).toEqual(later)
})

for (const [name, ends] of [['gets no response', 'nothing'], ['throws', 'throws'], ['is cut', 'cut']] as const) {
  test(`after a change of login, a first request that ${name} stores nothing, and the age stays`, async ($, on) => {
    const stored: Record<string, unknown> = { 'usage:bob': record(bobs(50, 84), NOW - 60_000) }
    const world = accounts($, on, stored)
    world.signIn('ana')
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    world.answer = { headers: ANA, ends: 'response' }
    await world.request()
    expect(await world.text()).toBe('ana@example* | Opus 5.5 Medium | H 40% (27m 17s) | W 26% (5d 9h) | 0s ago')
    const kept = { ...stored }
    expect(kept).toEqual({ 'usage:ana': record(ANA, NOW), 'usage:bob': record(bobs(50, 84), NOW - 60_000) })

    // Its headers never came, and the engine still holds ana's windows; then they did, and it holds bob's.
    for (const [headers, left, age] of [[undefined, '27m 13s', '1m 4s'], [bobs(60, 90), '27m 9s', '1m 8s']] as const) {
      world.signIn('bob')
      world.answer = { headers: headers && [...headers], ends }
      await world.request()
      await world.clock.advance(2000)
      await $.session.measure({ context: { window: 1_000_000 }, rateLimits: world.rateLimits, changed: ['rateLimits'] } as never)
      await world.clock.advance(2000)
      expect(await world.text()).toBe(`bob@example* | Opus 5.5 Medium | H 50% (${left}) | W 84% (1d 11h) | ${age} ago`)
      expect(stored).toEqual(kept)
    }

    world.answer = { headers: bobs(61, 91), ends: 'response' }
    await world.request()
    expect(await world.text()).toBe('bob@example* | Opus 5.5 Medium | H 61% (27m 9s) | W 91% (1d 11h) | 0s ago')
    expect(stored).toEqual({ ...kept, 'usage:bob': record(bobs(61, 91), NOW + 8000) })
  })
}

/** Both accounts' windows, as read a minute ago. */
const known = () => ({
  'usage:ana': record(ANA, NOW - 60_000), 'usage:bob': record(bobs(50, 84), NOW - 60_000)
})

for (const [first, last] of [['bob', 'bob'], ['ana', 'bob'], ['ana', 'ana']] as const) {
  test(`requests out under two accounts, ${first}'s ending first and ${last}'s headers the last, store nothing`, async ($, on) => {
    const stored: Record<string, unknown> = known()
    const world = accounts($, on, stored)
    world.signIn('ana')
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const endAna = await world.send(ANA)
    world.signIn('bob')
    const endBob = await world.send(bobs(61, 91))
    if (last === 'ana') world.rateLimits = ANA
    for (const end of first === 'bob' ? [endBob, endAna] : [endAna, endBob]) {
      await end()
      for (const wait of [0, 4000]) {
        await world.clock.advance(wait)
        // The reset of the week tells whose a reading is.
        expect(JSON.stringify(stored['usage:ana'])).not.toContain(RESET_BOB)
        expect(JSON.stringify(stored['usage:bob'])).not.toContain(RESET_ANA)
      }
    }
    expect(stored).toEqual(known())
    expect(await world.text()).toBe('bob@example* | Opus 5.5 Medium | H 50% (27m 9s) | W 84% (1d 11h) | 1m 8s ago')

    world.answer = { headers: bobs(62, 92), ends: 'response' }
    await world.request()
    expect(stored).toEqual({ ...known(), 'usage:bob': record(bobs(62, 92), NOW + 8000) })
  })
}

test('a change of login leaves what an idle session\'s engine holds to no one, back under the first login too', async ($, on) => {
  const stored: Record<string, unknown> = {}
  const world = accounts($, on, stored)
  world.signIn('ana')
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  world.answer = { headers: ANA, ends: 'response' }
  await world.request()
  const kept = { 'usage:ana': record(ANA, NOW) }
  expect(stored).toEqual(kept)

  // Bob's windows come by a request of the engine that no `turn.step` tells of, first before the loop looks.
  world.signIn('bob')
  world.rateLimits = bobs(61, 91)
  await world.measure()
  expect(stored).toEqual(kept)
  await world.clock.advance(4000)
  await world.measure()
  expect(await world.text()).toBe('bob@example* | Opus 5.5 Medium')
  expect(stored).toEqual(kept)

  world.signIn('ana')
  await world.clock.advance(4000)
  await world.measure()
  expect(await world.text()).toBe('ana@example* | Opus 5.5 Medium | H 40% (27m 9s) | W 26% (5d 9h) | 8s ago')
  expect(stored).toEqual(kept)
})

for (const [name, seenMs] of [['seen by the loop', 4000], ['right before it ends', 0]] as const) {
  test(`a change of login while a request is out, ${name}, leaves its response no windows to store`, async ($, on) => {
    const stored: Record<string, unknown> = known()
    const world = accounts($, on, stored)
    world.signIn('ana')
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const end = await world.send(ANA)
    world.signIn('bob')
    world.rateLimits = bobs(61, 91) // by a request that no `turn.step` tells of
    await world.clock.advance(seenMs)
    await end()
    expect(stored).toEqual(known())
    await world.clock.advance(4000)
    expect(stored).toEqual(known())
    expect(await world.text()).toMatch(/^bob@example\* \| Opus 5\.5 Medium \| H 50% \(27m \d+s\) \| W 84% \(1d 11h\)/)
  })
}

for (const [name, seenMs] of [['seen by the loop', 4000], ['right before it ends', 0]] as const) {
  test(`a login that comes back to the one shown while a request under another is out, ${name}, leaves nothing to store`, async ($, on) => {
    const stored: Record<string, unknown> = known()
    const world = accounts($, on, stored)
    world.signIn('bob')
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    world.signIn('ana') // and back before the loop looks: the line shows bob all along
    const end = await world.send(ANA)
    world.signIn('bob')
    world.rateLimits = bobs(61, 91) // by a request that no `turn.step` tells of
    await world.clock.advance(seenMs)
    await end()
    await world.clock.advance(4000)
    expect(stored).toEqual(known())
    expect(await world.text()).toMatch(/^bob@example\* \| Opus 5\.5 Medium \| H 50% \(27m \d+s\) \| W 84% \(1d 11h\)/)

    world.answer = { headers: bobs(62, 92), ends: 'response' }
    await world.request()
    expect(stored['usage:bob']).toEqual(record(bobs(62, 92), NOW + seenMs + 4000))
  })
}

for (const isBack of [true, false]) {
  test(`usage told late is not given to another account: a response under it ${isBack ? 'ended' : 'is out'} meanwhile`, async ($, on) => {
    const stored: Record<string, unknown> = {}
    const world = accounts($, on, stored)
    world.signIn('ana')
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    world.answer = { headers: ANA, ends: 'response' }
    await world.request()
    let tell = (_: Windows) => {}
    world.slow = new Promise(resolve => (tell = resolve))
    await world.clock.advance(2000)
    expect(world.slow).toBeUndefined() // the loop has asked

    world.signIn('bob')
    const end = await world.send(bobs(61, 91))
    if (isBack) await end()
    tell(isBack ? ANA : bobs(61, 91)) // as they were when asked for, or as they are now
    await world.clock.settle()
    const kept = { 'usage:ana': record(ANA, NOW) }
    const bob = { 'usage:bob': record(bobs(61, 91), NOW + 2000) }
    expect(stored).toEqual(isBack ? { ...kept, ...bob } : kept)
    await end()
    expect(stored).toEqual({ ...kept, ...bob })
  })
}

const SIGNAL = '/data/usage-line/changed'
const LOGIN = '/home/someone/.claude.json'
const start = (isInteractive = true) => ({ cwd: '/', surface: 'terminal', isInteractive }) as const

/** The engine that watches files, with the data folder of the plugin; gives the paths of the signals written here. */
function watches (on: Body[1], dir = '/data/usage-line') {
  const signals: string[] = []
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: dir } }))
  on('fs.write', (_, e) => {
    signals.push(e.path)
    return { value: undefined }
  })
  on('classic.SessionStart', () => ({ watchPaths: ['/w/.envrc', LOGIN], additionalContext: ['from beneath'] }))
  on('classic.FileChanged', () => ({ stopReason: 'from beneath' }))
  on('classic.ConfigChange', () => ({ stopReason: 'from beneath' }))
  on('classic.PostModelSwitch', () => ({ additionalContext: ['from beneath'] }))
  return signals
}

/** The engine tells that a file changed. */
const change = ($: Body[0], file_path: string) => $.classic.FileChanged({ file_path, event: 'change' })

test('the signal of another session shows what it stored at once, without the loop; another file, nothing', async ($, on) => {
  const stored: Record<string, unknown> = { 'usage:bob': record(bobs(50, 84), NOW - 60_000) }
  const world = accounts($, on, stored)
  watches(on)
  world.signIn('bob')
  await $.session.start(start(false))
  stored['usage:bob'] = record(bobs(52, 85), NOW)
  const { length } = world.store.read
  expect(await change($, '/w/.envrc')).toEqual({ stopReason: 'from beneath' })
  await world.clock.settle()
  expect(world.store.read.length).toBe(length)
  expect(await world.text()).toBe('bob@example* | Opus 5.5 | H 50% (27m 17s) | W 84% (1d 11h) | 1m 0s ago')

  expect(await change($, SIGNAL)).toEqual({ stopReason: 'from beneath' })
  await world.clock.settle()
  expect(await world.text()).toBe('bob@example* | Opus 5.5 | H 52% (27m 17s) | W 85% (1d 11h) | 0s ago')
  expect(world.looks).toBe(1) // the account and its windows alone, not the model
})

test('the looks slow down once a signal is heard, and speed up when the store changed with none', async ($, on) => {
  const stored: Record<string, unknown> = { 'usage:bob': record(bobs(50, 84), NOW) }
  const world = accounts($, on, stored)
  watches(on)
  world.signIn('bob')
  await $.session.start(start())
  /** The whole looks made in this time. */
  const looksIn = async (ms: number) => {
    const before = world.looks
    await world.clock.advance(ms)
    return world.looks - before
  }
  expect(await looksIn(10_000)).toBe(5)

  await change($, SIGNAL)
  await world.clock.settle()
  expect(await looksIn(29_000)).toBe(0)
  expect(await looksIn(31_000)).toBe(2)
  // The countdown goes on each second.
  expect(await world.text()).toContain('H 50% (26m 7s)')

  // What an event told of is no miss, though a look of the loop comes right after.
  stored['usage:bob'] = record(bobs(51, 84), NOW + 70_000)
  await change($, SIGNAL)
  await world.clock.settle()
  expect(await looksIn(60_000)).toBe(2)

  stored['usage:bob'] = record(bobs(53, 84), NOW + 130_000)
  expect(await looksIn(30_000)).toBe(1)
  expect(await world.text()).toContain('H 53%')
  expect(await looksIn(10_000)).toBe(5)

  await change($, SIGNAL)
  await world.clock.settle()
  expect(await looksIn(20_000)).toBe(0)
})

test('a change of the login record is followed from its event, and proves nothing of the watch', async ($, on) => {
  const stored: Record<string, unknown> = known()
  const world = accounts($, on, stored)
  watches(on)
  world.signIn('bob')
  await $.session.start(start())
  world.signIn('ana')
  await change($, LOGIN)
  await world.clock.settle()
  expect(await world.text()).toBe('ana@example* | Opus 5.5 | H 40% (27m 17s) | W 26% (5d 9h) | 1m 0s ago')
  const { looks } = world
  await world.clock.advance(10_000)
  expect(world.looks - looks).toBe(5)
})

test('the files to watch join those of the hooks beneath, and the session signals once to see its watch work', async ($, on) => {
  const world = accounts($, on, known())
  const signals = watches(on)
  world.signIn('bob')
  await $.session.start(start())
  expect(await $.classic.SessionStart({ source: 'startup' })).toEqual({ watchPaths: ['/w/.envrc', LOGIN, SIGNAL], additionalContext: ['from beneath'] })
  signals.splice(0) // the first record of the account
  await world.clock.advance(1900)
  expect(signals).toEqual([])
  await world.clock.advance(100)
  expect(signals).toEqual([SIGNAL])
  await world.clock.advance(10_000)
  expect(signals).toEqual([SIGNAL])

  await change($, SIGNAL)
  await $.classic.SessionStart({ source: 'clear' })
  await world.clock.advance(10_000)
  expect(signals).toEqual([SIGNAL]) // known to work already
})

test('with no data folder the login record alone is watched, and the looks stay as they were', async ($, on) => {
  const world = accounts($, on, known())
  const signals = watches(on, '')
  world.signIn('bob')
  await $.session.start(start())
  expect((await $.classic.SessionStart({ source: 'startup' })).watchPaths).toEqual(['/w/.envrc', LOGIN])
  await change($, LOGIN)
  await change($, SIGNAL)
  const { looks } = world
  await world.clock.advance(10_000)
  expect(world.looks - looks).toBe(5)
  expect(signals).toEqual([])
})

test('a session with no person at the prompt signals nothing on its own', async ($, on) => {
  const world = accounts($, on, { 'usage:bob': record(bobs(50, 84), NOW) })
  const signals = watches(on)
  world.signIn('bob')
  await $.session.start(start(false))
  await $.classic.SessionStart({ source: 'startup' })
  await world.clock.advance(10_000)
  expect(signals).toEqual([])
})

test('each reading goes into the store once, that of the login record too, back under its login as well', async ($, on) => {
  const stored: Record<string, unknown> = {}
  const world = accounts($, on, stored)
  const signals = watches(on)
  world.kept = { id: 'bob', fiveHour: 70, fetchedAtMs: NOW - 60_000 }
  world.signIn('bob')
  await $.session.start(start())
  await world.clock.advance(4000)
  world.answer = { headers: bobs(71, 84), ends: 'response' }
  await world.request()
  expect(stored).toEqual({ 'usage:bob': record(bobs(71, 84), NOW + 4000) })
  expect(world.store.written).toEqual(['usage:bob', 'usage:bob'])
  expect(signals).toEqual([SIGNAL, SIGNAL])

  // What the store holds is what shows, even when either of the two would win over it.
  const lower = record(bobs(60, 80), NOW + 5000)
  stored['usage:bob'] = lower
  await world.clock.advance(4000)
  expect(await world.text()).toContain('H 60%')
  world.signIn('ana')
  await world.clock.advance(4000)
  world.signIn('bob')
  await world.clock.advance(4000)
  expect(await world.text()).toContain('H 60%')
  expect(stored).toEqual({ 'usage:bob': lower })
  expect(world.store.written.length).toBe(2)
})

test('a write that gets no lock, or that another session\'s beats, is tried again, and neither reading is lost', async ($, on) => {
  const stored: Record<string, unknown> = {}
  const other = () => { stored['usage:bob'] = record(bobs(40, 90), NOW) }
  const world = accounts($, on, stored, ['no lock', other, 'no lock'])
  world.signIn('bob')
  await $.session.start(start(false))
  world.answer = { headers: bobs(50, 84), ends: 'response' }
  await world.request()
  expect(stored).toEqual({ 'usage:bob': record(bobs(50, 90), NOW) })
  expect(await world.text()).toBe('bob@example* | Opus 5.5 Medium | H 50% (27m 17s) | W 90% (1d 11h) | 0s ago')
})

test('a reading that the store never took shows meanwhile, and goes to its account later, under another login too', async ($, on) => {
  const stored: Record<string, unknown> = known()
  const world = accounts($, on, stored)
  watches(on)
  world.signIn('bob')
  await $.session.start(start())
  await change($, SIGNAL) // the looks are slow, and a reading that waits is not
  const faults = Array.from({ length: 5 }, () => 'no lock' as const)
  world.store.faults.push(...faults)
  world.answer = { headers: bobs(55, 85), ends: 'response' }
  await world.request()
  expect(stored).toEqual(known())
  expect(await world.text()).toBe('bob@example* | Opus 5.5 Medium | H 55% (27m 17s) | W 85% (1d 11h) | 0s ago')

  world.store.faults.push(...faults)
  await world.clock.advance(2000)
  expect(stored).toEqual(known())
  expect(await world.text()).toBe('bob@example* | Opus 5.5 Medium | H 55% (27m 15s) | W 85% (1d 11h) | 2s ago')

  // Another login clears whose the engine's windows are, not whose the reading was.
  world.signIn('ana')
  await world.clock.advance(2000)
  expect(await world.text()).toBe('ana@example* | Opus 5.5 Medium | H 40% (27m 13s) | W 26% (5d 9h) | 1m 4s ago')
  expect(stored).toEqual({ ...known(), 'usage:bob': record(bobs(55, 85), NOW) })
})

test('the older versions\' keys give an account\'s first record, less what has no date, and nothing after it', async ($, on) => {
  const [fiveHour, week] = bobs(50, 84)
  const older: Record<string, unknown> = { 'limits:bob': [{ ...fiveHour, readAt: NOW - 60_000 }, week], 'readAt:bob': NOW - 60_000 }
  const stored: Record<string, unknown> = { ...older }
  const world = accounts($, on, stored)
  const signals = watches(on)
  world.signIn('bob')
  await $.session.start(start())
  expect(await world.text()).toBe('bob@example* | Opus 5.5 | H 50% (27m 17s) | 1m 0s ago')
  const first = record([fiveHour!], NOW - 60_000)
  expect(stored).toEqual({ ...older, 'usage:bob': first })
  await change($, SIGNAL)

  // A session of an older version goes on writing there, by the last read alone and with no signal.
  Object.assign(older, { 'limits:bob': dated(bobs(3, 4), NOW), 'readAt:bob': NOW })
  Object.assign(stored, older)
  const { looks } = world
  await world.clock.advance(40_000)
  expect(await world.text()).toBe('bob@example* | Opus 5.5 | H 50% (26m 37s) | 1m 40s ago')
  expect(world.looks - looks).toBe(1)
  expect(stored).toEqual({ ...older, 'usage:bob': first })
  expect(world.store.written).toEqual(['usage:bob'])
  expect(signals).toEqual([SIGNAL])
})

test('the signals that come during a look make one more after it, and an older read never lands last', async ($, on) => {
  const stored: Record<string, unknown> = { 'usage:bob': record(bobs(50, 84), NOW) }
  const world = accounts($, on, stored)
  watches(on)
  world.signIn('bob')
  await $.session.start(start())
  let tell = () => {}
  world.store.slow = new Promise(resolve => (tell = resolve))
  await world.clock.advance(2000)
  const { length } = world.store.read // the loop's look has read the record, and waits for it
  stored['usage:bob'] = record(bobs(51, 84), NOW + 1000)
  await change($, SIGNAL)
  stored['usage:bob'] = record(bobs(52, 84), NOW + 2000)
  await change($, SIGNAL)
  await change($, SIGNAL)
  await world.clock.settle()
  expect(world.store.read.length).toBe(length)
  world.store.slow = undefined
  tell()
  await world.clock.settle()
  expect(world.store.read.length).toBe(length + 1)
  expect(await world.text()).toContain('H 52%')
  // The signals came, so the looks are slow, whatever the one of the loop found.
  const { looks } = world
  await world.clock.advance(20_000)
  expect(world.looks).toBe(looks)
})

test('news that a look of the loop finds after their signal came, before the look for it, are no miss', async ($, on) => {
  const stored: Record<string, unknown> = {}
  const world = accounts($, on, stored)
  watches(on)
  world.signIn('bob')
  await $.session.start(start())
  world.answer = { headers: bobs(50, 84), ends: 'response' }
  await world.request()
  let tell = (_: Windows) => {}
  world.slow = new Promise(resolve => (tell = resolve))
  await world.clock.advance(2000)
  expect(world.slow).toBeUndefined() // the loop has read the record, and asked the engine

  stored['usage:bob'] = record(bobs(52, 84), NOW + 1000)
  await change($, SIGNAL)
  tell(bobs(51, 85)) // a reading to share, so the same look reads the record again
  await world.clock.settle()
  expect(await world.text()).toContain('H 52% (27m 15s) | W 85%')
  const { looks } = world
  await world.clock.advance(20_000)
  expect(world.looks).toBe(looks)
})

test('the context moves with each request of a turn, a subagent\'s aside', async ($, on) => {
  const world = accounts($, on, {})
  world.signIn('bob')
  await $.session.start(start(false))
  world.answer = { headers: [], ends: 'response' }
  world.context = { window: 1_000_000, percent: 12, tokens: 115_000 }
  await world.request()
  expect(await world.text()).toBe('bob@example* | Opus 5.5 Medium | C 12% (115k/1m)')
  world.context = { window: 1_000_000, percent: 13, tokens: 130_000 }
  const step = $.turn.step({ turnId: 't', index: 1, model: 'claude-opus-5-5', effort: 'low', messageCount: 1, agentId: 'a1' })
  for await (const _ of step) { /* drained */ }
  await step.result
  await world.clock.settle()
  expect(await world.text()).toBe('bob@example* | Opus 5.5 Medium | C 12% (115k/1m)')
  await world.request()
  expect(await world.text()).toBe('bob@example* | Opus 5.5 Medium | C 13% (130k/1m)')
})

test('a change of the settings or the model shows at once, and so does all of a conversation resumed, cleared or compacted', async ($, on) => {
  const world = accounts($, on, {})
  watches(on)
  world.signIn('bob')
  await $.session.start(start(false))
  const from = { from_model: 'claude-opus-5-5', to_model: 'claude-haiku-5-5' } as never
  for (const [model, name, raise] of [
    ['claude-haiku-5-5', 'Haiku 5.5', () => $.classic.PostModelSwitch(from)],
    ['claude-sonnet-5-6', 'Sonnet 5.6', () => $.classic.ConfigChange({ source: 'user_settings' })]
  ] as const) {
    world.model = model
    expect(JSON.stringify(await raise())).toContain('from beneath')
    await world.clock.settle()
    expect(await world.text()).toBe(`bob@example* | ${name}`)
  }
  let percent = 20
  for (const source of ['resume', 'clear', 'compact'] as const) {
    world.context = { window: 1_000_000, percent: ++percent, tokens: 1000 }
    await $.classic.SessionStart({ source })
    await world.clock.settle()
    expect(await world.text()).toBe(`bob@example* | Sonnet 5.6 | C ${percent}% (1k/1m)`)
  }
})

test('while work goes on in an idle session its status is read every two seconds, though the looks are slow', async ($, on) => {
  const world = accounts($, on, { 'usage:bob': record(bobs(50, 84), NOW) })
  watches(on)
  let agents = [{ status: 'running' }]
  on('session.info', () => ({ value: { transcriptPath: '', platform: 'windows', state: { status: 'idle' } } }))
  on('agent.list', () => ({ value: agents as never }))
  world.signIn('bob')
  await $.session.start(start())
  await change($, SIGNAL)
  await world.clock.settle()
  const { looks } = world
  await world.clock.advance(6000)
  expect(await world.text()).toContain('● runs')
  agents = []
  await world.clock.advance(2000)
  expect(await world.text()).toContain('○ idle')
  expect(world.looks).toBe(looks)
})

test('a usage read that fails leaves the account to follow the login', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  mock.store(on)
  mock.env(on, { HOME: '/home/someone' })
  let config: unknown = { oauthAccount: { accountUuid: 'a-1', emailAddress: 'ana@example.com' } }
  let mtimeMs = 1
  on('fs.stat', () => ({ value: { kind: 'file', size: 1, mtimeMs, isLink: false } }))
  on('fs.read', () => ({ value: JSON.stringify(config) }))
  on('settings.read', () => ({ value: {} }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => {
    throw new Error('usage unavailable')
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box />
  })
  const text = async () => {
    const ui = await $.ui.mount({ plugin: 'usage-line', surface: 'terminal', component: 'SessionMode', props: { modes: [] } })
    const texts = (await ui.findAll({ type: 'Text' })).map(node => node.text).join('')
    await ui.unmount()
    return texts
  }

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  config = { oauthAccount: { accountUuid: 'b-2', emailAddress: 'bob@example.org' } }
  mtimeMs += 1
  await clock.advance(2000)
  expect(await text()).toBe('bob@example* | Opus 5.5')
})

test('the status follows the engine as it is now: busy, idle, and runs while agents or shells work', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  mock.store(on)
  let state: SessionState | undefined = { status: 'busy' }
  let agents: AgentInfo[] = []
  let children = ''
  const agent = (status: AgentInfo['status']): AgentInfo => ({
    id: 'a1', description: 'review', type: 'Explore', status, kind: 'local_agent', taskStatus: status === 'running' ? 'running' : 'completed',
    label: 'review', startTime: NOW, cwd: '/', tokenCount: 0, tokenSamples: [], hasRow: true
  })
  on('session.info', () => ({ value: { transcriptPath: '', ...(state === undefined ? {} : { state }) } }))
  on('agent.list', () => ({ value: agents }))
  on('process.run', (_, e) => {
    expect(e.argv).toEqual(['sh', '-c', 'exec pgrep -l -P "$PPID"'])
    return { value: { exitCode: children ? 0 : 1, stdout: children, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('settings.read', () => ({ value: {} }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000 }, rateLimits: [] } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.state', (_, e) => ({ status: e.status }))
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box />
  })
  const text = async () => {
    const ui = await $.ui.mount({ plugin: 'usage-line', surface: 'terminal', component: 'SessionMode', props: { modes: [] } })
    const texts = (await ui.findAll({ type: 'Text' })).map(node => node.text).join('')
    await ui.unmount()
    return texts
  }

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(await text()).toBe('Opus 5.5 | ● busy')

  // A change shows as the engine raises it, before the next look.
  state = { status: 'idle' }
  await $.session.state({ status: 'idle' })
  expect(await text()).toBe('Opus 5.5 | ○ idle')

  // Waiting for an answer is still the turn: the dialog covers the line, and the status after it shows at once.
  state = { status: 'waiting', waitingFor: 'permission prompt' }
  await clock.advance(2000)
  expect(await text()).toBe('Opus 5.5 | ● busy')

  // A background agent at work, then a shell a background command keeps open.
  state = { status: 'idle' }
  agents = [agent('running')]
  await clock.advance(2000)
  expect(await text()).toBe('Opus 5.5 | ● runs')
  agents = [agent('completed')]
  children = '4001 node\n4002 zsh\n'
  await clock.advance(2000)
  expect(await text()).toBe('Opus 5.5 | ● runs')

  // A server it runs is no command at work.
  children = '4001 node\n'
  await clock.advance(2000)
  expect(await text()).toBe('Opus 5.5 | ○ idle')

  // When the engine says nothing of the state, the line shows no status, never the last one.
  state = undefined
  await clock.advance(2000)
  expect(await text()).toBe('Opus 5.5')
})

test('the shells are asked for only while idle, and no more where they cannot be; a failed read shows no status', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  mock.store(on)
  let info: SessionInfo | Error = { transcriptPath: '', platform: 'linux', state: { status: 'busy' } }
  let run: () => ProcessRunResult = () => ({ exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false })
  let asked = 0
  on('session.info', () => {
    if (info instanceof Error) throw info
    return { value: info }
  })
  on('agent.list', () => ({ value: [] }))
  on('process.run', () => {
    asked++
    return { value: run() }
  })
  on('settings.read', () => ({ value: {} }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000 }, rateLimits: [] } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box />
  })
  const text = async () => {
    const ui = await $.ui.mount({ plugin: 'usage-line', surface: 'terminal', component: 'SessionMode', props: { modes: [] } })
    const texts = (await ui.findAll({ type: 'Text' })).map(node => node.text).join('')
    await ui.unmount()
    return texts
  }

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(2000)
  expect(await text()).toBe('Opus 5.5 | ● busy')
  expect(asked).toBe(0)

  // A session state that cannot be read shows none, never the one before.
  info = new Error('not ready')
  await clock.advance(2000)
  expect(await text()).toBe('Opus 5.5')

  // Where `sh` cannot start, the agents alone say whether it runs; it is asked again at the next look.
  info = { transcriptPath: '', platform: 'linux', state: { status: 'idle' } }
  run = () => { throw new Error('ENOENT') }
  await clock.advance(2000)
  expect(await text()).toBe('Opus 5.5 | ○ idle')
  expect(asked).toBe(1)

  // Where `pgrep` is missing (`sh` answers 127), it is not asked again.
  run = () => ({ exitCode: 127, stdout: '', stderr: 'pgrep: not found', isStdoutTruncated: false, isStderrTruncated: false })
  await clock.advance(2000)
  await clock.advance(2000)
  expect(await text()).toBe('Opus 5.5 | ○ idle')
  expect(asked).toBe(2)
})

test('on Windows the shells are never asked for', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  mock.store(on)
  let asked = 0
  on('session.info', () => ({ value: { transcriptPath: '', platform: 'windows', state: { status: 'idle' } } }))
  on('agent.list', () => ({ value: [] }))
  on('process.run', () => {
    asked++
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('settings.read', () => ({ value: {} }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 1_000_000 }, rateLimits: [] } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box />
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(4000)
  const ui = await $.ui.mount({ plugin: 'usage-line', surface: 'terminal', component: 'SessionMode', props: { modes: [] } })
  expect((await ui.findAll({ type: 'Text' })).map(node => node.text).join('')).toBe('Opus 5.5 | ○ idle')
  await ui.unmount()
  expect(asked).toBe(0)
})

type Body = Parameters<Extract<Parameters<typeof test>[1], (...args: never[]) => unknown>>
type Answer = ProcessRunResult | { deny: string }

/** A session with the notifications on: `sent` holds what reaches the desktop, `run` answers the commands. */
async function desktop ($: Body[0], on: Body[1], env: Record<string, string> = {}, stored: Record<string, unknown> = {}) {
  const clock = mock.clock(on, { now: NOW })
  const sent: string[] = []
  const world = {
    clock,
    sent,
    children: '',
    agents: [] as { status: AgentInfo['status'] }[],
    answer: { result: 'ok' } as unknown,
    usage: { startedAt: NOW, context: { window: 1_000_000 }, rateLimits: [] } as unknown,
    settings: {} as Record<string, unknown>,
    briefs: [] as { name: string; mtimeMs: number; text: string }[],
    run: (argv: readonly string[]): Answer | Promise<Answer> => ({
      exitCode: 0, stdout: argv[0] === 'notify-send' ? '7\n' : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false
    }),
    /** What was sent since the last look: title, then the body's lines, `quiet` and the id it replaces. */
    seen: () => sent.splice(0),
    prompt: async () => {
      await $.prompt.submit({ text: 'go', wait: false, origin: { kind: 'composer' } })
      await $.session.state({ status: 'busy' })
      await $.turn.start({ text: 'go', turnId: 't' })
    },
    /** A call of a tool, which answers so. */
    call: async (input: Record<string, unknown>, answer: unknown) => {
      world.answer = answer
      return await $.tool.call(input as never)
    },
    /** What work in the background tells, which starts a turn. */
    notified: async (text: string) => {
      await $.prompt.submit({ text, wait: false, origin: { kind: 'task-notification' } })
      await $.session.state({ status: 'busy' })
      await $.turn.start({ text, turnId: 't' })
    },
    /** The turn ends: what is sent for it. */
    told: async () => {
      await world.end()
      await clock.advance(2100)
      return sent.splice(0)
    },
    end: async (reason: 'answer' | 'aborted' | 'error' = 'answer', answer = 'ok') => {
      await $.turn.complete({ turnId: 't', reason, answer, durationMs: 65_000, isAborted: reason === 'aborted' })
      await $.session.state({ status: 'idle' })
    }
  }
  mock.store(on, stored)
  mock.env(on, { HOME: '/home/me', ...env })
  const transcript = '{"type":"ai-title","aiTitle":"Fix <it>","sessionId":"s"}\n'
  on('fs.stat', (_, e) => {
    if (e.path.endsWith('.claude.json')) return { deny: 'none' }
    return { value: { kind: 'file', size: transcript.length, mtimeMs: NOW, realPath: '/w/api' } as never }
  })
  on('fs.list', () => ({ value: world.briefs.map(({ name, mtimeMs }) => ({ name, mtimeMs, kind: 'file' })) as never }))
  on('fs.read', (_, e) => ({ value: (world.briefs.find(brief => e.path === `/home/me/.local/state/claude-handoffs/-w-api/${brief.name}`)?.text ?? transcript) as never }))
  on('session.info', () => ({ value: { transcriptPath: '/t.jsonl', platform: 'linux' } }))
  on('session.id', () => ({ value: 'abcdef12-0000' }))
  on('session.root', () => ({ value: '/w/api' }))
  on('session.repo', () => ({ value: null }))
  on('agent.list', () => ({ value: world.agents as never }))
  on('settings.read', () => ({ value: world.settings }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.usage', () => ({ value: world.usage as never }))
  on('process.run', async (_, e) => {
    if (e.argv[0] === 'sh') return { value: { exitCode: 0, stdout: world.children, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    const id = e.argv[0] === 'gdbus' ? `close ${e.argv.at(-1)}` : ''
    const replaced = e.argv.includes('-r') ? ` in place of ${e.argv[e.argv.indexOf('-r') + 1]}` : ''
    sent.push(id || `${e.argv.at(-2)}|${e.argv.at(-1)!.replace(/\n/g, '|')}${e.argv.includes('low') ? ' quiet' : ''}${replaced}`)
    const answer = await world.run(e.argv)
    return 'deny' in answer ? answer : { value: answer }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.state', (_, e) => ({ status: e.status }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('classic.PermissionRequest', () => ({}))
  on('classic.StopFailure', () => ({}))
  on('tool.call', () => world.answer as never)
  return world
}

const NOTIFY = { options: { notifications: true } }
const API = { cwd: '/w/api', surface: 'terminal', isInteractive: true } as const

test('a turn that ends is told once it stays idle: quietly when the person was just here, in place of the last one', NOTIFY, async ($, on) => {
  const { clock, seen, prompt, end } = await desktop($, on)
  await $.session.start(API)
  await prompt()
  await end()
  await clock.advance(1900)
  expect(seen()).toEqual([])
  await clock.advance(200)
  expect(seen()).toEqual(['Done|<b>api</b>|Fix &lt;it&gt;|1m 5s quiet'])
  await $.session.state({ status: 'idle' })
  await clock.advance(5000)
  expect(seen()).toEqual([]) // told once

  await prompt()
  await clock.advance(20_000)
  await end()
  await clock.advance(2100)
  expect(seen()).toEqual(['Done|<b>api</b>|Fix &lt;it&gt;|1m 5s in place of 7'])

  // The ten seconds count to the end of the turn, not to the notification.
  await prompt()
  await clock.advance(9000)
  await end()
  await clock.advance(2100)
  expect(seen()).toEqual(['Done|<b>api</b>|Fix &lt;it&gt;|1m 5s quiet in place of 7'])

  // A command with no turn of its own right after the end: the person is here, and that end is past.
  await prompt()
  await clock.advance(20_000)
  await end()
  await clock.advance(1000)
  await $.session.state({ status: 'busy' })
  await $.session.state({ status: 'idle' })
  await clock.advance(5000)
  expect(seen()).toEqual([])

  // Stopped by the person, or followed by another turn at once: nothing to tell.
  await prompt()
  await clock.advance(20_000)
  await end('aborted', '')
  await clock.advance(5000)
  await prompt()
  await clock.advance(20_000)
  await end()
  await clock.advance(1000)
  await prompt()
  await clock.advance(5000)
  expect(seen()).toEqual([])
})

test('a question or a permission is told while it waits, and taken off the screen once answered', NOTIFY, async ($, on) => {
  const { clock, seen, prompt, end } = await desktop($, on)
  const ask = (tool_name: string, tool_input: unknown) => $.classic.PermissionRequest({ tool_name, tool_input } as never)
  await $.session.start(API)
  await prompt()
  await ask('AskUserQuestion', { questions: [{ question: 'Which color?' }, { question: 'Which size?' }] })
  await $.session.state({ status: 'waiting', waitingFor: 'input needed' })
  await clock.advance(1100)
  expect(seen()).toEqual(['Question|<b>api</b>|Fix &lt;it&gt;|Which color? (+1)'])
  await $.session.state({ status: 'busy' })
  await clock.advance(100)
  expect(seen()).toEqual(['close 7'])

  // Answered within the second: never told, and its words are not left for the next one.
  await ask('Bash', { command: 'rm -r build', description: 'Remove the build folder' })
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  await clock.advance(500)
  await $.session.state({ status: 'busy' })
  await $.session.state({ status: 'waiting', waitingFor: 'sandbox request' })
  await clock.advance(1100)
  expect(seen()).toEqual(['Permission|<b>api</b>|Fix &lt;it&gt;|sandbox request in place of 7'])

  // A menu the person opens is no question; the error under it is told all the same.
  await $.session.state({ status: 'busy' })
  await clock.advance(20_000)
  seen()
  await $.classic.StopFailure({ error: 'rate_limit' } as never)
  await $.turn.complete({ turnId: 't', reason: 'error', answer: '', durationMs: 1000, isAborted: false })
  await $.session.state({ status: 'waiting', waitingFor: 'dialog open' })
  await clock.advance(2100)
  expect(seen()).toEqual(['Failed|<b>api</b>|Fix &lt;it&gt;|rate limit in place of 7'])
  await $.session.state({ status: 'idle' })
  await clock.advance(5000)
  expect(seen()).toEqual([])
})

const DONE = 'Done|<b>api</b>|Fix &lt;it&gt;|1m 5s'
const DONE_AGAIN = `${DONE} in place of 7`
const SERVER = '3001 zsh\n' // open since days ago

const MAKE = { tool: 'Bash', command: 'make', run_in_background: true }
const WATCH = { tool: 'Monitor', description: 'runs', command: 'watch', timeout_ms: 1000 }
/** What a command left in the background answers. */
const left = (id: string) => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: id } })
const watching = (id: string) => ({ result: { taskId: id, timeoutMs: 1000, persistent: false } })

const notification = (id: string, ...rows: string[]) => ['<task-notification>', `<task-id>${id}</task-id>`, ...rows, '</task-notification>'].join('\n')
const over = (id: string, summary = 'Background command "make" completed (exit code 0)') =>
  notification(id, '<status>completed</status>', `<summary>${summary}</summary>`)
const event = (id: string, text: string) => notification(id, '<summary>Monitor event: "runs"</summary>', `<event>${text}</event>`)

test('a command this work left in the background keeps it silent until it ends; one of before does not', NOTIFY, async ($, on) => {
  const world = await desktop($, on)
  const { clock, seen, prompt, call, notified, told } = world
  world.children = SERVER
  await $.session.start(API)
  await prompt()
  await clock.advance(20_000)
  expect(await told()).toEqual([DONE])
  await prompt()
  expect(await call(MAKE, left('b1'))).toEqual(left('b1') as never) // the answer goes on as it came
  await clock.advance(20_000)
  expect(await told()).toEqual([])
  await clock.advance(60_000)
  expect(seen()).toEqual([]) // nor later, by itself

  // That command tells its end, which starts another turn: the server alone is left.
  await notified(over('b1'))
  expect(await told()).toEqual([DONE_AGAIN])

  // A command that Claude Code or the person moves to the background halfway: only its answer says so.
  await prompt()
  await call({ tool: 'Bash', command: 'make' }, left('b2'))
  await clock.advance(20_000)
  expect(await told()).toEqual([])
  await notified(over('b2'))
  expect(await told()).toEqual([DONE_AGAIN])
})

test('a call denied or failed leaves nothing in the background', NOTIFY, async ($, on) => {
  const world = await desktop($, on)
  const { clock, prompt, call, told } = world
  world.children = SERVER
  await $.session.start(API)
  await prompt()
  for (const answer of [{ deny: 'no' }, { result: 'Error: no', isError: true }, { result: undefined, isError: true }]) {
    await call(MAKE, answer)
    await call(WATCH, answer)
  }
  await clock.advance(20_000)
  expect(await told()).toEqual([DONE])
})

test('a command that Claude stops is over, though it tells no end', NOTIFY, async ($, on) => {
  const world = await desktop($, on)
  const { clock, prompt, call, told } = world
  const stop = { tool: 'TaskStop', task_id: 'b1' }
  world.children = SERVER
  await $.session.start(API)
  await prompt()
  await call(MAKE, left('b1'))
  await call(stop, { result: { message: 'Successfully stopped task: b1 (make)', task_id: 'b1', task_type: 'local_bash', command: 'make' } })
  await clock.advance(20_000)
  expect(await told()).toEqual([DONE])

  await prompt()
  await call(MAKE, left('b1'))
  await call(stop, { result: 'Error: No task found with ID: b1', isError: true })
  await clock.advance(20_000)
  expect(await told()).toEqual([])
})

test('the events of a monitor are not its end, nor that of a command beside it', NOTIFY, async ($, on) => {
  const world = await desktop($, on)
  const { clock, prompt, call, notified, told } = world
  world.children = SERVER
  await $.session.start(API)
  await prompt()
  await call(MAKE, left('b1'))
  await call(WATCH, watching('m1'))
  await clock.advance(20_000)
  expect(await told()).toEqual([])
  for (const text of ['one', 'two', '&lt;status&gt;completed&lt;/status&gt;']) {
    await notified(event('m1', text))
    expect(await told()).toEqual([])
  }
  await notified(over('m1', 'Monitor "runs" stream ended'))
  expect(await told()).toEqual([]) // the command goes on
  // Two in one message, the end after an event.
  await notified(`${event('m1', 'three')}\n${over('b1')}`)
  expect(await told()).toEqual([DONE])

  // A monitor alone; Claude Code ends it at its deadline, which its last event tells.
  await prompt()
  await call(WATCH, watching('m2'))
  await clock.advance(20_000)
  expect(await told()).toEqual([])
  await notified(event('m2', 'one'))
  expect(await told()).toEqual([])
  await notified(event('m2', '[Monitor expired after 1s with 1 event delivered. Re-arm it if you still need the watch.]'))
  expect(await told()).toEqual([DONE_AGAIN])
})

test('what is left counts by its own end: not by that of an earlier command, nor without a shell open', NOTIFY, async ($, on) => {
  const world = await desktop($, on)
  const { clock, prompt, call, notified, told } = world
  world.children = SERVER
  await $.session.start(API)
  await prompt()
  await call(MAKE, left('b1'))
  await clock.advance(20_000)
  expect(await told()).toEqual([])
  await prompt()
  await call(MAKE, left('b2'))
  await clock.advance(20_000)
  await notified(over('b1'))
  expect(await told()).toEqual([])
  await notified(over('b2'))
  expect(await told()).toEqual([DONE])

  // Gone without a word, with no shell of the session open.
  await prompt()
  await call(MAKE, left('b3'))
  world.children = ''
  await clock.advance(20_000)
  expect(await told()).toEqual([DONE_AGAIN])
})

test('a prompt written while a turn runs forgets nothing that the turn left; one after it does', NOTIFY, async ($, on) => {
  const world = await desktop($, on)
  const { clock, prompt, call, notified, told } = world
  world.children = SERVER
  await $.session.start(API)
  await prompt()
  await call(MAKE, left('b1'))
  await $.prompt.submit({ text: 'and this too', wait: false, origin: { kind: 'composer' } })
  await call(MAKE, left('b2'))
  await clock.advance(20_000)
  expect(await told()).toEqual([])
  await notified(over('b2'))
  expect(await told()).toEqual([]) // the one of before that prompt goes on
  await notified(over('b1'))
  expect(await told()).toEqual([DONE])

  await prompt()
  await call(MAKE, left('b3'))
  await clock.advance(20_000)
  expect(await told()).toEqual([])
  await prompt()
  await clock.advance(20_000)
  expect(await told()).toEqual([DONE_AGAIN])
})

test('a subagent at work keeps the end of the turn silent, and its end is not that of a command beside it', NOTIFY, async ($, on) => {
  const world = await desktop($, on)
  const { clock, seen, prompt, call, notified, told } = world
  const look = () => call({ tool: 'Agent', description: 'Look', prompt: 'Look' }, { result: { isAsync: true, status: 'async_launched', agentId: 'a1' } })
  await $.session.start(API)
  await prompt()
  await look()
  world.agents = [{ status: 'running' }]
  await clock.advance(20_000)
  expect(await told()).toEqual([])
  await clock.advance(60_000)
  expect(seen()).toEqual([])
  world.agents = [{ status: 'completed' }]
  await notified(over('a1', 'Agent "Look" completed'))
  expect(await told()).toEqual([DONE])

  world.children = SERVER
  await prompt()
  await call(MAKE, left('b1'))
  await look()
  world.agents = [{ status: 'running' }]
  await clock.advance(20_000)
  expect(await told()).toEqual([])
  world.agents = [{ status: 'completed' }]
  await notified(over('a1', 'Agent "Look" completed'))
  expect(await told()).toEqual([])
  await notified(over('b1'))
  expect(await told()).toEqual([DONE_AGAIN])
})

test('what a subagent leaves in the background is not of this work', NOTIFY, async ($, on) => {
  const world = await desktop($, on)
  const { clock, prompt, call, told } = world
  world.children = SERVER
  await $.session.start(API)
  await prompt()
  await call({ ...MAKE, agentId: 'a1' }, left('b1'))
  await clock.advance(20_000)
  expect(await told()).toEqual([DONE])
})

test('a handoff is told with its questions; one that goes on alone, only when nothing went on', NOTIFY, async ($, on) => {
  const world = await desktop($, on)
  const { clock, seen, prompt, end } = world
  const brief = (alone: string) => {
    world.briefs = [{ name: '20261102-120000-abcdef12.md', mtimeMs: NOW + 10_000_000, text: `# Goal\n- Continue alone: ${alone}\n\n## Open questions\n- **Q1** (discussion): Why?\n` }]
  }
  await $.session.start(API)
  brief('no (after Q1)')
  await prompt()
  await end()
  await clock.advance(2100)
  expect(seen()).toEqual(['Done with handoff|<b>api</b>|Fix &lt;it&gt;|1 open question'])

  // Nothing here goes on by itself: told at once.
  brief('yes')
  await prompt()
  await end()
  await clock.advance(2100)
  expect(seen()).toEqual(['Done with handoff|<b>api</b>|Fix &lt;it&gt;|1 open question in place of 7'])

  world.settings = { pluginConfigs: { 'handoff@m': { options: { autoContinue: true } } } }
  await prompt()
  await end()
  await clock.advance(29_000)
  expect(seen()).toEqual([])
  await clock.advance(1100)
  expect(seen()).toEqual(['Done with handoff|<b>api</b>|Fix &lt;it&gt;|did not go on by itself in place of 7'])

  // The session is cleared and the next one starts on the handoff; its own end is told, on the same notification.
  await prompt()
  await end()
  await clock.advance(10_000)
  await $.session.end({ reason: 'clear', sessionId: 'abcdef12-0000', resume: { id: 'abcdef12-0000' } })
  await clock.advance(60_000)
  expect(seen()).toEqual([])
  world.briefs = []
  await prompt()
  await clock.advance(20_000)
  await end()
  await clock.advance(2100)
  expect(seen()).toEqual(['Done|<b>api</b>|Fix &lt;it&gt;|1m 5s in place of 7'])
})

test('nothing is told with the option off, from a box, with no person at the prompt, nor of a subagent', async ($, on) => {
  const { clock, seen, prompt, end } = await desktop($, on)
  await $.session.start(API)
  await prompt()
  await clock.advance(20_000)
  await end()
  await clock.advance(5000)
  expect(seen()).toEqual([])
})

for (const [name, env, isInteractive] of [['a box', { AGENT_BOX_LINKS: '/x' }, true], ['`claude -p`', {}, false]] as const) {
  test(`nothing is told from ${name}`, NOTIFY, async ($, on) => {
    const { clock, seen, prompt, end } = await desktop($, on, env)
    await $.session.start({ ...API, isInteractive })
    await prompt()
    await clock.advance(20_000)
    await end()
    await clock.advance(5000)
    expect(seen()).toEqual([])
  })
}

test('a subagent that ends tells nothing, and one notification at a time waits for the id of the one before', NOTIFY, async ($, on) => {
  const world = await desktop($, on)
  const { clock, seen, prompt, end } = world
  await $.session.start(API)
  await prompt()
  await clock.advance(20_000)
  await $.turn.complete({ turnId: 'a', agentId: 'a1', reason: 'error', answer: '', durationMs: 1, isAborted: false })
  await $.session.state({ status: 'idle' })
  await clock.advance(5000)
  expect(seen()).toEqual([])

  // A slow desktop: the question answered meanwhile is closed after it, and what is over by its turn is dropped.
  let answer: (() => void) | undefined
  const ok = world.run
  world.run = argv => new Promise(resolve => (answer = () => resolve(ok(argv))))
  await $.session.state({ status: 'waiting', waitingFor: 'input needed' })
  await clock.advance(1100)
  await $.session.state({ status: 'busy' })
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' })
  await clock.advance(1100)
  await $.session.state({ status: 'busy' })
  expect(seen()).toEqual(['Question|<b>api</b>|Fix &lt;it&gt;'])
  world.run = ok
  answer!()
  await clock.advance(100)
  expect(seen()).toEqual(['close 7'])

  // No `notify-send` here: asked once, never again.
  world.run = () => ({ deny: 'failed to start: ENOENT: Executable not found in $PATH: "notify-send"' })
  for (let i = 0; i < 2; i++) {
    await prompt()
    await clock.advance(20_000)
    await end()
    await clock.advance(2100)
  }
  expect(seen().length).toBe(1)
})

test('the line goes on after /clear, with the context of the new conversation', async ($, on) => {
  const rateLimits = [{ kind: 'five_hour', percentUsed: 40, resetsAt: RESET_5H }]
  const world = await desktop($, on, {}, { usage: { limits: rateLimits.map(limit => ({ ...limit, readAt: NOW })), readAt: NOW } })
  const usage = (context: object) => ({ startedAt: NOW, context: { window: 1_000_000, ...context }, rateLimits })
  world.usage = usage({ percent: 12, tokens: 115_000 })
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box />
  })
  const text = async () => {
    const ui = await $.ui.mount({ plugin: 'usage-line', surface: 'terminal', component: 'SessionMode', props: { modes: [] } })
    const texts = (await ui.findAll({ type: 'Text' })).map(node => node.text).join('')
    await ui.unmount()
    return texts
  }
  await $.session.start(API)
  expect(await text()).toContain('C 12% (115k/1m) | H 40% (27m 17s)')
  world.usage = usage({})
  await $.session.end({ reason: 'clear', sessionId: 'abcdef12-0000', resume: { id: 'abcdef12-0000' } })
  await world.clock.advance(5000)
  expect(await text()).toContain('H 40% (27m 12s)')
  expect(await text()).not.toContain('C 12%')
})
