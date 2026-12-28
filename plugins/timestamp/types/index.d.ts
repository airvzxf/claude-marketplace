/**
 * One line of a report: what took the time (`Thinking`, `Shell #1`, `Read ×3`), for how long, what it was, and
 * how it ended, when that is worth telling (`failed`, `in the background`); `isBad` for an error or a refusal.
 */
export type Line = { name: string; ms: number; detail?: string; note?: string; isBad?: true }

/**
 * A report, as it is saved with its row: when it was written (ms since the epoch), how long after the one before
 * (absent on the first of a conversation) and after the conversation began, and where the time since the one before went.
 */
export type Report = { at: number; sinceMs?: number; totalMs: number; lines: Line[] }

declare module 'claude-code' {
  interface PluginComponents {
    // `data` is a Report only where this version wrote it: it comes back from a file.
    timestamp: { report: { text: string; data?: unknown } }
  }
}
