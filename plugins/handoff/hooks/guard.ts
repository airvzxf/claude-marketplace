// What the context guard decides, kept apart from the engine so it can be tested alone.

/** The limit that the context reached: 1 `warn`, 2 `hard`, 3 `largeWarn`, 4 `largeHard`; 0 when none. */
export type Level = 0 | 1 | 2 | 3 | 4
/** Sizes in tokens, 0 when off. With `largeHard` on, `hard` is only the limit of a small task. */
export type Limits = { warn: number; hard: number; largeWarn: number; largeHard: number }
export type Handoff = { path: string; title: string; ageMs: number }
export type OldHandoffs = { count: number; newest: Handoff }

export const DEFAULT_LIMITS: Limits = { warn: 100_000, hard: 150_000, largeWarn: 0, largeHard: 0 }
const DAY_MS = 24 * 3_600_000
/** Handoffs older than this are announced together, in one line. */
export const MAX_AGE_MS = 7 * DAY_MS
/** The name the skill gives a handoff. Only these count as old: a design document in the folder would be announced for ever. */
export const HANDOFF_NAME = /^\d{8}-\d{6}-[0-9a-f]{8}\.md$/

/** The handoffs folder of a working directory: every character but a letter or digit becomes `-`. */
export const projectSlug = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, '-')

/** Where the handoff skill's text names this session's folder; the mod fills it in. */
export const FOLDER_PLACEHOLDER = '@HANDOFF_FOLDER@'
/** Where it names whether the plugin goes on alone after a handoff: `on` or `off`. */
export const ALONE_PLACEHOLDER = '@HANDOFF_ALONE@'
/** The end of the step that does the work: where it says when an `agent-box` does it instead, or nothing. */
export const BOX_PLACEHOLDER = '@HANDOFF_BOX@'

/** The end of the point that says where the work stands: with boxes on, the session says there who does the step. */
export const WHO_PLACEHOLDER = '@HANDOFF_BOX_WHO@'
/** Before "open questions come before any work": when that is so. The sentence reads well also when nobody fills it in. */
export const QUESTIONS_PLACEHOLDER = '@HANDOFF_QUESTIONS@'
/** Before the first step of a resume: what the usage left allows, or nothing. */
export const QUOTA_PLACEHOLDER = '@HANDOFF_QUOTA@'
/** After what the lasting facts of a resumed handoff are: with books, that they are not all there. */
export const BOOK_PLACEHOLDER = '@HANDOFF_BOOK@'
/** After what a lasting fact is: with books, how to give it its topics. */
export const MARKS_PLACEHOLDER = '@HANDOFF_BOOK_MARKS@'

/** Said before the work starts: a small model that only reads the rule forgets it by the time it does the step. */
const WHO_RULE = `
   Say there too who writes the next step, a box or this session, and the
   condition of the list in point 6 that decides it.`
/** When every pause is for the user, the open questions of a resumed handoff come first. */
const QUESTIONS_FIRST_RULE = 'Without it,'
/** When a `yes` stopped for something else, such as the usage or a restart, they do so only in the other cases. */
const QUESTIONS_LATER_RULE = `Without it, look at \`Continue alone\` in the header of the handoff. A \`yes\`
   says that the work was going on by itself: what stopped it (the usage, a
   restart) was not a question, and the user who resumes it by hand has not
   asked for them. So ask now, as below, only those that the next step waits
   on or whose answer would change what it does. Carry the rest unchanged to
   the next handoff, while nobody answers them, and go to point 6.

   With a \`no\`, without that line in the header, or when the user asks for the
   questions when resuming,`
/** When a session that resumed a handoff gives the step to a box. How is in the skill of the `agent-box` plugin. */
const BOX_RULE = `

   Boxes are on in this session: when the main part of the step is code
   that fits in a clone of this repository, an \`agent-box\` writes it and
   this session directs. Give it to a box when all of this holds:
   - its main part is changing files of this repository;
   - it starts from the default branch of \`origin\`, or from a branch that
     already lives in that box;
   - its checks run inside a clone: no installing, desktop, hardware,
     services, accounts or other sessions;
   - it needs no answer from the user halfway.
   When one fails, do the step here. That it is quick is no reason to skip
   the box. Split a mixed step: the code in the box, the rest here, once
   you have read the branch. How to do it: the \`agent-box:agent-box\` skill,
   "Giving a task to a box yourself". When no box can do it (that skill is
   missing, the box is busy, does not open, fails or lacks a tool), do the
   step here and say so in the final summary.
   Until the chain is closed (branch not published, pull request open, CI
   red), the handoff names the box, the branch and the id of its session.`

