// What the second-opinion mod decides, kept apart from the engine so it can be tested alone.

/** What the mod knows about the prompt in progress. */
export type Turn = {
  /** ask.sh ran during this prompt (in the main loop or a subagent). */
  asked: boolean
  /** The model was already told once during this prompt, at a gate or at a stop. */
  told: boolean
  /** A project file was edited during this prompt. */
  worked: boolean
}

export const freshTurn = (): Turn => ({ asked: false, told: false, worked: false })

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

// Each part of a shell command line, split on the operators that join commands.
const parts = (command: string) => command.split(/&&|\|\||[;|\n&]/)

// Every pattern below is anchored and has no nested or overlapping repetition, so it runs in linear time on any
// command line: these run on each shell command the model sends.
const ASSIGNMENT = /^[A-Za-z_]\w*=\S*\s+/
const LAUNCHER = /^(?:(?:bash|sh|exec|command|time)\s+|timeout\s+\S+\s+)/

/** A part of a command line from its command word on: the variable assignments and launchers before it dropped. */
function commandOf (part: string): string {
  let rest = part.trimStart()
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
export const isIrreversibleCommand = (command: string) => parts(command).some(part => {
  const rest = commandOf(part)
  return isGitPush(rest) || isBoxPublish(rest) || IRREVERSIBLE.some(re => re.test(rest))
})

/** An MCP tool that publishes, sends or merges something. */
export const isIrreversibleMcpTool = (tool: string) =>
  /^mcp__.+__(?:publish|send|post|merge|create_pull_request|comment|reply)/i.test(tool)

// The command word is the path of ask.sh, quoted or bare.
const ASK_PATH = /^(?:'[^']*|"[^"]*|[^\s'"]*)second-opinion\/ask\.sh['"]?(?:\s|$)/

/** A shell command that runs this mod's ask.sh; reading it (cat, sed, grep, shellcheck) does not count. */
export const isAskCommand = (command: string) => parts(command).some(part => ASK_PATH.test(commandOf(part)))

/** A tool call that writes or moves a handoff: the handoff skill keeps them under a `claude-handoffs` folder. */
export function isHandoffStep (tool: string, input: Record<string, unknown>): boolean {
  const target = tool === 'Bash' ? input.command : tool === 'Write' || tool === 'Edit' ? input.file_path : undefined
  return typeof target === 'string' && /\/claude-handoffs\//.test(target)
}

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
  'unverified. Refine the work with what holds, and put the short block the skill describes at the end of your ' +
  "reply, before any closing line the user must see last (a handoff's /clear line stays the last line)."

/** The one-time denial at the first irreversible step of a prompt that has had no second opinion. */
export const gateNote = (what: string, models: string) =>
  `[second-opinion] This is the second-opinion plugin's one-time gate, not a refusal by the user. ${what} is ` +
  'irreversible and this prompt has had no second opinion yet. If the work behind it is substantial (code, a ' +
  `plan, a design, a decision), first: ${how(models)} If it is trivial or a routine link of a chain already reviewed ` +
  '(a merge after a reviewed pull request, a tag after a reviewed release), skip it. Then run the same step ' +
  'again: the gate opens once per prompt.'

/**
 * The one-time denial when a prompt that edited project files and has had no second opinion starts writing a
 * handoff: asked after it, the opinion would land below the handoff's last line and miss the handoff itself.
 */
export const handoffNote = (models: string) =>
  "[second-opinion] This is the second-opinion plugin's one-time gate, not a refusal by the user. This prompt " +
  'edited project files and had no second opinion yet, and it is about to write a handoff. If the work is ' +
  `substantial, get the opinion now, so what you adopt goes into the handoff: ${how(models)} If it is trivial, skip it. ` +
  'Then run the same step again: the gate opens once per prompt.'

/** The one-time block at the end of a substantial turn that has had no second opinion. */
export const stopNote = (models: string) =>
  '[second-opinion] Before ending this turn: if it produced substantial work (code, a plan, a design, research, ' +
  `a decision or a recommendation) that has not had a second opinion, ${how(models)} ` +
  'If the turn was trivial (a status report, a handoff, a short answer, chat), end it now without writing ' +
  'anything more. This note comes once per prompt.'

/** Why the mod is off, in a word, or undefined when it is on. */
export type Off = 'session' | 'private' | 'environment' | 'project'

export function offText (off: Off | undefined): string {
  switch (off) {
    case undefined: return 'Second opinion: on. Type /opinion off to turn it off for this session.'
    case 'session': return 'Second opinion: off for this session (/opinion on turns it back on).'
    case 'private': return 'Second opinion: off for this session, because it used a tool the offTools setting ' +
      'names as private work. Restart Claude Code to turn it back on.'
    case 'environment': return 'Second opinion: off, because SECOND_OPINION=off is set in the environment.'
    case 'project': return `Second opinion: off for this project, because ${PROJECT_OFF_MARKER} exists.`
  }
}
