import type { On, SessionRateLimit } from 'claude-code'
import { expect, mock, type MockClock, test } from 'claude-code/testing'
import { leave, lookAtLine, newLine, put } from './line'
import { register } from './register'
import { hasRoom, type Place, placeIn } from './turns'
import type { Wait } from '../types'

// Several sessions of the module on one machine: one disk, one clock, and for each an engine made by hand, as the simulated one
// runs a single session and lets no hook answer the id of a new one.

const NOW = Date.parse('2026-12-05T12:00:00.000Z')
const MIN = 60_000
const LOGIN = '/home/me/.claude.json'
const TURNS = '/state/handoff-turns'
const OTHER = `${TURNS}/other-account.json`
const loginOf = (id: string) => JSON.stringify({ oauthAccount: { accountUuid: id } })
const handoffOf = (step: string, mode = 'yes') => `# Ship it\n\n- Date: today\n- Continue alone: ${mode}\n\n## Next step\n${step}\n`
const recordOf = (pid: number) => `/home/me/.claude/sessions/${pid}.json`
const fileOf = (pid: number) => `${TURNS}/${pid}.json`
const ON = { autoContinue: true, takeTurns: true, autoDelaySeconds: 10, showReport: false }

type Usage = { five?: number; resetsAt?: number; week?: number; weekResetsAt?: number }
type Hook = (...args: unknown[]) => Promise<any>
/**
 * A copy of the plugin in the process of a session. Once another one is loaded, its `every` stops, and the rest of what it does, its
 * other timers too, goes on only until the hooks that it had begun are over: then no call of it answers. Seen with Claude Code 2.1.358.
 */
type Copy = { isCurrent: boolean; flying: number }
const isGone = ({ isCurrent, flying }: Copy) => !isCurrent && flying === 0
/** `domain` is the pid namespace, and one in a container has a config folder of its own; `slow` holds each call to the folder of the line. */
type Options = { options?: Record<string, unknown>; domain?: string; isBoxed?: boolean; slow?: (what: string, path: string) => Promise<void> }

function machine (on: On) {
  const clock: MockClock = mock.clock(on, { now: NOW })
  const disk: Record<string, string> = { [LOGIN]: loginOf('a-1'), '/proc/self': '' }
  const times: Record<string, number> = {}
  const world = {
    /** How long the machine slept: no timer runs meanwhile, and the time goes on. */
    slept: 0,
    /** What each account has used. */
    usage: { 'a-1': { five: 10, resetsAt: NOW + 125 * MIN } } as Record<string, Usage>,
    login: 'a-1',
    /** What a write of the folder of the line fails with. */
    error: '',
    /** Every path of a call to the disk, and the ones that are links. */
    touched: [] as string[],
    written: [] as string[],
    links: [] as string[]
  }
  let ids = 0
  const now = () => clock.now() + world.slept
  const write = (path: string, text: string) => {
    disk[path] = text
    times[path] = now()
  }
  const signIn = (id: string) => {
    world.login = id
    write(LOGIN, loginOf(id))
  }

  /** A session in a terminal, with the process `pid`. */
  function open (pid: number, { options = {}, domain, isBoxed = false, slow }: Options = {}) {
    const nextId = () => `${String(pid).padStart(4, '0')}${String(ids++).padStart(4, '0')}-0000`
    const s = {
      pid, id: nextId(), logs: [] as string[], debug: [] as string[], draft: '', runs: [] as string[], loads: [] as number[], status: 'idle',
      /** What each prompt that entered brought beside it, and why the others did not. */
      entered: [] as { kind: string; context: string[] }[], dropped: [] as string[],
      rateLimits: [] as SessionRateLimit[], isOpen: true,
      /**
       * What comes while the next session is loaded, as the one before has just ended, and once it has just begun; before its first
       * prompt, as that enters, and once its turn began.
       */
      loading: async () => {}, ending: async () => {}, loaded: async () => {}, running: async () => {}, entering: async () => {}, beginning: async () => {},
      /** Every path of a call of this session to the disk, and every key that it wrote in the state of the engine. */
      touched: [] as string[], stored: [] as string[],
      /** The beginning of the calls of the plugin to the engine that fail, and what the lists of the handoffs wait for. */
      failing: '', listing: undefined as Promise<void> | undefined,
      /** Called before each call of the plugin to the engine, and after the ones that change something. */
      step: () => {}
    }
    /** A container has a /proc of its own. */
    const real = (path: string) => isBoxed && path.startsWith('/proc/') ? `/box${path}` : path
    const proc = real(`/proc/${pid}/stat`)
    const config = isBoxed ? '/box/.claude' : undefined
    if (config) write(`${config}/.claude.json`, disk[LOGIN]!)
    const record = () => write(config ? `${config}/sessions/${pid}.json` : recordOf(pid), JSON.stringify({ pid, sessionId: s.id, status: s.status, updatedAt: now(), procStart: '77', ...domain ? { pidDomain: domain } : {} }))
    const hooks: Record<string, Hook[]> = {}
    const timers = new Set<object>()
    /** What the engine keeps of each conversation while the process lives, through any reload of the plugin, with its version. */
    const kept: Record<string, { value: unknown; version: number; lasts?: string }> = {}
    let copy: Copy = { isCurrent: true, flying: 0 }
    const load = () => {
      copy.isCurrent = false
      const own = copy = { isCurrent: true, flying: 0 }
      const engine = engineOf(own)
      for (const event of Object.keys(hooks)) delete hooks[event]
      const on = (event: string, ...rest: unknown[]) => {
        (hooks[event] ??= []).push(async (_, ...given) => {
          own.flying++
          try {
            return await (rest.at(-1) as Hook)(engine, ...given)
          } finally {
            own.flying--
          }
        })
      }
      register(on as never, { ...ON, ...options } as never)
      return fire('session.start', { cwd: '/work/app', isInteractive: true })
    }
    /** The plugin is loaded again, as when one of its options changes: it hears what the session does only when it is not idle. */
    const reload = async (changed: Record<string, unknown> = {}) => {
      options = { ...options, ...changed }
      world.slept++ // no two are loaded in the same instant
      const isStarted = load()
      if (s.status !== 'idle') void fire('session.state', { status: s.status })
      await isStarted
      await clock.settle()
    }
    /** Claude Code starts again with the same process and conversation, and of what it kept has only what goes with that one. */
    const restart = async () => {
      await fire('session.end', { reason: 'other', sessionId: s.id })
      for (const [key, { lasts }] of Object.entries(kept)) if (lasts === undefined) delete kept[key]
      const isStarted = load()
      await fire('classic.SessionStart', { source: 'resume', session_id: s.id })
      await isStarted
    }
    /** What a copy of the plugin gets of the engine. */
    const engineOf = (own: Copy) => {
      const never = new Promise<never>(() => {})
      const nouns = Object.entries($).map(([noun, calls]) => [noun, Object.fromEntries(Object.entries(calls).map(([name, call]) => [name, (...given: unknown[]) => {
        s.step()
        if (isGone(own)) return never
        if (s.failing && `${noun}.${name}`.startsWith(s.failing)) return Promise.reject(new Error(`${noun}.${name} failed`))
        const answer = (call as (...all: unknown[]) => unknown)(...given)
        if (/^(?:load|run|set|write|rename|remove|log)$/.test(name)) s.step()
        return answer instanceof Promise ? answer.then(value => isGone(own) ? never : value, err => { if (isGone(own)) return never; throw err }) : answer
      }]))])
      const engine = Object.fromEntries(nouns)
      engine.clock.after = (ms: number, run: () => void) => timer(ms, run, true, own)
      engine.clock.every = (ms: number, run: () => void) => timer(ms, run, false, own)
      return engine
    }
    const timer = (ms: number, run: () => void, isOnce: boolean, own: Copy = copy) => {
      const one = { cancel: () => { timers.delete(one) } }
      timers.add(one)
      void (async () => {
        while (timers.has(one)) {
          await clock.sleep(ms)
          if (isOnce ? isGone(own) : !own.isCurrent) timers.delete(one)
          if (!timers.has(one)) return
          if (isOnce) timers.delete(one)
          run()
        }
      })()
      return one
    }
    const isIn = (path: string) => path.startsWith(`${TURNS}/`)
    const touch = async (what: string, path: string, isWrite = false) => {
      if (!s.isOpen) return new Promise<never>(() => {}) // the process is gone in the middle of it
      world.touched.push(path)
      s.touched.push(path)
      if (isIn(path) || path === TURNS) await slow?.(what, path)
      if (isWrite && isIn(path) && world.error) throw new Error(`${what} failed: ${world.error}`)
    }
    const missing = (path: string) => new Error(`fs failed: ${path}: ENOENT`)
    const $ = {
      clock: {
        now: async () => now(),
        sleep: (ms: number) => clock.sleep(ms),
        after: (ms: number, run: () => void) => timer(ms, run, true),
        every: (ms: number, run: () => void) => timer(ms, run, false)
      },
      command: {
        run: async ({ args }: { args: string }) => {
          await s.running()
          s.runs.push(args)
          await prompt('plugin', `/handoff:handoff ${args}`)
        }
      },
      env: { get: async (name: string) => ({ HOME: '/home/me', XDG_STATE_HOME: '/state', CLAUDE_CONFIG_DIR: config } as Record<string, string | undefined>)[name] },
      fs: {
        exists: async (path: string) => real(path) in disk,
        list: async (folder: string) => {
          await touch('list', folder)
          if (s.listing && folder.includes('claude-handoffs')) await s.listing
          const names = Object.keys(disk).filter(path => path.slice(0, path.lastIndexOf('/')) === folder)
          if (!names.length) throw missing(folder)
          return names.map(path => {
            const isLink = world.links.includes(path)
            return { name: path.slice(folder.length + 1), kind: isLink ? 'other' : 'file', size: 1, mtimeMs: times[path] ?? NOW, isLink }
          })
        },
        read: async (path: string) => {
          await touch('read', path)
          if (!(real(path) in disk)) throw missing(path)
          return disk[real(path)]!
        },
        stat: async (path: string) => ({ mtimeMs: times[path] ?? NOW }),
        write: async (path: string, text: string) => {
          await touch('write', path, true)
          world.written.push(path)
          write(path, text)
        },
        rename: async (from: string, to: string) => {
          await touch('rename', to, true)
          write(to, disk[from]!)
          delete disk[from]
        },
        remove: async (path: string) => {
          await touch('remove', path, true)
          if (!(path in disk)) throw missing(path)
          delete disk[path]
        }
      },
      prompt: { read: async () => ({ text: s.draft, cursor: 0 }), fill: async () => ({ isFilled: true }) },
      session: {
        id: async () => s.id,
        root: async () => '/work/app',
        usage: async () => ({ context: {}, rateLimits: s.rateLimits }),
        load: async () => {
          await s.loading()
          s.loads.push(now())
          await clears()
          await s.loaded()
          return { id: s.id }
        }
      },
      state: {
        get: async ({ key }: { key: string }) => ({ version: 0, ...kept[`${s.id} ${key}`] }),
        set: async ({ key }: { key: string }, value: unknown, { ifVersion, lasts }: { ifVersion?: number; lasts?: string } = {}) => {
          const { version } = kept[`${s.id} ${key}`] ?? { version: 0 }
          if (ifVersion !== undefined && ifVersion !== version) return { isSet: false, version }
          s.stored.push(key)
          kept[`${s.id} ${key}`] = { value: JSON.parse(JSON.stringify(value)), version: version + 1, lasts }
          return { isSet: true, version: version + 1 }
        }
      },
      ui: {
        log: async (text: string, { to }: { to?: string } = {}) => { (to === 'debug' ? s.debug : s.logs).push(text) },
        notify: async () => {},
        toast: () => {}
      }
    }
    const fire = (event: string, e: object = {}, below = async (_: any): Promise<any> => ({})): Promise<any> =>
      (hooks[event] ?? []).reduceRight<(e: object) => Promise<any>>((next, hook) => passed => hook(undefined, passed, (given: object = passed) => next(given)), below)(e)
    const state = async (status: string) => {
      s.status = status
      record()
      await fire('session.state', { status })
    }
    /** A prompt of that kind, and the turn that it opens when it enters, which begins before the submission ends. */
    const prompt = async (kind: string, text = 'x', isTurn = true) => {
      const { drop } = await fire('prompt.submit', { text, origin: { kind }, wait: false }, async e => {
        s.entered.push({ kind, context: e.context ?? [] })
        if (!isTurn) return { text }
        const { entering, beginning } = s
        s.entering = s.beginning = async () => {}
        await entering()
        await state('busy')
        await fire('turn.start', { turnId: 't' })
        await beginning()
        return { text }
      })
      if (drop !== undefined) s.dropped.push(drop)
    }
    /** A response comes, with what its account has used, and a tool call unless it was the last one. */
    const hears = async (hasCall = true) => {
      const { five, resetsAt = NOW, week, weekResetsAt = NOW + 72 * 60 * MIN } = world.usage[world.login] ?? {}
      s.rateLimits = ([['five_hour', five, resetsAt], ['seven_day', week, weekResetsAt]] as const).flatMap(([kind, used, at]) =>
        used === undefined ? [] : [{ kind, percentUsed: Math.floor(used), resetsAt: new Date(at).toISOString() }])
      await fire('session.measure', { changed: ['rateLimits'] })
      if (hasCall) await fire('classic.PostToolUse', { tool_name: 'Read', tool_input: {}, session_id: s.id })
    }
    const path = () => `/state/claude-handoffs/-work-app/20261205-120000-${s.id.slice(0, 8)}.md`
    /** The open turn writes the handoff and ends, with that much left in the background, or with those `tasks`. */
    const closes = async ({
      step = `Task ${s.runs.length + 2}.`, mode = 'yes', background = 0, tasks = Array(background).fill({}) as object[], isIdle = true
    } = {}) => {
      write(path(), handoffOf(step, mode))
      await fire('classic.Stop', { session_id: s.id, background_tasks: tasks })
      await fire('turn.complete', { reason: 'answer' })
      if (isIdle) await state('idle')
    }
    /** A whole turn of the person that closes with a handoff. */
    const works = async (end: Parameters<typeof closes>[0] = {}) => {
      await prompt('composer')
      await hears()
      await closes(end)
    }
    /** The process ends, without a word. */
    const kill = () => {
      s.isOpen = false
      timers.clear()
      delete disk[proc]
    }
    /** It hangs, or is stopped: it lives, and does nothing more. */
    const hang = () => { timers.clear() }
    disk[real('/proc/self')] = ''
    disk[proc] = `${pid} (claude) S ${'0 '.repeat(18)}77 0`
    record()
    void load()
    const place = (): Place | undefined => placeIn(disk[fileOf(pid)] ?? '')
    /** The person clears the session, or the plugin does: the engine is busy meanwhile, and waits for nobody that hears so. */
    const clears = async () => {
      void fire('session.state', { status: 'busy' })
      await fire('session.end', { reason: 'clear', sessionId: s.id })
      await s.ending()
      s.id = nextId()
      record()
      await fire('classic.SessionStart', { source: 'clear', session_id: s.id })
      void fire('session.state', { status: 'idle' })
    }
    return Object.assign(s, { engine: $ as never, write: () => write(path(), handoffOf(`Task ${s.runs.length + 2}.`)), kept: () => kept[`${s.id} wait`]?.value as Wait | null | undefined, clears,
      /** Something else writes what is kept of the wait, as it is. */
      overwrites: () => { kept[`${s.id} wait`]!.version++ }, fire, state, prompt, hears, closes, works, kill, hang, reload, restart, place, path, hasStarted: () => s.runs.length > 0 })
  }
  const places = () => Object.keys(disk).filter(path => /\/handoff-turns\/\d/.test(path))
  return { clock, disk, times, world, now, write, signIn, open, places }
}
type Machine = ReturnType<typeof machine>
type Session = ReturnType<Machine['open']>

