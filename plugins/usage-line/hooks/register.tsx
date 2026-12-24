import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderNode, RenderViewport, SessionContextUsage, SessionState } from 'claude-code'

import type { Account, Line, Usage } from '../types'
import { AGO, BETWEEN, MUTED, WHITE, ROSE, SHELLS, STATUSES, accountName, accountOf, colorFor, percentOf, effortName, effortOfCommand, isEmpty, mergeUsage, modelName, roomNeeded, statusOf, statusText, textOf, usageBefore, usageIn, viewOf, widthOf, windowsOf } from './format'
import type { View } from './format'
import { aloneWaitMs, bodyOf, briefOf, closeCommand, endNotice, endedIn, handoffFolder, nameIn, projectOf, questionOf, sendCommand, taskIn, toolOf, waitNotice } from './notify'
import type { Ended, Notice } from './notify'

const EMPTY: Line = { account: '', model: '', effort: '', status: '', context: null, limits: [] }
const line = atom({ plugin: 'usage-line', key: 'line' } as const, EMPTY)
const tick = atom({ plugin: 'usage-line', key: 'tick' } as const, 0) // redraws the countdowns

// How often the loop reads everything: while nothing says that the engine's file watch works, and once it does.
const SYNC_MS = 2000
const WATCHED_MS = 30_000
const TICK_MS = 1000
// The wait before a session writes the signal itself, to see its own watch work: the engine sets the watch meanwhile.
const PROOF_MS = 2000
// How many times a write to the store is tried at one look, and how many readings wait for a store that takes none.
const TRIES = 5
const KEPT = 100
// A beat this late means the loop has stopped: the host ends an interval at a period it refuses (the
// machine asleep, a worker that was busy or started again), and nothing else would start it again.
const STALE_MS = 5 * TICK_MS
// The terminal footer's row: two columns of padding at each end, the mode label at the left
// (`⏵⏵ accept edits on ·`, the longest but bypass's) and the hint after it, two columns at least
// between that and what is drawn here.
const FOOTER_PADDING = 4
const FOOTER_GAP = 2
const MODE_LABEL = 20
const SEPARATOR = ' · '

// A notification waits this long, for the session to stay as it is: a prompt answered at once, or a turn
// that another follows, tells nothing. A turn's end within RECENT_MS of what the person last did is told quietly.
const ASK_MS = 1000
const END_MS = 2000
const RECENT_MS = 10_000
const NOTIFY_TIMEOUT_MS = 5000
const TITLES_TAIL = 256 * 1024 // how much of the transcript's end holds the session's name

const contextOf = (context: SessionContextUsage) =>
  context.percent === undefined ? null : { percent: context.percent, tokens: context.tokens ?? 0, window: context.window }

/** Whether a drawing beneath shows nothing: no text, no control (the engine's own node draws `modes`, counted apart). */
function isBlank (node: RenderNode | undefined): boolean {
  if (node === undefined || node === null) return true
  if (typeof node === 'string') return node.trim() === ''
  if (node.type === 'engine') return true
  return (node.type === 'Box' || node.type === 'Text') && (node.children ?? []).every(isBlank)
}

/** Columns a drawing beneath takes on one row; the engine's own node draws `modes`, joined by ` & `. */
function widthOfNode (node: RenderNode | undefined, modes: readonly string[]): number {
  if (node === undefined || node === null) return 0
  if (typeof node === 'string') return widthOf(node)
  if (node.type === 'engine') return widthOf(modes.join(' & '))
  return (node.children ?? []).reduce((sum, child) => sum + widthOfNode(child, modes), 0)
}

