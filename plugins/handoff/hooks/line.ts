import type { EngineInterface } from 'claude-code'
import type { Window } from './quota'
import { configPaths, hasProc, isRunning, lookAtSessions, parsed } from './sessions'
import {
  type Awake, BEAT_MS, type Heard, heardIn, isCurrent, isElsewhere, isSameProcess, LOADED_LOOK_MS, LOADED_MS, noteAwake, OLD_MS, type Other, otherIn, otherOf,
  PACE_MS, paceOf, type Place, placeIn, type Process, SAMPLE_MS, textOf, USAGE_WRITE_MS, usageOf, type View, workingOf
} from './turns'

// The files of the line, in `handoff-turns`: what this session writes there, and what it reads of the others. `turns.ts` holds the
// rules, and `register.ts` what a session does with them. Each session writes only its own two files, always whole: to another name
// first, and then moved. An error in here is for the caller, which goes on as without turns.

/** What a session keeps of the line. */
export type Line = {
  points: number
  /** The pause before the next session starts. */
  delayMs: number
  /** This process, and the name of its files, once known. */
  self?: Process
  name?: string
  /** When this session began to wait, for usage or for its turn; kept until the next one is loaded or nothing waits any more. */
  since?: number
  /** Whether it closed for the usage, and not only as its task was over. */
  isForUsage: boolean
  /** What its file says, or is about to. */
  place?: Place
  /** A new one each time that the place is given up: a write that was on its way then does not bring it back. */
  stay: object
  isThere: boolean
  /** Gives up the place; known once there was one. */
  remove?: () => void
  /** The account whose usage let it enter. */
  login?: string
  /** Whether the next session is being started: until its first prompt, what comes is for that one. */
  isStarting: boolean
  /** The place of a session just loaded, which counts until its record says that it works. */
  loaded?: object
  /** The last turn when its line was said, while it waits for its turn. */
  said?: { turn: unknown }
  /** The notices of background tasks that did not enter, until somebody is told. */
  ended: string[]
  /** The end of the last work on the files, which is done one by one. */
  last: Promise<unknown>
  awake?: Awake
  isAwake: boolean
  isTidy: boolean
  /** What this session heard of the usage. */
  heard: Pick<Heard, 'accounts' | 'samples' | 'over'>
  sampledAt: number
  wroteAt: number
  isWriting: boolean
  hasFailed: boolean
}

export const newLine = (points: number, delayMs: number): Line => ({
  points, delayMs, isForUsage: false, stay: {}, isThere: false, isStarting: false, ended: [], last: Promise.resolve(), isAwake: false, isTidy: false,
  heard: { accounts: {}, samples: [], over: [] }, sampledAt: -Infinity, wroteAt: -Infinity, isWriting: false, hasFailed: false
})

/** Says once, in the debug log, that the line cannot be used. */
export async function fail ($: Pick<EngineInterface, 'ui'>, line: Line, err: unknown): Promise<void> {
  if (line.hasFailed) return
  line.hasFailed = true
  try {
    await $.ui.log(`Turns: ${String(err)}. The next session starts without waiting for its turn.`, { to: 'debug' })
  } catch { /* there is nowhere left to say it */ }
}

/** Does the work on the files of this session one at a time, in the order that it was asked for. */
function inOrder<T> (line: Line, work: () => Promise<T>): Promise<T> {
  const done = line.last.then(work)
  line.last = done.catch(() => undefined)
  return done
}

async function folderOf ($: EngineInterface): Promise<string> {
  const state = await $.env.get('XDG_STATE_HOME')
  const home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? ''
  if (!state && !home) throw new Error('there is no home folder')
  return `${state || `${home.replace(/[\\/]+$/, '')}/.local/state`}/handoff-turns`
}

/** This process, as its own record says. */
async function selfOf ($: EngineInterface, line: Line): Promise<Process> {
  line.self ??= (await lookAtSessions($, await $.session.id(), await $.clock.now())).own
  if (!line.self) throw new Error('this session has no record')
  return line.self
}

/**
 * The name of the files of this session: its pid, or another one once a session with that pid, in a container that shares the folder,
 * has it. Asked before each write, as both may have begun at once.
 */
async function nameOf ($: EngineInterface, line: Line, folder: string, self: Process): Promise<string> {
  const pid = `${self.pid}`
  if (line.name === undefined || line.name === pid) {
    const [place, heard] = await Promise.all([pid, `usage-${pid}`].map(name => $.fs.read(`${folder}/${name}.json`).catch(() => '')))
    const isTaken = [placeIn(place!), heardIn(heard!)].some(one => one && isElsewhere(self, one))
    line.name = isTaken ? `${pid}-${(await $.session.id()).slice(0, 8)}` : pid
  }
  return line.name
}