/** What the plugin says of the handoff. */
const said = (s: Session) => s.logs.filter(line => line.startsWith('Handoff ready'))
const TURN = expect.stringContaining('the next session starts by itself when its turn comes')
const RESET = expect.stringContaining('the next session starts by itself when it resets')
/** 12 points left: room for one at work, and a session hears that it is close to the limit. */
const SCARCE = { five: 88, resetsAt: NOW + 125 * MIN }

test('off by default: nothing of the line is read or written, and every session goes on as ever', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...SCARCE }
  const all = [11, 12].map(pid => m.open(pid, { options: { takeTurns: false } }))
  for (const s of all) await s.works()
  await m.clock.advance(10_000)
  expect(all.map(s => s.runs.length)).toEqual([1, 1])
  expect(all.flatMap(s => [...s.logs, ...s.debug])).toEqual([])
  // Without the other two options it does not count either.
  for (const options of [{ autoContinue: false }, { sessionPoints: 0 }]) await m.open(20, { options }).works()
  await m.clock.advance(60_000)
  expect(m.world.touched.filter(path => path.includes('handoff-turns'))).toEqual([])
  // Background work stops a session as ever, also one that closes for the usage.
  const s = m.open(13, { options: { takeTurns: false } })
  await s.works({ background: 1 })
  expect(said(s)).toEqual([expect.stringContaining('1 background task(s) still running')])
  await s.prompt('task-notification')
  expect([s.dropped, s.entered.at(-1)]).toEqual([[], { kind: 'task-notification', context: [] }])
})

test('turns: with room for one, of two sessions that close for the usage one goes on, and the other when that one ends', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...SCARCE }
  const [a, b] = [m.open(11), m.open(12)]
  await a.works()
  await b.works()
  await m.clock.advance(10_000)
  expect([a.runs.length, b.runs.length]).toEqual([1, 0])
  expect([said(a), said(b)]).toEqual([[], [TURN]])
  expect(said(b)[0]).toBe('Handoff ready. The usage left has no room for one more session yet: the next session starts by itself when its turn comes. ' +
    `Type anything to stay here, or /handoff resume --forced to go on now. ${b.path()}`)
  expect(b.place()).toMatchObject({ pid: 12, state: 'waiting', for: 'turn', session: b.id, path: b.path() })
  await m.clock.advance(30 * MIN)
  expect([b.runs.length, said(b).length]).toEqual([0, 1]) // said once
  await a.closes({ mode: 'no (Q1)' })
  await m.clock.advance(20_000 + 10_000)
  expect([a.runs.length, b.runs.length]).toEqual([1, 1])
  await m.clock.advance(MIN)
  expect([a.logs.length, said(b).length, m.places()]).toEqual([1, 1, []])
})

/**
 * A session at work that takes the only room, and others that wait for their turn behind it, each 3 seconds after the one before.
 * With more sessions open each one is told sooner that it is close to the limit, and has to close sooner too.
 */
async function lineOf (m: Machine, pids: readonly number[]) {
  const isLong = pids.length > 3
  m.world.usage['a-1'] = { ...SCARCE, five: isLong ? 80 : 90 - 2 * pids.length }
  const options = isLong ? { sessionPoints: 1 } : {}
  const worker = m.open(10, { options })
  await worker.prompt('composer')
  const all = pids.map(pid => m.open(pid, { options }))
  for (const s of all) {
    await s.works()
    await m.clock.advance(3000)
  }
  expect(all.map(s => [s.runs.length, s.place()?.for])).toEqual(all.map(() => [0, 'turn']))
  return [worker, ...all] as Session[]
}
const started = (all: readonly Session[]) => all.filter(s => s.hasStarted()).map(({ pid }) => pid)

/** Numbers that look random, and are the same for the same seed. */
function randomOf (seed: number) {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
  }
}

test('case 1: of two or three that begin to wait in the same second, one enters, however long each step takes', async (_, on) => {
  for (let seed = 1; seed <= 24; seed++) {
    const m = machine(on)
    const random = randomOf(seed)
    m.world.usage['a-1'] = { ...SCARCE }
    const slow = () => m.clock.sleep(random() * (seed % 2 ? 300 : 4000))
    const all = [11, 12, 13].slice(0, 2 + seed % 2).map(pid => m.open(pid, { slow }))
    for (const s of all) void s.works()
    for (let i = 0; i < 24; i++) {
      await m.clock.advance(10_000)
      expect([seed, started(all).length <= 1]).toEqual([seed, true])
    }
    expect([seed, started(all).length, ...all.map(s => said(s).length <= 1)]).toEqual([seed, 1, ...all.map(() => true)]) // and says it once
  }
})

test('case 2: when the first of the line died, or its pid is of another process, the second enters at its next look', async (_, on) => {
  for (const how of ['died', 'another process']) {
    const m = machine(on)
    const [worker, first, second] = await lineOf(m, [11, 12]) as [Session, Session, Session]
    await worker.closes({ mode: 'no (Q1)' })
    first.kill()
    if (how !== 'died') m.disk['/proc/11/stat'] = `11 (other) S ${'0 '.repeat(18)}99 0`
    await m.clock.advance(20_000)
    expect([how, second.place()?.state, m.disk[fileOf(11)]]).toEqual([how, 'entering', undefined])
    await m.clock.advance(10_000)
    expect([how, second.runs.length]).toEqual([how, 1])
  }
})

test('case 3: a first one that lives and never looks holds the others for less than three minutes, and later ones for nothing', async (_, on) => {
  const m = machine(on)
  const [worker, hung, second, third] = await lineOf(m, [11, 12, 13]) as [Session, Session, Session, Session]
  hung.hang()
  const since = m.now()
  await worker.closes({ mode: 'no (Q1)' })
  await m.clock.advance(120_000)
  expect([second.place()?.state, third.place()?.state]).toEqual(['waiting', 'waiting'])
  await m.clock.advance(10 * MIN)
  expect([second.loads[0]! - since <= 3 * MIN + 10_000, third.runs.length]).toEqual([true, 0]) // with its pause
  await second.closes({ mode: 'no (Q1)' })
  await m.clock.advance(30_000)
  expect(started([hung, second, third])).toEqual([12, 13])
  expect(m.disk[fileOf(11)]).toBeDefined() // its process lives: nobody takes its file away
})

test('case 4: an older reading, one of the window before, or a reset that moves some seconds lets nobody in; a newer window does', async (_, on) => {
  const m = machine(on)
  const [, waits] = await lineOf(m, [11]) as [Session, Session]
  const says = (percent: number, resetsAt: number) => m.write(`${TURNS}/usage-30.json`, JSON.stringify({
    version: 1, pid: 30, at: m.now(), accounts: { 'a-1': { at: m.now(), windows: [{ kind: 'five_hour', percent, resetsAt }] } }, samples: [], over: []
  }))
  for (const [percent, resetsAt] of [[40, SCARCE.resetsAt + 7000], [87, SCARCE.resetsAt - 50_000], [1, NOW - MIN], [1, SCARCE.resetsAt - 10 * MIN]] as const) {
    says(percent, resetsAt)
    await m.clock.advance(MIN)
    expect([percent, waits.runs.length, said(waits).length]).toEqual([percent, 0, 1])
  }
  says(1, SCARCE.resetsAt + 200 * MIN)
  await m.clock.advance(30_000)
  expect(waits.runs.length).toBe(1)
})

test('case 5: after the reset they go on in the order in which they began to wait, and also when the window, or the week, begins before its time', async (_, on) => {
  const next = { five: 1, resetsAt: NOW + 400 * MIN, week: 0, weekResetsAt: NOW + 7 * 24 * 60 * MIN }
  for (const [what, spent, atMinute] of [
    ['in time', { five: 97, resetsAt: NOW + 125 * MIN, week: 80 }, 126],
    ['before its time', { five: 97, resetsAt: NOW + 125 * MIN, week: 80 }, 30],
    ['the week', { five: 30, resetsAt: NOW + 125 * MIN, week: 99 }, 30]
  ] as const) {
    const m = machine(on)
    m.world.usage['a-1'] = { ...spent }
    const other = m.open(10) // somebody works here all the time
    await other.prompt('composer')
    const all = [13, 11, 12].map(pid => m.open(pid))
    for (const s of all) {
      await s.works()
      await m.clock.advance(1000)
      expect([what, s.place()]).toEqual([what, expect.objectContaining({ for: 'usage', account: 'a-1', kind: what === 'the week' ? 'seven_day' : 'five_hour' })])
    }
    await m.clock.set(NOW + atMinute * MIN - 30_000)
    expect([what, started(all)]).toEqual([what, []])
    m.world.usage['a-1'] = { ...next }
    await other.hears()
    await m.clock.advance(4 * MIN)
    expect([what, started(all).length]).toEqual([what, 3])
    expect([what, ...[...all].sort((a, b) => a.loads[0]! - b.loads[0]!).map(({ pid }) => pid)]).toEqual([what, 13, 11, 12])
  }
})

test('case 6: the login changes while they wait for usage: one goes on, and the others once somebody heard of the new account', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { five: 97, resetsAt: NOW + 125 * MIN }
  const all = [11, 12, 13].map(pid => m.open(pid))
  for (const s of all) await s.works()
  await m.clock.advance(1000)
  m.signIn('b-2')
  await m.clock.advance(5 * MIN)
  expect(started(all)).toEqual([11])
  expect(all.slice(1).map(s => said(s))).toEqual([[RESET, TURN], [RESET, TURN]])
  m.world.usage['b-2'] = { five: 20, resetsAt: NOW + 200 * MIN }
  await all[0]!.hears()
  await m.clock.advance(MIN + 10_000)
  expect(started(all)).toEqual([11, 12, 13])
})

test('case 6: the login changes while one waits for its turn, or between its turn and its start: it goes by the new account', async (_, on) => {
  for (const when of ['waiting', 'entering']) {
    const m = machine(on)
    const [worker, one] = await lineOf(m, [11]) as [Session, Session]
    if (when === 'entering') {
      await worker.closes({ mode: 'no (Q1)' })
      await m.clock.advance(20_000 - 3000)
      expect(one.place()?.state).toBe('entering')
      await worker.prompt('composer')
    }
    m.signIn('b-2')
    await m.clock.advance(5 * MIN)
    expect([when, one.runs.length, one.place()?.state]).toEqual([when, 0, 'waiting']) // nobody knows what that account has left
    m.world.usage['b-2'] = { five: 20, resetsAt: NOW + 200 * MIN }
    await worker.hears()
    await m.clock.advance(30_000)
    expect([when, one.runs.length]).toEqual([when, 1])
  }
})

test('case 7: thirty wait and one window resets: they enter one by one, in order, never more than there is room for, and all the files are gone', { timeoutMs: 30_000 }, async (_, on) => {
  const m = machine(on)
  const usage: Usage = m.world.usage['a-1'] = { five: 97, resetsAt: NOW + 20 * MIN, week: 10 }
  const all = Array.from({ length: 30 }, (_, i) => m.open(100 + (i * 7) % 30))
  for (const s of all) {
    await s.works()
    await m.clock.advance(100)
  }
  expect(all.every(s => s.place()?.for === 'usage')).toBe(true)
  await m.clock.set(NOW + 20 * MIN)
  const ends = new Map<Session, number>()
  let most = 0
  for (let tick = 0; tick < 200 && ends.size < 30 || m.places().length; tick++) {
    const before = started(all).length
    await m.clock.advance(10_000)
    expect(tick).toBeLessThan(450)
    const working = all.filter(s => s.status === 'busy')
    for (const s of working) { // three minutes of work each
      if (!ends.has(s)) ends.set(s, m.now() + 3 * MIN)
      if (usage.resetsAt! <= m.now()) Object.assign(usage, { five: 0, resetsAt: m.now() + 300 * MIN })
      usage.five! += 0.34 / 6
      if (tick % 3 === 0) await s.hears()
      if (m.now() >= ends.get(s)!) await s.closes({ mode: 'no (Q1)' })
    }
    const entering = all.filter(s => s.status !== 'busy' && s.place()?.state === 'entering')
    most = Math.max(most, working.length + entering.length)
    if (started(all).length > before) {
      // By what was known when its turn came, a pause and a look ago: rounded down, and before what they spent meanwhile.
      const windows = [{ kind: 'five_hour', percent: Math.max(0, usage.five! - 2.5), resetsAt: usage.resetsAt }, { kind: 'seven_day', percent: 10 }]
      const others = all.filter(s => s.status === 'busy').length - 1
      expect(hasRoom({ now: m.now(), login: 'a-1', windows, pace: 0.34, points: 3, line: [], working: others, isTaken: false })).toBe(true)
    }
  }
  expect(started(all).length).toBe(30)
  expect([...all].sort((a, b) => a.loads[0]! - b.loads[0]!).map(({ pid }) => pid)).toEqual(all.map(({ pid }) => pid))
  expect(most).toBeGreaterThan(4)
  expect(most).toBeLessThan(10)
  expect(m.places()).toEqual([])
})

