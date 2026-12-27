/**
 * What tells the size a session started with, in tokens: its first response, plus what reading the handoffs that it claimed
 * added. Without a handoff read it only has the first response; empty before that one, and after a compaction.
 */
export type Start = {
  /** The context of the first response: until a handoff is read, the smallest one seen. */
  first?: number
  /** What the readings that are over added. */
  added: number
  /** The context when the reading in progress began; none when they are all over. */
  open?: number
  /** The furthest line read of each claimed handoff, by the name of its file; 0 when the engine did not say the lines. */
  read: Record<string, number>
}

declare module 'claude-code' {
  interface PluginState {
    handoff: { start: Start }
  }
}