/** Writes a file whole: who reads it finds the one of before or this one. */
async function replace ($: EngineInterface, path: string, text: string): Promise<void> {
  await $.fs.write(`${path}.tmp`, text)
  await $.fs.rename(`${path}.tmp`, path)
}

/**
 * Writes the place of this session; it is there for the others when this ends. Not when it is given up meanwhile, or when by then
 * the work that asked for it goes on no more, as `isStill` says: another one may have written there.
 */
export async function put (
  $: EngineInterface, line: Line, what: Omit<Place, keyof Process | 'session' | 'since' | 'at'>, isStill = () => true, loaded?: object
): Promise<Place | undefined> {
  if (!isStill()) return undefined
  const { stay } = line
  line.loaded = loaded
  const [session, at, self, folder] = [await $.session.id(), await $.clock.now(), await selfOf($, line), await folderOf($)]
  const name = await nameOf($, line, folder, self)
  if (line.stay !== stay || !isStill()) return undefined
  const place: Place = { ...self, session, since: line.since ?? at, at, ...what }
  line.place = place
  line.remove = () => {
    void inOrder(line, async () => {
      if (line.place || !line.isThere) return // another one took its place
      await $.fs.remove(`${folder}/${name}.json`)
      line.isThere = false
    }).catch(err => fail($, line, err))
  }
  await inOrder(line, async () => {
    line.isThere = true
    await replace($, `${folder}/${name}.json`, textOf(place))
  })
  return place
}

/** Gives up the place, as the session is busy with something, and keeps since when it waits. */
export function stepAside (line: Line | undefined): void {
  if (!line || line.loaded) return
  line.stay = {}
  line.place = undefined
  line.remove?.()
}

/** Nothing waits any more: the place is free at once. That of a session just loaded counts until it works, unless nothing will. */
export function leave (line: Line | undefined, isOver = false): void {
  if (!line) return
  if (isOver) line.loaded = undefined
  line.since = line.said = undefined
  line.isForUsage = false
  stepAside(line)
}

type Found = { places: Place[]; heard: Pick<Heard, 'accounts' | 'samples' | 'over'>[]; other?: Other }

/**
 * What the others wrote, and what this session heard; `hasPlaces` is false when only the usage matters. It removes what nobody will:
 * the files of sessions that are gone.
 */
async function readFolder ($: EngineInterface, line: Line, now: number, hasPlaces: boolean): Promise<Found> {
  const [self, folder] = [await selfOf($, line), await folderOf($)]
  const name = line.name ?? await nameOf($, line, folder, self)
  // Not through a link, which is no file here: only what a session wrote.
  const files = (await $.fs.list(folder)).filter(({ kind, isLink }) => kind === 'file' && !isLink)
  const read = (file: string) => $.fs.read(`${folder}/${file}`).catch(() => '')
  const remove = (file: string) => { void $.fs.remove(`${folder}/${file}`).catch(() => undefined) }
  const isOld = (mtimeMs: number) => now - mtimeMs > OLD_MS
  const canAsk = hasPlaces && await hasProc($)
  const found: Found = { places: [], heard: [line.heard] }
  await Promise.all(files.map(async ({ name: file, mtimeMs }) => {
    const [, usage, pid] = /^(usage-)?(\d+)(?:-\w+)?\.json$/.exec(file) ?? []
    if (file === 'other-account.json') found.other = otherIn(await read(file))
    else if (usage && isOld(mtimeMs)) remove(file)
    else if (usage && file !== `usage-${name}.json`) found.heard.push(...[heardIn(await read(file))].filter(one => one !== undefined))
    else if (!usage && pid && hasPlaces) {
      const place = placeIn(await read(file))
      if (place && isSameProcess(place, self)) return // its own, or that of a process that had its pid
      const isGone = canAsk && (place ? !isElsewhere(place, self) && !await isRunning($, place.pid, place.procStart) : isOld(mtimeMs) && !await isRunning($, pid, undefined))
      if (isGone) remove(file)
      else if (place) found.places.push(place)
    }
  }))
  return found
}

/** What all the sessions know of the usage of an account; undefined when nobody does. */
export async function usageKnown ($: EngineInterface, line: Line, login: string): Promise<Window[] | undefined> {
  const { heard, other } = await readFolder($, line, await $.clock.now(), false)
  return login ? usageOf(login, heard, other) : undefined
}