let current: Line = EMPTY
let last = ''
// The effort the settings named at the last read: a change there shows before the next request does.
let settingEffort: string | undefined
let lastText = ''
// The hint as last drawn on the terminal, in columns, and whether the line fit beside the mode label.
let hintWidth = 0
let isBelow = false
let timers: { cancel: () => void }[] = []
// Whether a person is at the prompt (the loop runs for them alone), the loop's last beat, and when all the
// line's figures, and the status, were last read.
let isInteractive = false
let beatAt: number | undefined
let syncedAt: number | undefined
let statusAt: number | undefined
// The looks go one at a time, whoever asks for them, so a slow one never piles up behind the next, nor puts an
// older read on the line after a newer one: the end of the last one asked for, whether one is going on, and the
// one that waits for it, which every other asked for meanwhile joins. `heard` is the count of signals when asked.
type Piece = 'account' | 'head' | 'usage' | 'status'
type Look = { pieces: Set<Piece>; isLoop: boolean; heard: number; end: Promise<void> }
const ALL: readonly Piece[] = ['account', 'head', 'usage', 'status']
let lastLook: Promise<void> = Promise.resolve()
let isLooking = false
let nextLook: Look | undefined
// The signal: a file that each session writes after it changes what the store holds, and that the engine watches
// for all of them. `isWatched` is whether an event for it came, and none was missed since; `signals` counts them.
let signalPath: string | undefined
let isWatched = false
let signals = 0
let proof: { cancel: () => void } | undefined
// How the line names the account: `full`, `short` or `none` (the `account` option).
let accountForm = 'short'
// The login record, the account it held at its last change, and that change's time: the record is read
// again only when it changes, as when another login is put in its place.
let configPath: string | undefined
let configMtime: number | undefined
let account: Account | undefined
// The account whose windows the line shows ('' with no login record), undefined before the first look, and its
// record as the store held it at the last one: that is what the line shows.
let shownId: string | undefined
let known: Usage | undefined
// This session's own readings that the store has not taken yet, each with its account. Each goes in once: sessions
// that merged again and again what each of them holds could take turns for ever.
let untaken: { id: string; usage: Usage }[] = []
// The readings already made: the engine's windows, and the date of the login record's for each account.
let engineRead = ''
const loginRead = new Map<string, number>()
// The account the session's own last response came under: the windows the engine holds are that one's.
// Undefined while no one knows whose they are: before any response this module saw (loaded again in a
// session left idle, the engine may hold those of a login since replaced), after a request that may or
// may not have replaced them, and after a change of login, since the engine also makes requests that no
// hook here sees: from then on it may hold the new one's.
let readingId: string | undefined
// When the request of that response went out, undefined with `readingId`: it dates the windows the
// engine holds, so a session left idle never passes its old ones for new.
let readingAt: number | undefined
// The requests out now, each with its account: a response under another account than `readingId` may replace
// what the engine holds at any moment, so until it is back, the engine's windows belong to no one sure. One is
// mixed when another account's was out at the same time, or the login changed to another meanwhile: whose
// windows the engine holds when it ends, no one knows.
let pending: { id: string; isMixed: boolean }[] = []
// Looks at the session's status started so far: only the latest writes it, so a slow one never puts back
// a status a newer one has replaced.
let looks = 0
// The one ask for the session's children going on, shared by every look meanwhile: two at once would each
// find the other's `sh` before it becomes `pgrep`. False once the host cannot answer it (no `pgrep`).
let probe: Promise<string[]> | undefined
let canProbe = true
// The desktop notifications: whether the `notifications` option is on, and whether this session sends them
// (one with a person at the prompt, outside a box).
let isNotifying = false
let isTelling = false
// What the hooks wrote down since the turn started: how it ended, what it asks, the API's error. Each is
// forgotten once told, so none shows on a later notification.
let facts: { ended?: Ended; question?: string; tool?: string; error?: string } = {}
let turnAt = 0
// When the turn ended, and when the person last sent a prompt or answered one.
let endedAt = 0
let inputAt: number | undefined
// The ids of the commands and monitors left in the background since the person last wrote to an idle session, less those told
// over or stopped.
const leftWork = new Set<string>()
let heard: SessionState | undefined
// The notification to come, and the count of times one was called off: what a slow one found out by then is no longer so.
let alarm: { cancel: () => void } | undefined
let calledOff = 0
// One command at a time: each notification takes the place of the one before, so it waits for that one's id.
let sending: Promise<void> = Promise.resolve()
let noticeId: string | undefined
let isAskShown = false
let canSend = true

const idOf = (a: Account | undefined) => a?.id ?? ''
// Each account has its own record in the store; with no login record, the record of no account. The windows and
// their age are written together, so new figures never go with an old age. `limits` and `readAt` are the keys of
// versions up to 0.6.2, whose sessions go on writing them by a rule of their own: only read here, for an account's
// first record.
const keyOf = (id: string, key: 'usage' | 'limits' | 'readAt' = 'usage') => (id ? `${key}:${id}` : key)

/** Where the login record is: `~/.claude.json`, or beside the settings when they are moved. */
async function pathOfConfig ($: EngineInterface) {
  const dir = await $.env.get('CLAUDE_CONFIG_DIR')
  if (dir) return `${dir}/.claude.json`
  const home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE'))
  return home ? `${home}/.claude.json` : undefined
}

/**
 * The account signed in on disk now. Each request is sent under the login on disk at the time, so a
 * login put in place of another, even with the session open, is the account the next one uses.
 * A record caught half written is read again at the next look.
 */
async function activeAccount ($: EngineInterface) {
  configPath ??= await pathOfConfig($)
  if (configPath === undefined) return account
  const { mtimeMs } = await $.fs.stat(configPath)
  if (mtimeMs === configMtime) return account
  account = accountOf(JSON.parse(await $.fs.read(configPath)))
  configMtime = mtimeMs
  return account
}

/** The signal's path, in the data folder that the plugin has for all sessions; undefined where there is none. */
async function pathOfSignal ($: EngineInterface) {
  const dir = signalPath === undefined ? (await $.process.hookEnv()).CLAUDE_PLUGIN_DATA : undefined
  if (dir) signalPath = `${dir}/changed`
  return signalPath
}

/** Tells every session, this one too, that the store changed. */
async function signal ($: EngineInterface) {
  const path = await pathOfSignal($)
  if (path !== undefined) await $.fs.write(path, String(await $.clock.now()))
}

/** Writes the signal for this session to hear, unless its watch is known to work, or it has no loop to slow down. */
async function prove ($: EngineInterface) {
  if (isInteractive && !isWatched) await signal($)
}