test('case 8: when the person writes in a session that waits, or that is about to start, its place is free at once', async (_, on) => {
  const m = machine(on)
  const [worker, first, second] = await lineOf(m, [11, 12]) as [Session, Session, Session]
  await worker.closes({ mode: 'no (Q1)' })
  await m.clock.advance(14_000)
  expect([first.place()?.state, second.place()?.state]).toEqual(['entering', 'waiting'])
  await first.prompt('composer', 'wait', false)
  await m.clock.settle()
  expect(m.places()).toEqual([fileOf(12)])
  await m.clock.advance(5000)
  expect(second.place()?.state).toBe('entering')
  await second.prompt('composer', 'you too', false)
  await m.clock.settle()
  expect(m.places()).toEqual([])
  await m.clock.advance(10 * MIN)
  expect(started([first, second])).toEqual([])
  // And in one that only waits.
  const again = machine(on)
  const [, one] = await lineOf(again, [11]) as [Session, Session]
  await one.prompt('bridge', 'go on here', false)
  await again.clock.settle()
  expect(again.places()).toEqual([])
})

test('case 9: after a sleep of hours nobody takes the others for dead: the first one enters, also before one that closed right then', async (_, on) => {
  for (const when of ['waiting', 'entering']) {
    const m = machine(on)
    const [worker, ...all] = await lineOf(m, [11, 12, 13, 14, 15]) as [Session, ...Session[]]
    m.world.usage['a-1']!.resetsAt = NOW + 9000 * MIN // the window goes on
    const late = m.open(16, { options: { sessionPoints: 1 } })
    await late.prompt('composer')
    await late.hears()
    await late.state('idle') // it waits for its person, in the middle of its work
    await m.clock.advance(20_000 - 15_000 + 1000) // the first one has just looked
    await worker.closes({ mode: 'no (Q1)' })
    if (when === 'entering') {
      await m.clock.advance(20_000)
      expect(all[0]!.place()?.state).toBe('entering')
    }
    m.world.slept += 300 * MIN
    await late.closes()
    expect([when, late.place()?.state]).toEqual([when, 'waiting'])
    await m.clock.advance(MIN)
    expect([when, started([...all, late])]).toEqual([when, [11]])
    await m.clock.advance(10 * MIN)
    expect([when, started([...all, late])]).toEqual([when, [11]])
  }
})

test('case 10: after a reload of the plugin the first of the line is still the first; after a restart its place holds nobody', async (_, on) => {
  for (const how of ['reload', 'restart']) {
    const m = machine(on)
    const [worker, first, second] = await lineOf(m, [11, 12]) as [Session, Session, Session]
    const { since } = first.place()!
    await (how === 'reload' ? first.reload() : first.restart())
    await m.clock.settle()
    expect([how, first.place()?.since]).toEqual([how, how === 'reload' ? since : undefined])
    await worker.closes({ mode: 'no (Q1)' })
    await m.clock.advance(20_000 + 10_000) // and the pause
    expect([how, started([first, second])]).toEqual([how, [how === 'reload' ? 11 : 12]])
  }
})

test('case 11: a session without the option, or with `autoContinue` off, is never in the line, and counts while it works', async (_, on) => {
  for (const options of [{ takeTurns: false }, { autoContinue: false }]) {
    const m = machine(on)
    m.world.usage['a-1'] = { ...SCARCE }
    const other = m.open(20, { options })
    await other.prompt('composer')
    await other.hears()
    const one = m.open(11)
    await one.works()
    await m.clock.advance(5 * MIN)
    expect([one.runs.length, one.place()?.for, m.places()]).toEqual([0, 'turn', [fileOf(11)]])
    await other.closes({ mode: 'no (Q1)' })
    await m.clock.advance(30_000)
    expect([one.runs.length, Object.keys(m.disk).filter(path => path.startsWith(TURNS) && path.includes('20'))]).toEqual([1, []])
  }
})

test('case 12: when the folder cannot be written, the sessions start without turns, and each says so once in the debug log', async (_, on) => {
  for (const error of ['EACCES', 'ENOSPC', 'EROFS']) {
    const m = machine(on)
    m.world.usage['a-1'] = { ...SCARCE }
    m.world.error = error
    const all = [11, 12].map(pid => m.open(pid))
    for (const s of all) await s.works()
    await m.clock.advance(10_000)
    expect([error, started(all)]).toEqual([error, [11, 12]])
    for (const s of all) {
      await s.closes()
      await m.clock.advance(10_000)
      expect([error, s.runs.length, s.logs, s.debug]).toEqual([error, 2, [], [expect.stringContaining(`Turns: Error: write failed: ${error}`)]])
    }
  }
  // It fails while one waits: for its turn, and for usage, which it still waits for.
  const m = machine(on)
  const [, waits] = await lineOf(m, [11]) as [Session, Session]
  m.world.error = 'ENOSPC'
  await m.clock.advance(30_000)
  expect([waits.runs.length, waits.debug.length]).toEqual([1, 1])
  const other = machine(on)
  other.world.usage['a-1'] = { ...SCARCE, five: 97 }
  const held = other.open(12)
  await held.works()
  other.world.error = 'ENOSPC'
  await other.clock.set(SCARCE.resetsAt)
  expect([held.runs.length, said(held)]).toEqual([0, [RESET]])
  await other.clock.advance(2 * MIN + 10_000)
  expect([held.runs.length, held.debug.length]).toEqual([1, 1])
})

test('case 13: the same pid in a container that shares the folder is another session, and its process is not looked for here', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...SCARCE }
  const worker = m.open(10, { domain: 'host' })
  await worker.prompt('composer')
  const here = m.open(11, { domain: 'host' })
  const boxed = m.open(11, { domain: 'box', isBoxed: true })
  const later = m.open(40, { domain: 'box', isBoxed: true }) // no process of here has that pid
  for (const s of [boxed, here, later]) {
    await s.prompt('composer')
    await s.hears()
    await s.state('idle')
  }
  // One of the host that is about to start takes the room, for the ones in the container too: they do not see who works there.
  m.disk[fileOf(10)] = JSON.stringify({ version: 1, session: 'x', pid: 10, procStart: '77', pidDomain: 'host', state: 'entering', for: 'turn', since: NOW, at: NOW, lastsMs: 1e9, path: '/h' })
  for (const s of [boxed, here, later]) {
    await s.closes()
    await m.clock.advance(1000)
  }
  expect(m.places().filter(path => path !== fileOf(10)).sort()).toEqual([fileOf(11), `${TURNS}/11-${here.id.slice(0, 8)}.json`, fileOf(40)].sort())
  await m.clock.advance(5 * MIN)
  expect([started([here, boxed, later]), m.places().length]).toEqual([[], 4])
  // Each one leaves with its own file alone.
  await here.prompt('composer', 'x', false)
  await m.clock.settle()
  expect(m.places().filter(path => path !== fileOf(10)).sort()).toEqual([fileOf(11), fileOf(40)])
  expect(placeIn(m.disk[fileOf(11)]!)).toMatchObject({ session: boxed.id, pidDomain: 'box' })
})

test('case 13: two with the same pid that write at the same instant end with a file each', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { five: 97, resetsAt: NOW + 125 * MIN }
  const both = [m.open(11, { domain: 'host' }), m.open(11, { domain: 'box', isBoxed: true })]
  for (const s of both) await s.prompt('composer')
  await m.clock.settle() // by now each one has its pid for name
  for (const s of both) await s.hears()
  await Promise.all(both.map(s => s.closes()))
  await m.clock.advance(2 * MIN)
  for (const files of [m.places(), Object.keys(m.disk).filter(path => path.startsWith(`${TURNS}/usage-`))]) expect(files.length).toBe(2)
  expect(m.places().map(path => placeIn(m.disk[path]!)!.session).sort()).toEqual(both.map(({ id }) => id).sort())
})

test('case 14: without any usage known, the sessions start as ever, also two at once; with one of the two windows, that one counts', async (_, on) => {
  const m = machine(on)
  m.world.usage = {}
  const all = [11, 12, 13].map(pid => m.open(pid))
  await all[2]!.prompt('composer')
  await Promise.all(all.slice(0, 2).map(s => s.works()))
  await m.clock.advance(10_000)
  expect(started(all)).toEqual([11, 12])
  for (const [usage, most] of [[{ five: 88, resetsAt: NOW + 125 * MIN }, 1], [{ week: 98 }, 1]] as const) {
    const one = machine(on)
    one.world.usage['a-1'] = { ...usage }
    const both = [11, 12].map(pid => one.open(pid))
    for (const s of both) await s.works()
    await one.clock.advance(5 * MIN)
    expect([usage, started(both).length]).toEqual([usage, most])
  }
})

// ---------------------------------------------------------------- what else the line does

test('turns: one that only finished its task starts at once while nobody waits, whatever the room, and waits behind somebody who does', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { five: 66, resetsAt: NOW + 125 * MIN } // 34 points: room for two, and nobody is close to the limit yet
  const all = [11, 12, 13, 14, 15].map(pid => m.open(pid, { options: { sessionPoints: 0.1 } }))
  for (const s of all.slice(0, 4)) await s.works()
  await m.clock.advance(10_000)
  expect([started(all), m.places().length]).toEqual([[11, 12, 13, 14], 4]) // they entered, and count until they work
  // One that closed for the usage waits, and the ones that finish then go behind it.
  m.world.usage['a-1']!.five = 97
  const asker = m.open(16)
  await asker.works()
  expect(asker.place()?.for).toBe('usage')
  await all[4]!.works({ step: 'Task 9.' })
  await m.clock.advance(1000)
  expect([said(asker), said(all[4]!)]).toEqual([[RESET], [RESET]])
  const ready = machine(on)
  const [, first] = await lineOf(ready, [11]) as [Session, Session]
  const last = ready.open(12)
  await last.prompt('composer')
  await last.closes() // it heard nothing of the usage
  expect([said(last), last.place()?.for]).toEqual([[TURN], 'turn'])
  await ready.clock.advance(MIN)
  expect([first.runs.length, last.runs.length]).toEqual([0, 0])
})

test('turns: one that is about to start counts as at work from its decision, through its pause, until its record says so or for 45 seconds', async (_, on) => {
  for (const isBusy of [true, false]) {
    const m = machine(on)
    m.world.usage['a-1'] = { five: 30, resetsAt: NOW + 125 * MIN }
    const free = m.open(11)
    await free.works()
    expect(free.place()).toMatchObject({ state: 'entering', for: 'turn' })
    await m.clock.advance(9000)
    expect(free.place()?.state).toBe('entering')
    await m.clock.advance(2000)
    expect([free.runs.length, free.place()?.session]).toEqual([1, free.id])
    if (!isBusy) await free.state('idle') // its record does not say that it works
    await m.clock.advance(isBusy ? 5000 : 38_000)
    expect([isBusy, free.place()?.state]).toEqual([isBusy, isBusy ? undefined : 'entering'])
    await m.clock.advance(10_000)
    expect([isBusy, m.places()]).toEqual([isBusy, []])
  }
})

test('turns: one that begins to work in the middle of a look of another is not missed', async (_, on) => {
  const m = machine(on)
  const first = m.open(11)
  const other = m.open(12, {
    slow: async what => {
      if (what !== 'list' || first.status === 'busy') return
      await first.state('busy')
      await m.clock.sleep(6000) // it finds that its record says so, and takes its place away
      expect(first.place()).toBe(undefined)
    }
  })
  await first.works()
  await m.clock.advance(10_000)
  await first.state('idle') // as its record says until then
  expect(first.place()?.state).toBe('entering')
  const look = lookAtLine(other.engine, newLine(3, 0), 'a-1')
  await m.clock.advance(10_000)
  expect((await look).working).toBe(1)
})

test('place: one that is given up while it is being written, or whose work is over by then, is not written', async (_, on) => {
  const m = machine(on)
  const { engine } = m.open(11)
  const what = { state: 'waiting', for: 'turn', path: '/h/1.md' } as const
  const line = newLine(3, 0)
  expect((await put(engine, line, what))?.pid).toBe(11)
  expect(m.places()).toEqual([fileOf(11)])
  const late = put(engine, line, what)
  leave(line)
  expect([await late, line.place]).toEqual([undefined, undefined])
  await line.last
  expect(m.places()).toEqual([])
  let isStill = true
  const over = put(engine, line, what, () => isStill)
  isStill = false
  expect([await over, m.places()]).toEqual([undefined, []])
})

test('place: with a slow disk, what the person writes at any moment frees it, and nothing brings it back', async (_, on) => {
  for (let at = 0; at <= 7000; at += 350) {
    const m = machine(on)
    m.world.usage['a-1'] = { ...SCARCE }
    m.open(12)
    const one = m.open(11, { slow: () => m.clock.sleep(300) })
    void one.works()
    await m.clock.advance(at)
    void one.prompt('composer', 'wait', false)
    await m.clock.advance(5000)
    expect([at, m.places()]).toEqual([at, []])
    await m.clock.advance(MIN)
    expect([at, m.places(), one.runs.length]).toEqual([at, [], 0])
  }
})

test('place: with a slow disk, whenever Claude Code says that there is usage again one next session starts, and its place says so until then', async (_, on) => {
  for (let at = 0; at <= 24_000; at += 800) {
    const m = machine(on)
    m.world.usage['a-1'] = { five: 97, resetsAt: NOW + 10 * MIN }
    const one = m.open(11, { slow: () => m.clock.sleep(400) })
    const states: unknown[] = []
    one.loading = async () => { states.push(one.place()?.state) }
    void one.works()
    await m.clock.set(NOW + 11 * MIN - 2000 + at)
    void one.fire('prompt.submit', { text: 'Your claude.ai usage limit has reset. Continue.', origin: { kind: 'auto-continuation' }, isMeta: true }, async () => ({ text: '' }))
    await m.clock.advance(3 * MIN)
    expect([at, one.loads.length, states, m.places()]).toEqual([at, 1, ['entering'], []])
  }
})