/** The line as it is now. */
export async function lookAtLine ($: EngineInterface, line: Line, login: string): Promise<View> {
  const now = await $.clock.now()
  const awake = line.awake = noteAwake(line.awake, now)
  const { places, heard, other } = await readFolder($, line, now, true)
  // After the places: one that entered takes its own away only when its record says that it works, so it is in one of the two.
  const { busy } = await lookAtSessions($, await $.session.id(), now)
  const self = await selfOf($, line)
  const others = places.filter(place => isCurrent(place, now, awake))
  return {
    now, login, points: line.points,
    windows: login ? usageOf(login, heard, other) : undefined,
    other: otherOf(other, login, now),
    pace: paceOf(heard.flatMap(({ samples }) => samples), now),
    line: others.filter(({ state }) => state === 'waiting'),
    working: workingOf(busy.filter(one => !isSameProcess(one, self)), others)
  }
}

/** Keeps the place of a session just loaded until its record says that it works, for a while at most. */
export async function watchStart ($: EngineInterface, line: Line, path: string): Promise<void> {
  line.since = line.said = undefined
  line.isForUsage = false
  line.stay = {}
  const loaded = {}
  const isPut = put($, line, { state: 'entering', for: 'turn', path, lastsMs: LOADED_MS }, undefined, loaded) // from now on no prompt takes it away
  const started = await $.clock.now()
  await isPut
  const record = `${(await configPaths($)).sessions}/${(await selfOf($, line)).pid}.json`
  const timer = $.clock.every(LOADED_LOOK_MS, () => {
    void (async () => {
      const isAtWork = parsed(await $.fs.read(record).catch(() => ''))?.status === 'busy'
      if (line.loaded !== loaded) return timer.cancel()
      if (!isAtWork && await $.clock.now() - started < LOADED_MS) return
      timer.cancel()
      leave(line, true)
    })().catch(err => fail($, line, err))
  })
}

/**
 * At the first events of a process: begins to note that the machine is awake, and takes away the place that this process left before
 * a reload of the plugin, or a restart, lost its wait.
 */
export function wake ($: EngineInterface, line: Line): void {
  if (!line.isAwake) {
    line.isAwake = true
    const note = async () => { line.awake = noteAwake(line.awake, await $.clock.now()) }
    $.clock.every(BEAT_MS, () => { void note().catch(() => undefined) })
    void note().catch(() => undefined)
  }
  if (line.isTidy) return
  line.isTidy = true
  void inOrder(line, async () => {
    if (line.place || line.isThere) return
    const [self, folder] = [await selfOf($, line), await folderOf($)]
    const path = `${folder}/${await nameOf($, line, folder, self)}.json`
    const left = placeIn(await $.fs.read(path).catch(() => ''))
    if (left && isSameProcess(left, self) && !line.place) await $.fs.remove(path)
  }).catch(() => { line.isTidy = false }) // its record may not be there yet
}

/** Notes what this session heard of the usage of an account, for all. Nobody waits for it. */
export function hear ($: EngineInterface, line: Line, account: string, windows: Window[], now: number, countWorking: () => Promise<number>): void {
  const { heard } = line
  if (!account) return
  heard.accounts[account] = { at: now, windows }
  const five = windows.find(({ kind }) => kind === 'five_hour')
  const isSample = five !== undefined && now - line.sampledAt >= SAMPLE_MS
  if (isSample) line.sampledAt = now
  void (async () => {
    if (isSample) {
      const working = await countWorking()
      const { percent, resetsAt } = five
      heard.samples = [...heard.samples.filter(({ at }) => now - at <= PACE_MS), { at: now, percent, ...resetsAt === undefined ? {} : { resetsAt }, account, working }]
    }
    await keepHeard($, line, now)
  })().catch(err => fail($, line, err))
}

/** Claude Code said that a window is over before its reset: what anybody heard of it until now no longer counts. */
export async function hearOver ($: EngineInterface, line: Line, account: string, { kind, resetsAt }: Window): Promise<void> {
  if (!account || resetsAt === undefined) return
  const at = await $.clock.now()
  line.heard.over = [...line.heard.over.filter(one => one.resetsAt > at), { account, kind, resetsAt, at }]
  void keepHeard($, line, at).catch(err => fail($, line, err))
}

/** Writes what was heard, now or as soon as it is time: one write has all of it. */
async function keepHeard ($: EngineInterface, line: Line, now: number): Promise<void> {
  if (line.isWriting) return
  line.isWriting = true
  const write = async () => {
    line.isWriting = false
    const at = line.wroteAt = await $.clock.now()
    const [self, folder] = [await selfOf($, line), await folderOf($)]
    const name = await nameOf($, line, folder, self)
    await inOrder(line, () => replace($, `${folder}/usage-${name}.json`, textOf({ ...self, at, ...line.heard })))
  }
  const wait = line.wroteAt + USAGE_WRITE_MS - now
  if (wait <= 0) return write()
  $.clock.after(wait, () => { void write().catch(err => fail($, line, err)) })
}