/** The files whose changes the line follows: the signal, and the login record. */
async function pathsToWatch ($: EngineInterface) {
  configPath ??= await pathOfConfig($).catch(() => undefined)
  return [await pathOfSignal($).catch(() => undefined), configPath].filter(path => path !== undefined)
}

/** Whether two paths are of one file: the engine may name it with other slashes than it was asked with. */
const isSameFile = (a: string, b: string | undefined) => a.replace(/[\\/]+/g, '/') === b?.replace(/[\\/]+/g, '/')

/** Follows a change of a file: of any other than those two, nothing. Only the signal says that the watch works. */
async function hearFile ($: EngineInterface, path: string) {
  await pathsToWatch($)
  const isSignal = isSameFile(path, signalPath)
  if (!isSignal && !isSameFile(path, configPath)) return
  if (isSignal) {
    isWatched = true
    signals++
  }
  revive($, await $.clock.now())
  await ask($, ['account'])
}

/**
 * The names of the commands the session's process runs now, from one `pgrep` of the children of the parent
 * of the command that asks: the session's process. `exec` makes `pgrep` that command, and `pgrep` leaves
 * itself out. Rejects where `sh` cannot start; where `pgrep` is missing or refuses `-P`, it says so once
 * and is not asked again.
 */
async function childrenOf ($: EngineInterface) {
  const { exitCode, stdout } = await $.process.run(['sh', '-c', 'exec pgrep -l -P "$PPID"'], { timeoutMs: 5000 })
  if (exitCode > 1) canProbe = false
  return stdout.split('\n').map(row => row.trim().split(/\s+/)[1]).filter((name): name is string => Boolean(name))
}

/**
 * Whether work goes on while the session is idle: one of its agents at work, or a shell of its own still
 * open, as a command left in the background keeps one (where processes cannot be read, or with `withShells`
 * false, agents alone).
 */
async function isWorking ($: EngineInterface, platform: string | undefined, withShells = true) {
  const agents = await $.agent.list().catch(() => [])
  if (agents.some(a => a.status === 'running' || a.status === 'pending' || a.status === 'waiting')) return true
  if (!withShells || platform === 'windows' || !canProbe) return false
  probe ??= childrenOf($).finally(() => (probe = undefined))
  const children = await probe.catch(() => [])
  return children.some(name => SHELLS.has(name))
}

/**
 * The session's status, from the engine's own record of it (the one given, or what it says now), and the
 * work an idle one still has going; none when the engine says none, never the one shown before.
 */
async function lookAtStatus ($: EngineInterface, state?: SessionState['status']) {
  const n = ++looks
  const info = await $.session.info().catch(() => undefined)
  const status = state ?? info?.state?.status ?? ''
  const working = status === 'idle' && (await isWorking($, info?.platform))
  if (n === looks) await show($, { status: statusOf(status, working) })
}

/** Calls off the notification to come, if any. */
function callOff () {
  calledOff++
  alarm?.cancel()
  alarm = undefined
}

/** The session's name, from the end of its transcript; '' when it has none. */
async function sessionName ($: EngineInterface) {
  const { transcriptPath } = await $.session.info()
  if (!transcriptPath) return ''
  const { size } = await $.fs.stat(transcriptPath)
  return nameIn(await $.fs.read(transcriptPath, { offset: Math.max(0, size - TITLES_TAIL), length: TITLES_TAIL }))
}

/** The session's own handoff, when the turn that ended wrote it. */
async function briefNow ($: EngineInterface) {
  const home = await $.env.get('HOME')
  if (!home) return undefined
  const root = await $.session.root()
  const real = (await $.fs.stat(root, { resolve: true }).catch(() => undefined))?.realPath ?? root
  const folder = handoffFolder(await $.env.get('XDG_STATE_HOME'), home, real)
  const end = `-${(await $.session.id()).slice(0, 8)}.md`
  const mine = (await $.fs.list(folder).catch(() => []))
    .filter(entry => entry.kind === 'file' && entry.name.endsWith(end) && entry.mtimeMs >= turnAt)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)[0]
  return mine && briefOf(await $.fs.read(`${folder}/${mine.name}`))
}

/** Shows a notification in place of the session's last one, unless it is called off before its turn comes. */
function send ($: EngineInterface, notice: Notice, isAsk: boolean) {
  const n = calledOff
  sending = sending.then(async () => {
    if (n !== calledOff || !canSend) return
    const [home, root, repo, name] = await Promise.all([
      $.env.get('HOME'), $.session.root(), $.session.repo().catch(() => null), sessionName($).catch(() => '')
    ])
    const body = bodyOf(projectOf(repo?.root, root, home ?? ''), name, notice.detail)
    if (n !== calledOff) return
    const { exitCode, stdout } = await $.process.run(sendCommand(notice, body, noticeId), { timeoutMs: NOTIFY_TIMEOUT_MS })
    const id = /^\d+/.exec(stdout.trim())?.[0]
    if (exitCode !== 0 || id === undefined) return
    noticeId = id
    isAskShown = isAsk
  }).catch(err => {
    if (/Executable not found/.test(String(err))) canSend = false // no `notify-send` here: not tried again
  })
}