test('turns: the usage guard keeps its word: at its turn, one that has to wait for usage goes back to that, in its same place, and says the line of each', async (_, on) => {
  const m = machine(on)
  const [worker, one] = await lineOf(m, [11]) as [Session, Session]
  const { since } = one.place()!
  m.world.usage['a-1']!.five = 97
  await worker.hears()
  await worker.closes({ mode: 'no (Q1)' })
  // With 3 points nobody enters, so the window has to begin again for its turn to come, and somebody spends that one too.
  m.world.usage['a-1'] = { five: 97, resetsAt: SCARCE.resetsAt + 60 * MIN }
  await worker.prompt('composer')
  await worker.hears()
  await worker.closes({ mode: 'no (Q1)' })
  await m.clock.set(SCARCE.resetsAt + 60 * MIN)
  expect([one.runs.length, one.place()?.since]).toEqual([0, since])
  await m.clock.advance(2 * MIN)
  expect(one.runs.length).toBe(1)
  expect(said(one).length).toBe(1)
  // At the reset, another session had spent most of the next window.
  const again = machine(on)
  again.world.usage['a-1'] = { five: 97, resetsAt: NOW + 30 * MIN }
  const [held, other] = [again.open(11), again.open(12)]
  await held.works()
  const place = held.place()!
  await again.clock.set(NOW + 30 * MIN + 1000)
  await other.prompt('composer')
  again.world.usage['a-1'] = { five: 96, resetsAt: NOW + 330 * MIN }
  await other.hears()
  await other.closes({ mode: 'no (Q1)' })
  await again.clock.advance(5 * MIN)
  expect([held.runs.length, held.place()]).toEqual([0, expect.objectContaining({ since: place.since, for: 'usage', resetsAt: NOW + 330 * MIN })])
  expect(said(held)).toEqual([RESET, RESET])
})

test('turns: the wait for a turn has no limit, and its line is not said again, but after the turn of a notice', async (_, on) => {
  const m = machine(on)
  const [worker, one] = await lineOf(m, [11]) as [Session, Session]
  m.world.usage['a-1']!.resetsAt = NOW + 9000 * MIN
  await worker.hears()
  await m.clock.advance(13 * 60 * MIN)
  expect([one.runs.length, said(one)]).toEqual([0, [TURN]])
  const { since } = one.place()!
  await one.prompt('peer')
  await m.clock.settle()
  expect(one.place()).toBe(undefined) // it cannot start in the middle of that turn, and holds nobody back
  await one.fire('turn.complete', { reason: 'answer' })
  await one.state('idle')
  expect([said(one), one.place()?.since]).toEqual([[TURN, TURN], since])
  await worker.closes({ mode: 'no (Q1)' })
  await m.clock.advance(30_000)
  expect(one.runs.length).toBe(1)
})

test('turns: one whose room is taken between two looks waits on, and says nothing again', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...SCARCE }
  const worker = m.open(10)
  await worker.prompt('composer')
  let lists = -Infinity
  const one = m.open(11, { slow: async what => { if (what === 'list' && ++lists === 2) await worker.state('busy') } })
  await one.works()
  const since = one.place()!.since
  await worker.state('idle')
  lists = 0
  await m.clock.advance(MIN)
  expect([lists > 2, one.runs.length, said(one), one.place()]).toEqual([true, 0, [TURN], expect.objectContaining({ state: 'waiting', since })])
})

test('turns: text in the box at its turn stops it, and its place goes', async (_, on) => {
  const m = machine(on)
  const [worker, one, next] = await lineOf(m, [11, 12]) as [Session, Session, Session]
  one.draft = 'wait, I'
  await m.clock.advance(MIN)
  expect(said(one)).toEqual([TURN])
  await worker.closes({ mode: 'no (Q1)' })
  await m.clock.advance(20_000)
  expect(said(one)).toEqual([TURN, expect.stringContaining('waiting for you: there is text in the prompt box')])
  await m.clock.advance(30_000)
  expect([started([one, next]), m.places()]).toEqual([[12], []])
})

test('turns: usage that Claude Code says is back before the reset counts for that session at once, in its turn', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { five: 97, resetsAt: NOW + 125 * MIN }
  const [one, other] = [m.open(11), m.open(12)]
  for (const s of [one, other]) await s.works()
  await m.clock.advance(5 * MIN)
  const { drop } = await one.fire('prompt.submit', { text: 'Your claude.ai usage is available again before the usage-limit reset. Continue.', origin: { kind: 'auto-continuation' }, isMeta: true })
  expect(drop).toContain('the next session')
  await m.clock.advance(20_000)
  expect(started([one, other])).toEqual([11])
})

test('usage: the other account that another program wrote lets one more in while it holds, and is the one of the login after a change', async (_, on) => {
  const m = machine(on)
  const [worker, one] = await lineOf(m, [11]) as [Session, Session]
  const says = (at: number, over = {}) => m.write(OTHER, JSON.stringify({
    version: 1, at, account: 'b-2', windows: [{ kind: 'five_hour', percent: 0, resetsAt: NOW + 200 * MIN }, { kind: 'seven_day', percent: 5, resetsAt: NOW + 9000 * MIN }], ...over
  }))
  says(m.now() - 61 * MIN)
  await m.clock.advance(MIN)
  m.write(OTHER, '{"version":1,"at":')
  await m.clock.advance(MIN)
  expect(one.runs.length).toBe(0)
  says(m.now())
  await m.clock.advance(30_000)
  expect(one.runs.length).toBe(1)
  // Of the login, it tells what nobody heard yet.
  await one.closes({ mode: 'no (Q1)' })
  const next = m.open(12)
  await next.works()
  expect(next.place()?.state).toBe('entering')
  await next.prompt('composer', 'x', false)
  says(m.now(), { account: 'c-3' })
  await m.clock.advance(1000)
  m.signIn('c-3')
  const last = m.open(13)
  await last.prompt('composer')
  await last.closes()
  await m.clock.advance(10_000)
  expect([worker.status, last.runs.length]).toEqual(['busy', 1])
})

test('files: each session writes its usage at most once in 10 seconds, with a sample a minute of the sessions at work', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { five: 10, resetsAt: NOW + 125 * MIN }
  const [one, other] = [m.open(11), m.open(12)]
  await one.prompt('composer')
  await other.prompt('composer')
  const path = `${TURNS}/usage-11.json`
  let writes = 0
  for (let second = 0; second < 300; second++) {
    const before = m.times[path]
    m.world.usage['a-1']!.five! += 0.02
    await one.hears()
    await m.clock.advance(1000)
    if (m.times[path] !== before) writes++
  }
  await m.clock.advance(10_000)
  const { accounts, samples } = JSON.parse(m.disk[path]!)
  expect(writes).toBeGreaterThan(20)
  expect(writes).toBeLessThan(32)
  expect(accounts['a-1'].windows[0].percent).toBe(15) // the last one is not lost
  expect(samples.length).toBe(5)
  expect(samples[4]).toEqual({ at: NOW + 4 * MIN, percent: 14, resetsAt: NOW + 125 * MIN, account: 'a-1', working: 2 })
  await m.clock.advance(20 * MIN)
  await one.hears()
  await m.clock.advance(10_000)
  expect(JSON.parse(m.disk[path]!).samples.length).toBe(1)
  // Always to another name, and then moved: nobody reads half a file.
  expect([...new Set(m.world.written.filter(name => name.startsWith(TURNS)))]).toEqual([`${path}.tmp`])
  expect(Object.keys(m.disk).filter(name => name.endsWith('.tmp'))).toEqual([])
})

test('files: no answer waits for the disk, nor fails with it', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...SCARCE }
  const one = m.open(11, { slow: () => new Promise(() => {}) })
  await one.prompt('composer')
  await one.hears()
  m.world.error = 'ENOSPC'
  const other = m.open(12)
  await other.prompt('composer')
  await other.hears()
  await m.clock.advance(MIN)
  expect([one.debug.length, other.debug.length, one.logs, other.logs]).toEqual([0, 1, [], []])
})

test('files: a look takes away those of the sessions that are gone and the usage of a day ago, and nothing else', async (_, on) => {
  const m = machine(on)
  const keep = ['notes.json', 'usage-x.json', '77.json.tmp', '78.txt', 'other-account.json', 'usage-31.json', '52.json', '53.json']
  const old = (name: string, text: string, ms: number) => {
    m.disk[`${TURNS}/${name}`] = text
    m.times[`${TURNS}/${name}`] = NOW - ms
  }
  const place = { version: 1, session: 'x', procStart: '77', state: 'waiting', for: 'turn', since: 1, at: 1, path: '/h' }
  const day = 24 * 60 * MIN
  for (const name of keep) old(name, '{}', day + MIN)
  old('usage-31.json', '{}', day - 10 * MIN)
  old('52.json', JSON.stringify({ ...place, pid: 52, pidDomain: 'box' }), day - 10 * MIN) // nobody here knows of its process
  old('56.json', JSON.stringify({ ...place, pid: 56, pidDomain: 'box' }), day + MIN)
  old('57.json', JSON.stringify({ ...place, pid: 10 }), day + MIN) // its process lives, and it hangs
  old('53.json', '{"version":2}', day - 10 * MIN)
  old('50.json', JSON.stringify({ ...place, pid: 50 }), 0)
  old('51.json', '{"version":2}', day + MIN)
  old('usage-30.json', '{}', day + MIN)
  // What a link leads to is of nobody here: it is not read either, or this one would hold the others.
  old('54.json', JSON.stringify({ ...place, pid: 10, since: 0, at: NOW }), 0)
  old('usage-55.json', '{}', 9 * day)
  m.world.links.push(`${TURNS}/54.json`, `${TURNS}/usage-55.json`)
  m.world.usage['a-1'] = { ...SCARCE }
  await m.open(10, { domain: 'host' }).prompt('composer')
  const one = m.open(11, { domain: 'host' })
  await one.works()
  await m.clock.advance(4 * MIN)
  expect(Object.keys(m.disk).filter(path => path.startsWith(TURNS)).map(path => path.slice(TURNS.length + 1)).sort())
    .toEqual([...keep, '54.json', 'usage-55.json', '11.json', 'usage-11.json'].sort())
  expect(m.world.touched.filter(path => path.includes('54.json') || path.includes('usage-55'))).toEqual([])
})

// ---------------------------------------------------------------- closing with something in the background

const noticeOf = (id: string, result = 'done') => `<task-notification>\n<task-id>${id}</task-id>\n<output-file>/tmp/tasks/${id}.output</output-file>\n` +
  `<status>completed</status>\n<summary>Background command "${id}" completed</summary>\n<result>${result}</result>\n</task-notification>`
const ENDED = (id: string) => `A background task ended while the handoff waits, and the next session will be told: Background command "${id}" completed`

test('background: a session that closes for the usage does not wait for it, and what ends meanwhile is told to the next session, all of it', async (_, on) => {
  const m = machine(on)
  const [worker, one] = await lineOf(m, [11]) as [Session, Session]
  await one.prompt('composer')
  await one.hears()
  await one.closes({ step: 'Task 5.', background: 3 })
  expect(said(one)).toEqual([TURN, TURN])
  await one.prompt('task-notification', noticeOf('b1'))
  await one.prompt('task-notification', noticeOf('b2', 'y'.repeat(9000)))
  expect([one.dropped.length, one.entered.length, one.place()?.state]).toEqual([2, 2, 'waiting'])
  expect(one.logs.filter(line => line.includes('background'))).toEqual([ENDED('b1'), ENDED('b2')])
  // One more, while the next session is being loaded.
  one.loading = () => one.prompt('task-notification', noticeOf('b3'))
  one.running = () => one.prompt('task-notification', noticeOf('b5')) // and another, before its first prompt
  await worker.closes({ mode: 'no (Q1)' })
  await m.clock.advance(30_000)
  expect([one.runs.length, one.dropped.length, one.entered.length]).toEqual([1, 4, 3])
  const { kind, context } = one.entered.at(-1)!
  expect([kind, context.length]).toEqual(['plugin', 1])
  expect(context[0]).toContain('ended while the handoff waited')
  for (const text of [noticeOf('b1'), noticeOf('b3'), noticeOf('b5'), 'the whole output is in /tmp/tasks/b2.output']) expect(context[0]).toContain(text)
  expect(context[0]!.length).toBeLessThan(6000)
  // Told once; and what ends from then on enters.
  await one.closes({ mode: 'no (Q1)' })
  await one.prompt('task-notification', noticeOf('b4'))
  await one.prompt('composer')
  expect(one.entered.slice(-2)).toEqual([{ kind: 'task-notification', context: [] }, { kind: 'composer', context: [] }])
})

test('background: this session is told when the person writes here, and a wait that ends in a stop loses nothing', async (_, on) => {
  for (const how of ['while it waits', 'after a stop', 'after a stop and a /clear']) {
    const m = machine(on)
    m.world.usage['a-1'] = { five: 97, resetsAt: NOW + 20 * 60 * MIN }
    const one = m.open(11)
    await one.works({ background: 1 })
    expect([how, one.place()?.for]).toEqual([how, 'usage'])
    await one.prompt('task-notification', noticeOf('b1'))
    if (how !== 'while it waits') {
      await m.clock.advance(12 * 60 * MIN + MIN)
      expect([how, said(one).at(-1)]).toEqual([how, expect.stringContaining('it waited 12 h for the usage limit')])
    }
    if (how.endsWith('/clear')) await one.fire('classic.SessionStart', { source: 'clear', session_id: one.id = 'cccccccc-0000' })
    // A prompt that does not enter takes nothing of it away.
    const { drop } = await one.fire('prompt.submit', { text: 'x', origin: { kind: 'composer' } }, async () => ({ drop: 'no' }))
    await one.prompt('peer')
    await one.prompt('composer')
    expect([how, drop, ...one.entered.slice(-2).map(({ kind, context }) => [kind, context.length])]).toEqual([how, 'no', ['peer', 0], ['composer', 1]])
    expect(one.entered.at(-1)!.context[0]).toContain(noticeOf('b1'))
  }
})

test('background: one whose notice was there when its turn ended closes all the same, and goes on', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...SCARCE }
  const one = m.open(11)
  m.open(12)
  await one.prompt('composer')
  await one.hears()
  await one.closes({ background: 1, isIdle: false }) // an agent was alive, so nothing was decided
  await one.prompt('task-notification', noticeOf('a1'))
  expect(one.dropped.length).toBe(1)
  await one.state('idle')
  await m.clock.advance(10_000)
  expect([one.runs.length, one.entered.at(-1)!.context.length]).toEqual([1, 1])
})

test('background: nor does one that spent the window with its last answer, which no note told it, when its wait ends', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { five: 97, resetsAt: NOW + 30 * MIN }
  const one = m.open(11)
  await one.prompt('composer')
  await one.hears(false)
  await one.closes({ background: 1 })
  expect(said(one)).toEqual([RESET])
  await m.clock.advance(32 * MIN)
  expect([one.runs.length, said(one).length]).toEqual([1, 1])
})

