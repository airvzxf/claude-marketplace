import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderNode, RenderViewport, SessionContextUsage, SessionState } from 'claude-code'

import type { Account, Limit, Line } from '../types'
import { AGO, BETWEEN, MUTED, WHITE, ROSE, SHELLS, STATUSES, accountName, accountOf, colorFor, percentOf, effortName, effortOfCommand, isEmpty, mergeLimits, modelName, roomNeeded, statusOf, statusText, textOf, viewOf, widthOf, windowsOf } from './format'
import type { View } from './format'
import { aloneWaitMs, bodyOf, briefOf, closeCommand, endNotice, endedIn, handoffFolder, nameIn, projectOf, questionOf, sendCommand, taskIn, toolOf, waitNotice } from './notify'
import type { Ended, Notice } from './notify'

const EMPTY: Line = { account: '', model: '', effort: '', status: '', context: null, limits: [] }
const line = atom({ plugin: 'usage-line', key: 'line' } as const, EMPTY)
const tick = atom({ plugin: 'usage-line', key: 'tick' } as const, 0) // redraws the countdowns

const SYNC_MS = 2000
const TICK_MS = 1000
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
// Whether a person is at the prompt (the loop runs for them alone), the loop's last beat, and when the
// line's figures were last read; one read at a time, so a slow one never piles up behind the next.
let isInteractive = false
let beatAt: number | undefined
let syncedAt: number | undefined
let isSyncing = false
// How the line names the account: `full`, `short` or `none` (the `account` option).
let accountForm = 'short'
// The login record, the account it held at its last change, and that change's time: the record is read
// again only when it changes, as when another login is put in its place.
let configPath: string | undefined
let configMtime: number | undefined
let account: Account | undefined
// The account whose windows the line shows ('' with no login record), undefined before the first look.
let shownId: string | undefined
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
// Each account keeps its windows under its own keys; with no login record, the keys of no account.
const keyOf = (id: string, key: 'limits' | 'readAt') => (id ? `${key}:${id}` : key)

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
async function look ($: EngineInterface, state?: SessionState['status']) {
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

/**
 * Merges a reading into what this session and the shared store hold, each window at its newest, and
 * stores the result when it adds to the store. Every session settles on the same windows this way: a
 * stale reading never overwrites a newer one, and one that lacks a window keeps the known one.
 */
async function remember ($: EngineInterface, id: string, reading: Limit[], readAt?: number) {
  const [saved, savedAt] = await Promise.all([$.store.get(keyOf(id, 'limits')), $.store.get(keyOf(id, 'readAt'))])
  const stored = Array.isArray(saved) ? (saved as Limit[]) : []
  // Only the account shown has its windows on the line: another's are kept for when it is back.
  const isShown = id === shownId
  const limits = mergeLimits(stored, isShown ? current.limits : [], reading)
  // When any session last had a response, and so the windows a reading: the latest of them all.
  const storedAt = typeof savedAt === 'number' ? savedAt : undefined
  const times = [storedAt, isShown ? current.readAt : undefined, readAt].filter((t): t is number => t !== undefined)
  const latest = times.length > 0 ? Math.max(...times) : undefined
  if (isShown) await show($, latest === undefined ? { limits } : { limits, readAt: latest })
  if (JSON.stringify(limits) !== JSON.stringify(stored)) await $.store.set(keyOf(id, 'limits'), limits)
  if (latest !== undefined && latest !== storedAt) await $.store.set(keyOf(id, 'readAt'), latest)
}

/**
 * Looks at the login on disk: another account there than the one shown puts that one's windows on the
 * line at once (what this or another session read for it, or what its login record keeps), never the
 * windows of the account before.
 */
async function follow ($: EngineInterface) {
  const active = await activeAccount($).catch(() => account)
  const id = idOf(active)
  const name = accountName(active?.email ?? '', accountForm)
  // At every look, not only when the line changes account: a request may start under a login that is put
  // on disk and replaced between two looks.
  mix(id)
  if (readingId !== id) {
    readingId = undefined
    readingAt = undefined
  }
  if (id !== shownId) {
    shownId = id
    await show($, { account: name, limits: [], readAt: undefined })
  } else {
    await show($, { account: name })
  }
  await remember($, id, active?.usage?.limits ?? [], active?.usage?.readAt)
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
async function measure ($: EngineInterface) {
  const owner = readingOwner()
  const at = readingAt
  const usage = await $.session.usage()
  const context = contextOf(usage.context)
  if (context) await show($, { context })
  if (owner !== undefined && owner === readingOwner()) await remember($, owner, windowsOf(usage.rateLimits, at))
}

/**
 * Brings the whole line up to date. Each part is read on its own: one that fails (the usage not
 * ready yet) never keeps the account from following the login, nor the others from their own reads.
 */
async function sync ($: EngineInterface) {
  if (isSyncing) return
  isSyncing = true
  try {
    syncedAt = await $.clock.now()
    await follow($).catch(() => {})
    await head($).catch(() => {})
    await measure($).catch(() => {})
    await look($).catch(() => {})
  } finally {
    isSyncing = false
  }
}

/** Redraws when the countdown's text changes: every second when it shows seconds, every minute when minutes. */
async function countdown ($: EngineInterface, now: number) {
  const text = textOf(viewOf(current, now))
  if (text === lastText) return
  lastText = text
  await update($, tick, n => n + 1)
}

/** One beat of the loop: the countdown each second, the line's figures every two. */
async function beat ($: EngineInterface) {
  const now = await $.clock.now()
  beatAt = now
  await countdown($, now).catch(() => {})
  if (syncedAt === undefined || now - syncedAt >= SYNC_MS) await sync($)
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
  isSyncing = false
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
    await sync($).catch(() => {}) // a failed read keeps the line on screen, and the loop still starts
    isInteractive = e.isInteractive
    if (isInteractive) arm($, await $.clock.now())
    return next(e)
  })

  // The status as it changes (a prompt sent, a turn over), drawn at once rather than at the next look.
  // The hooks beneath hear it first: the look, which may ask for the session's children, holds none of them back.
  on('session.state', async ($, e, next) => {
    if (isTelling) hear($, e)
    const result = await next(e)
    await look($, e.status).catch(() => {})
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
        const [usage, now] = await Promise.all([isReading ? $.session.usage() : undefined, $.clock.now()])
        // The login on disk first, as the loop would: a response never waits for the loop to name its account.
        await follow($).catch(() => {})
        // With no response there is nothing new read, and the windows are as old as they were. Nor is there when
        // the login changed just before the end, which only this look at it finds.
        if (usage !== undefined && readingOwner() === id) await remember($, id, windowsOf(usage.rateLimits, at), now)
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
