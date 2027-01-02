# claude-marketplace

Claude Code plugins and mods by Israel Roldan.

```
/plugin marketplace add airvzxf/claude-marketplace
```

## usage-line

Everything you need to keep an eye on, in one line at the bottom right, beside the permission mode (or right above the prompt when that row has no room): the account signed in, the model and its effort, what the session is doing, the context window fill, the subscription's 5-hour and weekly windows, and how long ago those windows were read.

```
someone.lo*@example* | Opus 5.5 Xhigh | ● busy | C 3% (29k/1m) | H 92% (3h 7m) | W 66% (5d 19h) | 1h 35m ago
```

- **Account**: the login Claude Code holds on disk (`~/.claude.json`), read again whenever that file changes. Claude Code sends each request under the login on disk at the time, so when another login takes its place, even with sessions open, the line names the new account within a second or two and shows that account's windows, never the previous one's. The `account` option picks how it reads: `short` (the default) keeps the start of the name and of the domain, `full` the whole address, `none` leaves it out.
- **Model and effort**: the effort the session is at now. `/effort max` shows `Max` at once, saved or for the session only; each request then shows the effort it went out at.
- **Status**: what the session is doing, with the words of `claude-sessions`' list: `● busy` (green) while a turn or a background subagent runs, `● runs` (blue, `background` in that list) while it is idle but a command left in the background still runs, `○ idle` (gray) otherwise. Those commands are found with `pgrep`, so on Windows, or where `pgrep` is missing, an idle session reads as `idle`. It comes from Claude Code's own record of the session, at each change, and every two seconds while it reads `runs`, so it never shows an earlier status. A question or a permission prompt covers the line while it waits for you, so that time reads as `busy`.
- **C, context**: percentage used, then tokens used / window size.
- **H and W, the 5-hour and weekly windows**: percentage used, then the time until they reset: `5d 19h`, `8h 59m`, then `20m 5s` and `59s` counting down by the second in the last hour. `N/A` when the window is not open: it closed at its reset, and the next request opens a new one.
- **Age**: how long ago a response last reported the account's windows, in this session or any other: `5s`, `35m 3s`, `1h 35m`, `2d 4h`. The percentages only change with a response, so a session left alone shows them as they were, and this says how old they are.

Each account keeps its own windows: a response counts toward the account it was sent under, and sessions share what they read for each account. Right after a change of login, the line shows what was last read for that account (or what its login record kept) until its first response. A request still running when the login changes, or at the same time as another account's in the same session, counts toward no account: the line keeps what was last read until a later response that does count.

Every open session shows the same windows, with the same age: what they share for the account. When a session adds to that, it writes a small file that Claude Code watches for all of them, and their lines change together, in under a second. A session also looks on its own every 30 seconds, and every two until it has seen that watch work: after a `/reload-plugins` from a version before 0.7.0 there is none until the next `/clear` or restart. Sessions still on such a version keep their own figures apart.

Which reading wins, for each window:

- **The highest.** Usage only grows until the window resets, so a lower figure is one read earlier or rounded down.
- **A lower one only when it is more than ten minutes newer**, and by more than one point: then the usage was set back, as a change of plan does.
- **A window that reset starts from its own figure**, however high the last one was.

The age is that of the last response in any session, even when an earlier reading is the one that shows.

When the timer of a session stops (Claude Code ends a timer when the machine sleeps or its plugin worker restarts), the next redraw of the prompt, the next response or the next change of those files starts it again, and each response names the login on disk at once. A failed read of one figure never stops the others.

The numbers are white: the age, and each percentage until it turns yellow from 50%, orange from 75% and red from 90%. The account, `H`, `W` and `ago`, what belongs to the account and is shared across sessions, are a dim rose, so they read as one group. The status takes its own color, dot and word alike. The separators, the effort, `C` and the details in parentheses stay in a light gray so the numbers stand out.

The line goes on after `/clear` and `/resume`, with the context of the conversation then open.

### Desktop notifications

Off by default. With the `notifications` option on (`/plugin`, or `pluginConfigs["usage-line@airvzxf"].options.notifications` in `settings.json`), the session tells on the desktop when it finishes or needs you: the state, then the project's folder, the session's name and one detail.

```
Question
claude-marketplace
Notifications in usage-line
Which color should the title have? (+2)
```

| Title | When | Detail |
|---|---|---|
| Done | the turn ended and the session is idle | how long the turn took |
| Done with handoff | the same, and the turn wrote a handoff (the `handoff` plugin) | the open questions, or the time when there are none |
| Question | Claude asks you something | the question, and how many more come with it |
| Permission | a tool, of a subagent too, needs your permission | the tool and what it is for, never the command |
| Waiting for you | any other wait | its reason |
| Failed | an error or a refusal ended the turn | the error |

- One notification per session: each takes the place of the last one, and a question or a permission leaves the screen once you answer it.
- A `Done` within 10 seconds of what you last typed or answered only pops up: it stays out of the desktop's history. A turn you stopped tells nothing.
- While a command, a monitor or a subagent that this work left in the background goes on, a turn that ends tells nothing, unless it failed or wrote a handoff: `Done` comes once that work ends and Claude answers. A command that never ends, such as a development server, keeps that turn silent, until your next prompt.
- After a handoff that says the work goes on alone, with `autoContinue` on, it waits: it tells only if the next session did not start.
- Only the session you type in: never a subagent's turns, `claude -p` or an `agent-box`.
- It needs Linux, with a desktop that shows notifications and `notify-send` 0.7.10 or later (`libnotify`); without them, nothing happens. `gdbus` (GLib) takes the answered ones off the screen.
- The project's folder, the session's name, the text of a question and a tool's description reach your desktop, its history of notifications and, where it shows them, the lock screen.

CI checks it with Claude Code 2.1.353; a version that lacks the `session.state` event does not load it.

```
/plugin install usage-line --marketplace airvzxf/claude-marketplace
```

## timestamp

Each time Claude writes something, a dim report appears just above it: when that was, how long since the report before it, how long since the conversation began, and where that time went.

```
» 2026-12-27 17:43:12 · last output 5m 3s ago · total 20m 3s
  API wait   6s
  Thinking   1m 33s
  Shell #1   3m 20s  Run the test suite
  Shell #2   4s      Show the state of the tree · failed

● The suite passes, but one file is not in the commit.
```

A report closes the stretch that ends with its text: the tools that ran since the text before it, and the thinking that led to this one. At the end of a turn there is one more after the answer, if that stretch lasted 10 seconds or more or has something that is always told (below); if not, its time goes on into the next report. The model never reads a report, and it costs no tokens.

| Line | The time it tells |
|---|---|
| `You` | from the end of the turn until your next message |
| `Idle` | the same, when something else woke the session: a background task that ended, another session, a plugin |
| `API wait` | from each request to the model until its response begins, retries included |
| `Thinking` | the model thinking, also when its thinking is hidden |
| `Writing` | the model writing: its text, and the arguments of its calls (a long file takes a while) |
| `Permission` | a permission prompt waiting for you, with the tool that asked. It is taken off the time of that call, unless two calls of the same tool could have asked |
| `Shell #1` | each command, with its description or its first line |
| `Agent #1` | each subagent, with its description |
| `Question` | a question of Claude's, until your answer |
| `Read ×3` | all the calls of any other tool: the time during which at least one of them ran |
| `Background` | a command or a subagent left in the background that ended in this stretch, from its launch to its end. Its launch has its own line, marked `in the background` |
| `Compacting` | the conversation being compacted |
| `Other` | what none of the lines above explains, `Background` apart: hooks, and Claude Code itself |

- `Shell`, `Agent`, `Question`, `Permission` and `Background` always have their line; the others, from one second up. With more than 12 commands in one report, the 11 slowest stay and `+ 9 more shells` sums up the rest.
- A call that ended in an error says `failed`, and one that was refused, by you or by a rule, `denied`. A call that is still running when a report is written has its line there too, with its time so far and `still running`, and the report after it ends tells it whole. `Shell #1`, `#2`... count from 1 in each report, those still running included.
- Lines can overlap, as when a command runs while the model still writes, or tell of a time before the stretch, so they may add up to more than it. Durations are rounded down.
- The total counts from your first message, not from when you opened the terminal. It starts again after `/clear`, and after `--resume` or a fork it goes on from the last saved report.

The reports are saved with the conversation and show again when you resume it. With the `detail` option (`/plugin`, or `pluginConfigs["timestamp@airvzxf"].options.detail` in `settings.json`), `full` (the default) shows them whole; `line`, only the first line of each, and back in `full` the old ones are whole again; `off` writes no new ones.

Its limits:

- Only the interactive terminal: `claude -p` writes no reports.
- The tools of a subagent are not listed, only how long the subagent took.
- The time of a call includes the hooks that run around it.
- The requests to the model that other plugins or Claude Code make on their own are not seen: their time is in `Other`, if anything waited for them.
- After a restart, a task that was left in the background has no line when it ends. If you compact a conversation and close it before Claude writes again, its total starts anew when you resume it.
- As any plugin that follows every tool call, it keeps a web search or a web fetch from moving to the background.

```
/plugin install timestamp --marketplace airvzxf/claude-marketplace
```

## sessions