/** Takes the notification of a prompt off the screen, once the person has answered it. */
function closeAsk ($: EngineInterface) {
  sending = sending.then(async () => {
    if (!isAskShown || noticeId === undefined) return
    isAskShown = false
    await $.process.run(closeCommand(noticeId), { timeoutMs: NOTIFY_TIMEOUT_MS })
  }).catch(() => {})
}

/**
 * Tells how the turn ended, or nothing while an agent, or a command or a monitor that this work left, goes on:
 * the turn that follows its end tells it. After a handoff that says the work goes on alone, it waits for the handoff plugin
 * to start the next session, which calls this off; `isHeld` is that wait over, with nothing started.
 */
async function tellEnd ($: EngineInterface, isHeld = false) {
  const n = calledOff
  const { ended, error } = facts
  if (ended === undefined) return
  const brief = ended.reason === 'answer' ? await briefNow($).catch(() => undefined) : undefined
  if (brief?.goesOn && !isHeld) {
    const waitMs = aloneWaitMs(await $.settings.read().catch(() => undefined))
    if (n !== calledOff) return
    if (waitMs !== undefined) {
      alarm = $.clock.after(waitMs - END_MS, () => void tellEnd($, true).catch(() => {}))
      return
    }
    brief.goesOn = false // nothing here starts the next session
  }
  const platform = (await $.session.info().catch(() => undefined))?.platform
  // A shell counts only while this work has something left: a server of days ago keeps its own open. And what is left counts
  // only while a shell is open: a task may end without a word.
  const working = await isWorking($, platform, leftWork.size > 0)
  const isRecent = inputAt !== undefined && endedAt - inputAt < RECENT_MS
  if (n !== calledOff) return
  facts = {}
  const notice = endNotice(ended, { error, brief, isWorking: working, isRecent })
  if (notice) send($, notice, false)
}

/** The person did something here: sent a prompt, or answered one. */
function noteInput ($: EngineInterface) {
  void $.clock.now().then(now => (inputAt = now)).catch(() => {})
}

/** Whether the session waits on the person; a menu they opened themselves is no question. */
const isAsk = (state: SessionState | undefined) => state?.status === 'waiting' && state.waitingFor !== 'dialog open'

/** Follows the session's state, which alone says when there is something to tell. */
function hear ($: EngineInterface, state: SessionState) {
  const before = heard
  heard = state
  if (isAsk(before)) {
    if (isAsk(state) && state.waitingFor === before?.waitingFor) return
    callOff()
    closeAsk($)
    noteInput($)
    if (!isAsk(state)) facts = { ...facts, question: undefined, tool: undefined }
  }
  if (state.status === 'busy') {
    callOff()
    // Work again after the end of a turn, even a command with no turn of its own (`/cost`): that end is past.
    if (before?.status === 'idle') facts.ended = undefined
  } else if (isAsk(state)) {
    callOff()
    alarm = $.clock.after(ASK_MS, () => send($, waitNotice(state.waitingFor, facts), true))
  } else if (facts.ended !== undefined && alarm === undefined) {
    alarm = $.clock.after(END_MS, () => void tellEnd($).catch(() => {}))
  }
}

/** The account the engine's windows now belong to, or undefined when unknown or while a request under another may be replacing them. */
const readingOwner = () => (readingId === undefined || pending.some(({ id }) => id !== readingId) ? undefined : readingId)

/** Marks as mixed the requests out now under any other account than this one. */
const mix = (id: string) => pending.forEach(request => (request.isMixed ||= request.id !== id))

/** Columns the footer leaves at its right end on the terminal, beside the mode label and the hint; elsewhere, no limit. */
function roomOf (e: { surface: string; viewport?: RenderViewport }) {
  if (e.surface !== 'terminal' || e.viewport === undefined) return Infinity
  return e.viewport.columns - FOOTER_PADDING - FOOTER_GAP - MODE_LABEL - (hintWidth > 0 ? 1 + hintWidth : 0)
}

/** Writes the line when something in it changed (an equal write would redraw for nothing). */
async function show ($: EngineInterface, patch: Partial<Line>) {
  const next = { ...current, ...patch }
  const key = JSON.stringify(next)
  if (key === last) return
  last = key
  current = next
  await update($, line, () => next)
}

/** Keeps a reading of an account's windows until the store takes it; one with no windows says nothing. */
function hold (id: string, usage: Usage) {
  if (usage.limits.length > 0) untaken = [...untaken, { id, usage }].slice(-KEPT)
}

/**
 * Puts into the account's record this session's readings that it lacks. A write lands only on the record it was
 * worked out from: when another session's came first, or the store gave no lock, it is worked out again; past
 * `TRIES`, the readings wait for the next look. A reading that changes nothing there is taken too. Gives the
 * record as first read (`found`) and as it stands now (`held`), each undefined when it could not be read, and
 * what to show: the record with the readings in it, whether or not the store took them.
 */
