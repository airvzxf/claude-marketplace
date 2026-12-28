// When a session may go on alone: clear itself and resume its own handoff. Kept apart from the engine
// so it can be tested alone. Every doubt ends in "stop": the person then goes on by hand, as without this.

import { section } from './guard'
import { type Quota, usedOf } from './quota'

export type Facts = {
  /** The session's own open handoff, when there is one. */
  handoff?: { path: string; mtimeMs: number; text: string }
  /** The last turn of the main loop: when its prompt entered, and how it ended. */
  turn?: { startedAt: number; reason?: string }
  /** When a file other than a handoff was last edited. */
  lastEditAt?: number
  /** Background work still alive when the turn stopped. */
  background: number
  /** The text in the prompt box. */
  draft: string
  /** Sessions this process started alone since the person last wrote. */
  rotations: number
  maxRotations: number
  /** The "Next step" of the handoff the last rotation resumed. */
  previousStep?: string
  /** How close the account is to a usage limit; undefined when it is not known. */
  quota?: Quota
}

export type Decision =
  | { action: 'none' }
  /**
   * `isCheckIn`: the person is expected to look at the work, as it reached the sessions that it may do without them, whatever
   * stopped the last one, or as its next step is the same as before.
   */
  | { action: 'stop'; path: string; reason: string; isCheckIn: boolean }
  | { action: 'hold'; path: string; quota: Quota }
  | { action: 'rotate'; path: string; step: string }

/** The header line `- Continue alone: yes | no (<why>)`; undefined when missing. */
export function continueAlone (text: string): { yes: boolean; why: string } | undefined {
  const head = text.split('\n## ')[0] ?? ''
  const value = /^- Continue alone:(.*)$/m.exec(head)?.[1]?.replace(/[*`]/g, '').trim()
  if (value === undefined) return undefined
  const yes = /^yes\b/i.test(value) && !value.includes('|')
  return { yes, why: yes ? '' : value.replace(/^no\b[\s:,.;—-]*/i, '').replace(/^\((.*)\)\.?$/, '$1') }
}

/** What the next step is when the header says `- Next step serves: nothing, <what>`; undefined when it serves the request or the line is missing. */
export function offGoal (text: string): string | undefined {
  const head = text.split('\n## ')[0] ?? ''
  const value = /^- Next step serves:(.*)$/m.exec(head)?.[1]?.replace(/[*`]/g, '').trim() ?? ''
  // A model may fill in both choices: a quote of the request, then `| nothing (...)`. The doubt stops.
  const what = /(?:^["“«]?|["”»]\s*\|\s*)(?:nothing|none|nada)\b[\s:,.;–—-]*(.*)$/i.exec(value)?.[1]
  return what?.replace(/["”»]$/, '').replace(/^\((.*)\)\.?$/, '$1')
}

/** A next step that opens by waiting on a question ("After Q1", "Blocked: Q1"), in the languages seen; one that only names it goes on. */
const WAITS = /^[\W_]*(?:(?:after|once|when|wait(?:s|ing)?|tras|después de|cuando|esper(?:a|ar|ando))\s[^.:;,\n]*|(?:blocked|bloquead[oa])\b[^.;,\n]*)\bQ\d+\b/i

export function decide (f: Facts): Decision {
  const { handoff, turn } = f
  // A handoff older than the last prompt belongs to a turn already left behind: the person went on here.
  if (!handoff || !turn || handoff.mtimeMs < turn.startedAt || turn.reason === 'aborted') return { action: 'none' }
  const stop = (reason: string, isCheckIn = f.rotations >= f.maxRotations): Decision => ({ action: 'stop', path: handoff.path, reason, isCheckIn })
  if (turn.reason !== 'answer') return stop(`the turn ended with: ${turn.reason ?? 'no answer'}`)
  const alone = continueAlone(handoff.text)
  if (!alone) return stop('the handoff does not say whether the work can continue alone')
  if (!alone.yes) return stop(alone.why || 'the handoff needs you')
  const aside = offGoal(handoff.text)
  if (aside !== undefined) return stop(`the next step is not part of what you asked for${aside ? `: ${aside}` : ''}`)
  const step = section(handoff.text, 'Next step')
  if (!step) return stop('the handoff has no next step')
  if (WAITS.test(step)) return stop('the next step depends on an open question')
  if (f.lastEditAt !== undefined && f.lastEditAt > handoff.mtimeMs) return stop('files changed after the handoff was written')
  if (f.background > 0) return stop(`${f.background} background task(s) still running`)
  const isSpent = f.quota?.level === 2
  // A session that had to close for the usage may have done nothing of its step: that is no loop.
  if (step === f.previousStep && !isSpent) return stop('the next step is the same as in the previous handoff', true)
  if (f.rotations >= f.maxRotations) return stop(`${f.rotations} session(s) in a row without you`)
  if (f.draft.trim()) return stop('there is text in the prompt box')
  if (f.quota && isSpent) {
    return f.quota.window.resetsAt === undefined ? stop(`the ${usedOf(f.quota)}`) : { action: 'hold', path: handoff.path, quota: f.quota }
  }
  return { action: 'rotate', path: handoff.path, step }
}

/** The origins of a prompt that a person wrote, here or from another device. */
export const isPerson = (kind: string) => kind === 'composer' || kind === 'bridge' || kind === 'channel'