/** What a session that resumes hears of the facts that are not in the handoff. */
const BOOK_RULE = `
   When its last lines say "Not here", the section has only the ones that
   the next step needs; the others are in the book that those lines name.
   The plugin hands them over before an action that touches their topic: a
   call refused with facts did not run. Read them all, then repeat it, or
   change it if one of them says so.`
/** The marks of the model; `book.ts` reads them. */
const MARKS_RULE = `

Give each new fact the topics it belongs to, so that the plugin hands it over
when an action touches one of them:

    - {agent-box, tests} <new fact>
    - topic agent-box: agent-box, caja, cajas, srt, podman*
    - tag F12, F20-F25: agent-box, tests

The first line is a new fact with its topics. The second one gives a topic all
the words that tell it in a command, a path or a sentence, in every language
you use here, and replaces the ones it had; a final \`*\` matches any ending.
The third one replaces the topics of facts that exist; \`tag F12: always\` puts
one in every handoff. The plugin takes these lines out of the handoff and into
its book, \`"$d"/facts/<name of the handoff>.md\`; the one of the handoff this
session resumed starts with the topics there are and their words. Leave
without a topic only what holds for any task: how the user works, what they
allow or forbid. A secret that got in is in the books too: delete its line in
each file of \`"$d"/facts/\` that has it, and tell the user that the plugin
does not trust a book edited by hand, and takes what it can from it and from
the ones before.

Write the handoff with the Write tool, not with a command, which would bring
the facts of every topic that it names.`

/**
 * The skill's text with the session's folder, quoted for single quotes in a shell, its mode, the rule of the boxes
 * when they are on, the one of the usage left, those of the fact book when it is on, and the one of the open questions,
 * which with `questionsLater` do not come first in a handoff that could go on alone; without a folder, its placeholder stays.
 */
export const fillSkill = (
  text: string, folder: string | undefined, alone: boolean, boxes = false, quota = '', book = false, questionsLater = false
) =>
  text.replaceAll(FOLDER_PLACEHOLDER, () => folder?.replaceAll("'", "'\\''") ?? FOLDER_PLACEHOLDER)
    .replaceAll(ALONE_PLACEHOLDER, alone ? 'on' : 'off')
    .replaceAll(WHO_PLACEHOLDER, boxes ? WHO_RULE : '')
    .replaceAll(QUESTIONS_PLACEHOLDER, questionsLater ? QUESTIONS_LATER_RULE : QUESTIONS_FIRST_RULE)
    .replaceAll(BOX_PLACEHOLDER, () => boxes ? BOX_RULE : '')
    .replaceAll(QUOTA_PLACEHOLDER, () => quota)
    .replaceAll(BOOK_PLACEHOLDER, () => book ? BOOK_RULE : '')
    .replaceAll(MARKS_PLACEHOLDER, () => book ? MARKS_RULE : '')

/** The words after `resume` in the skill's `Arguments:` line, none when it is empty; undefined when it asks for something else. */
export function resumeWords (text: string): string[] | undefined {
  const [mode, ...words] = (/^Arguments: `(.*?)`?$/m.exec(text)?.[1] ?? '').trim().split(/\s+/)
  return !mode || mode === 'resume' ? words : undefined
}

/** Whether a prompt runs this skill as `resume … --forced`, its arguments read as `resumeWords` does. */
export function isForcedResume (prompt: string): boolean {
  const [, args] = /^\s*\/(?:handoff:)?handoff[^\S\n]+(.*)/.exec(prompt) ?? []
  return Boolean(args && resumeWords(`Arguments: \`${args}\``)?.includes('--forced'))
}

/** The root of every project's handoffs: `$XDG_STATE_HOME/claude-handoffs`, else `~/.local/state/claude-handoffs`. */
export const handoffRoot = (xdgStateHome: string | undefined, home: string) =>
  `${xdgStateHome || `${home.replace(/[\\/]+$/, '')}/.local/state`}/claude-handoffs`