test('background: one that only finished its task stops as ever, and its notices enter; those of another kind do always', async (_, on) => {
  const m = machine(on)
  const one = m.open(11)
  await one.works({ background: 1 })
  expect(said(one)).toEqual([expect.stringContaining('waiting for you: 1 background task(s) still running')])
  await one.prompt('task-notification', noticeOf('b1'))
  expect([one.dropped, one.entered.at(-1)!.kind]).toEqual([[], 'task-notification'])
  // While it waits for its turn it is as any other.
  const third = machine(on)
  await lineOf(third, [11])
  const last = third.open(12)
  await last.prompt('composer')
  await last.closes()
  expect(said(last)).toEqual([TURN])
  await last.prompt('task-notification', noticeOf('m1'))
  expect([last.dropped.length, last.entered.length]).toEqual([1, 1])
  // In a wait, a message of another session has its turn, and what is alive in the background is not work of that turn.
  const other = machine(on)
  const [worker, waits] = await lineOf(other, [11]) as [Session, Session]
  await waits.prompt('composer')
  await waits.hears()
  await waits.closes({ step: 'Task 5.', background: 1 })
  await other.clock.advance(1000)
  await waits.prompt('peer')
  await waits.fire('classic.Stop', { session_id: waits.id, background_tasks: [{}] })
  await waits.fire('turn.complete', { reason: 'answer' })
  await waits.state('idle')
  await worker.closes({ mode: 'no (Q1)' })
  await other.clock.advance(30_000)
  expect([waits.dropped, waits.runs.length]).toEqual([[], 1])
})

test('background: a prompt that does not enter, as another session begins meanwhile, loses no notice', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { five: 97, resetsAt: NOW + 125 * MIN }
  const one = m.open(11)
  await one.works({ background: 1 })
  await one.prompt('task-notification', noticeOf('b1'))
  const { drop } = await one.fire('prompt.submit', { text: 'x', origin: { kind: 'composer' } }, async () => {
    await one.clears()
    return { drop: 'no' }
  })
  expect(drop).toBe('no')
  await one.prompt('composer')
  expect(one.entered.at(-1)!.context).toEqual([expect.stringContaining(noticeOf('b1'))])
})

// ---------------------------------------------------------------- without turns, closing with a box at work

/** What the engine tells of a run of `agent-box`, and of another command. */
const box = (id = 'b1', command = 'agent-box run srt /tmp/task.md') => ({ id, type: 'shell', status: 'running', description: 'Give the task to the box', command })
const build = { id: 'm1', type: 'shell', status: 'running', description: 'The build', command: 'make' }
/** A session without turns, as it begins in a terminal. */
const begins = async (m: Machine, options = {}) => {
  const one = m.open(11, { options: { takeTurns: false, ...options } })
  await one.fire('classic.SessionStart', { source: 'startup', session_id: one.id })
  return one
}
/** A session alone hears that it is close to the limit, or that there is nothing left. */
const NEAR = { five: 92, resetsAt: NOW + 125 * MIN }
const LIMITED = { five: 97, resetsAt: NOW + 125 * MIN }
const STILL = (count: number) => expect.stringContaining(`waiting for you: ${count} background task(s) still running`)
/** What entered last: its kind, and the notices that it brought. */
const last = (s: Session) => {
  const { kind, context } = s.entered.at(-1)!
  return [kind, ...context]
}

test('box: a session that closes for the usage goes on with its box at work, and with anything else in the background it stops', async (_, on) => {
  for (const [usage, tasks, line] of [
    [NEAR, [box()], undefined], [NEAR, [box(), box('b2', 'agent-box wait 20270101-120000-abcdef')], undefined], [LIMITED, [box()], RESET],
    [NEAR, [build], STILL(1)], [NEAR, [box(), build], STILL(2)], [LIMITED, [box(), build], STILL(2)], [{ ...NEAR, five: 10 }, [box()], STILL(1)]
  ] as const) {
    const m = machine(on)
    m.world.usage['a-1'] = { ...usage }
    const one = await begins(m)
    await one.works({ tasks: [...tasks] })
    expect(said(one)).toEqual(line ? [line] : [])
    await m.clock.advance(line === RESET ? 127 * MIN : 10_000)
    expect([tasks, one.runs.length]).toEqual([tasks, line && line !== RESET ? 0 : 1])
    expect(m.world.touched.filter(path => path.startsWith(TURNS))).toEqual([])
  }
})

test('box: one that ends while the next session waits does not wake the one that closed, and the next one is told', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...LIMITED }
  const one = await begins(m)
  await one.works({ tasks: [box(), box('b2'), box('b3'), box('b4'), box('b6')] })
  await m.clock.advance(MIN)
  await one.prompt('task-notification', noticeOf('b1'))
  expect([one.dropped.length, one.entered.length, one.logs.at(-1)]).toEqual([1, 1, ENDED('b1')])
  // In the seconds before the next one starts, as it is loaded, and before its first prompt.
  await m.clock.advance(125 * MIN - 5000 + 1)
  expect(one.loads).toEqual([])
  await one.prompt('task-notification', noticeOf('b2'))
  one.loading = () => one.prompt('task-notification', noticeOf('b3'))
  one.loaded = () => one.prompt('task-notification', noticeOf('b6'))
  one.running = () => one.prompt('task-notification', noticeOf('b4'))
  await m.clock.advance(20_000)
  expect([one.runs.length, one.dropped.length, one.entered.length]).toEqual([1, 5, 2])
  for (const id of ['b1', 'b2', 'b3', 'b4', 'b6']) expect(last(one)).toEqual(['plugin', expect.stringContaining(noticeOf(id))])
  // Told once; and from then on all of them enter, as ever.
  await one.closes({ mode: 'no (Q1)', tasks: [box('b5')] })
  await one.prompt('task-notification', noticeOf('b5'))
  expect(last(one)).toEqual(['task-notification'])
  await one.prompt('composer')
  expect(last(one)).toEqual(['composer'])
})

test('box: one that ends before the session is idle is for the next one too', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...NEAR }
  const one = await begins(m)
  await one.works({ tasks: [box()], isIdle: false })
  await one.prompt('task-notification', noticeOf('b1'))
  await one.state('idle')
  await m.clock.advance(10_000)
  expect([one.dropped.length, one.runs.length, last(one)]).toEqual([1, 1, ['plugin', expect.stringContaining(noticeOf('b1'))]])
})

/** A shell command of the session went to the background: what the engine tells right after its call, with the whole command. */
const launches = (s: Session, id: string, command: string, more = {}) =>
  s.fire('classic.PostToolUse', { tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: '', backgroundTaskId: id }, session_id: s.id, ...more })
/** One that writes the task before, so the engine gives it cut when the turn ends. */
const LONG = `cat > /tmp/task.md <<'EOF'\n${'Do it. '.repeat(200)}\nEOF\nagent-box run srt /tmp/task.md > /tmp/out 2>&1; echo "$?"`
const cut = (command: string) => `${command.slice(0, 1000)}... [+${command.length - 1000} chars]`

test('box: one whose command the engine gives cut is known by the one of its call, whoever made it', async (_, on) => {
  for (const [command, more, runs] of [[LONG, {}, 1], [LONG, { agent_id: 'x' }, 1], [`${LONG}; make`, {}, 0], [undefined, {}, 0]] as const) {
    const m = machine(on)
    m.world.usage['a-1'] = { ...NEAR }
    const one = await begins(m)
    await one.prompt('composer')
    await one.hears()
    if (command) await launches(one, 'b1', command, more)
    await one.closes({ tasks: [box('b1', cut(LONG))] })
    await m.clock.advance(5000)
    await one.prompt('task-notification', noticeOf('b1'))
    await m.clock.advance(5000)
    expect([command?.slice(-6), more, one.runs.length, one.dropped.length]).toEqual([command?.slice(-6), more, runs, runs])
  }
})

test('box: one that ends in the very turn in which its session closes does not wake it either', async (_, on) => {
  for (const [usage, entered] of [[NEAR, 0], [LIMITED, 0], [{ ...NEAR, five: 10 }, 1]] as const) {
    const m = machine(on)
    m.world.usage['a-1'] = { ...usage }
    const one = await begins(m)
    await one.prompt('composer')
    await one.hears()
    await launches(one, 'b1', 'agent-box run srt /tmp/task.md')
    await one.closes()
    await one.prompt('task-notification', noticeOf('b1'))
    expect([usage, one.entered.length - 1, one.dropped.length]).toEqual([usage, entered, 1 - entered])
    if (entered) continue
    await m.clock.advance(127 * MIN)
    expect([usage, one.runs.length, ...last(one)]).toEqual([usage, 1, 'plugin', expect.stringContaining(noticeOf('b1'))])
  }
})

test('box: nor does one of a turn that a usage limit cut, of which nobody tells what it left, at any moment of the wait', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...LIMITED }
  const one = await begins(m)
  await one.prompt('composer')
  await one.hears()
  for (const id of ['b1', 'b2', 'b3']) await launches(one, id, 'agent-box run srt /tmp/task.md')
  one.write()
  await one.fire('classic.StopFailure', { error: 'rate_limit' })
  await one.fire('turn.complete', { reason: 'error' })
  await one.state('idle')
  expect(said(one)).toEqual([RESET])
  await one.prompt('task-notification', noticeOf('b1'))
  await m.clock.advance(1000)
  await one.prompt('peer')
  await one.prompt('task-notification', noticeOf('b2')) // in the turn of a message
  await one.fire('turn.complete', { reason: 'answer' })
  await one.state('idle')
  one.loaded = () => one.prompt('task-notification', noticeOf('b3'))
  await m.clock.advance(127 * MIN)
  expect([one.runs.length, one.dropped.length]).toEqual([1, 3])
  for (const id of ['b1', 'b2', 'b3']) expect(last(one)).toEqual(['plugin', expect.stringContaining(noticeOf(id))])
})

test('box: a session that spent the window with its last answer, which no note told it, goes on once it is reset', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { five: 97, resetsAt: NOW + 30 * MIN }
  const one = await begins(m)
  await one.prompt('composer')
  await one.hears(false)
  await one.closes({ tasks: [box()] })
  expect(said(one)).toEqual([RESET])
  await m.clock.advance(32 * MIN)
  expect([one.runs.length, said(one).length]).toEqual([1, 1])
})

test('box: a message of another session, while the next one waits, is no work of its turn, nor is the end of a box in it', async (_, on) => {
  for (const reason of ['answer', 'error']) {
    const m = machine(on)
    m.world.usage['a-1'] = { ...LIMITED }
    const one = await begins(m)
    await one.works({ tasks: [box(), box('b2')] })
    for (const id of ['b1', 'b2']) {
      await m.clock.advance(1000)
      await one.prompt('peer')
      await one.prompt('task-notification', noticeOf(id))
      if (reason === 'answer') await one.fire('classic.Stop', { session_id: one.id, background_tasks: id === 'b1' ? [box('b2')] : [] })
      await one.fire('turn.complete', { reason })
      await one.state('idle')
      expect([reason, id, one.dropped.length]).toEqual([reason, id, id === 'b1' ? 1 : 2])
    }
    await m.clock.advance(127 * MIN)
    expect([reason, one.runs.length, ...last(one)]).toEqual([reason, 1, 'plugin', expect.stringContaining(noticeOf('b2'))])
  }
})

test('box: a prompt of the person brings what was kept, also after a reload, and ends the wait; so does a /clear', async (_, on) => {
  for (const how of ['a prompt', 'a reload', 'a /clear', 'a reload and a /clear']) {
    const m = machine(on)
    m.world.usage['a-1'] = { ...LIMITED }
    const one = await begins(m)
    await one.works({ tasks: [box(), box('b2')] })
    await one.prompt('task-notification', noticeOf('b1'))
    if (how.includes('reload')) await one.reload()
    if (how.includes('/clear')) {
      await one.clears()
      await one.prompt('task-notification', noticeOf('b2')) // another conversation, which is not waiting
      expect([how, ...last(one)]).toEqual([how, 'task-notification'])
    }
    await one.prompt('composer')
    expect([how, ...last(one)]).toEqual([how, 'composer', expect.stringContaining(noticeOf('b1'))])
    await one.prompt('task-notification', noticeOf('b2'))
    expect([how, ...last(one), one.dropped.length]).toEqual([how, 'task-notification', 1])
  }
})

test('box: after a wait that ends in a stop its notice enters', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { five: 97, resetsAt: NOW + 20 * 60 * MIN }
  const one = await begins(m)
  await one.works({ tasks: [box()] })
  await m.clock.advance(12 * 60 * MIN + MIN)
  expect(said(one).at(-1)).toContain('it waited 12 h for the usage limit')
  await one.prompt('task-notification', noticeOf('b1'))
  expect([one.dropped.length, ...last(one)]).toEqual([0, 'task-notification'])
})

test('box: without one, and without turns, nothing changes: every notice enters, nothing is kept, and the wait goes on', async (_, on) => {
  for (const [usage, options] of [[LIMITED, {}], [NEAR, {}], [{ ...NEAR, five: 10 }, {}], [LIMITED, { sessionPoints: 0 }], [LIMITED, { autoContinue: false }]] as const) {
    const m = machine(on)
    m.world.usage['a-1'] = { ...usage }
    const one = await begins(m, options)
    await one.works()
    for (const id of ['x1', 'b1']) {
      await one.prompt('task-notification', noticeOf(id))
      expect(last(one)).toEqual(['task-notification'])
      await one.fire('classic.Stop', { session_id: one.id, background_tasks: [] })
      await one.fire('turn.complete', { reason: 'answer' })
      await one.state('idle')
    }
    await m.clock.advance(127 * MIN)
    const goesOn = !('autoContinue' in options)
    expect([usage, options, one.runs.length, one.dropped, one.stored.filter(key => key !== 'wait' && key !== 'copy')]).toEqual([usage, options, goesOn ? 1 : 0, [], []])
    expect(one.entered.flatMap(({ context }) => context)).toEqual([])
    expect(one.logs.filter(line => line.includes('background'))).toEqual([])
    expect(m.world.touched.filter(path => path.startsWith(TURNS))).toEqual([])
  }
  // What a session left in the background stops it, and its notice enters, also when it closed for the usage.
  const m = machine(on)
  m.world.usage['a-1'] = { ...LIMITED }
  const one = await begins(m)
  await one.works({ tasks: [build] })
  await one.prompt('task-notification', noticeOf('m1'))
  expect([said(one), last(one), one.stored.filter(key => key !== 'wait' && key !== 'copy')]).toEqual([[STILL(1)], ['task-notification'], []])
})

// ---------------------------------------------------------------- one that finishes as another enters, and the rest of a review

