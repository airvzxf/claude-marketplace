// What the second-opinion mod decides, kept apart from the engine so it can be tested alone.
import { commandsOf } from './shell'

/** What the mod knows about the prompt in progress. */
export type Turn = {
  /** ask.sh ran during this prompt (in the main loop or a subagent). */
  asked: boolean
  /** The model was already told once during this prompt, at a gate or at a stop. */
  told: boolean
  /** A project file was edited during this prompt. */
  worked: boolean
  /** Tool calls of the main loop during this prompt, those that handle a handoff apart. */
  calls: number
  /** A handoff was written during this prompt, with no project edit since: it closes the work, so nothing is asked after it. */
  closed: boolean
}

export const freshTurn = (): Turn => ({ asked: false, told: false, worked: false, calls: 0, closed: false })

/**
 * From how many tool calls a prompt that edited no project file has work behind its handoff: research, a plan, or
 * edits made from the shell. In 246 real handoffs without an edit, every one that went on to get an opinion had at least 5.
 */
export const WORK_CALLS = 5

/** The prompt did work that a handoff would close: project edits, enough tool calls, or a subagent's work. */
export const hasWork = (turn: Turn) => turn.worked || turn.calls >= WORK_CALLS

/** How much a finished tool call adds to `calls`. */
export function callsOf (tool: string, input: Record<string, unknown>): number {
  if (tool === 'Agent' || tool === 'Task') return WORK_CALLS
  return HANDOFFS.test(String(input.file_path ?? input.command ?? '')) || isHandoffSkill(tool, input) ? 0 : 1
}

export const DEFAULT_MODEL = 'gemini-4-neon-high'

/**
 * The models an option names, separated by spaces, as one argument string for ask.sh; `fallback` when it names
 * none. A name is letters, digits, dots, dashes and underscores, starting with a letter or a digit, so it can sit
 * in a shell command unquoted and never reads as an option; anything else is dropped.
 */
export function modelsOf (option: unknown, fallback: string): string {
  const names = typeof option === 'string' ? option.split(/\s+/).filter(name => /^[A-Za-z0-9][\w.-]*$/.test(name)) : []
  return names.length ? names.join(' ') : fallback
}
export const DEFAULT_MIN_REPLY_CHARS = 1500

/** Where the skill's text names its script and model; the mod fills them in. */
export const ASK_PLACEHOLDER = '@SECOND_OPINION_ASK@'
export const MODEL_PLACEHOLDER = '@SECOND_OPINION_MODEL@'

/** The marker file, under a project's root, that turns the mod off for that project. */
export const PROJECT_OFF_MARKER = '.claude/second-opinion.off'

// Every pattern below is anchored and has no nested or overlapping repetition, so it runs in linear time on any
// command line: these run on each shell command the model sends.
const ASSIGNMENT = /^[A-Za-z_]\w*=\S*\s+/
const LAUNCHER = /^(?:(?:bash|sh|exec|command|time)\s+|timeout\s+\S+\s+)/

/** A command from its command word on: the variable assignments and launchers before it dropped. */
function wordsOf (command: string): string {
  let rest = command.trimStart()
  for (let m = ASSIGNMENT.exec(rest) ?? LAUNCHER.exec(rest); m; m = ASSIGNMENT.exec(rest) ?? LAUNCHER.exec(rest)) {
    rest = rest.slice(m[0].length)
  }
  return rest
}

/** `git push`, after any global options of git (`-C <path>` and `-c <name=value>` take a value). */
function isGitPush (command: string): boolean {
  const words = command.split(/\s+/)
  if (words[0] !== 'git') return false
  let i = 1
  for (let word = words[i]; word?.startsWith('-'); word = words[i]) i += word === '-C' || word === '-c' ? 2 : 1
  return words[i] === 'push'
}

/**
 * `agent-box publish`, the agent-box plugin's command that pushes a box's branch and opens its pull request: by name
 * or by path, with all or part of the path quoted (`"$HOME"/bin/agent-box`).
 */