/**
 * The limits that count, of the four in the options; the others are 0. Those of a large task count only in their order, above
 * `hard`: a wrong one leaves what there is without them, never a stop at a size that nobody meant.
 */
export function limitsOf (options: Limits): Limits {
  const [warn, hard] = [Math.max(0, options.warn), Math.max(0, options.hard)]
  const largeHard = options.largeHard > hard ? options.largeHard : 0
  const largeWarn = options.largeWarn > hard && options.largeWarn < largeHard ? options.largeWarn : 0
  return { warn, hard, largeWarn, largeHard }
}

/** Whether a start is past the largest one, which counts only above the usual one. */
export const isPastLargest = (start: number, usual: number, largest: number) => usual > 0 && largest > usual && start > largest

/** How much the limits of a session go up: what its start is above the usual one, and no more past the largest one. */
export const riseOf = (start: number | undefined, usual: number, largest: number) =>
  usual > 0 && start !== undefined ? Math.max(0, (isPastLargest(start, usual, largest) ? largest : start) - usual) : 0

/**
 * The limits of a session, from the ones of the options: those that are on go up together by what its `start` is above the
 * `usual` one, so that the room to work stays the same. Without a start, or with `usual` at 0, they are the ones of the options.
 */
export function limitsFrom (limits: Limits, start: number | undefined, usual: number, largest: number): Limits {
  const rise = riseOf(start, usual, largest)
  const up = (limit: number) => limit > 0 ? limit + rise : limit
  return { warn: up(limits.warn), hard: up(limits.hard), largeWarn: up(limits.largeWarn), largeHard: up(limits.largeHard) }
}

/** The highest level whose limit is reached; a limit of 0 or less is off. */
export function levelOf (tokens: number, limits: Limits): Level {
  const isReached = (limit: number) => limit > 0 && tokens >= limit
  if (isReached(limits.largeHard)) return 4
  if (isReached(limits.largeWarn)) return 3
  if (isReached(limits.hard)) return 2
  return isReached(limits.warn) ? 1 : 0
}

const k = (tokens: number) => Math.floor(tokens / 1000)

/** The limit where every task stops, once the context is there: `hard`, or `largeHard` when it is on. */
const stopOf = (level: Level, limits: Limits) =>
  level === 4 ? limits.largeHard : level === 2 && !limits.largeHard ? limits.hard : undefined

/**
 * The note handed to the model the first time the context reaches a level. Nobody knows beforehand whether a task is large:
 * the model judges it at `hard`, by what is left of it. The words were tried with real models, and small changes of them
 * changed what the models did.
 */
export function modelNote (level: Level, tokens: number, limits: Limits): string {
  const size = `[context-guard] The main context is ~${k(tokens)}k tokens`
  const stop = stopOf(level, limits)
  if (stop) {
    return `${size}, past the ${k(stop)}k hard limit. ` +
      'Do not start the next task. If the task in progress needs only a few more steps, finish and validate it; ' +
      'otherwise stop at a clean point. Then run the handoff skill without asking, and tell the user to run /clear ' +
      "and type 'continue'. An explicit user instruction to stay in this session overrides this note."
  }
  if (level === 3) {
    return `${size}, past the ${k(limits.largeWarn)}k warning of a large task. Plan the handoff now: say in one line which is ` +
      'the next clean point of the task in progress (a part of it finished and checked; when its follow-up chain already began, ' +
      'the end of that chain), work only until there, and run the handoff skill without asking, and tell the user to run /clear ' +
      "and type 'continue'. Do it even if the task is not finished, unless a few more steps finish it: the handoff says what is " +
      `left. Do not start another task. The hard limit is ${k(limits.largeHard)}k. An explicit user instruction to stay in this ` +
      'session overrides this note.'
  }
  if (level === 2) {
    const warning = limits.largeWarn ? `, with a warning at ${k(limits.largeWarn)}k` : ''
    return `${size}, past the ${k(limits.hard)}k limit of a small task. From here on this session does only the task in ` +
      'progress: the next one is for a new session, also when the user asked for both in one prompt or list. Say in one line ' +
      'which task is in progress, which one is left for the new session, if any, and whether the one in progress is small or ' +
      'large, by what is left of it alone. Small (finished, or a few more steps finish it): finish and validate it. Large (more ' +
      `than that is left): go on with it here; this session has until ${k(limits.largeHard)}k${warning}. In both cases, as soon ` +
      'as it is finished and validated, with its follow-up chain, run the handoff skill without asking, and tell the user to run ' +
      "/clear and type 'continue'. An explicit user instruction to stay in this session overrides this note."
  }
  if (limits.hard && limits.largeHard) {
    return `${size} (warning at ${k(limits.warn)}k). Go on with the task in progress, and only with it: the next one is for a ` +
      'new session, also when the user asked for both in one prompt or list. Say in one line which task is in progress and which ' +
      'one is left for the new session, if any. As soon as the one in progress is finished and validated, with its follow-up ' +
      `chain, run the handoff skill. A small task should end before ${k(limits.hard)}k; a large one can go on until ` +
      `${k(limits.largeHard)}k. Delegate heavy reading to subagents that return short summaries.`
  }
  return `${size} (warning at ${k(limits.warn)}k). ` +
    'Keep going, but at the next task boundary (the current task finished and validated) run the handoff skill ' +
    'instead of starting the next task. Delegate heavy reading to subagents that return short summaries.'
}