async function share ($: EngineInterface, id: string): Promise<{ found?: Usage; held?: Usage; usage: Usage }> {
  const mine = untaken.filter(reading => reading.id === id)
  const readings = mine.map(({ usage }) => usage)
  const key = keyOf(id)
  let found: Usage | undefined
  let held: Usage | undefined
  let usage: Usage | undefined
  for (let tries = 0; tries < TRIES; tries++) {
    try {
      const { value, version } = mine.length > 0
        ? await $.store.get(key, { isVersioned: true })
        : { value: await $.store.get(key), version: 0 } // written below only while unset
      held = mergeUsage(usageIn(value))
      found ??= held
      const before = value === undefined
        ? usageBefore(...await Promise.all([$.store.get(keyOf(id, 'limits')), $.store.get(keyOf(id, 'readAt'))]))
        : held
      usage = mergeUsage(before, ...readings)
      const isChange = JSON.stringify(usage) !== JSON.stringify(held)
      if (!isChange || (await $.store.set(key, usage, { ifVersion: version })).isSet) {
        untaken = untaken.filter(reading => !mine.includes(reading))
        if (isChange) void signal($).catch(() => {})
        return { found, held: usage, usage }
      }
    } catch { /* no lock in time: tried again */ }
  }
  return { found, held, usage: usage ?? mergeUsage((id === shownId ? known : undefined) ?? { limits: [] }, ...readings) }
}

/**
 * Shares this session's readings, and shows what the store then holds for the account on the line. News there that
 * a look of the loop finds, and that no event told of, mean that the watch does not work.
 */
async function settle ($: EngineInterface, look: Look) {
  const ids = [...(shownId === undefined ? [] : [shownId]), ...untaken.map(reading => reading.id)]
  for (const id of new Set(ids)) {
    const { found, held, usage } = await share($, id)
    if (id !== shownId) continue // another account's: kept for when it is back
    const isNews = found !== undefined && known !== undefined && JSON.stringify(found) !== JSON.stringify(known)
    if (isNews && look.isLoop && look.heard === signals) isWatched = false
    known = held ?? known
    await show($, { limits: usage.limits, readAt: usage.readAt })
  }
}

/** The login on disk now: under another than before, whose the engine's windows are is no longer sure. */
async function signedIn ($: EngineInterface) {
  const active = await activeAccount($).catch(() => account)
  const id = idOf(active)
  // At every look, not only when the line changes account: a request may start under a login that is put
  // on disk and replaced between two looks.
  mix(id)
  if (readingId !== id) {
    readingId = undefined
    readingAt = undefined
  }
  return active
}

/**
 * Looks at the login on disk: another account there than the one shown puts that one's windows on the
 * line at once (what this or another session read for it, or what its login record keeps), never the
 * windows of the account before.
 */
async function follow ($: EngineInterface, look: Look) {
  const active = await signedIn($)
  const id = idOf(active)
  const name = accountName(active?.email ?? '', accountForm)
  if (active?.usage !== undefined && loginRead.get(id) !== active.usage.readAt) {
    loginRead.set(id, active.usage.readAt)
    hold(id, active.usage)
  }
  if (id !== shownId) {
    shownId = id
    known = undefined
    await show($, { account: name, limits: [], readAt: undefined })
  } else {
    await show($, { account: name })
  }
  await settle($, look)
}

/** The effort the settings give the model: its own (`modelSettings`), else the one for all; '' when they name none. */
async function effortInSettings ($: EngineInterface, model: string) {
  const settings = await $.settings.read()
  const id = model.replace(/\[.*\]$/, '')
  const perModel = (settings.modelSettings as Record<string, { effortLevel?: unknown } | undefined> | undefined)?.[id]?.effortLevel
  const effort = perModel ?? settings.effortLevel
  return typeof effort === 'string' || typeof effort === 'number' ? effortName(effort) : ''
}

/** The model, and the effort the settings give it. */
async function head ($: EngineInterface) {
  const model = await $.session.model()
  const effort = await effortInSettings($, model).catch(() => settingEffort ?? '')
  const patch: Partial<Line> = { model: modelName(model) }
  if (effort !== settingEffort) {
    // Settings that name no effort leave the model at its default, which they do not say: the
    // effort shown stays, and before anything showed one, the one the engine runs at.
    const first = settingEffort === undefined
    settingEffort = effort
    if (effort) patch.effort = effort
    else if (first && !current.effort) patch.effort = effortName(await $.env.get('CLAUDE_EFFORT').catch(() => undefined))
  }
  await show($, patch)
}

/**
 * The context, and the windows the engine holds while they surely belong to one account: the one they had
 * when asked for, if it is still theirs once told, whatever response ends or request goes out meanwhile.
 */
async function measure ($: EngineInterface, look: Look) {
  const owner = readingOwner()
  const at = readingAt
  const usage = await $.session.usage()
  const context = contextOf(usage.context)
  if (context) await show($, { context })
  if (owner === undefined || owner !== readingOwner()) return
  const limits = windowsOf(usage.rateLimits, at)
  const reading = JSON.stringify([owner, limits])
  if (reading === engineRead) return
  engineRead = reading
  hold(owner, { limits })
  await settle($, look)
}

/**
 * Reads one look's pieces of the line. Each is read on its own: one that fails (the usage not
 * ready yet) never keeps the account from following the login, nor the others from their own reads.
 */
