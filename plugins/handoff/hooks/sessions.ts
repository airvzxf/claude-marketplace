import type { EngineInterface } from 'claude-code'
import { MINUTE_MS } from './quota'
import { isElsewhere, type Process } from './turns'

// The sessions of Claude Code on this machine, as it records them: one file each, named after its process. Here, as in `line.ts`,
// what takes `$` is a declared function: the engine follows it into no other out of the module's own file.

/** What a look at them found. */
export type Sessions = {
  /** The process of this session; undefined when it has no record. */
  own?: Process
  /** How many are open and may still spend, this one included. */
  count: number
  /** The ones at work, maybe this one too. */
  busy: Process[]
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** A JSON object; undefined when the text is not one. */
export function parsed (text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** Where Claude Code keeps its files: the folder of its sessions, and the login record, which is beside it unless it was moved. */
export async function configPaths ($: EngineInterface) {
  const moved = await $.env.get('CLAUDE_CONFIG_DIR')
  const home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? ''
  return { sessions: `${moved || `${home}/.claude`}/sessions`, login: `${moved || home}/.claude.json` }
}

/** Whether the process lives and is the one of the record, not a later one with its pid. */
export async function isRunning ($: EngineInterface, pid: string | number, startedAt: unknown): Promise<boolean> {
  const stat = await $.fs.read(`/proc/${pid}/stat`).catch(() => '')
  const started = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
  return started !== undefined && (startedAt === undefined || String(startedAt) === started)
}

/** Whether there is a /proc to ask. */
export async function hasProc ($: EngineInterface): Promise<boolean> {
  return $.fs.exists('/proc/self').catch(() => false)
}

/** The sessions open here that may still spend, and the ones at work. */
export async function lookAtSessions ($: EngineInterface, sessionId: string, now: number): Promise<Sessions> {
  const folder = (await configPaths($)).sessions
  const names = (await $.fs.list(folder).catch(() => []))
    .filter(entry => entry.kind === 'file' && /^\d+\.json$/.test(entry.name)).map(entry => entry.name) // the other files are secrets
  const found = await Promise.all(names.map(async name => {
    const text = await $.fs.read(`${folder}/${name}`).catch(() => '')
    return { pid: name.slice(0, -'.json'.length), session: parsed(text) }
  }))
  const own = found.find(({ session }) => session?.sessionId === sessionId)
  const canAsk = await hasProc($)
  const areOpen = await Promise.all(found.map(async ({ pid, session }) => {
    if (!session) return false
    if (session === own?.session) return true
    const age = now - Number(session.updatedAt ?? 0)
    if (session.status === 'idle' && age > 5 * MINUTE_MS) return false
    // A pid means nothing in another pid namespace, such as the one of a container that shares this folder.
    return canAsk && !isElsewhere(domainOf(own?.session), domainOf(session)) ? await isRunning($, pid, session.procStart) : age <= 60 * MINUTE_MS
  }))
  const open = found.filter((_, i) => areOpen[i])
  const busy = open.filter(({ session }) => session?.status === 'busy').map(processOf)
  return { count: Math.max(1, open.length), busy, ...own ? { own: processOf(own) } : {} }
}

const domainOf = (session: Record<string, unknown> | undefined) => typeof session?.pidDomain === 'string' ? { pidDomain: session.pidDomain } : {}
const processOf = ({ pid, session }: { pid: string; session?: Record<string, unknown> }): Process =>
  ({ pid: Number(pid), ...session?.procStart === undefined ? {} : { procStart: String(session.procStart) }, ...domainOf(session) })