/** The line shown to the person the first time a turn ends at a level; `rise` is how much the start of the session moved its limits. */
export function personNote (level: Level, tokens: number, limits: Limits, start = 0, rise = 0): string {
  const size = `Context ~${k(tokens)}k tokens`
  // Less than the thousand that the figures show would read "0k higher".
  const moved = k(rise) > 0 ? ` This session started at ~${k(start)}k, so its limits are ${k(rise)}k higher.` : ''
  const stop = stopOf(level, limits)
  if (stop) return `${size} (hard limit ${k(stop)}k). Run /handoff, then /clear and type: continue.${moved}`
  if (level === 3) return `${size} (warning of a large task: ${k(limits.largeWarn)}k). Plan a /handoff at its next clean point.${moved}`
  if (level === 2) {
    return `${size} (limit of a small task: ${k(limits.hard)}k). A small task ends here: run /handoff, then /clear and type: ` +
      `continue. A large one can go on until ${k(limits.largeHard)}k.${moved}`
  }
  return `${size} (warning at ${k(limits.warn)}k). Plan a /handoff at the end of the current task.${moved}`
}

/** Whether a start past the largest one is told: only when the notice, in thousands, would show it. */
export const isStartTold = (start: number, usual: number, largest: number) =>
  isPastLargest(start, usual, largest) && k(start) > k(largest)

/** What the model is told once, when the session started past the size where its limits stop going up. */
export const startNote = (start: number, largest: number) =>
  `[context-guard] This session started at ~${k(start)}k tokens with the handoff it resumed, past the ${k(largest)}k where its ` +
  'context limits stop going up with the start. This is not one of those limits: go on with the task as usual, and do not ' +
  'shorten, merge or retire any lasting fact because of this. Tell the user in one sentence of your final summary that the ' +
  `start passed ${k(largest)}k, so from now on each session of this work has less room before its limits.`

/** The line shown to the person for the same. */
export const startPersonNote = (start: number, largest: number) =>
  `Context: this session started at ~${k(start)}k tokens, past the ${k(largest)}k where its limits stop going up. Each session ` +
  'of this work now has less room; see maxStartTokens in /config.'

/** The rule every session gets, so the plugin works without a line in CLAUDE.md; `alone` when the plugin goes on by itself. */
export const boundaryRule = (alone: boolean) =>
  'Handoff rule (handoff plugin): at every task boundary, whatever the context size, run the handoff skill ' +
  'instead of starting the next task or asking the user what to do next; put that question in the handoff. ' +
  'A task boundary is when the task is finished and validated. A task includes its routine follow-up chain ' +
  '(commit, push, pull request, CI, merge, pull, tag or release and its CI): never hand off between its links. ' +
  'The handoff is the last file you write: any review of the work, and the changes it brings, come before it; then one ' +
  'final summary of the whole work. ' +
  (alone
    ? 'If the handoff says the work can continue alone, the plugin clears the session and resumes it by itself.'
    : 'Then tell the user to run /clear and type "continue".')