async function bring ($: EngineInterface, look: Look) {
  const now = await $.clock.now()
  const { pieces } = look
  if (ALL.every(piece => pieces.has(piece))) syncedAt = now
  if (pieces.has('status')) statusAt = now
  if (pieces.has('account')) await follow($, look).catch(() => {})
  if (pieces.has('head')) await head($).catch(() => {})
  if (pieces.has('usage')) await measure($, look).catch(() => {})
  if (pieces.has('status')) await lookAtStatus($).catch(() => {})
}

/**
 * Asks for a look at some pieces of the line, after the one going on, if any; every other asked for while it waits
 * is the same one. Resolves once it is over, and never rejects.
 */
function ask ($: EngineInterface, pieces: readonly Piece[], isLoop = false): Promise<void> {
  if (nextLook !== undefined) {
    pieces.forEach(piece => nextLook?.pieces.add(piece))
    nextLook.isLoop &&= isLoop
    return nextLook.end
  }
  const look: Look = { pieces: new Set(pieces), isLoop, heard: signals, end: lastLook }
  look.end = lastLook.then(async () => {
    nextLook = undefined
    isLooking = true
    await bring($, look).catch(() => {})
    isLooking = false
  })
  nextLook = look
  lastLook = look.end
  return look.end
}

/** Redraws when the countdown's text changes: every second when it shows seconds, every minute when minutes. */
async function countdown ($: EngineInterface, now: number) {
  const text = textOf(viewOf(current, now))
  if (text === lastText) return
  lastText = text
  await update($, tick, n => n + 1)
}

/**
 * One beat of the loop: the countdown each second, and all the figures every two until the engine's watch is known
 * to tell of their changes, then every thirty. No event tells that the work of an idle session is over, so while
 * it goes on the status alone is read every two.
 */
async function beat ($: EngineInterface) {
  const now = await $.clock.now()
  beatAt = now
  await countdown($, now).catch(() => {})
  if (isLooking || nextLook !== undefined) return
  // A reading that the store did not take is tried again as soon as with no watch.
  const everyMs = isWatched && untaken.length === 0 ? WATCHED_MS : SYNC_MS
  if (syncedAt === undefined || now - syncedAt >= everyMs) await ask($, ALL, true)
  else if (current.status === 'runs' && (statusAt === undefined || now - statusAt >= SYNC_MS)) await ask($, ['status'], true)
}

/** Starts the loop, in place of any before it. */
function arm ($: EngineInterface, now: number) {
  timers.forEach(t => t.cancel())
  beatAt = now
  timers = [$.clock.every(TICK_MS, () => void beat($).catch(() => {}))]
}

/** Starts the loop again where its beats stopped, as any drawing or request finds it. */
function revive ($: EngineInterface, now: number) {
  if (isInteractive && beatAt !== undefined && now - beatAt > STALE_MS) arm($, now)
}

/** Tells the band above the prompt whether the footer took the line, so it is drawn in one place only. */
function place ($: EngineInterface, below: boolean) {
  if (below === isBelow) return
  isBelow = below
  $.ui.invalidate('ui.render')
}

/**
 * The line itself: the account, the model and its effort, the session's status, then each letter and percentage
 * with its details in parentheses, then how long ago the windows were read. The numbers are white (a percentage
 * takes its warning color); the account's words, its name, H, W and `ago`, are rose; the status, dot and word,
 * takes its own color; the rest is gray.
 */
function draw ($: EngineInterface, e: Parameters<EngineInterface['ui']['resolve']>[0], { account, model, effort, status, parts, age }: View) {
  const { Box, Text } = $.ui.resolve(e)
  return (
    <Box flexDirection="row">
      {account ? <Text color={ROSE}>{account}</Text> : null}
      {account && model ? <Text color={MUTED}>{BETWEEN}</Text> : null}
      {model ? <Text color={WHITE}>{model}</Text> : null}
      {model && effort ? <Text color={MUTED}> {effort}</Text> : null}
      {status && (account || model) ? <Text color={MUTED}>{BETWEEN}</Text> : null}
      {status ? <Text color={STATUSES[status]?.color ?? MUTED} bold={status !== 'idle'}>{statusText(status)}</Text> : null}
      {parts.map((part, i) => (
        <Box key={part.label} flexDirection="row">
          {account || model || status || i > 0 ? <Text color={MUTED}>{BETWEEN}</Text> : null}
          <Text color={part.label === 'C' ? MUTED : ROSE}>{part.label} </Text>
          <Text color={part.percent === null ? MUTED : colorFor(part.percent)}>{percentOf(part)}</Text>
          {part.detail ? <Text color={MUTED}> ({part.detail})</Text> : null}
        </Box>
      ))}
      {age ? <Text color={MUTED}>{BETWEEN}</Text> : null}
      {age ? <Text color={WHITE}>{age}</Text> : null}
      {age ? <Text color={ROSE}>{AGO}</Text> : null}
    </Box>
  )
}

