import type { EngineInterface, Register } from 'claude-code'

import { ask, begin, callOf, close, endOf, enter, finish, hear, layout, phaseAfter, reportOf, settle, stoppedIn, taskOf, tasksIn, tell, textOf, wake } from './report'
import type { Call, Log, Phase, Piece, Span } from './report'

// The longest that the end of a text waits for its report to be stored above it, or a compaction for the saved reports to be read.
const WAIT_MS = 250
// How many of the last saved reports are read to find one to go on from.
const SAVED = 20

const STYLES: Record<Piece['tone'], { color?: string; dimColor?: boolean }> = {
  mark: { color: 'suggestion' },
  dim: { dimColor: true },
  bad: { color: 'error' }
}

let log: Log | undefined
// The accounting is done one piece at a time, in the order of the events: none of them waits for it.
let queue: Promise<unknown> = Promise.resolve()
// The prompt that starts the next turn: when it was sent, and whether the person wrote it.
let prompt: { at: number; isPerson: boolean } | undefined
// The calls of the main loop now going on, by id.
const running = new Map<string, Call>()

/** Does a piece of the accounting with the time of this call, after those asked for before. Never rejects. */
function account ($: EngineInterface, work: (now: number) => unknown): Promise<unknown> {
  queue = Promise.all([$.clock.now(), queue]).then(([now]) => work(now)).catch(() => {})
  return queue
}

/**
 * The accounts of the conversation now open: those at hand, or from its last saved report, or from `at`, when it begins. None
 * where nothing draws.
 */
async function follow ($: EngineInterface, at?: number) {
  const [id, surfaces] = await Promise.all([$.session.id(), $.session.surfaces()])
  if (surfaces.length === 0) log = undefined
  else if (log?.id !== id) {
    const rows = await $.session.messages({ name: 'timestamp.report', last: SAVED }).catch(() => [])
    const last = 'deny' in rows ? undefined : rows.flatMap(row => reportOf(row.data) ?? []).at(-1)
    const from = last?.at ?? at
    log = from === undefined ? undefined : begin(id, from, last)
  }
  return log
}

/** Writes the report of the stretch that ends now, if there is one. Resolves once its row is stored, and never rejects. */
function report ($: EngineInterface, isEnd = false): Promise<unknown> {
  let row: Promise<unknown> | undefined
  return account($, now => {
    const data = log && tell(log, now, isEnd)
    if (data === undefined) return
    row = $.session.append({ message: { type: 'system', name: 'timestamp.report', content: [{ type: 'text', text: textOf(data) }], data } })
  }).then(() => row).catch(() => {})
}

/** Waits for something to be done, up to WAIT_MS. */
async function settled ($: EngineInterface, work: Promise<unknown>) {
  let timer: { cancel: () => void } | undefined
  await Promise.race([work, new Promise<void>(resolve => { timer = $.clock.after(WAIT_MS, resolve) })]).catch(() => {})
  timer?.cancel()
}