/** The first `# ` heading of a handoff, its title. */
export function titleOf (text: string): string {
  for (const line of text.split('\n')) {
    if (line.startsWith('# ')) return line.slice(2).trim()
  }
  return '(no title)'
}

/** Where a `## ` section's heading is and where the next one starts (the end without one); undefined when missing. */
export function boundsOf (lines: readonly string[], name: string): { start: number; end: number } | undefined {
  // A heading inside a code block is not one; with a block left open, no telling, so every heading counts.
  const isFence = (line: string) => /^\s*(```|~~~)[^`]*$/.test(line)
  const arePaired = lines.filter(isFence).length % 2 === 0
  let start = -1
  let inFence = false
  for (const [i, line] of lines.entries()) {
    if (arePaired && isFence(line)) inFence = !inFence
    if (inFence || !line.startsWith('## ')) continue
    if (start >= 0) return { start, end: i }
    if (line.trim() === `## ${name}`) start = i
  }
  return start < 0 ? undefined : { start, end: lines.length }
}

/** A `## ` section's text, without the blank lines around it; empty when missing. */
export function section (text: string, name: string): string {
  const lines = text.split('\n')
  const at = boundsOf(lines, name)
  return at ? lines.slice(at.start + 1, at.end).join('\n').replace(/^(\s*\n)+/, '').trimEnd() : ''
}

/** The line about the handoffs older than `MAX_AGE_MS`. */
function oldLine ({ count, newest }: OldHandoffs): string {
  const isOne = count === 1
  return `Not counted above: ${count} handoff${isOne ? '' : 's'} of this directory older than ${MAX_AGE_MS / DAY_MS} days, ` +
    `${isOne ? '' : 'the newest of them '}${newest.path} ("${newest.title}", ${Math.floor(newest.ageMs / DAY_MS)} days ago). ` +
    'If the user asks to continue or resume without naming a handoff, begin your reply with one sentence that ' +
    (isOne
      ? 'mentions it, also when you resume another one; never resume it, not even as the only one, unless the user picks it.'
      : 'mentions them, also when you resume another one; never resume any of them unless the user picks it.')
}

/**
 * The notice about the open handoffs of this folder: the recent ones (`found`), newest first, pointing at the
 * one the previous session of this Claude Code process left when it is among them, and the old ones in a last
 * line; undefined when there are none of either. With `questionsLater`, a handoff that could go on alone does not
 * start with its questions.
 */
export function handoffNotice (
  found: readonly Handoff[], previousSessionId: string | undefined, old?: OldHandoffs, questionsLater = false
): string | undefined {
  if (!found.length && !old) return undefined
  const sorted = [...found].sort((a, b) => a.ageMs - b.ageMs)
  const mine = previousSessionId
    ? sorted.find(h => h.path.endsWith(`-${previousSessionId.slice(0, 8)}.md`))
    : undefined
  const lines: string[] = []
  if (mine) {
    lines.push(
      `The previous session in this terminal left a handoff: ${mine.path} ("${mine.title}", ` +
      `${Math.floor(mine.ageMs / 60_000)} min ago). If the user asks to continue or resume, run the handoff ` +
      `skill with the arguments \`resume ${mine.path}\`.`)
  }
  const others = sorted.filter(h => h !== mine)
  if (others.length) {
    lines.push('Open handoffs from other sessions in this directory (resume one only if the user picks it, ' +
      'or if the user asks to continue and it is the only handoff listed here):')
    for (const h of others.slice(0, 5)) {
      lines.push(`- ${h.path} ("${h.title}", ${Math.floor(h.ageMs / 3_600_000)} h ago)`)
    }
  }
  lines.push('Do not read any handoff unless the user asks to continue. When resuming one, ask its open questions before ' +
    'doing any work' + (questionsLater
      ? ', unless its header says `Continue alone: yes`: then, only those that its next step waits on or whose answer would ' +
        'change it, and the rest if the user asks for them. Talk'
      : ', and talk') + ' to the user in the language the handoff is written in.')
  if (old) lines.push(oldLine(old))
  return lines.join('\n')
}