export const register: Register = (on, options) => {
  accountForm = typeof options.account === 'string' ? options.account : 'short'
  configPath = undefined
  configMtime = undefined
  account = undefined
  shownId = undefined
  known = undefined
  untaken = []
  engineRead = ''
  loginRead.clear()
  readingId = undefined
  readingAt = undefined
  pending = []
  looks = 0
  probe = undefined
  canProbe = true
  current = EMPTY
  last = ''
  settingEffort = undefined
  lastText = ''
  hintWidth = 0
  isBelow = false
  timers.forEach(t => t.cancel())
  timers = []
  isInteractive = false
  beatAt = undefined
  syncedAt = undefined
  statusAt = undefined
  lastLook = Promise.resolve()
  isLooking = false
  nextLook = undefined
  signalPath = undefined
  isWatched = false
  signals = 0
  proof?.cancel()
  proof = undefined
  callOff()
  isNotifying = options.notifications === true
  isTelling = false
  facts = {}
  turnAt = 0
  endedAt = 0
  inputAt = undefined
  leftWork.clear()
  heard = undefined
  noticeId = undefined
  isAskShown = false
  canSend = true

  on('session.start', async ($, e, next) => {
    timers.forEach(t => t.cancel())
    timers = []
    // A box shares the settings, and its host tells of it already.
    isTelling = isNotifying && e.isInteractive && !(await $.env.get('AGENT_BOX_LINKS').catch(() => undefined))
    await ask($, ALL) // a failed read keeps the line on screen, and the loop still starts
    isInteractive = e.isInteractive
    if (isInteractive) arm($, await $.clock.now())
    return next(e)
  })

  // The engine watches the files that tell of a change here for as long as the session lives. The hooks beneath go
  // first, and wait for no look. A conversation resumed, cleared or compacted has another context, maybe another model.
  on('classic.SessionStart', async ($, e, next) => {
    const result = await next(e)
    if (e.source !== 'startup') void ask($, ALL)
    const paths = await pathsToWatch($)
    if (paths.length === 0) return result
    proof?.cancel()
    proof = $.clock.after(PROOF_MS, () => void prove($).catch(() => {}))
    return { ...result, watchPaths: [...new Set([...(result.watchPaths ?? []), ...paths])] }
  })

  on('classic.FileChanged', ($, e, next) => {
    void hearFile($, e.file_path).catch(() => {})
    return next(e)
  })

  // The model and the effort that the settings give it, once the hooks beneath are done with the change.
  on('classic.ConfigChange', async ($, e, next) => {
    const result = await next(e)
    void ask($, ['head'])
    return result
  })

  on('classic.PostModelSwitch', async ($, e, next) => {
    const result = await next(e)
    void ask($, ['head'])
    return result
  })

  // The status as it changes (a prompt sent, a turn over), drawn at once rather than at the next look.
  // The hooks beneath hear it first: the look, which may ask for the session's children, holds none of them back.
  on('session.state', async ($, e, next) => {
    if (isTelling) hear($, e)
    const result = await next(e)
    await lookAtStatus($, e.status).catch(() => {})
    return result
  })

  on('session.end', ($, e, next) => {
    callOff()
    closeAsk($)
    facts = {}
    leftWork.clear()
    heard = undefined
    // After `/clear` or `/resume` the process goes on with another conversation, and no `session.start`
    // comes for it: the loop goes on too, and the context shows again with that conversation's own.
    if (e.reason === 'clear' || e.reason === 'resume') {
      void show($, { context: null }).catch(() => {})
      return next(e)
    }
    isTelling = false
    isInteractive = false
    proof?.cancel()
    looks++ // a look still going writes nothing after the end
    timers.forEach(t => t.cancel())
    timers = []
    return next(e)
  })

  // What the notifications tell, written down as it comes; `session.state` says when to tell it.
  if (isNotifying) {
    on('prompt.submit', ($, e, next) => {
      if (e.origin.kind === 'composer') noteInput($)
      if (e.origin.kind === 'task-notification') endedIn(e.text).forEach(id => leftWork.delete(id))
      // A prompt to an idle session, which comes before its `busy`, starts other work; one written during a turn adds to it.
      const isPerson = e.origin.kind === 'composer' || e.origin.kind === 'bridge' || e.origin.kind === 'channel'
      if (isPerson && (heard === undefined || heard.status === 'idle')) leftWork.clear()
      return next(e)
    })

    on('turn.start', async ($, e, next) => {
      if (e.agentId === undefined) {
        callOff()
        facts = {}
        turnAt = await $.clock.now()
      }
      return next(e)
    })

    on('turn.complete', async ($, e, next) => {
      if (e.agentId === undefined) {
        facts.ended = { reason: e.reason, durationMs: e.durationMs, isEmpty: e.answer === '' }
        endedAt = await $.clock.now()
      }
      return next(e)
    })

    on('classic.StopFailure', ($, e, next) => {
      if (e.agent_id === undefined) facts.error = e.error
      return next(e)
    })

    // Only the result names the task, and tells of a command moved to the background halfway. What a subagent leaves is its own.
    on('tool.call', async ($, e, next) => {
      const answer = await next(e)
      const id = e.agentId === undefined ? taskIn(e.tool, answer.result) : undefined
      if (id !== undefined && e.tool === 'TaskStop') leftWork.delete(id)
      else if (id !== undefined) leftWork.add(id)
      return answer
    })

    // A subagent's prompts count too: the person has to answer them. A question asks for permission like any tool.
    on('classic.PermissionRequest', ($, e, next) => {
      const isQuestion = e.tool_name === 'AskUserQuestion'
      facts.question = isQuestion ? questionOf(e.tool_input) : undefined
      facts.tool = isQuestion ? undefined : toolOf(e.tool_name, e.tool_input)
      return next(e)
    })
  }

  // Each request to the model: main's names the effort it is sent at (after any downgrade for the
  // model), and every response, a subagent's too, is a new reading of the windows.
  // The request goes out under the login on disk as it starts, so its response reads that account's windows.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined) void show($, { effort: effortName(e.effort) }).catch(() => {})
    const startedAt = await $.clock.now()
    const id = idOf(await activeAccount($).catch(() => account))
    // Among the requests out as soon as its account is known: a change of login seen from here on marks it.
    const request = { id, isMixed: pending.some(other => other.id !== id) }
    mix(id)
    pending.push(request)
    // Null when no response came; undefined when `next` threw or the turn was cut, which end here too.
    let stopReason: string | null | undefined
    try {
      const result = yield* next(e)
      stopReason = result.stopReason
      return result
    } finally {
      pending.splice(pending.indexOf(request), 1)
      const isReading = typeof stopReason === 'string' && !request.isMixed
      if (isReading) {
        readingAt = id === readingId ? Math.max(readingAt ?? 0, startedAt) : startedAt
        readingId = id
      } else if (request.isMixed || stopReason === undefined || id !== readingId) {
        // Its headers, or another's, may or may not have replaced the windows the engine holds: no one's until a response.
        readingId = undefined
        readingAt = undefined
      }
      const at = readingAt
      void (async () => {
        const isAnswered = typeof stopReason === 'string'
        const [usage, now] = await Promise.all([isAnswered ? $.session.usage().catch(() => undefined) : undefined, $.clock.now()])
        // The context moves with each request of a long turn; `session.measure` comes only after it.
        const context = usage !== undefined && e.agentId === undefined ? contextOf(usage.context) : null
        if (context) await show($, { context }).catch(() => {})
        // The login on disk first, as the loop would: a response never waits for the loop to name its account.
        await signedIn($)
        // With no response there is nothing new read, and the windows are as old as they were. Nor is there when
        // the login changed just before the end, which only this look at it finds.
        if (usage !== undefined && isReading && readingOwner() === id) {
          const limits = windowsOf(usage.rateLimits, at)
          engineRead = JSON.stringify([id, limits])
          hold(id, { limits, readAt: now })
        }
        await ask($, ['account'])
        revive($, now)
      })().catch(() => {})
    }
  })

  // `/effort max`: the line shows the new level as soon as it is set, saved or for this session only.
  on('command.run', { command: 'effort' }, async ($, e, next) => {
    const result = await next(e)
    const effort = effortOfCommand(e.args, result.text)
    if (effort) await show($, { effort }).catch(() => {})
    return result
  })

  on('session.measure', async ($, e, next) => {
    revive($, await $.clock.now())
    // The context alone: this may come before a change of login is seen. The loop takes the windows, after it looks.
    const context = contextOf(e.context)
    if (context) await show($, { context })
    return next(e)
  })

  // Bottom right, beside the mode label, when the row has room for the whole line; what is beneath
  // (the engine's mode labels, another plugin's switch) stays after it.
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const [data, , now, beneath] = await Promise.all([read($, line), read($, tick), $.clock.now(), next(e)])
    revive($, now)
    const view = viewOf(data, now)
    if (isEmpty(view)) {
      place($, false)
      return beneath
    }
    const hasBeneath = e.props.modes.length > 0 || !isBlank(beneath)
    const width = roomNeeded(view) + (hasBeneath ? widthOfNode(beneath, e.props.modes) + SEPARATOR.length : 0)
    const fits = width <= roomOf(e)
    place($, fits)
    if (!fits) return beneath

    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="row">
        {draw($, e, view)}
        {hasBeneath ? <Text color={MUTED}>{SEPARATOR}</Text> : null}
        {beneath}
      </Box>
    )
  })

  // Where the footer has no room (a long hint, a narrow terminal): one row right above the prompt.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || isBelow) return next(e)
    const [data, , now, beneath] = await Promise.all([read($, line), read($, tick), $.clock.now(), next(e)])
    revive($, now)
    const view = viewOf(data, now)
    if (isEmpty(view)) return beneath

    const { Box } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {beneath}
        <Box key="usage-line" width={e.props.bodyColumns} justifyContent="flex-end">
          {draw($, e, view)}
        </Box>
      </Box>
    )
  })

  // The hint line after the mode label ("(shift+tab to cycle)", "esc to interrupt", messages): its width
  // tells the footer how much room is left for the line.
  on('ui.render', { component: 'PromptHint' }, ($, e, next) => {
    if (e.surface === 'terminal') {
      const width = widthOf(e.props.hint)
      if (width !== hintWidth) {
        hintWidth = width
        $.ui.invalidate('ui.render')
      }
    }
    return next(e)
  })
}