function isBoxPublish (command: string): boolean {
  const word = /^((?:'[^']*'|"[^"]*"|\\.|[^\s'"\\])+)\s+publish(?:\s|$)/.exec(command)?.[1]
  return word !== undefined && /(?:^|\/)agent-box$/.test(word.replace(/['"\\]/g, ''))
}

const IRREVERSIBLE: readonly RegExp[] = [
  /^gh\s+pr\s+(?:create|merge|comment|review|ready|close)\b/,
  /^gh\s+issue\s+(?:create|comment|close)\b/,
  /^gh\s+release\s+(?:create|upload|edit|delete)\b/,
  /^gh\s+repo\s+(?:create|edit|archive|unarchive|delete|rename)\b/,
  /^(?:cargo|npm|pnpm|yarn)\s+publish\b/,
  /^(?:docker|podman)\s+push\b/
]

/** A shell command that sends work out where it cannot be taken back quietly: push, PR, release, publish. */
export const isIrreversibleCommand = (command: string) => commandsOf(command).some(part => {
  const rest = wordsOf(part)
  return isGitPush(rest) || isBoxPublish(rest) || IRREVERSIBLE.some(re => re.test(rest))
})

/** An MCP tool that publishes, sends or merges something. */
export const isIrreversibleMcpTool = (tool: string) =>
  /^mcp__.+__(?:publish|send|post|merge|create_pull_request|comment|reply)/i.test(tool)

// The command word is the path of ask.sh, quoted or bare. `--wait` after it reads the answers of a question already
// sent, and sends nothing: it is no new opinion, and private work does not stand in its way.
const ASK_PATH = /^(?:'[^']*|"[^"]*|[^\s'"]*)second-opinion\/ask\.sh['"]?(?:\s|$)(?!\s*--wait(?:\s|$))/

/** A shell command that runs this mod's ask.sh to ask; reading it (cat, sed, grep, shellcheck) does not count. */
export const isAskCommand = (command: string) => commandsOf(command).some(part => ASK_PATH.test(wordsOf(part)))

const HANDOFFS = /\/claude-handoffs\//

/** The model runs the handoff skill to write one, not to resume one. */
export const isHandoffSkill = (tool: string, input: Record<string, unknown>) => tool === 'Skill' &&
  /(?:^|:)handoff$/.test(String(input.skill)) && !/^\s*resume\b/.test(String(input.args ?? ''))

/** A shell command that sends its output to a Markdown file. */
const WRITES_MD = /(?:>|\btee\s)\s{0,3}["']?[^\n;|&]{1,200}\.md\b/

/** A shell command that writes a file from a script (Python's or Node's calls, not to its own output), edits it in place or copies it. */
const SCRIPT_WRITES = /(?<!\bstd(?:out|err))\.write(?:_text)?\(|\bwriteFile(?:Sync)?\(|\b(?:sed|perl)\s+(?:-[a-zA-Z]+\s+)*(?:-[a-zA-Z]*i|--in-place)|\bcp\s/

const writesFile = (command: string) => WRITES_MD.test(command) || SCRIPT_WRITES.test(command)

/**
 * A tool call that prepares, moves or writes a handoff in the `claude-handoffs` folder, where the handoff skill keeps
 * them. Looking at the folder is not one, nor is resuming: a call on a claimed copy.
 */
export function isHandoffStep (tool: string, input: Record<string, unknown>): boolean {
  const target = tool === 'Bash' ? input.command : tool === 'Write' || tool === 'Edit' ? input.file_path : undefined
  if (typeof target !== 'string' || !HANDOFFS.test(target) || target.includes('.claimed-')) return false
  return tool !== 'Bash' || /\b(?:mkdir|mv)\s/.test(target) || writesFile(target)
}

/** A handoff step that writes one. */
export const isHandoffWrite = (tool: string, input: Record<string, unknown>) => isHandoffStep(tool, input) &&
  (tool !== 'Bash' || writesFile(String(input.command)))

/** A tool call that edits a file of the project, not a handoff, a memory or a scratch file. */
export function isProjectEdit (tool: string, input: Record<string, unknown>): boolean {
  if (tool !== 'Edit' && tool !== 'Write' && tool !== 'NotebookEdit') return false
  const path = input.file_path ?? input.notebook_path
  if (typeof path !== 'string') return false
  return !/\/\.local\/state\/|\/\.claude\/|^\/tmp\//.test(path)
}

/**
 * A tool call that matches the `offTools` setting: a pattern over the tool's name, or `Skill:<name>` for a
 * skill, naming private work whose content must not reach another vendor. Empty matches nothing.
 */
export function matchesOffTools (pattern: string, tool: string, input: Record<string, unknown>): boolean {
  if (!pattern.trim()) return false
  let re: RegExp
  try { re = new RegExp(pattern, 'i') } catch { return false }
  return re.test(tool) || (tool === 'Skill' && typeof input.skill === 'string' && re.test(`Skill:${input.skill}`))
}

/** How to get the opinion, with the models the note names for ask.sh. */
const how = (models: string) =>
  'Run the second-opinion skill: write a brief (paste the relevant spec, diff or decision literally, never a ' +
  `summary; no secrets, personal data or private work), run its ask.sh with \`<brief> ${models}\`, then check ` +
  'every point yourself (read the code, run the command, open the doc) before adopting it; adopt nothing ' +
  'unverified. Refine the work with what holds. Only when nothing is left to change, close the work: first the ' +
  'handoff, if one is due, with every question still open for the user; then one final reply, the whole summary ' +
  'of the finished work for someone who read nothing before it (what was asked, what was done, the evidence, the ' +
  'decisions taken, what is open), with what the opinion changed already part of it and not told apart. What ' +
  'you did with each point goes in the file ask.sh names, not in the reply.'

/** The one-time denial at the first irreversible step of a prompt that has had no second opinion. */
export const gateNote = (what: string, models: string) =>
  `[second-opinion] This is the second-opinion plugin's one-time gate, not a refusal by the user. ${what} is ` +
  'irreversible and this prompt has had no second opinion yet. If the work behind it is substantial (code, a ' +
  `plan, a design, a decision), first: ${how(models)} If it is trivial or a routine link of a chain already reviewed ` +
  '(a merge after a reviewed pull request, a tag after a reviewed release), skip it. Then run the same step ' +
  'again: the gate opens once per prompt.'

/**
 * The one-time denial when a prompt with work behind it and no second opinion starts a handoff: asked after it,
 * the opinion would change the work the handoff tells, and its questions and next step with it.
 */
export const handoffNote = (models: string) =>
  "[second-opinion] This is the second-opinion plugin's one-time gate, not a refusal by the user. This prompt " +
  'has had no second opinion yet, and it is about to write a handoff. If its work (code, a plan, research, a ' +
  'decision) is substantial, get the opinion now, before the handoff and before your final reply, so what you ' +
  `adopt goes into both: ${how(models)} If it is trivial or already reviewed, skip it. ` +
  'Then run the same step again: the gate opens once per prompt.'

/** The one-time block at the end of a substantial turn that has had no second opinion. */
export const stopNote = (models: string) =>
  '[second-opinion] Before ending this turn: if it produced substantial work (code, a plan, a design, research, ' +
  `a decision or a recommendation) that has not had a second opinion, ${how(models)} ` +
  'That reply replaces the one you just gave, so it repeats what still holds. ' +
  'If it needs none (a status report, a short answer, a small fix, work already reviewed), send your last reply ' +
  'again, whole and as it was: the user reads the last message as the result, so write nothing about this note or ' +
  'about the opinion. This note comes once per prompt.'

/** What every session is told at its start, so the opinion comes before the reply that tells the work, not after. */
export const startRule = (models: string) =>
  'Second-opinion rule (second-opinion plugin): when a turn produced substantial work (code, a plan, a design, ' +
  `research, a decision or a recommendation), run the second-opinion skill once, with the models \`${models}\`, as ` +
  'soon as the work is ready and before you tell its result: the order is work, opinion, refine, handoff if one is ' +
  'due, and one final summary of the whole work, with what is still open for the user. Not for trivial turns.'

/** Takes the rule back once the mod is off for the session. */
export const ruleOffNote = (off: Off) => '[second-opinion] The second-opinion rule no longer applies in this ' +
  (off === 'private'
    ? 'session: it used a tool the user keeps private, so nothing of it may be sent to another vendor. Do not run ask.sh. ' +
      'If you write a handoff, say in its lasting facts that this work is private and gets no second opinion.'
    : 'session: the user turned it off. Do not ask for a second opinion unless the user asks for one.')

/** The refusal of ask.sh in a session with private work. */
export const PRIVATE_DENY = '[second-opinion] This session used a tool the offTools setting names as private work, ' +
  'so nothing of it may be sent to another vendor. Go on without the second opinion.'

/** What the user reads when the engine did not take the mark that keeps a conversation private. */
export const PRIVATE_NOT_KEPT = 'Second opinion: this session has private work, but that could not be saved with it. ' +
  'If you resume it later, type /opinion off first.'

/** Why the mod is off, in a word, or undefined when it is on. */
export type Off = 'session' | 'private' | 'environment' | 'project'

export function offText (off: Off | undefined): string {
  switch (off) {
    case undefined: return 'Second opinion: on. Type /opinion off to turn it off for this session.'
    case 'session': return 'Second opinion: off for this session (/opinion on turns it back on).'
    case 'private': return 'Second opinion: off for this session, because it used a tool the offTools setting ' +
      'names as private work. Restart Claude Code and start a new session to turn it back on.'
    case 'environment': return 'Second opinion: off, because SECOND_OPINION=off is set in the environment.'
    case 'project': return `Second opinion: off for this project, because ${PROJECT_OFF_MARKER} exists.`
  }
}