export const register: Register = (on, options) => {
  log = undefined
  queue = Promise.resolve()
  prompt = undefined
  running.clear()

  on('ui.render', { plugin: 'timestamp', component: 'report' }, ($, e, next) => {
    const saved = reportOf(e.props.data)
    if (saved === undefined) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const rows = layout(saved, e.viewport?.columns ?? 80)
    return (
      <Box flexDirection="column">
        {(options.detail === 'line' ? rows.slice(0, 1) : rows).map((pieces, i) => (
          <Text key={String(i)} wrap="truncate-end">{pieces.map(({ text, tone }) => <Text {...STYLES[tone]}>{text}</Text>)}</Text>
        ))}
      </Box>
    )
  })

  if (options.detail === 'off') return

  // The time before a turn counts from the prompt, and the hooks of a prompt take time before its turn starts.
  on('prompt.submit', ($, e, next) => {
    const { kind } = e.origin
    const tasks = kind === 'task-notification' ? tasksIn(e.text) : []
    void account($, now => {
      if (e.turnId === undefined) prompt = { at: now, isPerson: kind === 'composer' || kind === 'bridge' }
      tasks.forEach(id => log && finish(log, id, now))
    })
    return next(e)
  })

  // Each turn looks at which conversation is open: neither `/clear` nor a jump made by another plugin raises `session.start`.
  on('turn.start', ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    void account($, async now => {
      const { at, isPerson } = prompt ?? { at: now, isPerson: false }
      prompt = undefined
      const open = await follow($, at)
      if (open) wake(open, at, isPerson)
    })
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)
    let phase: Phase | undefined = 'API wait'
    let told: number | undefined // the block of text that has its report
    let row: Promise<unknown> | undefined // that report, until it is stored
    void account($, async now => {
      const open = log ?? await follow($, now) // none yet after a load in the middle of a turn
      if (open) enter(open, 'API wait', now)
    })
    const stream = next(e)
    try {
      for await (const chunk of stream) {
        // A text enters the conversation when its block ends, so that is all that ever waits for the report above it.
        if (row !== undefined && !(chunk.kind === 'text' && chunk.index === told)) {
          await settled($, row)
          row = undefined
        }
        const after = phaseAfter(chunk.kind, phase)
        if (after !== phase) {
          phase = after
          void account($, now => log && enter(log, after, now))
        }
        if (chunk.kind === 'text' && chunk.index !== told && /\S/.test(chunk.text)) {
          told = chunk.index
          // One stored too late for its own text is not to be taken for that of the next.
          const mine: Promise<unknown> = report($).then(() => { if (row === mine) row = undefined })
          row = mine
        }
        yield chunk
      }
      return await stream.result
    } finally {
      if (phase !== undefined) void account($, now => log && enter(log, undefined, now))
    }
  })

  on('tool.call', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    const call = callOf(e.tool, e)
    running.set(e.tool_use_id, call)
    void account($, now => {
      call.from = now
      log?.calls.push(call)
    })
    let task: string | undefined
    let stopped: string | undefined
    try {
      const result = await next(e)
      task = taskOf(e.tool, result.result)
      stopped = stoppedIn(e.tool, result.result)
      call.end = endOf(call, result, task)
      return result
    } catch (err) {
      call.end = 'failed'
      throw err
    } finally {
      running.delete(e.tool_use_id)
      void account($, now => {
        if (log === undefined) return
        close(log, call, now, task)
        if (stopped !== undefined) finish(log, stopped, now)
      })
    }
  })

  on('tool.check', ($, e, next) => {
    const call = running.get(e.tool_use_id ?? '')
    if (call !== undefined) call.isJudged = true
    return next(e)
  })

  on('tool.run', ($, e, next) => {
    const call = running.get(e.tool_use_id)
    if (call !== undefined) {
      call.isRun = true
      void account($, now => log && settle(log, call, now))
    }
    return next(e)
  })

  // The request names the tool and not the call: it is one that the engine has judged and that has not run.
  on('classic.PermissionRequest', ($, e, next) => {
    if (e.agent_id === undefined) {
      const calls = [...running.values()].filter(call => call.name === e.tool_name && call.isJudged && !call.isRun)
      void account($, now => log && ask(log, e.tool_name, calls, now))
    }
    return next(e)
  })

  on('session.state', ($, e, next) => {
    void account($, now => log && hear(log, e.status === 'waiting' && e.waitingFor === 'permission prompt', now))
    return next(e)
  })

  // One made ahead of time goes on beside the work: nobody waits for it.
  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined || e.trigger === 'precompute') return next(e)
    const span: Span = { name: 'Compacting', from: 0 }
    // The saved reports cannot be read once it is done, and after a resume no turn may have read them yet. With none, there is
    // nothing to go on from: a conversation begins with a prompt.
    await settled($, account($, async now => {
      span.from = now
      const open = await follow($)
      open?.spans.push(span)
    }))
    try {
      return await next(e)
    } finally {
      void account($, now => (span.to = now))
    }
  })

  on('turn.complete', async ($, e, next) => {
    const { agentId } = e
    if (agentId !== undefined) {
      void account($, now => log && finish(log, agentId, now))
      return next(e)
    }
    const row = report($, true)
    const result = await next(e)
    await settled($, row) // the prompt that follows at once would get above it
    return result
  })
}