test('turns: one that finishes its task while one that waited takes the last room asks for its turn', async (_, on) => {
  for (const five of [88, 20]) {
    const m = machine(on)
    m.world.usage['a-1'] = { ...SCARCE }
    // Its first write in the line takes long: until then its work is over, and nobody knows that it goes on.
    let isSlow = false
    const ends = m.open(11, { slow: async what => { if (isSlow && what === 'write') await m.clock.sleep(12_000) } })
    await ends.prompt('composer')
    const waits = m.open(12)
    await waits.works()
    expect([five, said(waits)]).toEqual([five, [TURN]])
    m.world.usage['a-1']!.five = five
    if (five === 20) m.world.usage['a-1']!.resetsAt = NOW + 400 * MIN // another window, with room for both
    await ends.hears(false)
    await m.clock.advance(11_000)
    isSlow = true
    void ends.closes()
    await m.clock.advance(11_000)
    expect([five, ends.place()?.state, waits.place()?.state, waits.place()?.hasWaited]).toEqual([five, undefined, 'entering', true])
    isSlow = false
    await m.clock.advance(MIN)
    expect([five, waits.runs.length, ends.runs.length, said(ends)]).toEqual([five, 1, five === 20 ? 1 : 0, five === 20 ? [] : [TURN]])
  }
})

test('place: when the session is busy without a turn, its place goes wherever it was, and it goes on later in the same one', async (_, on) => {
  for (let at = 0; at <= 6000; at += 300) {
    const m = machine(on)
    m.world.usage['a-1'] = { ...SCARCE }
    const [one, other] = [m.open(11, { slow: () => m.clock.sleep(300) }), m.open(12)]
    await one.prompt('composer')
    await one.hears()
    await m.clock.advance(5000)
    const began = m.now()
    void one.closes()
    await m.clock.advance(at)
    void one.fire('session.state', { status: 'busy' }) // such as a compaction
    await m.clock.advance(1000)
    expect([at, m.places()]).toEqual([at, []])
    await other.works()
    await m.clock.advance(MIN)
    expect([at, one.runs.length, other.runs.length]).toEqual([at, 0, 1]) // it holds nobody
    void one.state('idle')
    await m.clock.advance(6000)
    expect([at, one.place()?.state]).toEqual([at, 'waiting'])
    if (at > 2000) expect(one.place()!.since - began).toBeLessThan(2000)
  }
})

test('place: when the next session cannot be loaded, as something began meanwhile, its place goes', async (_, on) => {
  const m = machine(on)
  const one = m.open(11)
  await one.works()
  one.loading = async () => {
    await one.state('busy')
    throw new Error('a turn began')
  }
  await m.clock.advance(12_000)
  expect([one.loads.length, said(one), m.places()]).toEqual([0, [], []])
})

test('place: while the next session is loaded its place stays, whatever state the terminal is told to be in', async (_, on) => {
  const m = machine(on)
  const one = m.open(11)
  await one.works()
  let states: unknown[] = []
  one.loading = async () => {
    await one.fire('session.state', { status: 'busy' })
    await m.clock.sleep(1000)
    states.push(one.place()?.state)
  }
  await m.clock.advance(12_000)
  expect([states, one.runs.length]).toEqual([['entering'], 1])
})

test('place: when that of a session just loaded cannot be kept, it goes, and the next ones are as any other', async (_, on) => {
  const m = machine(on)
  let isBroken = false
  const one = m.open(11, {
    slow: async what => {
      if (!isBroken || what !== 'write') return
      isBroken = false
      throw new Error('EIO')
    }
  })
  await one.works()
  one.loading = async () => { isBroken = true }
  await m.clock.advance(12_000)
  expect([one.runs.length, isBroken, m.places(), one.debug.length]).toEqual([1, false, [], 1])
})

test('turns: only the one whose turn it would be looks again at once when another tries; the others go on to wait', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...SCARCE }
  m.disk['/proc/50/stat'] = `50 (claude) S ${'0 '.repeat(18)}77 0`
  const rival = (since: number) => m.write(fileOf(50), JSON.stringify({
    version: 1, session: 'x', pid: 50, procStart: '77', state: 'waiting', for: 'turn', isTrying: true, since, at: m.now(), path: '/h'
  }))
  m.open(13)
  const one = m.open(11)
  rival(NOW - MIN)
  await one.works()
  expect(said(one)).toEqual([TURN]) // before any pause
  const first = m.open(12)
  rival(NOW + MIN)
  await one.prompt('composer', 'x', false)
  void first.works()
  await m.clock.settle()
  expect(said(first)).toEqual([])
  delete m.disk[fileOf(50)]
  await m.clock.advance(2000)
  expect(first.place()?.state).toBe('entering')
})

test('turns: one that waits behind another reads the places alone, and the first one everything', async (_, on) => {
  const m = machine(on)
  const [worker, ...all] = await lineOf(m, [11, 12, 13, 14, 15]) as [Session, ...Session[]]
  for (const s of [worker, ...all]) await s.hears(false)
  await m.clock.advance(11_000)
  for (const s of all) s.touched.length = 0
  await m.clock.advance(20_000)
  const reads = (s: Session, what: string) => s.touched.filter(path => path.includes(what)).length
  expect(all.map(s => reads(s, '/sessions') > 0)).toEqual([true, false, false, false, false])
  expect(all.map(s => reads(s, `${TURNS}/usage-1`) > 2)).toEqual([true, false, false, false, false])
  for (const s of all.slice(1)) expect(s.touched.length).toBeLessThan(15)
  // And nobody is left: each one enters once those before it are done.
  let before = worker
  for (const s of all) {
    await before.closes({ mode: 'no (Q1)' })
    await m.clock.advance(50_000)
    expect([s.pid, s.runs.length]).toEqual([s.pid, 1])
    before = s
  }
})

test('turns: one that waits for usage that is not back holds nobody behind it, also in the short look', async (_, on) => {
  const m = machine(on)
  const [worker, one] = await lineOf(m, [11]) as [Session, Session]
  m.disk['/proc/50/stat'] = `50 (claude) S ${'0 '.repeat(18)}77 0`
  m.write(fileOf(50), JSON.stringify({
    version: 1, session: 'x', pid: 50, procStart: '77', state: 'waiting', for: 'usage', account: 'a-1', kind: 'five_hour', resetsAt: SCARCE.resetsAt,
    since: 0, at: m.now(), path: '/h'
  }))
  await worker.closes({ mode: 'no (Q1)' })
  await m.clock.advance(30_000)
  expect(one.runs.length).toBe(1)
})

test('turns: one behind another that is ready only by what somebody heard looks at everything, and nobody is left waiting', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { five: 97, resetsAt: NOW + 600 * MIN }
  const [held, later, other] = [m.open(11), m.open(12), m.open(10)]
  await held.works()
  await m.clock.advance(1000)
  await other.prompt('composer')
  m.world.usage['a-1'] = { five: 70, resetsAt: NOW + 900 * MIN }
  await other.hears()
  await later.prompt('composer')
  await later.closes()
  await m.clock.advance(3 * MIN)
  await other.closes({ mode: 'no (Q1)' })
  await m.clock.advance(3 * MIN)
  expect(held.runs.length).toBe(1)
  await held.closes({ mode: 'no (Q1)' })
  await m.clock.advance(MIN)
  expect(started([held, later])).toEqual([11, 12])
})

test('usage: a reading without the time of its reset holds the sessions for five hours, and not for ever', async (_, on) => {
  const m = machine(on)
  const [worker, one] = await lineOf(m, [11]) as [Session, Session]
  delete m.disk[`${TURNS}/usage-11.json`]
  m.write(`${TURNS}/usage-30.json`, JSON.stringify({
    version: 1, pid: 30, at: SCARCE.resetsAt, accounts: { 'a-1': { at: SCARCE.resetsAt, windows: [{ kind: 'five_hour', percent: 93 }] } }, samples: [], over: []
  }))
  await m.clock.set(SCARCE.resetsAt + MIN)
  await worker.closes({ mode: 'no (Q1)' })
  await m.clock.advance(299 * MIN - 30_000)
  expect(one.runs.length).toBe(0)
  await m.clock.advance(MIN + 30_000)
  expect(one.runs.length).toBe(1)
})

test('files: a folder that is not there yet is an empty one, and nothing is said of it', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...SCARCE }
  m.open(12)
  const one = m.open(11)
  await one.prompt('composer')
  await one.hears()
  await m.clock.settle()
  for (const path of Object.keys(m.disk).filter(name => name.startsWith(TURNS))) delete m.disk[path]
  await one.closes()
  expect([one.place()?.state, one.debug]).toEqual(['entering', []])
  // Any other error is said.
  const other = m.open(13, { slow: async what => { if (what === 'list') throw new Error('EACCES') } })
  await other.works()
  expect(other.debug).toEqual([expect.stringContaining('EACCES')])
})

test('case 9: a sleep of more than a day takes no place away from the ones that only slept', async (_, on) => {
  const m = machine(on)
  const [worker, first, second] = await lineOf(m, [11, 12]) as [Session, Session, Session]
  m.world.usage['a-1']!.resetsAt = NOW + 9000 * MIN
  for (const s of [worker, first, second]) await s.hears(false)
  const { since } = first.place()!
  await m.clock.advance(14_500) // the first one has just looked, and the second one is next
  await worker.closes({ mode: 'no (Q1)' })
  m.world.slept += 30 * 60 * MIN
  await m.clock.advance(3000)
  expect([first.place()?.since, second.place()?.state]).toEqual([since, 'waiting'])
  await m.clock.advance(30_000)
  expect(started([first, second])).toEqual([11])
  // Nor from one that was about to start.
  const third = machine(on)
  const [ends, enters, waits] = await lineOf(third, [11, 12]) as [Session, Session, Session]
  third.world.usage['a-1']!.resetsAt = NOW + 9000 * MIN
  for (const s of [ends, enters, waits]) await s.hears(false)
  await ends.closes({ mode: 'no (Q1)' })
  await third.clock.advance(15_000)
  expect(enters.place()?.state).toBe('entering')
  third.world.slept += 30 * 60 * MIN
  await third.clock.advance(4000)
  expect([enters.place()?.state, waits.place()?.state]).toEqual(['entering', 'waiting'])
  await third.clock.advance(MIN)
  expect(started([enters, waits])).toEqual([11])
  // One whose file is gone comes back with its time at its next look.
  const again = machine(on)
  const [, one] = await lineOf(again, [11]) as [Session, Session]
  const before = one.place()!.since
  delete again.disk[fileOf(11)]
  await again.clock.advance(20_000)
  expect(one.place()?.since).toBe(before)
})

test('background: a reload of the plugin loses no notice, whatever comes next', async (_, on) => {
  for (const next of ['a prompt', 'a /clear and a prompt', 'another notice and a prompt']) {
    const m = machine(on)
    m.world.usage['a-1'] = { five: 97, resetsAt: NOW + 125 * MIN }
    const one = m.open(11)
    await one.works({ background: 2 })
    await one.prompt('task-notification', noticeOf('b1'))
    await one.reload()
    if (next.startsWith('a /clear')) await one.clears()
    if (next.startsWith('another')) {
      await one.state('idle') // its wait is lost, as ever, so this one enters, and takes nothing with it
      await one.prompt('task-notification', noticeOf('b2'))
    }
    await one.prompt('composer')
    expect([next, one.entered.at(-1)!.context.length]).toEqual([next, 1])
    expect(one.entered.at(-1)!.context[0]).toContain(noticeOf('b1'))
    await one.reload()
    await one.prompt('composer')
    expect([next, one.entered.at(-1)!.context]).toEqual([next, []]) // once
  }
  // After a stop and a /clear the next conversation has them, also through a reload there.
  const m = machine(on)
  m.world.usage['a-1'] = { five: 97, resetsAt: NOW + 20 * 60 * MIN }
  const one = m.open(11)
  await one.works({ background: 1 })
  await one.prompt('task-notification', noticeOf('b1'))
  await m.clock.advance(12 * 60 * MIN + MIN)
  await one.clears()
  await one.reload()
  await one.prompt('composer')
  expect(one.entered.at(-1)!.context[0]).toContain(noticeOf('b1'))
})

test('background: what ends as the turn of the next session begins enters there, and what ends before is kept', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...SCARCE }
  m.open(12)
  const one = m.open(11)
  await one.works({ background: 2 })
  one.running = async () => {
    await one.prompt('task-notification', noticeOf('b1'))
    one.entering = () => one.prompt('task-notification', noticeOf('b3')) // its prompt is on its way, with what there was
    one.beginning = () => one.prompt('task-notification', noticeOf('b2'), false)
  }
  await m.clock.advance(10_000)
  expect([one.runs.length, one.dropped.length, ...one.entered.slice(-2).map(({ kind, context }) => [kind, context.length])])
    .toEqual([1, 2, ['plugin', 1], ['task-notification', 0]])
  await one.prompt('composer')
  expect(one.entered.at(-1)!.context).toEqual([expect.stringContaining(noticeOf('b3'))])
})

test('background: of hundreds of notices the next session gets the last 20, and how many more there were', async (_, on) => {
  const m = machine(on)
  const [worker, one] = await lineOf(m, [11]) as [Session, Session]
  for (let i = 0; i < 200; i++) await one.prompt('task-notification', noticeOf(`m${i}.`))
  await worker.closes({ mode: 'no (Q1)' })
  await m.clock.advance(30_000)
  const [text] = one.entered.at(-1)!.context
  expect(text).toContain('There were 180 more before these')
  expect([text!.includes(noticeOf('m179.')), text!.includes(noticeOf('m180.')), text!.includes(noticeOf('m199.'))]).toEqual([false, true, true])
})

// ---------------------------------------------------------------- a reload of the plugin while a session waits

const YOURS = (why: string, s: Session) => `Handoff ready, waiting for you: ${why}; to go on, run /clear and type "continue". ${s.path()}`
const OFF = { takeTurns: false }
/** A change of an option that has nothing to do with the wait. */
const OTHER_OPTION = { warnTokens: 90_000 }