`/sessions` lists every Claude Code session open on this machine, the one you type in marked with `▶`: whether it waits for you, works, has only background work left (a blue `●`, listed right under the busy ones) or idles, the folder of its project and its name (then the status in words, in the dot's color), the account its conversation started on, the model and effort, the version, running shells, background tasks and agents, an open pull request and the path. Signs after the dot tell [what is pending](#what-is-pending-in-a-session). A header counts all of it and says when a newer Claude Code is released.

```
Claude sessions · 3 open · 1 waiting · 1 busy · 1 idle · account work · v2.1.332
  ⟳v 1 version restart · ⟳p 1 plugin restart · ⚠ 1 started on another account
  ◆ ⟳v ⟳p api · Fix the retry loop waiting (input needed)                    41210 9b1c02aa   2m
    ~/projects/api · Opus 5.5 high · work · ⟳ 2.1.331 · ⟳ 1 plugin · bg 1
▶ ● docs · Install guide busy                                               51877 d4e5f6a7   5s
    ~/projects/docs · Sonnet 5.5 medium · work · 2.1.332 · running cmd
  ○ ⚠ web · Dark theme idle                                                 50312 0a7be3c1   1h
    ~/projects/web · Opus 5.5 high · ⚠ personal · 2.1.332
```

- `/sessions -s`: one line per session: the status, the signs of what is pending, the project folder, the name and the age.
- `/sessions -l`: a third line with the session's summary, or the last prompt (`»`).
- `/sessions -p`: a table of the versions each session runs (rows): Claude Code in the first column, then each plugin. The first row under the header has the installed versions. What waits for a restart has the color of its sign; the rest are dim. A `*` (`0.3.0 *`) is a plugin that you reloaded and that still holds its previous version. Without color, a `⟳` follows each version that is not the installed one. A project with an older install of its own stays marked until you update that one. Columns that do not fit the terminal go in a second table below.
- `/sessions -o`: the same table with only the sessions and the columns where a restart is pending.
- `/sessions -u`: one line with the usage of the account signed in now, in the words of [`usage-line`](#usage-line): `Claude sessions · work · Usage: H 64% (20m 49s) | W 92% (4d 4h) | 6m 41s ago`. `H` is the 5-hour window and `W` the weekly one, each with the time until it resets (`N/A` when none is open), and the end says how long ago a response last reported them. The figures are the last reading of `usage-line`, which all sessions share. Without that plugin, they are what Claude Code last kept: that can be days old, and the age says so. Nothing is asked over the network for it.
- `/sessions --project`: only the sessions in this folder or below.
- `/sessions --offline`: never ask the release server; the header says `offline`.

### What is pending in a session

A session can have several of these at once. Each has its own sign, with the same color in every form, and they always come in this order:

| Sign | Means | Goes away with |
| --- | --- | --- |
| `⟳` yellow, `⟳v` without color | **Version restart**: the session runs an older Claude Code than the installed one. | `/restart` |
| `⟳` bright violet, `⟳p` without color | **Plugin restart**: the session runs another version of a plugin than the installed one. | `/restart`. After `/reload-plugins` it runs the new one, and the sign turns dim. |
| `⟳` dim violet, `⟳p*` without color | **Plugin restart**, not urgent: the session already runs the new version, but it holds the previous one too. | `/restart` |
| `⚠` red | **Another account**: the conversation started on an account other than the one logged in now. | `/clear`, or a login with that account. Neither a new response nor `/restart` changes it. |

`/sessions` draws no color, so there you see the letters and the `*`.

The project folder is the top of the git repository the session is in (the main one, for a linked worktree), or the session's own folder outside a repository; a repository that holds your whole home folder does not count. The name is the one you gave with `/rename`, else the title Claude Code wrote. Claude Code also derives an alias from the folder (`api-3f`), and `/rename` replaces it; the list shows it only for a session with neither a name nor a title.

The plugin versions come from the mark that Claude Code leaves in the folder of each version a session loads. A `-` is a plugin without that mark: the session did not load it, it comes from a marketplace in a local folder, or the session runs in an [`agent-box`](#agent-box).

The output shows only to you: it costs the model no context. The work is done by `bin/claude-sessions` (Python 3, standard library only), which reads `~/.claude/sessions/`, `~/.claude/plugins/`, the transcripts and the processes; nothing leaves the machine but the release check, at most every 6 hours, in the background. To use it in a terminal too, link it into your `PATH` from a clone of this repository:

```
ln -s "$PWD/plugins/sessions/bin/claude-sessions" ~/.local/bin/claude-sessions
```

There the list, `-l` and `-s` draw the folder, the name, the path and the plain details of a session in an [`agent-box`](#agent-box) box in brown, so the main ones stand out; its status, its signs and what is running keep their colors.

It also has three more forms, which `/sessions` does not take:

- `claude-sessions -a` (`--auto-refresh`) stays open and redraws when something changes, until Ctrl-C. Linux tells it when Claude Code writes the state of a session (inotify), so a new status, a name you give or a session that opens or closes shows at once, and so does a new reading of `usage-line` where the `usage` view is on screen. The rest shows within 5 seconds, when it looks on its own: running commands, background tasks and agents, the model, a title Claude Code writes, a pull request, the plugins a session loaded. It goes with the options above, except `--json`.
- `claude-sessions --views list,usage,short,outdated` shows several views, one below the other, from one look at the sessions: `list` (the normal one), `long`, `short`, `plugins`, `outdated` and `usage`. With `-a` it is a panel to leave open: `claude-sessions -a --views list,usage,short,outdated`. With `-a`, what does not fit the height of the terminal is cut, and the last line says how much.
- `claude-sessions --json` prints the data for scripts, and `--watch N` redraws every N seconds.

```
/plugin install sessions --marketplace airvzxf/claude-marketplace
```

## handoff

Long sessions cost more per turn and work worse. `handoff` moves the work to a fresh session at every task boundary: the model writes a short brief (goal, status with evidence, open questions, next step, decisions, lasting facts, pitfalls, a command that verifies the state), you run `/clear` and type `continue`, and the new session claims the brief, checks it against the repository, asks the open questions first (except when the work was going on by itself, see **Continue alone**) and carries on.

- **`/handoff`** writes the brief; **`/handoff resume [file]`** picks one up. Each session has its own file, so several sessions can work in one folder: `$XDG_STATE_HOME/claude-handoffs/<folder>/` (else `~/.local/state/claude-handoffs/`), outside every repository, with the claimed ones in `archive/`. `<folder>` is the folder the session started in, so a `cd` in its shell does not send a brief where the next session will not look.
- **When**: at every task boundary, whatever the context size, and never between the links of a task's chain (commit, push, pull request, CI, merge, release). The rule reaches the model at each session's start, so it needs no line in your `CLAUDE.md`.
- **It closes the work**: a review of the work, such as the one [`second-opinion`](#second-opinion) asks for, comes before the brief, so the brief already holds what the review changed, and the reply after it is one whole summary. When a session writes its brief again, the mod names every open question of the one before that the new one no longer asks, and those that blocked work and now block nothing, so none is lost unanswered.
- **Lasting facts**: a brief is rewritten at every session, and what a rewrite leaves out is lost. What outlives the task (how you want to work, what you allow or forbid, limits, dates, things tried and ruled out) goes in a section of its own, which the mod carries: once the model has written its brief, the mod adds the facts of the one it resumed, word for word and numbered (`F1`, `F2`...). The model writes only the new ones and `retire F7: <why>`; a retired fact stays readable for one brief more. The section has no size limit, and no fact is retired or shortened to save space. From a brief written before 0.2.0, which has no such section, the model picks the facts itself, once.
- **Fact book** (`factBook`, off by default): in a long project that list can fill most of the context of a session that resumes. With this on, the whole list goes to a file beside the briefs, `facts/<name of the brief>.md`, word for word, and the brief keeps only what its next step needs: the facts that hold for any task, those its session added or gave other topics, those it cites by number, and those of the topics named in its title, next step, decisions or pitfalls. Its last lines say how many facts are not there, of which topics, and in which file.
  - **Topics**: the model gives them as it writes the facts: `- {tests} <new fact>`, `- topic tests: test, tests, prueba*` (all the words that tell the topic; a final `*` matches any ending) and `- tag F12, F20-F25: tests`. A fact with no topic, with `always`, or of a topic without words goes in every brief, so nothing is left out before somebody says where it belongs. The first time, with a long list, tell the model to give its facts topics; the brief of that session still holds all it tagged, and the next ones are short.
  - **Handed over before acting**: in a session that resumed a brief, a tool call that acts (every command, an edit, a subagent, a question to you) and touches a topic whose facts are not in the conversation does not run: the model gets those facts instead, word for word, reads them and repeats the call. A prompt of yours brings the facts it touches in the same way. What the model has is read from the conversation itself, so after a compaction or a rewind they are handed over again.
  - **Nothing is lost**: the book is written and read back before the brief gets any shorter, and when that fails the brief has the whole list and the model says why. A book never shrinks, retired facts stay in it for good, and nothing deletes one. If a book is missing or was edited by hand (it carries a check), the facts come from the books before it, and the model tells you which numbers have no text. To take a secret out of the facts, delete its line in every book that has it too.
  - **Turn it off** in `/config` at any time: a brief that has a book gets its whole list back as soon as a session claims it, and the next brief has it all, without a book. Turned on again, the topics are still there. A session that still runs an older version of the plugin can resume a short brief as well: it carries the lines that name the book, and the next session with the book reads it.
  - **Its limits**: a session that did not resume a brief gets no facts, as without this, and one forked in a new process (`--fork-session`) counts as such. Neither do subagents nor boxes: the model has to write the facts they need in their prompt, and is told so. The words of a topic decide, so a badly chosen list hands over too much or misses a call; the facts that hold for any task and those of the next step do not depend on that. Several chains of briefs in one folder have separate books.
- **Goal check**: follow-up work can take a session over one approved step at a time, for example the bug fixes a test turned up in another project. So each brief says which words of your original request the next step serves, and the next session judges it again. When it serves none, the brief asks you whether that work goes on here or in a session of its own, and the work does not go on alone; having said yes to a step does not make it part of the goal. The model makes this judgement, so it can miss a drift or ask about work you do want.
- **Context guard**: after each tool call and prompt the mod reads the session's context size and tells the model once at the warning (default 100k tokens: hand off at the next task boundary) and once at the hard limit (default 150k: stop at a clean point and hand off now). When a turn ends past a limit you see one line in the transcript too. A subagent's context is not counted. Set the limits in `/config` (`0` turns one off).
  - Two more limits, off by default, let a large task go on where a small one ends. With `largeHardTokens` above the hard limit, the session does only the task in progress from the warning on; at the hard limit the model judges that task by what is left of it, and ends a small one or goes on with a large one; at `largeWarnTokens`, between the two, it plans the handoff for the task's next clean point; and at `largeHardTokens` it hands off now. One of these two out of that order does not count. For a 1M window, for example: 200000 (warning), 250000 (hard limit), 350000 and 400000.
  - Two more options, also off by default, keep the room to work the same while the briefs of a long project grow. `startTokens` is the size with which a session that resumes one usually starts: when a session starts above it, all its limits go up by the difference, and they never go below the ones you set. From `maxStartTokens` on they stop going up, and past it the model and you are told once. The start is the context of the first response plus what reading the claimed brief added, so the work done before resuming it does not count; after a compaction the limits are the ones you set, until the brief is read again. For example, with the four limits above, 136000 and 300000: a start of 200k gives 264k, 314k, 414k and 464k, and one of 300k or more gives 364k, 414k, 514k and 564k. What it does not see: a brief read with a shell command, the facts that the book hands over later, and the model's window, where the last limit plus the largest rise has to fit.
- **Session report** (`showReport`, on by default): when a session has read the brief it resumed, and when it has written its own, a few lines on your screen say [what its context is made of](#session-report). The model does not see them.
- **Usage guard**: near the 5-hour or the weekly limit, the mod tells the model once that this session will have to close soon, and once that it has to hand off now (in an [`agent-box`](#agent-box), to commit and report); of the second one you see a line too. The closing point leaves room for every session open on the machine to write its brief: the points one takes (`sessionPoints`, 3 by default) times the open sessions (not those idle for over 5 minutes), plus what the present pace spends until all of them hear of it, and never less than 5. So 5 sessions that spend 1.5 points a minute close at 82%; for the weekly limit the distance is an eighth. From there on, `/handoff resume` only shows you the figures; `/handoff resume --forced` goes on anyway, and that session hears no more of it. A session you only asked to resume, and that had not claimed the brief yet, leaves it open as it is and writes no other. A session that closes does not wait for a CI run, nor for a box of [`agent-box run`](#agent-box) that it left at work: the brief names them, and checking them is the start of the next step.
  - Each figure counts for the account signed in when it came. After you change account, a session that was told of a limit is told once, at its next prompt or at the first tool call after a response of the new account, that this no longer holds; one that was told nothing hears nothing.
  - Its limits: a session hears of it at its next tool call; right after a Claude Code opens (half a second) or a `/reload-plugins`, a prompt brings no warning and `/handoff resume` goes on, because nobody knows yet whose the figures are, and the first tool call tells it; a burst can outrun the estimate, and use on another machine shows only in the pace. The 3 points were measured on one plan; a smaller plan needs a higher number. Change it in `/config` (`0` turns the guard off, and the wait below too).
- **Resume after `/clear`**: the next session is told about the brief the previous session of the same terminal left, and about the other open ones in the folder. The ones older than 7 days are told in one line, with the title of the newest, and none of them is resumed unless you pick it. This also holds for a bare `/handoff resume` after a compaction, when that notice is gone.
- **Continue alone** (off by default, terminal only): for a list of tasks you already asked for. Each brief says `Continue alone: yes` or `no (<why>)`; on a `yes`, once the turn ends, the mod waits 10 seconds, clears the session and resumes the brief in the new one, with no prompt from you. A session started this way does only what the brief says and what you already allowed for that work, asks nothing, and stops with a `no` when it needs an answer or a permission.
  - Resumed by hand, for example after a usage limit or a restart, a brief with a `yes` does not start with questions either: the session asks only those that the next step waits on or whose answer would change it, and carries the rest to the next brief. The [start report](#session-report) shows on your screen the ones left for later, and the summary at the end of the work names them; ask for them and they come first.
  - They also come first in a brief with a `no`, with the option off, after a brief that says that you look first and after 10 sessions without a prompt of yours, whatever stopped the last one, and after the same next step as before. Those three are the moment to check in; a restart or `/reload-plugins` forgets them.
  - **It stops for you to look** when a whole part of what you asked for is finished (a milestone, a version, the "first this" of "first this, then that") and the next step starts another, and after the first piece of a series that depends on your taste (a video, a text, a screen). The brief says `User looks first: at "<what>", <where>`, the summary tells that part as one result, and whether you accept it is an open question, asked when you resume; the mod stops there even if the brief also says `Continue alone: yes`. It does not stop between the tasks of a part, when you said to go from one to the next without you, or when a check, and not your taste, says that the pieces are right. One exception: when the next step is only to write the plan of the next part, it goes on (`at nothing, plan first`), and you look at the finished part and at the plan together. When a brief is to go on alone with nothing for you to look at (and not because of a plan, unless the brief before said that too), the mod asks the model once, as soon as the brief is written, to decide that line again. The model judges what a part is, so it can stop too soon or too late.
  - It also stops, and says why in the transcript, when: the turn failed, unless a usage limit cut it with nothing done after the brief; the next step is missing, opens by waiting on a question (`After Q1`) or is the same as in the brief before, unless the session was told that a usage limit was near; the brief says it serves nothing you asked for, or that you look first at what was finished; background work is still running, unless all of it is [runs of `agent-box`](#agent-box) and the session closes for the usage; a file was edited after the brief was written (a change made from a shell command is not seen); there is text in the prompt box; or 10 sessions went by without a prompt of yours. After an interrupted turn it does nothing. To keep the session, type anything in the box during the pause.
  - An automatic message does not stop it: the notice of a background task, or a message or an idle notice of another session. The session is not cleared while it answers one; when that turn ends, the mod decides again on the same brief, also when the turn failed. It stops, and says so, if that turn did anything but read files after the brief was written (any shell command counts) and did not write the brief again. A prompt of yours before, during or after it, or Esc, leaves the brief behind, and so does a command that you allow once the turn has ended, or a prompt of any other program, except that of Claude Code after a usage limit (see below).
  - **A box left at work** by a session that closes for the usage does not stop the work: the box goes on by itself. When it ends before the next session starts, its notice does not wake the session that closed: a line says that it ended, and the next session gets the notice with its first prompt, or this one if you write here. Once the next session has started in the same terminal, the notice reaches it as any other. A command counts as such a run when it has an `agent-box run` or an `agent-box wait`, whatever comes before, as that is over once the box starts, and only what prints or reads comes behind (`echo`, `tail`, `tee`, `grep`, `jq`, `exit`, `agent-box show` and the like). With anything else behind it (`; make`, `&& ./deploy`), or a lone `&` anywhere, it stops the work as the rest. Text in quotes or in a here-document is no command.
  - With no usage left, the next session waits: it starts by itself a minute after the window resets, or when you change account, and a prompt of yours drops the wait. It waits too, instead of starting at once, when a session that was told that a limit was near closes with the same next step as before and that limit was not reset yet, also when it looks less near by then, as it does when other sessions stop. After the turn of an automatic message the wait goes on, and its line is written again. It waits 12 hours at most from that line; when the reset is further away, only for another account. After a change of account every waiting session goes on, whatever that account has left, because nobody knows it before its first response. Telling the model that you will switch accounts is no reason for a `no`, unless you also ask it to stop.
  - **When the plugin is loaded again** (Claude Code does it by itself when any option of the plugin changes, and with `/reload-plugins`), the wait goes on: for the same reset or the same turn, with its 12 hours and its place in the line as they were, and with the options as they are now. In the pause before the next session, that one starts when the pause is over, and not before 5 seconds. Three things end the wait instead, and a line says so and what to do: `autoContinue` turned off, a reload in the middle of a turn that an automatic message opened, and something kept that the new version cannot read. A restart of Claude Code does lose the wait, and no line says it: run `/clear` and type "continue". So does an update from a version before 0.15.2, which kept nothing.
  - Claude Code waits for the reset of a usage limit too, and then sends a prompt of its own to go on with the old conversation. In a session that closed with a brief that prompt does not enter, so that only one of the two goes on: the next session starts right then, after the usual pause, also when the wait above had ended after its 12 hours; if the brief waits for you, nothing starts. You see `Prompt dropped by a hook` with the reason and, from Claude Code, `Automatic continue did not run`: there is nothing to do. With no brief, or with work done after it, the old conversation goes on.
  - With several sessions open, `takeTurns` has them start again [one by one](#turns-when-the-usage-is-short) after a usage limit, and not all at once. Off by default.
  - Turn it on in `/config` (`autoContinue`, with `maxAutoSessions` and `autoDelaySeconds`), or for one run of Claude Code, with the sessions it starts by itself: `claude --settings '{"pluginConfigs": {"handoff@airvzxf": {"options": {"autoContinue": true}}}}'`. It does not change the permission mode: where a tool call asks for permission, the work waits for you there.
  - To hear about a session that stopped where it should not, with the command that picks it up again, add the [`handoff-watch`](#command-line-tools) timer.
- **Code in a box** (`useAgentBox`, off by default; needs the [`agent-box`](#agent-box) plugin): a session that resumes a brief stays outside and directs. When the step is code that fits in a clone of the repository, it gives it to a box, reads the branch the box leaves, asks for the second opinion on it, publishes it if you already allowed that, follows the CI and writes the next brief. It does the step itself when it goes on from a branch the box does not have, needs your desktop, hardware, accounts or an answer from you, or when the box does not open; the model makes that judgement.
- **Language**: the brief keeps the section headings in English and writes the rest in your language.

```
/plugin install handoff --marketplace airvzxf/claude-marketplace
```

### Turns when the usage is short

Sessions that closed for a usage limit all start again at the same moment: when the window resets, or when the login changes. When there are many, the new window goes in resuming and closing. With `takeTurns` on (`/config`, off by default; it needs `autoContinue`, and `sessionPoints` above 0) they start one by one, while there is usage for one more at work.

- **Who waits for a turn**: a session that waited for usage, or that was told to close for it. One that only finished its task starts at once, as without the option, unless somebody is already waiting for their turn, or has just had it and there is no room for both. What you type never waits, and neither does a brief that you resume by hand.
- **The order** is the one in which they began to wait, kept when a wait for usage becomes a wait for the turn, and when the plugin is loaded again. One whose usage is not back yet keeps its place and holds nobody back; neither does one whose process ended, nor, after two and a half minutes, one that hangs. After the machine sleeps, each one has that time again.
- **The room** is what is left of the 5-hour window or of the weekly one, the smaller, in points of the 5-hour window; a point of the week counts as 8.9. Below 8 points nobody enters. With 8 or more, the first one enters when nobody works, or when there are 12 points for each session at work, or when, at the pace of the last 20 minutes, what is left lasts until the next reset. While nobody knows the usage of the account, as right after a change of login, one works at a time, until it hears of it. A figure that came without the time of its reset counts for as long as its window lasts, 5 hours or 7 days.
- **At work** are the other sessions of this machine that Claude Code records as busy, with the option or without it, and the ones that are about to start.
- **The closing point** still counts: when its turn comes, a session that would have to close at once goes back to wait for usage, in its same place.
- **What you see** is one line when the wait for the turn begins: `Handoff ready. The usage left has no room for one more session yet: the next session starts by itself when its turn comes.` This wait has no time limit. Type anything to stay, or `/handoff resume --forced` to go on now.
- **Something left in the background**, and not only a box, does not stop a session that closes for the usage. Its notice does not wake the session that closed: a line says that it ended, and the next session gets the notice with its first prompt, or this one if you write here. One longer than 4,000 characters is cut, and says where its whole output is; of more than 20, it gets the last 20, how many came before and the files with their output. A `/reload-plugins` does not lose them. A session that only finished its task still stops, as without the option.
- **When its folder cannot be written**, the sessions start as without the option, and say so once in the debug log.

The numbers were chosen together by simulation, on one plan; another one may need others. They are in one block of `hooks/turns.ts`.

The sessions tell each other through files in `$XDG_STATE_HOME/handoff-turns/` (else `~/.local/state/handoff-turns/`). Each one writes only its own, always whole:

| File | What it says |
|---|---|
| `<pid>.json` | the place of a session that waits or is about to start: since when, for what, when it last looked and its brief. It goes when the wait ends; another session removes it once its process is gone, or after a day in which nobody wrote it |
| `usage-<pid>.json` | what a session heard of the usage of each account, and samples of the last 20 minutes. Another session removes it after a day without news |
| `other-account.json` | optional, and never written by the plugin: what is left in another account that you will go on with |

Another program may write that last file, so that its usage counts in the pace too:

```json
{
  "version": 1,
  "at": 1796472000000,
  "account": "<accountUuid>",
  "windows": [
    { "kind": "five_hour", "percent": 12, "resetsAt": 1796482800000 },
    { "kind": "seven_day", "percent": 40, "resetsAt": 1796904000000 }
  ]
}
```

The times are in milliseconds. It holds for 60 minutes after `at`, while the login is of another account; once the login is of that one, it counts until a session hears of its usage. Write it to another name and then move it: half a file is as none.

### Session report

What takes the context of a session: what it loads before you write anything, the brief it resumes, the work and the closing. When a session has read all of the brief it resumed, at its next tool call or when the turn ends:

```
Session start: 136.2k tokens, 14% of the 1M window; 63.8k left before the first context notice (200k)
  Loaded before the first prompt: 25.0k (system 3.7k, tools 9.2k, MCP 0.3k, CLAUDE.md and memory 6.6k, skills 2.7k, hooks and other notes 2.6k)
  Of that, plugins: 1.9k in 7 skills and 2 MCP tools (agent-box 0.4k, handoff 0.3k, meter 0.6k, second-opinion 0.6k)
  The handoff skill and the prompt: 8.2k
  Reading the handoff: 96.1k with 2 other calls = 20261227-064000-286c08d3.md, 212 KB, 542 lines, 451 lasting facts (95% of the file)
  Other steps until here: 6.9k
  In 1m 40s; 5-hour limit 16%, weekly 80%
  Open questions: 2, left for later unless the next step waits on one; say so to have them now: Q1 How is the shipping charged? · Q2 Which style does the owner want for the logo?
  The session before it: 132.1k to 274.4k tokens in 43m 10s
```

When a turn ends and the session has written its brief, or written it again:

```
Session end: 274.4k tokens, 27% of the 1M window, in 43m 10s
  Start 136.2k + work 128.4k + closing 9.8k
  Heaviest steps of the work: 38.2k Read register.ts · 21.0k Bash "Search the mod API types" · 12.4k Bash "Run the tests" and 2 more
  Handoff written: 20261227-113000-1bb03656.md, 218 KB (+5.9 KB), about 99k tokens, 459 lasting facts (+8)
  The next session will start at about 132k tokens, 68.0k before its first context notice (200k)
  5-hour limit 16% to 41%, weekly 80% to 83%, all sessions included; about 12.40 USD at API prices
```

- **Measured**: the totals, what reading the brief added, and each step. They are the difference between the sizes of two responses, so a step is what its calls returned plus what the model wrote. It has the name of its first call (`and 2 more` for the others of the same response), `last reply and your message` when it is a prompt of yours, or `no tool call`. For the same reason, the calls made in the same response as a page of the brief are in its size, and the row says how many there were.
- **The closing** begins at the first call that wrote or changed the brief since the last end report, or before that, when the skill runs again to write it; most times it does not, as the model has its text since the resume. It is one figure with the work when no call was seen to write the brief, such as one that failed after writing it.
- **Estimated**: what was loaded, and its split, which Claude Code works out without asking the API; the size of the skill's text, which is measured from that estimate; and what says `about`: the new brief, at the bytes per token of the one the session read (2.5 when it read none, or when that figure is not between 1.5 and 5), and the start of the next session, which is what this one loaded, the skill and the new brief, without the steps that it will take to check them.
- **Usage** is of the account: every open session spends it, not only this one. Only a window that is still the same one, of the same account, and that moved, shows both figures. The USD are what this session would cost at API prices, not a bill.
- **A late one**: when the brief was read with a shell command, or only in part, the first report waits until the turn ends, which may be after all of the work. Then it is titled `Session so far`, and the end report takes as the start only what is known of it: the first response, plus what the pages that were read added.
- **Open questions**: only those left for later (see **Continue alone**), and the first six of them.
- **What is not known is left out**: what was loaded, when the plugin came later than the first prompt; the size of a brief read with a shell command, which is then in the other steps; the split into start, work and closing after a compaction, and the start of that session in the report of the next one. The list of steps is lost with `/reload-plugins` or a restart, and says so. The session before is told only when it ran in the same Claude Code and showed its own end.
- Turn it off in `/config` (`showReport`).

## second-opinion

A frontier model from another vendor looking at the same work catches things the model that did it does not. `second-opinion` asks Gemini, on your own subscription through the Antigravity CLI (`agy`), or a MiniMax model (or a DeepSeek model MiniMax serves) through the MiniMax API, for at most 10 one-line points on what is missing, risky, better or wrong. The model checks each point (reads the code, runs the command) before it adopts it and refines the work, so its reply is one summary of the finished work. What it adopted, discarded and could not verify, and which model raised it, goes in a local file; when you ask for the opinion yourself, the reply tells you the points too. One call takes about two minutes, ten or more with a model that thinks for long, and costs nothing beyond the subscription; there is no fallback to a paid service.

- **When**: a rule at the start of each session gives the model the order for substantial work: the work, the opinion, its refinements, the handoff if one is due, and one final summary of it all. Where the model did not ask, the mod reminds it once per prompt: at the first irreversible step (`git push`, `agent-box publish`, a pull request, a release, a publish, an MCP tool that publishes, sends or merges), when it runs the handoff skill itself, when it starts a handoff in another way after a prompt with work behind it (a project file edited, at least 5 tool calls, or a subagent), or else when a substantial turn ends without a handoff (a project file edited, or a reply of at least 1500 characters). After that last reminder the model sends its whole reply again, with or without an opinion, so the last message is always the whole result; after a small edit, or a long reply that needs no opinion, you see the same reply twice. A prompt that already asked is never interrupted, and the model skips trivial work. A background task that ends goes on with the prompt that started it, and text in quotes (`grep 'x\|npm publish'`) is not a step. You can also ask for it yourself: "get a second opinion".
- **What the other model sees**: the brief the model writes is all that it is given: no files, no conversation. The brief never carries secrets or personal data. Gemini runs from an empty folder in plan mode, so it cannot change anything, but its program, `agy`, can read a file of your machine when the brief asks for it by its path: a brief must not hold text of strangers that gives orders, such as an issue or a web page pasted whole. Every call is logged in `$XDG_STATE_HOME/second-opinion/log.jsonl` (else `~/.local/state/`), with a copy of the brief in `briefs/` and what the model did with each point in `points/`, under the same name. Each line says how the model was asked (`via`: `agy`, `api` or `mcode`).
- **Slow models**: each model has 25 minutes (1500 s) to answer, in a process of its own that goes on when the command ends. The command waits 570 s at most, because Claude Code ends a shell command at 600 s; then it shows the answers it has and, for each model still thinking, the command that reads its answer later: `ask.sh --wait <name>`. That one waits up to another 570 s, shows only what was not shown yet, can be repeated, and sends nothing to anybody, so it also works after private work. A blank answer is a failure, also when its program ended well, and one cut at the limit of 128,000 tokens is shown with a last line that says so. An answer that nobody comes back for is still in the log. Ctrl-C while the first command waits stops every model. What a call needs meanwhile is in `running/`, next to the log, until its answers are read or for a day. Linux starts that process with `setsid`; macOS has none, so there it gets a process group of its own from bash's job control. Where the log's folder cannot be written, there is no later: the command waits for every model, and the limit of the shell command can cut it.
- **Limits**: the brief may take 600 KB. Gemini gets at most 180,000 bytes, the prompt around the brief included, because `agy` cuts a longer one by itself; past that it is not asked, its part of the answer gives the figures, and the other models answer. Inside a box of [`agent-box`](#agent-box) the limit for Gemini is 120,000 bytes, which is what its bridge takes.
- **Off**: `/opinion off` for the session (`/opinion on`, `/opinion` shows the state); `SECOND_OPINION=off` in the environment; a `.claude/second-opinion.off` file in a project. The **Private tools** setting (`offTools`) names tools or skills whose work must not reach another vendor: once one runs, or you type such a skill, the mod stays off for the rest of the session, tells the model that the rule no longer applies, and refuses to run its script. Neither `/opinion on` nor `/clear` turns it back on, and it stays off when you resume or fork the session later; restart Claude Code and start a new session for other work. A session from before 0.4.0 has no such mark, and a handoff of private work read in another process only has what the model wrote in it: type `/opinion off` there first.
- **Settings** (`/config`): the model asked before an irreversible step and on request (`gemini-4-neon-high`; `gemini-4-neon-xhigh` is deeper and slower); the end-of-turn model, asked before a handoff too, for a cheaper reviewer where no irreversible step waits (empty: the same model); the reply length that counts as substantial; and the private tools. Several models separated by spaces are asked in parallel with the same brief, each answer under its name, so a new reviewer can run beside the old one as a control. A name starting with `MiniMax-` or `DeepSeek-` (for example `MiniMax-M4-medium` or `DeepSeek-Flash-medium`, the effort as its last word and the API's model id before it) goes to the Anthropic-compatible MiniMax API with the key from `MINIMAX_API_KEY` or the `mmx` CLI's `~/.mmx/config.json`; on a token plan it spends that plan's quota.
- **Needs**: `agy` logged in for Gemini, and `jq` for the log; MiniMax and DeepSeek models need `curl`, `jq` and a key (`MINIMAX_API_KEY`, or a login with the `mmx` CLI; `MINIMAX_BASE_URL` changes the host). A pay-as-you-go MiniMax key is billed per call, unlike a plan's quota.
- **MiniMax through `mcode`** (Linux, off by default): set `SECOND_OPINION_MCODE_PROFILE` to the name of a profile of MiniMax's `mcode` CLI (letters, digits, `_` and `-`; its folder is `~/.minimax-<profile>`), and the `MiniMax-` models are asked through it from 23:00 to 09:00 in Shanghai, when it costs half; at any other time, and for the DeepSeek models, the API goes on as before. `mcode` keeps some tools even in its lightweight mode, so it runs in a `bwrap` sandbox with an empty folder, the programs and settings of the system, its own program and that profile, the only thing that it can change, and nothing else of your home folder. It keeps the network there, which it needs to ask the model, so the warning above about text of strangers holds for it too. An answer without any of the tags asked for (`[missing]`, `[risk]`, `[alternative]`, `[disagree]`), or "Nothing to add", is a failure. When it cannot run, or fails in its first 10 minutes, the same call goes on through the API, and the log says why (`fallback`); a later failure shows what arrived.

```
/plugin install second-opinion --marketplace airvzxf/claude-marketplace
```

## agent-box

Claude Code inside a box, so it can work alone without reaching the rest of your machine. The box has its own clone of the project, its own home folder and its own `origin` (a read-only mirror): no signing key, no GitHub access, none of your other files. Claude commits there on a branch, unsigned; from outside you read that branch, and one command signs it, pushes it and opens its pull request.

```
agent-box open srt "Fix the retry loop"        # or: agent-box open podman "..."
agent-box run srt task.txt                     # the same with nobody at the terminal: waits, and prints the box's report
agent-box runs                                 # the runs of this project (--all: of every one): which go on, and how the others ended
agent-box wait <run>                           # wait for one that was started before, and print its report
agent-box stop <run>                           # stop one, with its box
agent-box show srt fix/retry-loop              # its commits, warnings and whole diff; nothing leaves the machine
agent-box publish srt fix/retry-loop <commit>  # sign, push and open the pull request (or update it)
```

- **Two boxes**, one of each kind per project, which can be open at once. `srt` is Anthropic's [sandbox runtime](https://github.com/anthropic-experimental/sandbox-runtime): it opens at once with the tools of your machine, and its network reaches only a list of domains. `podman` is a rootless container with the project's own tools, from a `Containerfile` kept outside the repository; its network is open.
- **With nobody at the terminal**: `agent-box run` gives the box a task written in a file and ends with its report, the permissions it was denied and the command that goes on with it. Nobody can answer inside, so what needs a permission is denied; a time limit (`--minutes`, 60) keeps a loop from spending your quota. The Claude outside can use it to give a box the code of a task, read the branch and publish it; with [`handoff`](#handoff) and its `useAgentBox` setting it does so by itself.
- **A run outlives whoever started it**: closing the session or the terminal, or ending the `agent-box run` command, leaves the box at work; only Ctrl-C at its terminal, `agent-box stop` or the time limit stops it. `run` prints the id of the run at once, and `agent-box wait <run>` waits for it from any other session or terminal: it prints the same report and ends with the same exit status, at once when the run is over, also days later. So a session that has to close, for example near a usage limit, does not wait for its box: the next one does. What does end a run is a restart of the machine, or the end of all the processes of your login where the system is set to do that.
- **Its record** is a file in `~/.local/state/agent-box/runs/`, where no box can write: `<run>.json`, always written whole, and `<run>.txt`, the report, once it has ended. `agent-box runs --json` prints the records with their `state`:

  | State | What it means |
  |---|---|
  | `running` | its process is there: the same one, by its pid, its start time and the boot of the machine |
  | `ended` | the box answered the task |
  | `failed` | it did not; `how` says why: `time` (its minutes were over), `killed`, `error` or `silent` (no valid answer) |
  | `stopped` | somebody stopped it on purpose |
  | `died` | its process is gone and nobody wrote how it ended: a restart, or a `kill -9`. `agent-box wait` says how to go on with its session. When only the process that carries the box was killed, the box itself may go on until its time limit, and until then no other one of its kind opens in that project |

  A record also has the project, the task file, the session of the box, the exit status and the branches that the run made or moved. Each new run takes away those of more than 30 days, and the ones past the 200 newest; never one that goes on. A record of another version, or that cannot be read, is skipped.
- **It yields the CPU**: with the `claude-meter` of [`meter`](#meter) (0.3.1 or newer) in the `PATH`, the box of `agent-box run` gets only the CPU that nobody else wants, through [`claude-meter run`](#heavy-work-that-yields). That of `open` does not: you are waiting for it. The time limit goes by the clock, so on a busy machine raise `--minutes`. When Podman uses the `systemd` cgroup manager, its container is outside of that, and only `podman` itself yields.
- **What goes in**: the Claude login, without the token that renews it (the host renews it and the box gets the new one), and, read-only, your `CLAUDE.md`, `settings.json`, plugins, skills, agents, commands, hooks and rules. The box writes only in its own folder, its own transcripts and its own `handoff` briefs. `agent-box check srt|podman` tries from inside what it should and should not reach.
- **What comes out**: only the commit that `show` printed can be published, even if the box went on working. `show` marks what deserves a look (workflows, build scripts, agent instructions, links, binaries, someone else as the author, invisible characters). A second `publish` adds commits without rewriting those already out (it says so when the box itself changed them), and never overwrites a push of someone else.
- **Git LFS**: a project that uses it needs nothing else from you, and nothing is downloaded, so the quota of your account stays as it is. The files of the default branch come from your own clone; when it lacks some, the box does not open, and tells you the command that brings them. Inside, a changed file is committed as a pointer. `show` lists the files that the branch adds or changes, with their size, and copies them out of the box. `publish` checks each one again, sends them before the branch, and leaves them in your clone.
  - **What `publish` refuses**: a Git LFS file that went into git whole (the box can change `.gitattributes`, so the rules of the default branch count too), one whose content is missing or is not what its pointer says, and a branch with more than 200 of them or 200 MiB (`AGENT_BOX_LFS_FILES` and `AGENT_BOX_LFS_MIB` change that). So a branch that takes a path out of Git LFS is made by hand.
  - **What stays as a pointer** in the box: a file of an older commit, when the mirror never had its content. The mirror keeps what it had; with no box open you can delete its `lfs` folder, in `~/.local/state/agent-box/<host>/<owner>/<repo>/mirror.git/`, and the next box fills it again.
  - **With `lfs.fetchexclude`** in your clone, the box needs the files that it leaves out too: the command that it prints brings them.
- **Works with the other plugins**: `sessions` and `handoff-watch` see the sessions of a box; `second-opinion` reaches Gemini through a bridge on the host, because `agy` keeps its login in the desktop's keyring.
- **Settings**, outside the repository. Those of a project are in `~/.config/agent-box/<host>/<owner>/<repo>/`: `Containerfile`, `srt.domains` (more domains) and `srt.read` (more files or folders it can read, from `/` or `~/`). The last two can also be in `~/.config/agent-box/`, for all the projects.
  - **Which file counts**: for each of the two names, the project's if it has one, or else the general one; they are never added up. So a project's file has to repeat what it still needs from the general one, and an empty one closes that box again. Without any file, the box gets nothing more. A `#` starts a comment only at the start of a line or after a space.
  - **Patterns** in `srt.read`: `*`, `?` and `[...]`, as in bash, lend each match by itself. A hidden name needs its dot in the pattern, and a wildcard right in your home folder or above it (`~/*`, `~/*/x`) is refused. What the general file names and this machine does not have is a warning; in a project's file it is an error.
  - **An example** for all the projects: take the lines of what you use. `~/.config/agent-box/srt.read`:

    ```
    # Rust, from the installer of rustup.rs
    ~/.rustup/toolchains/*
    ~/.rustup/settings.toml
    ~/.cargo/bin/*
    # Node: nothing, if it is the system's
    # Python: nothing, if it is the system's
    ```

    and `~/.config/agent-box/srt.domains`:

    ```
    # Rust
    index.crates.io
    static.crates.io
    static.rust-lang.org
    # Node
    registry.npmjs.org
    # Python
    pypi.org
    files.pythonhosted.org
    ```

  - **Why `/*`**: the folder itself stays the box's own, so `cargo install` and `rustup toolchain install` can write there. `settings.toml` brings your default toolchain, which the box cannot change.
  - **What else to lend**: programs from nvm, mise or pyenv live in your home folder too, so lend their folders. Binaries that a package downloads from GitHub, and git dependencies, need domains that are better set in each project.
  - **Never lend** `~/.cargo` whole, `~/.cargo/*` or `~/.npmrc`: they hold your keys. Nor `~/.cargo/registry` or `~/.npm`: the package manager has to write there, and breaks. Without them it uses the box's own.
- **Limits**: the token of the Claude login, which works for a few hours, the MiniMax key if you have one, and everything in what goes in (a key in the `env` of `settings.json`, for example) can be read inside the box, and in `podman` the network is open: a box protects the rest of your files and your GitHub account, not those. A registry that accepts uploads (`registry.npmjs.org`) is also a way out for what the box can read. Read the diff before you publish: the code will run in your CI. With no other session of yours open, the login is renewed by one short Haiku question from the host, about every eight hours.
- **Needs**: Linux, the native Claude Code signed in with a subscription, `git`, `jq`, `python3` (3.9 or newer), `flock` and `setsid`; `bwrap` for `show`; `bwrap` and `xdg-dbus-proxy` for `agy`; `gh` for `publish`; `git-lfs` and git 2.40 or newer for a project with Git LFS (in `podman`, `git-lfs` in its `Containerfile` too). For `srt`: `npm install -g @anthropic-ai/sandbox-runtime` (tried with 0.0.84), `bwrap`, `socat` and `rg`. For `podman`: Podman, rootless. Ubuntu 24.04 and later block the user namespaces that `bwrap` needs until you allow them (`kernel.apparmor_restrict_unprivileged_userns=0`, or an AppArmor profile for `bwrap`).

Claude Code gets the command and a skill for the host's side from the plugin. To open a box from your terminal, link the command into your `PATH`:

```
/plugin install agent-box --marketplace airvzxf/claude-marketplace
ln -s ~/.claude/plugins/marketplaces/airvzxf/plugins/agent-box/bin/agent-box ~/.local/bin/
```

## meter

Claude Code deletes its transcripts after about 30 days, and with them goes what each piece of work used. `meter` keeps their numbers for good in a file on your machine and answers, to you in a terminal and to Claude through a skill: which project used the most this week, per account or in total; how much a [`handoff`](#handoff) chain cost, session by session; what a folder used between two dates. On Linux it can also record [the CPU, memory, disk and network](#cpu-memory-and-disk) of each session: which ones work the machine hard, and when; and once a day it measures [the space](#space) that each project takes in the disk. And it helps several sessions to share one laptop: [`claude-meter run`](#heavy-work-that-yields) makes a build yield to everything else, [`claude-meter bench`](#benchmarks-with-neighbours) says how much of a benchmark is noise of the neighbours, and [`claude-meter reserve`](#reserving-the-machine) makes the other sessions yield while you record a game.

```
$ claude-meter --by project,account
2026-12-19 02:42 → 2026-12-26 02:42 · by project, account

project          account    resp  input  write   read  output     USD  share    ~W%
~/projects/api   work        773  16.2k   4.8M   253M    1.0M  109.76    47%   ~33%
~/projects/web   work        458   9.5k   2.8M  88.9M    597k   51.80    22%   ~16%
~/projects/docs  personal    389   8.0k   2.4M  33.3M    541k   36.80    16%   ~11%
~/projects/web   personal    208   4.4k   1.2M  58.3M    279k   27.24    12%  ~8.3%
~/projects/api   unknown      75   1.4k   471k   6.7M    105k    7.20     3%      -
total                      1,903  39.4k  11.7M   440M    2.5M  232.80   100%      -

Data since 2026-11-25 10:02.
USD is the equivalent at API prices. By how its account is known: 74% measured, 23% inferred, 3% unknown.
Every response has a price.
~W% is an estimate of the points of the weekly limit, only for rows of one account.
Outside the ledger: work: 65 points measured, ~49 explained by the ledger, in the 7 days with readings and a rate.
No sign of usage outside the ledger: personal, in the 7 days with readings and a rate.
Transcripts read 2026-12-26 02:42 (just now).
```

- **Ask Claude**: "which project used the most this week?", "how much did this session use?", "which sessions are using the CPU or the disk hard?". The plugin's skill runs the command with the right filters.
- **`claude-meter`** (`claude-meter report`): the last 7 days by project. `--by` takes one or several of `project`, `folder`, `session`, `chain`, `account`, `model`, `day` and `week`; a session and a chain have a second line with their project, when they started and, for a chain, which can go from one project to another, the project with most of its USD and the title of its newest handoff.
- **The range**: `--since` and `--until`, in local time: `2h`, `2d` or `1w` ago, `today`, `yesterday`, `monday`, `2026-12-20`, `"2026-12-20 18:00"`, or `--since all`. A day in `--until` counts whole.
- **The filters**: `--account`, `--project` (a path, or the name of its folder), `--folder`, `--session`, `--chain` (any of its sessions) and `--model`. `--sort`, `--top` and `--json` do the rest.
- **`claude-meter resources`** answers about [CPU, memory, disk and network](#cpu-memory-and-disk), once its sampler is on.
- **`claude-meter space`** says [what each project takes in the disk](#space), and how much it grew.
- **`claude-meter status`** says since when there is data, how big the ledger is, when it was last read, when the space was measured and whether the timer and the sampler are on; **`claude-meter ingest`** only reads what changed. A report does that first by itself.
- **`claude-meter run -- make -j8`** runs [heavy work that yields](#heavy-work-that-yields), and **`claude-meter bench --a './old' --b './new'`** [compares two programs](#benchmarks-with-neighbours).
- **`claude-meter reserve --for 2h`** [reserves the machine](#reserving-the-machine): until then, the other sessions yield.

### What each figure is

- **Tokens** are measured: what each response says it used, once, also when a transcript repeats it or a forked session copies it. `write` and `read` are of the prompt cache. The requests of the subagents count for their session.
- **USD** is the equivalent at API prices, never what you paid: a subscription is not billed by the token. The ledger keeps the tokens and works the price out each time, so a corrected price list corrects the past. A model that is not in the list has no price: its tokens count, its cost does not, and the report says so.
- **The account** is *measured* when the request itself says it, *inferred* when it comes from the nearest response of the session that does, or from the account that opened the session, and *unknown* otherwise. Subagents, `claude -p` and older versions of Claude Code do not say it. An account you save later with [`claude-account`](#command-line-tools) corrects the past too.
- **The project** is the top of the git repository where the session started (the main one, for a linked worktree), or that folder outside a repository. An [`agent-box`](#agent-box) box counts for the project it works on. It is kept, so it stays after you move or delete the folder.
- **`~W%`** is an estimate of the points of the weekly limit, and it needs the history that [`claude-usage`](#command-line-tools) keeps. Each day has a rate, how many points the account used per USD in the week before and the week after: the median of its days by their USD or, when fewer than three of them can tell, that of all the accounts. It shows for 24 hours or more, and for rows of one account: the percents of two accounts are of two limits, and do not add up. It can go over 100%: each reset starts the limit again, and a range can hold several. An account with more than 5% of the USD of a row in days without a rate has no percent there. When an account really used many more points than the ledger explains (another machine, claude.ai), a line says so, and no project takes the blame.

### CPU, memory and disk

Nothing keeps what a session used of the machine, its network included, so this part starts the day that you turn its sampler on: a small service that every 10 seconds reads the counters that the kernel already has. It needs Linux with cgroup v2, as every current distribution has.

```
$ claude-meter resources
2026-12-24 15:12 → 2026-12-26 15:12 · by session

session                      live  observed  core-h  used   p50   p95  peak  intense  longest     RAM    swap     read
3f9c1a72                      yes    47h59m    58.6   58%  3.38  7.11  8.00    5h45m       4m  1.8 GB  8.0 GB  12.1 GB
  ~/projects/api · medium, with intense peaks
b81d44e0                      yes       37h    7.18    7%  0.48  1.44  7.99       1m       1m  770 MB  2.1 GB   1.6 GB
  ~/projects/web · relaxed, with medium peaks
shared: 1a2b3c4d + 5e6f7a8b    no       11h    2.87    3%  0.80  2.37  5.18       0s       0s  550 MB  900 MB   209 MB
  ~/projects/docs · relaxed, with medium peaks · last observed 2026-12-25 19:11

p50, p95 and the class are of the minutes with 0.1 cores or more; intense is over 4 cores, relaxed under 1; used is the
share of the CPU that the whole machine used.
Shared: these sessions run in one cgroup, and nobody can tell which of them used it.
The network of a session is approximate: its TCP to other computers, without headers or UDP; in the whole machine, 12.0 MB
or more were of connections too short to tell whose.
The whole machine: 100.3 core-hours, 2.09 cores on average, 26% of its 8 threads, up to 9.9 GB of RAM and 13.0 GB of swap,
42.7 GB read and 156 GB written, 7.4 GB received and 612 MB sent. 32% of its CPU is of other programs, not of any session.
The sessions explain 46% of what it received and 14% of what it sent.
Observed 47 h 59 min of 48 h.
Last sample 2026-12-26 15:11 (just now). The sampler is running, and writes once a minute.
Their cgroup may hold other programs too, an editor for example: b81d44e0.
```

The last 2 days by session, if you ask nothing else. `--live` leaves only the sessions that are open now; `--by` takes `session`, `project`, `chain`, `hour`, `day`, `week`, `minute` and `sample` (each interval of 10 seconds), one or several; `--since`, `--until`, `--project`, `--session`, `--chain`, `--top` and `--json` are as above, and `--sort` is `cpu`, `peak`, `intense`, `ram`, `disk`, `net` or `time`. There is nothing by account, model or folder: a process can change all three.

**What each figure is.** All the times are of *observed* time, never a count of minutes.

- **The cores of a minute** are its CPU time by the seconds of it that were observed. *Relaxed* is under 1 core, *medium* from 1 to 4, *intense* over 4 (`--cores 1,4`, or `CLAUDE_METER_CORES`). *Hard on the disk* is a minute that reads and writes over 50 MB per second (`--disk 50`, or `CLAUDE_METER_DISK`); an MB is 10^6 bytes.
- **Active** is a minute with 0.1 cores or more. A session waits for its person most of the day, so `p50` and `p95` (by the nearest rank) are of its active minutes: over all of them they would be 0 for everybody. The percent of intense time is of all the observed time.
- **The class** is that of `p50`, `with intense peaks` when `p95` is of a higher one. It starts with `mostly idle` when under a tenth of the observed time is active: a minute of 5 cores in two days is `mostly idle, intense when it works`. With no active minute it is `idle`.
- **`peak`** is the highest interval of 10 seconds, and **`longest`** the longest time in intense minutes that follow each other: one that is not intense cuts it, and so does one that is missing.
- **`RAM`** is the most that its programs had, without the cache of the disk, which the system takes back when it needs it. `swap` goes beside it: a session that is quiet for hours has almost all of its memory there.
- **The disk** is what reached a physical one: compressed swap in RAM (zram) and loop devices do not count, and what goes through LUKS, LVM or RAID counts once.
- **`received` and `sent`** (in a wide terminal, after what was read from the disk and written to it) are what the TCP connections of its programs with other computers moved, those at home too, by what the kernel counts of each one. What goes to this same machine is left out: a server on `localhost`, a container. It is approximate, and less than what went through the wire: without headers, acknowledgements, what was sent twice, UDP (QUIC, DNS, video), nor a connection that began and ended between two samples, which is almost only a download of less than 10 seconds. Those of Claude Code itself last for minutes. The figures of the whole machine are those of its real interfaces, with all of that and all of its programs; so do not take the difference as something that somebody used.
- **A row with several sessions** (a project, a chain, a day) is worked out minute by minute, as one cgroup with all of them would have shown it: what they use adds up, and so does their time in a minute, but never past what was observed of the machine in it. Two that follow each other, as after a `/clear`, are not two at once. Its peak is the highest that is sure, of a minute of all of them or of an interval of one; the real one can be higher, because their intervals are not matched.
- **`-`** is that nobody knows, which is not 0. Many systems do not give the counters of the disk to the programs of a user, for example; that of the network needs Linux 5.9 for a session, and there is none from before `meter` 0.5.0. When only a part of the range has it, a line says so.

**What counts for whom.** The kernel counts by [cgroup](https://docs.kernel.org/admin-guide/cgroup-v2.html), and each tab of Konsole and each container has its own; so has each pane of a tmux that gives them one (`tmux-spawn-….scope`). A session has all that runs in its cgroup while it is open: its builds, its servers, and also what you run by hand in that tab.

- What a session launches in it (`claude -p`, an `srt` box of [`agent-box open`](#agent-box)) counts for that session. What has its own cgroup has its own row: a Podman box, and a Claude that went through `claude-meter run`, as the one in a box of `agent-box run` that yields.
- Several sessions that share a cgroup, and that none of them launched, are one row, `shared`: it is never split, nor given to one of them. It counts for their project, or their chain, when it is the same one. The panes of a tmux that does not give them one are like this.
- A terminal that puts all of its windows in one cgroup, an editor or a plain desktop session can hold other programs too: a line under the table says of which sessions. `systemd-run --user --scope claude` gives a session a cgroup of its own anywhere.
- After a `/clear` the usage is of the new session, and what no session has shows as other programs of the machine.
- What else went through [`claude-meter run`](#heavy-work-that-yields) counts for the session that launched it, in the same row as the rest of it, also when that session ended or was cleared meanwhile: a build in the background outlives a `/clear`. Without a session it is of other programs.
- The network of a rootless Podman container goes out through a program (`pasta`) in the cgroup of whoever launched `podman`: it counts for that session, or for that `run`, and the row of a Podman box has none.
- Not counted: the last seconds of a cgroup that disappears with its session (up to 10), and what a session starts through systemd or another service (the Docker daemon, `systemctl --user start`), which is of that service. A report can be a minute behind.

**What is kept.** The intervals of 10 seconds for 7 days, the minutes for 90 days, and the sums, averages and maximums of each hour for good. Of the hours without minutes, one counts whole when it starts in the range. Of what is older than the minutes there is no `p50`, `p95`, class, nor active, intense or hard on the disk time: these come only from the part of the range that has them, and the answer says it.

**What it costs.** About 20 milliseconds of CPU every 10 seconds with 5 sessions open, almost half of them for the kernel to go through its table of connections, however many there are; some 45 MB of memory (almost half of it is shared with any other Python that runs) and a write of some 100 kB once a minute; the ledger grows up to 100 MB in 90 days with 5 sessions open all the time. It reads `/proc`, `/sys`, the records of the open sessions in `~/.claude/sessions` and, through netlink, the list of TCP connections that the kernel gives to any program, of which it keeps only the sums of each session: no address and no port. It writes only the ledger: it never changes a priority or a limit (only [`reserve`](#reserving-the-machine) does, when you ask for it). To see it before you turn it on: `claude-meter sample --for 60`.

**The only thing that it does apart from reading** is to stop (`systemctl --user stop`) the slices that `claude-meter run` left for sessions of the past, `claudeheavy-<the id of the session>.slice`, that name exactly, when nothing runs in them and their counters did not move for an hour. Without it they would pile up until the next reboot. It touches no process, cgroup or unit that `meter` did not make.

After the link in your `PATH` of the next part, turn it on with:

```
mkdir -p ~/.config/systemd/user
cp ~/.claude/plugins/marketplaces/airvzxf/plugins/meter/systemd/claude-meter-sampler.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now claude-meter-sampler.service
```

`systemctl --user disable --now claude-meter-sampler.service` turns it off, and what it recorded stays. After an update of the plugin it starts again by itself with the new version. Its problems, each one once, are in `journalctl --user -u claude-meter-sampler`.

### Space

Which project fills the disk, and which one grew this week. The timer that reads the transcripts measures it once a day, and `claude-meter space` answers from that:

```
$ claude-meter space
measured 2026-12-26 00:09 (15h ago) · change since 2026-12-19 00:04

project                size    boxes    change
~/projects/api      53.1 GB  49.0 GB   +6.2 GB
~/projects           8.4 GB      0 B  -310 MB
~/projects/web     ≥ 2.1 GB      0 B       new
acme/tools              0 B   1.2 GB       0 B
~/projects/old         gone            -4.0 GB
  gone since 2026-12-23 00:11
total             ≥ 63.6 GB  50.2 GB   +1.9 GB

≥: a part of it could not be read or measured, so it is that or more.
New: without a measure then. The 2.1 GB of all the new ones are not in the change of the total.
The projects inside another one have their own row, and are not in its size.
Disk /: 812 GB used of 1.0 TB, 140 GB free, +12.0 GB since then.
```

`--since` (7 days) says since when the change is: since the last measure that is that old or, when there is none, the first one, and it says so. `--sort change` puts first what grew the most, and `--project`, `--top` and `--json` are as above.

- **`size`** is what the files and folders of a project take in the disk, as `du -x` says it. A project inside another one counts for itself and not for the one around it, so all of them can be added up: with `--project`, a line says how much the ones inside have. A file with several names (hard links) counts once, for the first project by path. Links are not followed, and what is mounted inside is not entered.
- **`boxes`** is the folder that [`agent-box`](#agent-box) keeps for the project in `~/.local/state/agent-box`. The one of a project that is not known, or not measured, has its own row, `<owner>/<repo>`.
- **`change`** is of both together. A project without a measure then is `new`, also when its folder is older than that; if it is inside another one, what it takes went out of the size of that one. One whose folder is not there any more is `gone`, and stays in the answer while it was there in the range.
- **`≥`** is that some folders could not be read (those of a Podman box that are of another user, for example): it is that or more.
- **Left out**: your home itself, what is in a temporary folder (`/tmp`, `/var/tmp`, `/dev/shm`, `/run`, `TMPDIR`), and what is a link now. `--json` says how many.

A measure takes less than a minute for hundreds of projects, with the lowest priority of CPU and disk. `claude-meter space --measure` makes one now, and another one of the same day takes its place. It ends after 10 minutes, and what it did not reach keeps what it had; while the machine is [reserved](#reserving-the-machine) it does nothing. It looks only at sizes: it opens no file, and the ledger gets numbers, the path of each project, which it had, and where each disk is mounted.

**If you had the timer before 0.5.0**, its unit is a copy, which an update of the plugin does not change. Copy it again, or the space is measured only when you ask for it (`claude-meter status` says when it was):

```
cp ~/.claude/plugins/marketplaces/airvzxf/plugins/meter/systemd/claude-meter.service ~/.config/systemd/user/
systemctl --user daemon-reload
```

### Heavy work that yields

Several sessions, a game and the desktop share the same cores. `claude-meter run` runs one command with the lowest priority: it gets the CPU that nobody else wants, and with the machine idle it takes about the same time.

```
claude-meter run -- cargo build --release
claude-meter run -- bash -c 'make && make test'
```

- It takes a program and its arguments, not a line of shell. The exit status is that of the command: 127 when there is no such command, and 126 when it cannot be run. Nothing of `claude-meter` stays between your shell and the command, and it adds some hundredths of a second.
- `nice` does not do this: every tab of a terminal is a cgroup, and `nice` only orders the programs inside one. `run` moves itself into a scope of systemd, in a slice of its session inside `claudeheavy.slice`, which has `CPUWeight=idle`, and then becomes the command.
- **The priority never costs the command.** Without systemd (macOS, a box of [`agent-box`](#agent-box)), or when it fails or does not answer, the command runs all the same, once, with the highest `nice`, and one line on standard error says why.
- Only the CPU yields. The disk, the memory and its bandwidth do not. Nor does what a service does for the command: the Docker daemon does the work of `docker build`, while `podman build` does its own, and yields. And it is not for a command with a time limit of its own, which it can now miss, nor to measure how long something takes.
- With the sampler on, what it uses counts for its session.

**The reminder.** After a command of Claude that was heavy (`cargo build`, `make`, `npm ci`, `pytest`, `podman build`, `ffmpeg` and others like these), a hook of the plugin tells it that the next ones can go through `run`. It changes and denies nothing. It says it once an hour in each session, and not for what goes through `claude-meter` or `timeout`, nor inside a box.

### Benchmarks with neighbours

A benchmark that runs while another session builds something measures both, and nothing says so. `claude-meter bench` repeats one or two lines of shell, looks at what the rest of the machine used meanwhile, and does again the repetitions that it spoiled.

```
$ claude-meter bench --a './grade-old' --b './grade-new' --setup 'rm -rf out'
line            clean  dirty  median  fastest  slowest  variation  outside
A  ./grade-old     10      2  1.31 s   1.27 s   1.38 s       2.6%     0.74
B  ./grade-new     10      2  1.35 s   1.30 s   1.41 s       2.4%     0.81

B is 3.1% slower than A (1.2% to 5.0%).
Of 10 pairs; between brackets, the interval of 95% or more.
Outside: the cores that the rest of the machine used meanwhile, up to 3.10 in half a second. The limit is for the
average of the whole line: over 2, the repetition is dirty and is done again, with the other one of its pair.
The fastest core, after each clean one: 2900 to 3900 MHz.
The package, after each clean one: 58 to 71 °C.
```

- **In pairs.** With `--a` and `--b`, one of each goes right after the other, in a random order: a machine that gets hot or busy little by little does it to both. The answer is the median of the differences of the pairs, with an interval of 95% or more: the exact one of the median, by the order of the differences, as in the sign test. When that holds zero it says `no difference that this can tell`, and how big one would have to be. With fewer than 6 clean pairs it says neither.
- **Outside** is the cores that the machine used without those of the line. A repetition with more than `--max-outside` (2) on average is *dirty*: it is told, not used, and done again up to `--retries` times (3), with the other one of its pair. Before each one it waits for two quiet looks of 1.5 seconds in a row, and up to `--wait` (10m) in all. While the machine is [reserved](#reserving-the-machine) it is not quiet, and a repetition of that time is dirty.
- **What it does not see**: the bandwidth of the memory, the cache and the disk that a neighbour takes. A repetition can be clean and slow because of them. What a line leaves running counts as outside, and is stopped at its end, but not what leaves its session (`setsid`, a daemon). `/proc` counts hundredths of a second, so a line should take some tenths at least.
- **The options**: `--reps` (10 clean ones of each), `--warmup` (1, thrown away), `--setup` (a line before every repetition, not measured) and `--json`.
- **The exit status** is 1 when a line fails (it shows the end of its output), 3 when there were not enough clean ones, which the first line says too, and 130 after a Ctrl-C, which stops what it launched, again without what left its session, and shows what there is.

It needs Linux, and neither systemd nor the ledger, so it works in a box too. It writes no file.

**Do not run a benchmark through `claude-meter run`, nor expect that it makes one clean.** The idle priority of the neighbours helps a lot, and it is not enough. In two real benchmarks, with 3 endless compilations and 4 programs in bursts as noise (2 repetitions of each, 1 where it says so):

| | Quiet | Noise of the same weight | Noise through `run` |
|---|---|---|---|
| A test with Node, Rust and SQLite | 6.2 and 6.5 s | 17.6 and 21.1 s | 13.0 s (1) |
| 256 short processes | 1.3 s | 2.8 and 3.5 s | 1.6 and 1.7 s |

### Reserving the machine

A neighbour that compiles, or that writes a lot to the disk, can spoil the recording of a game. `claude-meter reserve` lowers the windows of the other sessions for a while, and then leaves each one as it was.

```
$ claude-meter reserve --for 2h --disk 40M
Reserved until 18:30 (2h), "recording". It also ends if this terminal closes.
Lowered, to the CPU that nobody else wants and 40.0 MB/s of each disk, to read and to write:
  ~/projects/api 1a2b3c4d (pid 68731)
  ~/projects/web 5e6f7a8b (pid 70302) + ~/projects/docs 9c0d1e2f (pid 71544), in one window
Left alone:
  ~/projects/cli 3a4b5c6d (pid 81220): it yields already, inside `claude-meter run`
What goes through `claude-meter run` has the same cap, all of it together.
The sessions that open later yield too.
To end it: claude-meter reserve --end
```

- **Only for you to ask for.** You open it in a terminal, or tell Claude that you are going to record. The other sessions see a line about it with each message: until when, that heavy work can wait, and that ending it is not up to them. It is an agreement between sessions that cooperate, not a lock.
- **What it changes**, and nothing else of `meter` does: the CPU weight (`idle`) of the unit of systemd of each window with a session and, with `--disk`, a cap on what it reads and on what it writes of each disk; and that same cap on `claudeheavy.slice`, where the work of `claude-meter run` is. One of them whose disk has a cap already, of bytes or of operations, keeps its own, and only its CPU yields: systemd would not give it back right. An idle weight only counts against what is beside it, so the unit is the one right inside `app.slice`: a whole window of Konsole with its tabs, and **all** the windows of GNOME Terminal, which are in one slice. Never the window that opens it: from GNOME Terminal, none of the others of that terminal yields, and the answer says so.
- **How it ends**: when its time is over (from 1 minute to 12 hours, and the time that the laptop sleeps counts), with `--end`, or when what opened it closes, that terminal or that session of Claude; until then a lowered window stays so, also when its own session closes. A service of systemd holds it, and whatever ends that service, a crash too, a small script gives back to each unit exactly what it had. If something could not be given back, `claude-meter reserve` says it, `--end` tries again, and no other reservation opens until it is done. To see it by yourself: `systemctl --user show -p CPUWeight -p IOReadBandwidthMax -p IOWriteBandwidthMax <unit>`, with a unit of `--json`, says `CPUWeight=[not set]` and nothing more for one that had nothing.
- **What it does not do**: the GPU, the memory, the network, a browser or any other program that is no session. A session in a text login or through `ssh` has no `app.slice`, and is left alone. The cap does not hold for a file that something else had already changed and that was not on the disk yet: Linux counts that writing for the first one. And a lowered window answers slowly if you type in it while the CPU is full.
- **The options**: `--why` (what for, which the others see: `recording`), `--only` (just the window of a session, by its id, its pid or the name of its project folder; it can be repeated), `--dry-run`, and `--json`. There is one reservation at a time, and none can be made longer: end it and open another. No notice comes when it ends, since it would be in the recording.

It needs Linux with systemd and its manager of the user: without them it says so, and lowers nothing.

### Where it comes from and where it is kept

It reads Claude Code's transcripts (those of the boxes too), the name and id of the accounts in `claude-account`, which session went on with which in the names of the handoffs, and the history of `claude-usage`; the sampler, the records of the open sessions, and the counters and the list of connections of the kernel; and `space`, the sizes in the folders of the projects and of their boxes. It never writes there. The first are undocumented: a field that is not as expected counts as missing, a line is skipped only without an id, a session, a time or a usage, and the report says how many of each there were.

The ledger is an SQLite file, `~/.local/share/claude-meter/meter.db` (`CLAUDE_METER_DIR` changes the folder), that only you can read. It holds numbers, ids, times, paths and names (of models, accounts, and the types of agent, skills and plugins that asked): no text of a prompt, an answer or a title, and no e-mail address. Nothing leaves the machine, and nothing in the program deletes a response. An older version refuses a ledger that a newer one brought up to date, and touches nothing of it. A month of heavy use, 3 GB of transcripts, takes it under half a minute the first time; after that it reads only the files that changed.

Claude gets the command and the skill from the plugin. To use it from your terminal, link it into your `PATH`:

```
/plugin install meter --marketplace airvzxf/claude-marketplace
ln -s ~/.claude/plugins/marketplaces/airvzxf/plugins/meter/bin/claude-meter ~/.local/bin/
```

What is deleted before it is read is lost, so on Linux let a systemd user timer read it every day, and then measure [the space](#space). It runs that link, and the copies outlive an update of the plugin:

```
mkdir -p ~/.config/systemd/user
cp ~/.claude/plugins/marketplaces/airvzxf/plugins/meter/systemd/claude-meter.* ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now claude-meter.timer
```

`systemctl --user disable --now claude-meter.timer` turns it off. It needs Python 3.9 or newer, on Linux or macOS.

### The JSON

`--json` prints one object, and its fields are a contract: `schema` goes up when one changes its meaning or goes away. A new one can come at any time. Tokens are whole numbers. A time is `{"epoch": 1798250596.123, "iso": "2026-12-25T20:03:16-06:00"}`. An error prints nothing there: it goes to standard error, with exit status 2 for a wrong option and 1 for anything else.

**`claude-meter report --json`**

| Field | Type | What it is, and when it is null |
|---|---|---|
| `schema` | number | `1` |
| `version` | text | that of `claude-meter` |
| `usd_is` | text | what the USD are: the equivalent at API prices |
| `range` | object | `since` and `until`, two times; `until` is not in the range |
| `by` | list of texts | the keys of the rows |
| `filters` | object | `account`, `project`, `folder`, `session`, `chain` and `model`, as they were understood; null the ones not given |
| `sort` | text | `usd`, `tokens`, `output` or `time` |
| `rows` | list of rows | below |
| `more` | number | how many rows `--top` left out |
| `total` | object | the figures of a row, of all the rows, also those left out |
| `coverage` | object | below |

**A row** has a field for each key in `by`: `project` and `folder` (the whole path, or `<owner>/<repo>` for a box whose project is not known), `session` (the whole id), `chain` (the first 8 characters of its first session), `account`, `model`, `day` and `week` (`2026-12-21`, the Monday). `project`, `folder`, `account` and `model` are null when nobody knows. With `session`, it also has `project`, `chain`, `start` and `end`; with `chain`, `project` (the one with most of the USD of the row), `sessions` (how many), `start`, `end` and `title` (of its newest handoff; null without one): these are of the whole session or chain, whatever the range. Then come its figures, which `total` has too:

| Field | Type | What it is, and when it is null |
|---|---|---|
| `responses` | number | how many |
| `input` | number | tokens out of the cache |
| `cache_write_5m` | number | tokens written to the cache for 5 minutes |
| `cache_write_1h` | number | tokens written to the cache for an hour |
| `cache_read` | number | tokens read from the cache |
| `output` | number | tokens |
| `web_searches` | number | how many |
| `usd` | number | the equivalent at API prices; null when no response has a price |
| `share` | number | percent of the USD of `total`; null without `usd`, or when the total is 0 |
| `responses_without_price` | number | how many, whose cost is not in `usd` |
| `accounts` | list | the names of its accounts, and a null when some is unknown |
| `weekly_percent` | object | account → estimated points of its weekly limit, null for one with more than 5% of its USD of the row in days without a rate; the whole of it is null without any (`coverage.weekly_percent` says why) |

**`coverage`**

| Field | Type | What it is, and when it is null |
|---|---|---|
| `first_response` | time | since when there is data; null when the ledger is empty |
| `starts_before_data` | true or false | whether the range starts before that |
| `usd_by_account_basis` | object | the USD whose account is `measured`, `inferred` and `unknown` |
| `responses_without_price` | number | how many |
| `models_without_price` | object | model → how many responses |
| `weekly_percent` | object | `estimated` (true or false), `why_not` (text; null when it is), `days_without_rate` (list of days) and `rate_of_all_accounts` (list of the accounts that have too few days of their own) |
| `outside_the_ledger` | list | for each account with days that have a reading and a rate: `account`, `days` (how many), `points_measured`, `points_explained` and `outside` (true when the first are clearly more); null when it was not worked out, as `why_not` says |
| `ambiguous_handoff_ids` | number | ids of handoffs that are of two sessions, and join nothing |
| `lines_lost` | number | lines of the transcripts that could not be used |
| `fields_ignored` | number | fields of the transcripts that were not of their type |
| `last_read` | time | when the transcripts were read; null if never |
| `refreshed` | true or false | whether this command read them |
| `note` | text | why it did not, when it was asked to, or that a read did not end and some usage has no account or project yet; null otherwise |

**`claude-meter resources --json`**

| Field | Type | What it is, and when it is null |
|---|---|---|
| `schema` | number | `1` |
| `version` | text | that of `claude-meter` |
| `range` | object | `since` and `until`, two times; `until` is not in the range |
| `by` | list of texts | the keys of the rows |
| `filters` | object | `project`, `session` and `chain`, as they were understood, null the ones not given; and `live`, true or false |
| `thresholds` | object | `active_cores`, `relaxed_under_cores`, `intense_over_cores` and `disk_over_mb_per_second` |
| `sort` | text | `cpu`, `peak`, `intense`, `ram`, `disk`, `net` or `time` |
| `rows` | list of rows | below |
| `more` | number | how many rows `--top` left out |
| `machine` | object | the figures of a row from `observed_seconds` on, but `share_of_used_percent`, of the whole machine, whatever the filters; also `threads`, `other_programs_cpu_seconds` and `other_programs_percent` (what is of no session), `network_unseen_bytes` (received and sent by connections with other computers that ended before any sample saw them, or more), and `network_received_by_sessions_percent` and `network_sent_by_sessions_percent` (the part of its network that the sessions explain), these three null when nobody knows; null without samples in the range |
| `coverage` | object | below |

**A row** has a field for each key in `by`: `session` (the whole id), `project`, `chain`, `day` and `week` as above, and `hour`, `minute` and `sample` (`2026-12-21T14:00-06:00`, with its zone). `project` is null when nobody knows it. A row apart, of sessions that share a cgroup, has null in the keys that are not the same for all of them. With `session`, it also has `project` and `chain`; with `chain`, `project` (the one with the most CPU) and `title` (of its newest handoff; null without one). Then come:

| Field | Type | What it is, and when it is null |
|---|---|---|
| `shared` | list of texts | the ids of the sessions of a row apart; null in any other |
| `sessions` | number | how many |
| `live` | true or false | whether any of them is open now |
| `last_observed` | time | the last minute of the range with data of it (the last hour, when only that is left) |
| `observed_seconds` | number | how long it was observed |
| `cpu_seconds` | number | its CPU time |
| `core_hours` | number | the same by 3600 |
| `average_cores` | number | its CPU time by the observed time |
| `active_seconds` | number | the time in active minutes; null without minutes |
| `active_percent` | number | the same, of the observed time with minutes; null without them |
| `p50_cores` | number | of the active minutes; null without any |
| `p95_cores` | number | of the active minutes; null without any |
| `highest_minute_cores` | number | the cores of its highest minute |
| `peak_cores` | number | those of its highest interval of 10 seconds |
| `peak_is_lower_bound` | true or false | whether the real peak can be higher: several sessions at once |
| `class` | text | whether it is relaxed or intense, in words; null without minutes |
| `intense_seconds` | number | the time in intense minutes; null without minutes |
| `intense_percent` | number | the same, of the observed time with minutes; null without them |
| `longest_intense_seconds` | number | the longest time in intense minutes that follow each other; null without minutes |
| `cpu_wait_seconds` | number | how long something of it waited for a free CPU, added up over its sessions; null when nobody knows |
| `ram_average_bytes` | number | null when nobody knows |
| `ram_max_bytes` | number | null when nobody knows |
| `swap_average_bytes` | number | null when nobody knows |
| `swap_max_bytes` | number | null when nobody knows |
| `disk_read_bytes` | number | null when nobody knows |
| `disk_written_bytes` | number | null when nobody knows |
| `disk_peak_bytes_per_second` | number | read and written, in its highest interval; null when nobody knows |
| `disk_hard_seconds` | number | the time in minutes hard on the disk; null without minutes, or when nobody knows |
| `network_received_bytes` | number | of a session, by its TCP connections with other computers; of the machine, by its real interfaces; null when nobody knows |
| `network_sent_bytes` | number | the same |
| `network_peak_bytes_per_second` | number | received and sent, in its highest interval; null when nobody knows |
| `share_of_used_percent` | number | percent of the CPU that the whole machine used in the range; null when nobody knows |
| `share_of_all_percent` | number | percent of what all the threads of the machine could give while it was observed; null when nobody knows |

**`coverage`** of `resources`

| Field | Type | What it is, and when it is null |
|---|---|---|
| `first_sample` | time | since when there is data; null without any |
| `starts_before_data` | true or false | whether the range starts before that |
| `observed_seconds` | number | how much of the range the sampler was running and the machine awake |
| `network_observed_seconds` | number | in how much of that the network of the machine is known: with less, its figures are of only that part |
| `range_seconds` | number | how long the range is, until now at most |
| `sampler_running` | true or false | whether the sampler is running now |
| `last_sample` | time | the last one in the ledger; null without any in the last 7 days it ran |
| `only_sums_until` | time | before it only the sums, averages and maximums of each hour are left; null when the range has all of its minutes |
| `wide_sessions` | list of texts | the sessions of the rows whose cgroup may hold other programs |
| `unknown_figures` | object | `disk`, `cpu_wait`, `ram`, `swap` and `network`: the sessions of the rows without that figure, for all or part of the time |
| `counted_inside` | list | with `--session`, where it was counted because others launched it: `inside` (their ids), `first` and `last` (two times); null without that filter |
| `note` | text | why there is nothing, and how to turn the sampler on; null otherwise |

**`claude-meter space --json`**

Without any measure it is an error, with exit status 1. The bytes are what the files take in the disk.

| Field | Type | What it is, and when it is null |
|---|---|---|
| `schema` | number | `1` |
| `version` | text | that of `claude-meter` |
| `measured` | time | when the last measure began |
| `measure_seconds` | number | how long its walk took |
| `stale` | true or false | whether that was more than 2 days ago |
| `since` | time | what `--since` asked for; null with `all` |
| `compared_with` | time | the measure that the changes are since |
| `starts_before_data` | true or false | whether there was none as old as `since`, and so that one is the first |
| `filters` | object | `project`, as it was understood; null when it was not given |
| `sort` | text | `size` or `change` |
| `rows` | list of rows | below: one for each project, never one inside another |
| `more` | number | how many rows `--top` left out |
| `total` | object | of all the rows, also those left out: `projects` (how many are there), `own_bytes`, `boxes_bytes`, `change_bytes` (without the new ones), `new_bytes` (what these take), and `own_at_least` and `boxes_at_least` (true or false: whether a part of each could not be read or measured) |
| `disks` | list | for each file system with a project, your home or the ledger: `mount`, `size_bytes`, `used_bytes`, `free_bytes` (for you, which can be less than the rest) and `change_bytes` (of what is used; null when it was not measured then) |
| `not_reached` | number | how many projects and folders of boxes the last measure had no time for |
| `left_out` | object | how many projects the last measure left out: `missing` (the folder is not there), `no_folder` (a file, a link, or below one), `unreachable` (it cannot be looked at), `home` (your home, or what holds it), `temporary` and `in_boxes` (in the folder of the boxes) |

**A row**

| Field | Type | What it is, and when it is null |
|---|---|---|
| `project` | text | its path, or `<owner>/<repo>` for boxes whose project is not known or not measured |
| `own_bytes` | number | its folder, without the projects inside |
| `files` | number | how many it has |
| `boxes_bytes` | number | its folder of boxes, 0 without one; null when the time did not reach it |
| `box_files` | number | how many it has; null as that one |
| `total_bytes` | number | both together; null when one is not known |
| `change_bytes` | number | of both, since `compared_with`; negative for one that is gone; null for a new one, or when nobody knows |
| `new` | true or false | whether there was no measure of it then |
| `gone` | true or false | whether its folder is not there any more |
| `unreadable_folders` | number | how many could not be read, so `own_bytes` is that or more |
| `unreadable_box_folders` | number | the same of `boxes_bytes`; null as that one |
| `measured` | time | when its figures are of: before the last measure, when that one did not reach it or found it gone already |
| `projects_inside` | number | how many it has inside, at any depth |
| `inside_own_bytes` | number | what the folders of these take together |
| `inside_boxes_bytes` | number | what the boxes of these take together |

**`claude-meter status --json`**

| Field | Type | What it is, and when it is null |
|---|---|---|
| `schema` | number | `1` |
| `version` | text | that of `claude-meter` |
| `ledger` | text | the path of the file |
| `bytes` | number | its size |
| `responses` | number | how many |
| `first_response` | time | null when the ledger is empty |
| `last_response` | time | null when the ledger is empty |
| `sessions` | number | how many |
| `projects` | number | how many |
| `accounts` | list | `account` (null for the unknown), `responses`, and how many of them are `measured`, `inferred` and `unknown` |
| `last_read` | time | null if never |
| `timer` | text | `active`, `inactive` or another word of systemd; null when it does not answer |
| `cleanup_days` | number | after how many days Claude Code deletes a transcript |
| `late` | true or false | whether the last read is older than half of that |
| `sampler_running` | true or false | whether the sampler is running now |
| `first_sample` | time | since when there is CPU, memory and disk (and network, from `meter` 0.5.0 on); null without any |
| `last_sample` | time | the last one in the ledger; null without any |
| `sample_rows` | object | how many rows there are in `raw` (the intervals), `minutes` and `hours` |
| `last_measure` | time | when the space was measured last; null if never |

`claude-meter ingest --json` prints `schema`, `read`, `unchanged` and `unreadable` (files), `new` and `updated` (responses), `lines_lost`, `fields_ignored` and `seconds`, of that run.

**`claude-meter bench --json`**

It also prints this with exit status 3 or 130, when there were not enough clean repetitions.

| Field | Type | What it is, and when it is null |
|---|---|---|
| `schema` | number | `1` |
| `version` | text | that of `claude-meter` |
| `enough` | true or false | whether there were as many clean repetitions as were asked for |
| `why_not` | text | why there were not; null when there were |
| `asked` | number | the clean repetitions of each line that were asked for |
| `max_outside_cores` | number | over how many cores of the rest of the machine, on average, a repetition is dirty |
| `lines` | list | one for each line |
| `difference` | object | how B differs from A; null without `--b`, or without a clean pair |
| `repetitions` | list | each one, in the order that they ran, without the warm-up |

**`lines`**

| Field | Type | What it is, and when it is null |
|---|---|---|
| `name` | text | `A` or `B` |
| `line` | text | the line of shell |
| `clean` | number | the repetitions that were used |
| `dirty` | number | the ones that were not; of a pair, both |
| `median_seconds` | number | of the clean ones; null without any, and so are the ones that follow |
| `fastest_seconds` | number | of the clean ones |
| `slowest_seconds` | number | of the clean ones |
| `variation_percent` | number | the standard deviation by the mean; null with fewer than two |
| `outside_cores` | number | the median of the cores that the rest of the machine used |

**`difference`**

| Field | Type | What it is, and when it is null |
|---|---|---|
| `pairs` | number | how many clean ones |
| `median_percent` | number | the median of the differences of the pairs; over 0, B takes longer |
| `low_percent` | number | where the interval of 95% or more starts; null with fewer than 6 pairs |
| `high_percent` | number | where it ends; null with fewer than 6 pairs |
| `sentence` | text | the same in words; null with fewer than 6 pairs |

**`repetitions`**

| Field | Type | What it is, and when it is null |
|---|---|---|
| `name` | text | `A` or `B` |
| `clean` | true or false | whether it was used: of a pair, both or none |
| `seconds` | number | how long it took |
| `outside_cores` | number | the cores that the rest of the machine used meanwhile |
| `peak_outside_cores` | number | the most of them in half a second |
| `mhz` | number | the frequency of the fastest core right after it; null when it cannot be read |
| `celsius` | number | the temperature of the package right after it; null when it cannot be read |

**`claude-meter reserve --json`**

Also with `--for`, when it opens one, and with `--dry-run`.

| Field | Type | What it is, and when it is null |
|---|---|---|
| `schema` | number | `1` |
| `version` | text | that of `claude-meter` |
| `reserved` | true or false | whether the machine is reserved now; false with `--dry-run` |
| `dry_run` | true or false | whether it only says what it would do |
| `not_undone` | true or false | whether something that an earlier reservation changed is not given back yet |
| `why` | text | what for; null when nothing is reserved, or when a reservation is just starting or ending, and so are the ones that follow until `run_why_not`, but for the lists, which are empty |
| `start` | time | when it opened |
| `end` | time | when its time is over |
| `left_seconds` | number | until then |
| `holder_pid` | number | the process that it ends with |
| `session` | text | the session that opened it; null from a terminal |
| `project` | text | the project of that session; null from a terminal |
| `disk_bytes_per_second` | number | the cap of `--disk`; null without one |
| `disks` | list | the disks with that cap, as `8:0` |
| `only` | list | what `--only` said |
| `windows` | list | the windows that it lowers |
| `run_capped` | true or false | whether the slice of `claude-meter run` has the cap, or would have it with `--dry-run`; false also when it keeps one that it had, and null without `--disk` or while it is not known |
| `run_why_not` | text | why it has not; null when it has |
| `left_alone` | list | the sessions that it does not lower |

**`windows`**

| Field | Type | What it is, and when it is null |
|---|---|---|
| `unit` | text | the unit of systemd |
| `sessions` | list | the ones that are in it now |
| `lowered` | true or false | whether it has all that it was given; null while that is tried, and with `--dry-run` |
| `why_not` | text | why it has not; null when it has |
| `disk_capped` | true or false | whether its disk has the cap, or would have it with `--dry-run`; false when it keeps one that it had, and null without `--disk` or while it is not known |

**`sessions`**

| Field | Type | What it is, and when it is null |
|---|---|---|
| `session` | text | its id |
| `project` | text | its project; null when its record has no folder |
| `pid` | number | its process |

**`left_alone`**

| Field | Type | What it is, and when it is null |
|---|---|---|
| `session` | text | its id |
| `project` | text | its project; null when its record has no folder |
| `pid` | number | its process |
| `why` | text | `same_window` or `same_terminal` as the one that opens it, `yields_already` (it is inside `claude-meter run`), `no_window` that can be lowered, or `not_named` in `--only` |

**`claude-meter reserve --end --json`**

It also prints this with exit status 1, when something is not as it was.

| Field | Type | What it is, and when it is null |
|---|---|---|
| `schema` | number | `1` |
| `version` | text | that of `claude-meter` |
| `ended` | true or false | whether there was something to end |
| `undone` | true or false | whether each unit is as it was |
| `why_not` | text | what went wrong; null when nothing did |
| `units` | list | the names of the units that it had changed |
| `not_as_before` | list | the ones that are not as they were: `unit` and `why` |

## Command-line tools

Standalone commands in `tools/`, not plugins: link them into your `PATH` from a clone (`ln -s "$PWD/tools/<tool>/<tool>" ~/.local/bin/`), or take a release archive (`<tool>-vX.Y.Z`) from the [releases](https://github.com/airvzxf/claude-marketplace/releases).

- **`claude-account`** (bash, `jq`, `curl`; `flock` for `save` and `use`): keeps several Claude Code logins on one machine and swaps between them without the browser. Only the login (`~/.claude/.credentials.json`) and the account keys of `~/.claude.json` are swapped; settings, plugins, memory and sessions stay shared. `save <name>`, `use <name|auto>` (`auto` picks the login with the most room left), `list` (with each login's open sessions when `claude-sessions` is in your `PATH`), `whoami`, `usage [name]`, `--version`. Saved logins are kept in `~/.local/share/claude-accounts/`, readable only by you. Open sessions re-read the login from disk, so a switch moves every open session to the new account. Renewing a login spends its old copy, so `save` and `use` store a login only in the folder of the account that it is of, replace none before its newest copy is stored, run one at a time, and repair what a switch that was cut (even by a power cut) left behind. The server says whose a login is; when it cannot (no network, an expired token), the files here decide if they prove it, and if they do not, nothing changes and the message says what to do. It does not cover a login that an open session renews in the instant between the last look at the file and its replacement; what a session writes after the command ends, the next `use` or `save` repairs.
- **`claude-usage`** (bash, `jq`, `curl`, `flock`; Podman for logins that are not active; `notify-send` for `--notify`): tracks the 5-hour window and the weekly limit of each account saved with `claude-account` (and Antigravity through `agy`), keeps a history, and with `--keepalive` (the systemd user units in `tools/claude-usage/systemd/`) records each window as it closes and sends a minimal prompt after it ends to open the next one. `claude-usage --help` has the details.
- **`handoff-watch`** (Python 3.9+, Linux; `notify-send` for `--notify`): for `handoff` with `autoContinue` on. It finds the sessions working alone that need you and prints what to run: `claude --resume <id>` for one that closed before it wrote its brief (a crash, a reboot), a new session on the brief for one that did not go on, or what to type in its terminal for one that waits for a permission, failed, or gave no news for a long time. One that waits for a usage limit is left alone until 5 minutes after the reset, and one that waits for its turn (`takeTurns`) for as long as it goes on looking. Alone, it lists them; with `--notify` (the systemd user timer in `tools/handoff-watch/systemd/`, every minute) it sends one desktop notification per problem; with `--json` it prints the same list as JSON, for other programs. It only reads local files. For a session of an `agent-box` box, the command opens it inside that box (`agent-box open ...`), never on the host. It also tells when any session of a box, even one you started, has waited two minutes for a permission or an answer, and how to reach its terminal when that is in tmux. Any other session you started or wrote in is yours to look after: of those it only tells when their brief was to go on alone and did not, when Claude Code said that it would continue them by itself after a usage limit and then cancelled it without you (the login changed or it restarted, for example), or when it cannot read them. The sessions in Claude Code's temporary folder, tests that nobody will resume, are left out: the list says how many, and `--all` shows them. `handoff-watch --help` has the details and the install commands.

## License

[AGPL-3.0-or-later](LICENSE).

## Releases

Claude Code takes updates from the `version` in each plugin's `plugin.json` and in `.claude-plugin/marketplace.json`, not from tags: bump both together (CI checks they match). For `sessions` and `meter`, also bump `VERSION` in `plugins/sessions/bin/claude-sessions` or `plugins/meter/bin/claude-meter`: the unit tests (`python3 -m unittest discover -s tests`, which also run the tools in a throwaway `HOME` and test how `claude-usage` reads its windows and schedules the keep-alive) check it matches. Each release is also a signed tag, `<plugin>-vX.Y.Z`, on the merge commit in `main`. A tool in `tools/` is released the same way, as `<tool>-vX.Y.Z`, after bumping the `VERSION=` line of its script (its `--version` prints it):

```
git fetch origin
git tag -s usage-line-v0.2.0 -m 'release: usage-line 0.2.0' origin/main
git push origin usage-line-v0.2.0
```

The `release` workflow checks that the tag is on `main`, that it is signed by a trusted PGP key in `.github/trusted-signers.asc` and that both manifests (for a tool, its `VERSION=` line) carry its version, then publishes a GitHub release with the plugin's or tool's folder as `.zip` and `.tar.gz` and their `SHA256SUMS`. Its notes (`.github/release-notes.sh`) list the commits that touched that folder since the previous tag of the same plugin or tool. To verify a tag locally against the allow-list:

```
GNUPGHOME=$(mktemp -d) sh -c 'gpg --import .github/trusted-signers.asc && git -c gpg.format=openpgp verify-tag --raw usage-line-v0.2.0'
```
