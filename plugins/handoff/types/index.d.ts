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
  /** The lines that each one had at that reading; none when the engine did not say it. Later the answers of the user go in the file. */
  lines?: Record<string, number>
}

/** What was in the context at the first prompt of a conversation, before any response: tokens, as the engine estimates them. */
export type Loaded = {
  total: number
  /** By the engine's name of each category, such as `system_prompt`. */
  parts: Record<string, number>
  /** The part of that which each plugin takes with its skills and its MCP tools, and how many of both there are. */
  plugins: Record<string, number>
  skills: number
  tools: number
}

/** What the session reports need that a reload of the plugin would forget. Sizes in tokens. */
export type Report = {
  loaded?: Loaded
  /** The usage when the conversation began, and the account it is of; no windows until one is known. */
  usage?: { account: string; windows: { kind: string; percent: number; resetsAt?: number }[]; cost?: number }
  /** A run of the handoff skill whose text no response has yet: the whole context before it, and the last response of then. */
  skill?: { before: number; at?: number }
  /** What the text of the skill, and the prompt with it, added. */
  skillTokens?: number
  /** Whether the skill ran to resume a handoff. */
  isResume?: true
  /**
   * The start report, once shown: the size that the session started with, and that of the handoffs. With all of them read, it is
   * the one of the report, and `read` what they added; else the report came late, and it is what is known of the start.
   */
  started?: { tokens: number; handoffs: number; bytes: number; facts: number; read?: number }
  /** The last response when the skill ran to write a handoff, or when a call wrote one without that. */
  closing?: number
  /** The handoff of the last end report, and when it had changed. */
  ended?: string
  isCompacted?: true
}

/** The notices of background tasks that did not enter a session that closed, until whoever goes on is told of them. */
export type Ended = {
  /** The last ones, each cut when it is very long. */
  last: string[]
  /** How many came before those, and the files with their output. */
  more: number
  files: string[]
}

declare module 'claude-code' {
  interface PluginState {
    handoff: { start: Start; report: Report; ended: Ended }
  }
}