test('reload: a session that waits for usage goes on waiting for the same reset, and starts the next one once, whatever its options', async (_, on) => {
  for (const options of [OFF, {}]) {
    for (const times of [1, 4]) {
      const m = machine(on)
      m.world.usage['a-1'] = { ...LIMITED }
      const one = m.open(11, { options })
      await one.works()
      const before = { place: one.place(), kept: one.kept()! }
      for (let i = 0; i < times; i++) {
        await m.clock.advance(MIN)
        await one.reload(OTHER_OPTION)
      }
      expect([options, one.kept()?.until, said(one)]).toEqual([options, before.kept.until, [RESET]])
      expect(one.place()?.since).toBe(before.place?.since)
      await m.clock.set(LIMITED.resetsAt + MIN - 5_000)
      expect([options, one.loads]).toEqual([options, []])
      await m.clock.advance(5 * MIN)
      expect([options, one.loads.length, one.runs.length, said(one), m.places()]).toEqual([options, 1, 1, [RESET], []])
      expect(one.loads[0]! - LIMITED.resetsAt).toBeLessThan(2 * MIN + 20_000)
    }
  }
})

test('reload: with another account the next session starts too, and a login record that cannot be read is no other account', async (_, on) => {
  for (const options of [OFF, {}]) {
    const m = machine(on)
    m.world.usage['a-1'] = { ...LIMITED }
    const one = m.open(11, { options })
    await one.works()
    m.write(LOGIN, '{"oauthAcc')
    await one.reload(OTHER_OPTION)
    await m.clock.advance(3 * MIN)
    expect([options, one.runs.length]).toEqual([options, 0])
    m.signIn('b-2')
    await one.reload(OTHER_OPTION)
    await m.clock.advance(MIN)
    expect([options, one.loads.length, one.runs.length]).toEqual([options, 1, 1])
  }
})

test('reload: the 12 hours of a wait count from before it', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { five: 97, resetsAt: NOW + 20 * 60 * MIN }
  const one = m.open(11, { options: OFF })
  await one.works()
  await m.clock.advance(11 * 60 * MIN)
  await one.reload(OTHER_OPTION)
  await m.clock.advance(59 * MIN)
  expect(said(one).length).toBe(1)
  await m.clock.advance(2 * MIN)
  expect([one.runs.length, said(one).length, said(one).at(-1)]).toEqual([0, 2, expect.stringContaining('it waited 12 h for the usage limit')])
  // And it ends there: another reload brings nothing back.
  await one.reload(OTHER_OPTION)
  await m.clock.advance(30 * 60 * MIN)
  expect([one.runs.length, said(one).length, one.kept()]).toEqual([0, 2, null])
})

test('reload: a session that waits for its turn keeps its place, and nobody behind it goes first', async (_, on) => {
  const m = machine(on)
  const [worker, first, second] = await lineOf(m, [11, 12]) as [Session, Session, Session]
  const { since } = first.place()!
  let least = Infinity
  second.step = () => { least = Math.min(least, first.place()?.since ?? 0) } // at any moment that the other one may look
  for (let i = 0; i < 3; i++) {
    await first.reload(OTHER_OPTION)
    await m.clock.advance(7_000)
  }
  expect([least, first.place()?.since]).toEqual([since, since])
  await worker.closes({ mode: 'no (Q1)' })
  await first.reload(OTHER_OPTION)
  await m.clock.advance(40_000)
  expect([started([first, second]), said(first), said(second)]).toEqual([[11], [TURN], [TURN]])
  await first.closes({ mode: 'no (Q1)' })
  await m.clock.advance(40_000)
  expect(started([first, second])).toEqual([11, 12])
})

test('reload: in the middle of asking for a turn, since when it waits is as it was', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...SCARCE }
  m.disk['/proc/50/stat'] = `50 (claude) S ${'0 '.repeat(18)}77 0`
  m.write(fileOf(50), JSON.stringify({
    version: 1, session: 'x', pid: 50, procStart: '77', state: 'waiting', for: 'turn', isTrying: true, since: NOW + MIN, at: NOW, path: '/h'
  }))
  m.open(13)
  const one = m.open(11)
  void one.works()
  await m.clock.advance(1500) // both tried, so it looks again after 2 seconds
  const since = one.place()!.since
  await one.reload(OTHER_OPTION)
  expect([since, one.place()?.since, one.place()?.for]).toEqual([NOW, NOW, 'turn']) // before the copy from before it writes again
})

test('reload: what only this session heard of the usage is known after it, so its turn does not come by not knowing', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...SCARCE }
  const [worker, one] = await lineOf(m, [11]) as [Session, Session]
  worker.kill() // what it had heard goes with its file
  delete m.disk[`${TURNS}/usage-10.json`]
  m.world.usage['a-1'] = { five: 95, resetsAt: SCARCE.resetsAt }
  await one.fire('session.measure', { changed: [] })
  await one.hears(false)
  one.rateLimits = [] // and the engine no longer says it
  await m.clock.advance(20_000)
  await one.reload(OTHER_OPTION)
  await m.clock.advance(10 * MIN)
  expect([one.loads, one.place()?.state]).toEqual([[], 'waiting'])
})

test('reload: with `takeTurns` turned off in a wait, the one for usage goes on, the one for a turn is over, and no place is left', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...LIMITED }
  const one = m.open(11)
  await one.works()
  expect(m.places()).toEqual([fileOf(11)])
  await one.reload(OFF)
  await m.clock.settle()
  expect([m.places(), said(one)]).toEqual([[], [RESET]])
  await m.clock.set(LIMITED.resetsAt + 3 * MIN)
  expect([one.runs.length, said(one)]).toEqual([1, [RESET]])
  const other = machine(on)
  const [, waits] = await lineOf(other, [11]) as [Session, Session]
  await waits.reload(OFF)
  await other.clock.advance(10_000)
  expect([waits.loads.length, waits.runs.length, said(waits), other.places()]).toEqual([1, 1, [TURN], []])
  // Nor of one that had none when it began to wait.
  const third = machine(on)
  third.world.usage['a-1'] = { ...LIMITED }
  const late = third.open(11, { options: OFF })
  await late.works()
  await late.reload({ takeTurns: true })
  expect(third.places()).toEqual([fileOf(11)])
  await late.reload(OFF)
  expect([third.places(), late.loads]).toEqual([[], []])
})

test('reload: with `takeTurns` turned on in a wait for usage, it takes its place in the line, and its turn', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...LIMITED }
  const [one, other] = [m.open(11, { options: OFF }), m.open(12)]
  await one.works()
  await m.clock.advance(1000)
  await other.works()
  await one.reload({ takeTurns: true })
  expect(one.place()).toMatchObject({ for: 'usage', account: 'a-1', resetsAt: LIMITED.resetsAt })
  await m.clock.set(LIMITED.resetsAt + 1000)
  m.world.usage['a-1'] = { five: 88, resetsAt: LIMITED.resetsAt + 300 * MIN }
  const third = m.open(13)
  await third.works({ mode: 'no (Q1)' }) // it hears of the new window, which has room for one
  await m.clock.advance(5 * MIN)
  expect([started([one, other]), said(one), said(other)]).toEqual([[11], [RESET], [RESET, TURN]])
})

test('reload: with `autoContinue` turned off the wait ends, and the person is told; turned on again, nothing starts', async (_, on) => {
  for (const options of [OFF, {}]) {
    for (const usage of [LIMITED, { five: 10 }]) { // in the wait, and in the pause
      const m = machine(on)
      m.world.usage['a-1'] = { ...usage }
      const one = m.open(11, { options })
      await one.works()
      await one.reload({ autoContinue: false })
      await m.clock.settle()
      expect([options, usage, said(one).at(-1), m.places()]).toEqual([options, usage, YOURS('autoContinue was turned off', one), []])
      const claimed = machine(on)
      claimed.world.usage['a-1'] = { ...usage }
      const other = claimed.open(11, { options })
      await other.works()
      const lines = said(other).length
      delete claimed.disk[other.path()]
      await other.reload({ autoContinue: false })
      await claimed.clock.settle()
      expect([options, usage, said(other).length, other.kept()]).toEqual([options, usage, lines, null]) // there is nothing to go on from
      await one.reload({ autoContinue: true })
      await m.clock.set(LIMITED.resetsAt + 5 * MIN)
      expect([options, usage, one.loads, said(one).at(-1)]).toEqual([options, usage, [], YOURS('autoContinue was turned off', one)])
    }
  }
})

test('reload: with the usage guard turned off nobody waits for usage any more', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...LIMITED }
  const one = m.open(11, { options: OFF })
  await one.works()
  await one.reload({ sessionPoints: 0 })
  await m.clock.advance(10_000)
  expect([one.loads.length, one.runs.length]).toEqual([1, 1])
})

test('reload: in the pause the next session starts when it would have, and never before what was on its way is seen', async (_, on) => {
  for (const [at, starts] of [[1_000, 10], [4_000, 10], [9_000, 14]] as const) {
    const m = machine(on)
    const one = m.open(11, { options: OFF })
    await one.works()
    const since = m.now()
    await m.clock.advance(at)
    await one.reload(OTHER_OPTION)
    await m.clock.advance(MIN)
    expect([at, one.loads.map(load => Math.floor((load - since) / 1000)), one.runs.length, one.logs]).toEqual([at, [starts], 1, []])
  }
})

test('reload: what a person does stops the work, as without it', async (_, on) => {
  for (const options of [OFF, {}]) {
    for (const what of ['a prompt before', 'a prompt after', 'a /clear after', 'text in the box', 'a claim', 'an edit'] as const) {
      const m = machine(on)
      m.world.usage['a-1'] = { ...LIMITED }
      const one = m.open(11, { options })
      await one.works()
      const path = one.path()
      await m.clock.advance(1000)
      if (what === 'a prompt before') {
        await one.prompt('composer')
        await one.fire('turn.complete', { reason: 'answer' })
        await one.state('idle')
      }
      if (what === 'text in the box') one.draft = 'wait'
      if (what === 'a claim') delete m.disk[path]
      if (what === 'an edit') { // of an agent in the background
        await one.fire('classic.PostToolUse', { tool_name: 'Edit', tool_input: { file_path: '/work/app/a.ts' }, session_id: one.id, agent_id: 'a1' })
      }
      await one.reload(OTHER_OPTION)
      if (what === 'a prompt after') {
        await one.prompt('composer')
        await one.fire('turn.complete', { reason: 'answer' })
        await one.state('idle')
      }
      if (what === 'a /clear after') await one.clears()
      await m.clock.set(LIMITED.resetsAt + 5 * MIN)
      expect([options, what, one.loads, m.places()]).toEqual([options, what, [], []])
      const why = what === 'text in the box' ? 'there is text in the prompt box' : what === 'an edit' ? 'files changed after the handoff was written' : undefined
      expect([options, what, said(one).slice(1)]).toEqual([options, what, why ? [expect.stringContaining(why)] : []])
    }
  }
})

test('reload: a box left at work, the next step of before and the number of sessions are not forgotten', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...LIMITED }
  const one = m.open(11, { options: { ...OFF, maxAutoSessions: 1 } })
  await one.prompt('composer')
  await one.fire('classic.PostToolUse', { tool_name: 'Bash', tool_input: { command: 'agent-box run srt /t.md' }, tool_response: { backgroundTaskId: 'b1' }, session_id: one.id })
  await one.hears()
  await one.closes({ tasks: [box()] })
  await one.reload(OTHER_OPTION)
  await one.prompt('task-notification', noticeOf('b1'))
  expect([one.dropped.length, one.logs.at(-1)]).toEqual([1, expect.stringContaining('the next session will be told')])
  m.world.usage['a-1'] = { five: 5, resetsAt: LIMITED.resetsAt + 300 * MIN }
  await m.clock.set(LIMITED.resetsAt + 3 * MIN)
  expect([one.runs.length, one.entered.at(-1)]).toEqual([1, { kind: 'plugin', context: [expect.stringContaining(noticeOf('b1'))] }])
  // The next one reaches the limit of sessions, also when the plugin is loaded again while its wait goes on.
  m.world.usage['a-1'] = { five: 97, resetsAt: LIMITED.resetsAt + 300 * MIN }
  await one.hears()
  await one.closes({ step: 'Task 9.' })
  await one.reload(OTHER_OPTION)
  await m.clock.advance(MIN)
  expect([one.runs.length, said(one).at(-1)]).toEqual([1, expect.stringContaining('1 session(s) in a row without you')])
})

test('reload: after one in the middle of the turn of a notice the person is told when that turn ends, and nothing starts', async (_, on) => {
  for (const usage of [LIMITED, { five: 10 }]) { // in the wait, and in the pause
    for (const when of ['in the turn', 'as it ends']) {
      const m = machine(on)
      m.world.usage['a-1'] = { ...usage }
      const one = m.open(11, { options: OFF })
      await one.works()
      await one.prompt('peer')
      const lines = said(one).length
      if (when === 'in the turn') {
        await one.reload(OTHER_OPTION)
        await m.clock.advance(MIN)
        expect([when, said(one).length]).toEqual([when, lines]) // not in the middle of it
      }
      await one.fire('turn.complete', { reason: 'answer' })
      if (when === 'in the turn') await one.state('idle')
      else {
        one.status = 'idle'
        await one.reload(OTHER_OPTION)
      }
      await m.clock.set(LIMITED.resetsAt + 5 * MIN)
      expect([usage, when, one.loads, said(one).slice(lines)]).toEqual([usage, when, [], [YOURS('the plugin was loaded again in the middle of a turn', one)]])
    }
  }
})

test('reload: with a menu open, as the one that changes an option, the wait goes on once it is closed', async (_, on) => {
  for (const options of [OFF, {}]) {
    for (const usage of [LIMITED, { five: 10 }]) {
      const m = machine(on)
      m.world.usage['a-1'] = { ...usage }
      const one = m.open(11, { options })
      await one.works()
      await one.state('waiting')
      await one.reload(OTHER_OPTION)
      await m.clock.advance(MIN)
      expect([options, usage, one.loads, m.places()]).toEqual([options, usage, [], []])
      await one.state('idle')
      await m.clock.set(LIMITED.resetsAt + 5 * MIN)
      expect([options, usage, one.loads.length, one.runs.length]).toEqual([options, usage, 1, 1])
    }
  }
})

test('reload: with no wait, or in the turn of a person, it does nothing that is seen', async (_, on) => {
  for (const options of [OFF, {}, { autoContinue: false }]) {
    const m = machine(on)
    const one = m.open(11, { options })
    await one.reload(OTHER_OPTION)
    await one.prompt('composer')
    await one.reload(OTHER_OPTION)
    await one.closes()
    await m.clock.advance(5 * MIN)
    expect([options, one.loads, one.logs, one.kept(), m.places()]).toEqual([options, [], [], undefined, []])
  }
})

test('reload: what was done in the background after a wait began stops it, as without one', async (_, on) => {
  for (const isReloaded of [false, true]) {
    const m = machine(on)
    m.world.usage['a-1'] = { ...LIMITED }
    const one = m.open(11, { options: OFF })
    await one.works()
    await m.clock.advance(1000)
    await one.prompt('peer')
    await one.fire('turn.complete', { reason: 'answer' })
    await one.state('idle')
    await one.fire('tool.call', { tool: 'Bash', agentId: 'a1' }) // an agent goes on by itself
    if (isReloaded) await one.reload(OTHER_OPTION)
    await m.clock.set(LIMITED.resetsAt + 5 * MIN)
    expect([isReloaded, one.loads, said(one).at(-1)]).toEqual([isReloaded, [], expect.stringContaining('work was done after the handoff was written')])
  }
})

test('reload: what the session was told of the usage is not forgotten, so the same step again is no loop', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { five: 10 }
  const one = m.open(11, { options: OFF })
  await one.works({ step: 'Task 2.' })
  await m.clock.advance(MIN)
  m.world.usage['a-1'] = { ...LIMITED }
  await one.hears()
  await one.closes({ step: 'Task 2.' })
  await one.reload(OTHER_OPTION)
  await m.clock.set(LIMITED.resetsAt + 5 * MIN)
  expect([one.loads.length, one.runs.length, said(one)]).toEqual([2, 2, [RESET]])
  // Nor in the pause of one that was told of a limit of the account before.
  m.world.usage['a-1'] = { five: 97, resetsAt: LIMITED.resetsAt + 300 * MIN }
  await one.hears()
  m.signIn('b-2')
  await one.closes({ step: 'Task 2.' })
  await one.reload(OTHER_OPTION)
  await m.clock.advance(MIN)
  expect([one.loads.length, one.runs.length, said(one)]).toEqual([3, 3, [RESET]])
})

test('reload: what a copy of the plugin from before it decides late ends nothing of the one after it', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...LIMITED }
  const one = m.open(11, { options: OFF })
  await one.works()
  const first = one.path()
  await one.state('waiting')
  await m.clock.set(LIMITED.resetsAt + 2 * MIN)
  let free = () => {}
  one.listing = new Promise(resolve => { free = resolve })
  void one.state('idle') // it decides on its handoff, and the disk does not answer
  await m.clock.settle()
  one.listing = undefined
  await one.reload(OTHER_OPTION)
  await m.clock.advance(MIN)
  expect([one.loads.length, one.runs.length]).toEqual([1, 1])
  delete m.disk[first] // the next session claimed it
  m.world.usage['a-1'] = { five: 97, resetsAt: LIMITED.resetsAt + 300 * MIN }
  await one.hears()
  await one.closes({ step: 'Task 9.' })
  free()
  await m.clock.settle()
  await one.reload(OTHER_OPTION)
  await m.clock.set(LIMITED.resetsAt + 305 * MIN)
  expect([one.loads.length, one.runs.length, said(one)]).toEqual([2, 2, [RESET, RESET]])
})

test('reload: when something else wrote over what is kept, this wait starts nothing, and the next one goes on as ever', async (_, on) => {
  const m = machine(on)
  const one = m.open(11, { options: OFF })
  await one.works()
  one.overwrites()
  await m.clock.advance(MIN)
  expect(one.loads).toEqual([])
  await one.works()
  await m.clock.advance(MIN)
  expect([one.loads.length, one.runs.length]).toEqual([1, 1])
})

test('reload: the usage that was known is known after it, and what Claude Code said that is over still is', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { five: 10, resetsAt: LIMITED.resetsAt }
  const one = m.open(11, { options: OFF })
  await one.works()
  m.world.usage['a-1'] = { ...LIMITED }
  await one.hears(false) // in the pause
  await one.reload(OTHER_OPTION)
  await m.clock.advance(MIN)
  expect([one.loads, said(one)]).toEqual([[], [RESET]])
  for (const options of [OFF, {}]) {
    const other = machine(on)
    other.world.usage['a-1'] = { ...LIMITED, week: 20 }
    const two = other.open(11, { options })
    await two.works()
    await two.fire('prompt.submit', { text: 'Your claude.ai usage limit has reset. Continue.', origin: { kind: 'auto-continuation' }, isMeta: true }, async () => ({ text: '' }))
    await two.reload(OTHER_OPTION)
    await other.clock.advance(MIN)
    expect([options, two.loads.length, two.runs.length, said(two)]).toEqual([options, 1, 1, [RESET]])
  }
})

test('reload: what comes while the wait is being taken up finds it', async (_, on) => {
  for (let ticks = 0; ticks < 30; ticks++) {
    const begins = async () => {
      const m = machine(on)
      m.world.usage['a-1'] = { ...LIMITED }
      const one = m.open(11, { options: OFF })
      await one.works({ tasks: [box()] })
      await m.clock.advance(1000)
      const isLoaded = one.reload(OTHER_OPTION)
      for (let i = 0; i < ticks; i++) await Promise.resolve()
      return { m, one, isLoaded }
    }
    const first = await begins()
    await first.one.prompt('composer')
    await first.one.fire('turn.complete', { reason: 'answer' })
    await first.one.state('idle')
    await first.isLoaded
    await first.m.clock.set(LIMITED.resetsAt + 5 * MIN)
    expect([ticks, first.one.loads, said(first.one)]).toEqual([ticks, [], [RESET]])
    const second = await begins()
    await second.one.prompt('task-notification', noticeOf('b1'))
    await second.isLoaded
    await second.m.clock.set(LIMITED.resetsAt + 5 * MIN)
    expect([ticks, second.one.dropped.length, second.one.loads.length]).toEqual([ticks, 1, 1])
  }
})

test('reload: one while the next session is being loaded goes on from there, and that one had waited for its turn', { timeoutMs: 30_000 }, async (_, on) => {
  // Right as the one before has ended, the new copy has to look before the next one is there: that one begins with nothing kept.
  for (const [when, from] of [['loading', 0], ['ending', 20], ['loaded', 0]] as const) {
    for (let ticks = from; ticks < 50; ticks++) {
      const m = machine(on)
      const [worker, one] = await lineOf(m, [11]) as [Session, Session]
      await worker.closes({ mode: 'no (Q1)' })
      one[when] = async () => {
        one[when] = async () => {}
        if (ticks % 2) void one.fire('turn.complete', { agentId: 'a1' }, () => m.clock.sleep(3 * MIN)) // the copy before goes on for a while
        void one.reload(OTHER_OPTION)
        for (let i = 0; i < ticks / 2; i++) await Promise.resolve()
      }
      while (!one.loads.length) await m.clock.advance(1000)
      await m.clock.advance(1000)
      const place = one.runs.length ? undefined : one.place()
      await m.clock.advance(MIN)
      expect([when, ticks, one.loads.length, one.runs.length, said(one)]).toEqual([when, ticks, 1, 1, [TURN]])
      if (place) expect([when, ticks, place.state, when !== 'loaded' || place.hasWaited]).toEqual([when, ticks, 'entering', true])
    }
  }
})

test('reload: the copy from before one, still at work, is told late that the next session is loaded, and does not begin it again', async (_, on) => {
  // Each conversation counts its own versions of what is kept, so that of one may be that of the other: here, after a wait for usage.
  for (const [options, usage] of [[OFF, {}], [OFF, LIMITED], [{}, {}], [{}, LIMITED]] as const) {
    for (const lateMs of [0, 1000, 20_000]) {
      const m = machine(on)
      m.world.usage['a-1'] = { ...usage }
      const one = m.open(11, { options })
      await one.works()
      one.loading = async () => {
        one.loading = async () => {}
        void one.fire('turn.complete', { agentId: 'a1' }, () => m.clock.sleep(3 * MIN)) // a hook that keeps that copy at work
        void one.reload(OTHER_OPTION)
      }
      one.loaded = () => m.clock.sleep(lateMs)
      await m.clock.set(LIMITED.resetsAt + 5 * MIN)
      expect([options, usage, lateMs, one.loads.length, one.runs.length]).toEqual([options, usage, lateMs, 1, 1])
    }
  }
})

test('reload: one as the next session is asked for, and another as the one before ends, lose nothing', async (_, on) => {
  for (let ticks = 0; ticks < 20; ticks++) {
    const m = machine(on)
    const one = m.open(11, { options: OFF })
    await one.works()
    const pass = async (count: number) => { for (let i = 0; i < count; i++) await Promise.resolve() }
    one.loading = async () => {
      void one.reload(OTHER_OPTION)
      await pass(ticks)
    }
    one.ending = async () => {
      one.ending = async () => {}
      void one.reload(OTHER_OPTION)
      await pass(40)
    }
    await m.clock.advance(MIN)
    expect([ticks, one.loads.length, one.runs.length]).toEqual([ticks, 1, 1])
  }
})

test('reload: what closes after one goes on as ever, in the same conversation and in the next one', async (_, on) => {
  for (const options of [OFF, {}]) {
    for (const isCleared of [false, true]) {
      const m = machine(on)
      const one = m.open(11, { options })
      for (const _ of [1, 2]) { // a wait that the person ended, and a reload when there is none
        await one.works()
        await m.clock.advance(1000)
        await one.prompt('composer')
        await one.fire('turn.complete', { reason: 'aborted' })
        await one.state('idle')
        await one.reload(OTHER_OPTION)
      }
      if (isCleared) await one.clears()
      await m.clock.advance(MIN)
      expect([options, isCleared, one.loads]).toEqual([options, isCleared, []])
      for (const times of [1, 2]) {
        await (times === 1 ? one.works() : one.closes())
        await m.clock.advance(MIN)
        expect([options, isCleared, one.loads.length, one.runs.length]).toEqual([options, isCleared, times, times])
      }
    }
  }
})

test('reload: an error while a wait is taken up is told, and one of the state of the engine changes nothing else', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...LIMITED }
  const one = m.open(11, { options: OFF })
  await one.works()
  one.failing = 'session.id'
  await one.reload(OTHER_OPTION)
  one.failing = ''
  expect(said(one).at(-1)).toMatch(/^Handoff ready, waiting for you: .*session\.id failed/)
  // When nothing can be kept, the sessions wait and start as without it.
  const other = machine(on)
  const two = other.open(11, { options: OFF })
  two.failing = 'state.'
  await two.works()
  await other.clock.advance(MIN)
  expect([two.loads.length, two.runs.length, two.logs]).toEqual([1, 1, []])
})

test('reload: one of a plugin that was turned off for a while starts nothing, and the person was told', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...LIMITED }
  const one = m.open(11, { options: OFF })
  await one.works()
  await one.fire('session.end', { reason: 'unload', sessionId: one.id })
  await one.reload(OTHER_OPTION)
  await m.clock.set(LIMITED.resetsAt + 5 * MIN)
  expect([one.loads, said(one).at(-1)]).toEqual([[], expect.stringContaining('waiting for you: the plugin was turned off')])
})

test('reload: what was kept by another version, or is damaged, starts nothing, and the person is told', async (_, on) => {
  for (const spoil of [(wait: any) => { wait.version = 2 }, (wait: any) => { delete wait.limit }, (wait: any) => { wait.turn = { startedAt: 'x' } }, (wait: any) => { wait.path = 7 }]) {
    const m = machine(on)
    m.world.usage['a-1'] = { ...LIMITED }
    const one = m.open(11, { options: OFF })
    await one.works()
    spoil(one.kept())
    await one.reload(OTHER_OPTION)
    await m.clock.set(LIMITED.resetsAt + 5 * MIN)
    expect([String(spoil), one.loads, said(one).at(-1)]).toEqual([String(spoil), [], YOURS('the plugin was loaded again, and could not read what this session was waiting for', one)])
  }
})

test('reload: a conversation opened again in another process starts nothing by itself', async (_, on) => {
  const m = machine(on)
  m.world.usage['a-1'] = { ...LIMITED }
  const one = m.open(11, { options: OFF })
  await one.works()
  await one.restart()
  await m.clock.set(LIMITED.resetsAt + 60 * MIN)
  expect([one.loads, one.runs]).toEqual([[], []])
})

/** What a session waits for when it closes, and with which options; the last one goes in parts, as it takes more calls. */
const WAITS = [
  ['the pause', OFF, { five: 10 }, 1], ['the pause, with turns', {}, { five: 10 }, 1], ['usage', OFF, { five: 97, resetsAt: NOW + 2 * MIN }, 1],
  ...[1, 2, 3, 4].map(part => ['a turn', {}, SCARCE, part] as const)
] as const
for (const [what, options, usage, part] of WAITS) {
  const parts = what === 'a turn' ? 4 : 1
  const name = `reload: at any call to the engine, from the end of the turn until the next session works, one starts, and once: ${what} (${part} of ${parts})`
  test(name, { timeoutMs: 30_000 }, async (_, on) => {
    const wrong: unknown[] = []
    // And twice more, each that many calls later, when the copy has looked at what there is, as the engine takes over a second to load
    // one; or with a hook of each copy that lasts, so that the old ones go on with all that they do.
    for (const [again, isLong] of [[0, false], [8, false], [25, false], [0, true], [8, true]] as const) {
      let calls = Infinity
      for (let at = part; at <= calls; at += parts * (again ? 4 : 1)) {
        const m = machine(on)
        m.world.usage['a-1'] = { ...usage }
        const one = m.open(11, { options })
        const before = what === 'a turn' ? m.open(12) : undefined
        await before?.prompt('composer')
        await one.prompt('composer')
        await one.hears()
        await one.closes({ isIdle: false })
        let count = 0
        const lasts = () => { if (isLong) void one.fire('turn.complete', { agentId: 'a1' }, () => m.clock.sleep(3 * MIN)) }
        const sinces = new Set<number>()
        lasts()
        one.step = () => {
          if (one.runs.length && one.status === 'busy') return
          count++
          if (what === 'a turn' && !one.loads.length && one.place()) sinces.add(one.place()!.since)
          if (count !== at && !(again && (count === at + again || count === at + 2 * again))) return
          void one.reload(OTHER_OPTION)
          lasts()
        }
        await one.state('idle')
        await m.clock.advance(1000)
        await before?.closes({ mode: 'no (Q1)' })
        await m.clock.advance(what === 'usage' ? 4 * MIN : MIN)
        if (count < at) calls = count
        if (one.loads.length !== 1 || one.runs.length !== 1 || said(one).length > 2 || Math.max(...sinces) - Math.min(...sinces) > 100) {
          wrong.push([again, isLong, at, one.loads.length, one.runs.length, said(one).length, sinces.size])
        }
      }
      expect(calls).toBeGreaterThan(20)
    }
    expect(wrong).toEqual([])
  })
}
