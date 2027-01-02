---
name: handoff
description: Write a session handoff so the work can continue after /clear or in a new session, or resume from one. Use at every task boundary whatever the context size (a task, with its commit/push/PR/CI/merge/release chain, is finished and the next step is another task or asking the user what to do next), when the user types /handoff, says the context is large, says they will switch session or account, or when a [context-guard] or [quota-guard] note asks for it. Use `/handoff resume` (or when the user asks to continue previous work and a handoff exists) to pick the work up again.
argument-hint: "[resume [file] [--forced] | note for the next session]"
---

# Session handoff

Many sessions may run in the same directory at once, so every session has
its own handoff file. Handoffs live outside every repository, so they never
get committed, and outside `~/.claude/`, where every write asks for
permission:

    ~/.local/state/claude-handoffs/<slug>/<YYYYmmdd-HHMMSS>-<sid8>.md   open
    ~/.local/state/claude-handoffs/<slug>/archive/                       claimed or replaced

`<slug>` is the session's project root, the folder the session started in,
with symbolic links resolved and every character that is not a letter or
digit replaced by `-`. A `cd` in the shell does not change it: the shell's
current directory is never the slug. The plugin writes this session's folder
into the first line below, the same folder its hooks list at the next start.
`<sid8>` is the first 8 characters of this session's id,
`${CLAUDE_SESSION_ID}`. Set the variables with:

```bash
d='@HANDOFF_FOLDER@'
case "$d" in @*) d="${XDG_STATE_HOME:-$HOME/.local/state}/claude-handoffs/$(pwd -P | sed 's/[^A-Za-z0-9]/-/g')"; echo "folder not filled in by the plugin; guessed from the shell's directory" >&2;; esac
sid8="$(printf %.8s '${CLAUDE_SESSION_ID}')"; mkdir -p "$d/archive"; echo "$d $sid8"
```

If it prints that the folder was not filled in, the guess is right only when
the shell is in the folder the session started in: `cd` there first.

Arguments: `$ARGUMENTS`

## Language

Write the handoff, and every message to the user in both modes, in the
language the user writes in, the text under the
section headings of the template below; keep the headings themselves as
written, so every session finds them. Keep in their original form only what must
stay literal: commands, paths, code, identifiers, quoted output, and text
the repository rules want in English (commits, PRs). The next session
copies the language of the handoff, so an English handoff makes it drift
to English.

## When to write one

At every task boundary, whatever the context size: the task is finished and
validated, and the next thing would be another task or asking the user what
to do next. Write the handoff instead, with that question under "Open
questions". Do not wait for the [context-guard] warning.

A task includes its follow-up chain (commit, push, PR, CI, merge, `git pull`,
tag/release and its CI): never hand off between its links. Only the hard
limit (never the limit of a small task) may cut a chain, at a clean link (CI
finished, not running), or a [quota-guard] note that says to close. For that
one, a CI run still going is a clean link too, and so is a box at work: do not
wait for it. The handoff names the run (of a box, `agent-box wait <run id>`),
and checking it is the start of the next step.

Write it even when nothing is pending: the next session starts from its
summary, so the user can begin something new with the context of this one.

## Mode 1: `resume [file] [unattended] [--forced]`

@HANDOFF_QUOTA@When the first argument is `resume`, or the user asks to continue previous
work:

1. Pick the handoff:
   - the file given after `resume` (`unattended` and `--forced` are never the
     file), or the one a SessionStart note says the previous session in this
     terminal left;
   - otherwise, if exactly one open handoff is less than 7 days old, that one:
     `find "$d/" -maxdepth 1 -type f -name '????????-??????-????????.md' -mtime -7`
     lists them (a file with another name is not a handoff, or was renamed by
     hand);
   - otherwise list every open one (`ls -l "$d"/*.md`: file, `# ` title, age)
     and ask the user which one. If there is none, say so and stop.

   Never resume one older than 7 days that the user did not pick, not even
   when it is the only one: its work may be long done. When you resume a
   recent one and there are older ones, begin your reply, the last message
   of the turn, with one sentence that says so and gives the title of the
   newest of them.
2. Claim it, so no other session takes the same work:
   `mv "<file>" "$d/archive/$(basename "<file>" .md).claimed-$sid8.md"`.
   If `mv` fails, another session already claimed it: tell the user and
   stop. Read the claimed copy whole, with the Read tool: a shell command's
   output may be cut. When Read gives only a part, call it again with `offset`
   until the last line. Never skip "Lasting facts", however long the list is:
   any of its lines may be a rule for the next step.
3. Check that reality still matches it before trusting it: run
   `git status --short`, `git log --oneline -5` and the "Verify" command
   from the handoff. Report any mismatch (unexpected commits, dirty files,
   a failing check) before doing anything else.
   Its "Lasting facts" are the lasting facts of every earlier session of
   this work.@HANDOFF_BOOK@
   A usage figure or a reset time written in it is of when it was written,
   maybe of another account: never wait for it nor ask about it. The plugin
   looks at the usage now, and says so in this text when it matters.
4. Say in two or three lines where the work stands, what the next step is
   and which words of the original request it serves. Judge that yourself,
   as `Next step serves` is judged in Mode 2, whatever the handoff says: when
   it serves nothing, whether it goes on here is an open question, even if
   the handoff does not ask it.@HANDOFF_BOX_WHO@
5. With `unattended`, the plugin started this session by itself and the user
   may not be there. Skip the rest of this point: do not ask the open
   questions, carry them unchanged to the next handoff, and go to point 6.
   - Do only what the handoff says and what the user already allowed for this
     work, push, pull request, merge and release included. Never do on your
     own a step that needs a permission the user has not given (it is in
     "Lasting facts" when they gave it).
   - A next step or a task that waits on a question (`After Qn`,
     `blocked: Qn`, "ask the user") still waits. If the next step turns out
     to need an answer or a permission, or to serve nothing in the original
     request, do not guess: do what does not depend on it, then write the
     handoff with the question and `Continue alone: no`. Do the same, before
     any work, when point 3 found a mismatch you cannot explain.

   @HANDOFF_QUESTIONS@ open questions come before any work. If "Open questions" lists
   anything other than `None`:
   - Ask every question with options through the AskUserQuestion tool, in
     the same order and with the same options (recommended one first),
     up to 4 per call; make more calls if there are more. If that tool is
     not available, write them as a numbered list with lettered options.
   - Write the `discussion` items as plain text in the same message, just
     before the first tool call, so the user sees every open item at once,
     before any work starts.
   - After the answers, do only the work they unblock. The next step, or a
     task marked `blocked: Qn`, waits until Qn is answered. Never pick an
     answer for the user, and never assume a default because they did not
     answer.
   - End the turn with "Waiting for your answer:" (in the user's language) listing every item
     still open, `discussion` ones included.
   - Append each answer to the claimed copy, under the question, as
     `→ Answer: ...`, so a later handoff keeps it.
   An older handoff without this section may still hide questions in
   "Status" (`ask user`, `user decides`) or in the next step ("ask the
   user", "offer"): treat those as open questions too.
6. Then do the next step, with its whole follow-up chain (commit, push,
   PR, CI, merge, release) when it has one, in this session. Do not
   re-read files the handoff says are understood unless the next step
   needs them. When it is done, write a new handoff (see "When to write
   one") instead of asking the user what is next.@HANDOFF_BOX@

## Mode 2: write a handoff (default)

### Step 1: reach a clean point

- Do not start anything new. Finish or back out the step in progress.
- Whatever can still change the work comes before the handoff: a review
  still to come, its experiments and the changes it brings. A handoff written
  before them has the wrong status, questions and next step.
- Run the project's real checks for what was done (tests, build, lint, or
  the command that proves the feature works) and keep their exact result.
  Never write "done" or "passing" for something you did not run in this
  session; write "not verified" instead.
- If the user's rules say to commit at task boundaries, commit now.
- Collect the open questions: everything you asked the user in this
  conversation that they have not answered yet, every decision that is
  theirs to make, and every point left to discuss. Do not ask them now:
  an answer given after the handoff is written is lost at `/clear`. The
  only exception is a decision needed to reach a clean point: ask it with
  AskUserQuestion before writing the file, and record the answer under
  "Decisions and constraints".

### Step 2: the lasting facts

The handoff is rewritten at every session, so what it leaves out is gone
for good. Facts that outlive the current task live in its "Lasting facts"
section, and the plugin carries them: as soon as you write the file, it puts
there every line of the handoff this session resumed, numbered `F1`, `F2`...
Do not copy those lines. Write in the section only what changed:

    - <new fact, with its exact names, numbers and reason>
    - retire F7: <why>

Add one line per new fact, whether or not the next step needs it: only this
section is carried, and a fact written only under "Decisions and constraints"
is lost at the next rewrite. A lasting fact is what the user said about how
they want to work, what they allowed or forbade, limits, people, dates,
equipment and places; a decision whose reason the code does not show;
something tried and ruled out, with its result. Not: which task was asked for
or done, how the code behaves, what `git log` or the code shows, an
instruction meant for one session only, or what a line already says.@HANDOFF_BOOK_MARKS@

The section has no size limit. Never retire, shorten or merge lines to save
space, however long it gets: a detail left out is lost for good.

Retire a line only when a new one replaces it, when it was wrong, when the
user takes it back, or when the work it belongs to is finished and it can
serve no other; how the user works and what they forbid stays from one piece
of work to the next. In doubt, keep it. The line that replaces another says
the whole fact again, with everything of the old one that still holds, not
only what changed.

Never put secrets, tokens or e-mail addresses in it. If one got in, delete its
line, first from the claimed copy and this session's archived handoffs, then
from the open one, and write no `retire` line for it: that line would quote it.

A handoff written before this section existed has no "Lasting facts", so the
plugin has nothing to carry from it. When the one this session resumed (its
claimed copy, `"$d"/archive/*.claimed-$sid8.md`) has no such section, read its
"Decisions and constraints" and the answers under its "Open questions" again,
and add a line here for each lasting fact that still holds. Those have no
number yet, so there is nothing to retire: leave out what no longer holds.

If the first command said that the plugin did not fill in the folder, nobody
carries them: copy every line yourself, word for word.

### Step 3: write the file

Move any open handoff of this session (`"$d"/*-$sid8.md`) to `archive/`.
When there was one, read it and start from it: change only what changed since,
and keep every open question that has no answer, with its options and what it
blocks. The same goes for the questions of the handoff this session resumed.
Then write `"$d/$(date +%Y%m%d-%H%M%S)-$sid8.md"` with exactly these
sections. Keep it under about 80 lines, not counting "Lasting facts": it is
a brief for a colleague, not a log. Facts the next session can get from
`git log` or the code do not go in.

```markdown
# <goal in one line>

- Date: <YYYY-mm-dd HH:MM>  Directory: <cwd>  Branch: <branch> @ <short sha>
- Original request: <the goal, in the user's words; shortened only if long>
- Next step serves: "<the words of the original request it works for>"
- User looks first: at nothing, <the tasks left of the part in progress>
- Continue alone: yes | no (<why>)

## Status
| # | Task | Status | Evidence |
|---|------|--------|----------|
| 1 | ... | done / in progress / pending / blocked: Q1 | `command` → result, or commit sha |

## Open questions
- **Q1** (blocks: task 3 / next step / nothing): <the question, as it will be asked>
  - Context: <one line with what the user needs to know to decide>
  - Options: A) <recommended> (recommended) · B) <...> · C) <...>
- **Q2** (discussion): <topic to talk over, with no closed options>

## Next step
<the one next task, concrete enough to start without asking, with its whole chain if it has one ("... → commit → PR → CI → merge → release"); if it depends on a question: "After Q1: ..."; if all that is left is asking what is next: "After Q1">

## Decisions and constraints
- <only what serves the next step alone; anything that outlives it goes in "Lasting facts", even when the next step needs it too>

## Lasting facts
- <only the new facts and the `retire F7: <why>` lines, or `None`; the plugin adds the earlier ones>

## Pitfalls
- <traps found: flaky tests, commands that need flags, files not to touch>

## Verify
`<one command that checks the state is the one described>`

## Key files
- `path` — why it matters (only those the next step needs)
```

Rules for the content:

- Every "done" row has evidence: the command and its result, or a commit.
- `Original request` is the goal every later session is measured against:
  copy it word for word from the handoff this session resumed. Add to it, with
  the date, only a goal the user set later; an answer to your question or an
  OK to one step is not a goal. When the user moves on to other work, that
  request replaces it.
- `Next step serves` compares the next step with the goal in `Original
  request`, not with what the user allowed. When it is follow-up work that a
  test or a side step left behind in another project, such as a branch to
  publish or a bug to fix there, no words of the goal ask for it, even when
  the user said yes to it. Take a pending task that does serve the goal as the
  next step instead. With none left, the line is
  `- Next step serves: nothing, <what it is>` (`nothing` in English: the plugin
  reads it), and whether it goes on here is an open question that blocks the
  next step: A) in a session of its own, in its project, with a prompt you
  leave ready (recommended) · B) here · C) leave it. Once the user chooses
  "here", that work is part of the goal: add it to `Original request`.
- `User looks first` says whether the user has to see the finished work before
  the next step. Compare what was finished with what comes next. The user looks
  first in two cases:
  - What was finished is the first whole piece of a series that depends on their
    taste (a video, a text, a song, a lesson, a screen), they have not seen it,
    and the next step makes or finishes another. The pieces left are not a
    reason to go on: all of them may have to be done again.
  - What was finished is a whole part of the request, and the next step starts
    another part. A part is a group of tasks with a result of its own: a
    milestone, a version, a migration, the «first this» of «first this, then
    that». That one request names all the parts does not make them one. Some
    tasks of the group, done and tested, are not yet a part; and loose points of
    a list (five fixes, three ideas) are together one part, also when each was
    published.
  Then the line is instead
  `- User looks first: at "<what was finished>", <where to see it>`, and
  `Continue alone` is `no`. It is `at nothing` while other tasks are left of the
  same part; when the user said, in their own words, to go from one to the next
  without them (quote those words); when they already liked the first piece; and
  when a check, and not their taste, says that the pieces are right.
  One exception: when the next step is only to write the plan of the next part,
  for the user to approve, write `at nothing, plan first` and go on: they look
  at the finished part and at the plan together.
  Whenever a first piece or a part was finished and the user did not say to go
  on without them, whether they accept it is an open question that says where to
  see it: A) accept it and go on (recommended) · B) change something first, and
  look at it again · C) stop here. It blocks the next step, or, with
  `plan first`, the step after the plan. Their answer, and any words of theirs
  to go on without them, are lasting facts: a later session needs them to fill
  in this line.
- `Continue alone` is read by the plugin: write `yes` or `no (<why>)`, those
  words in English, the reason in the user's language. Going on alone is
  @HANDOFF_ALONE@ in this session; when it is on, the user turned it on so that
  the tasks they already asked for follow one another, each in its own session,
  without them. So the default is `yes` while such a task is left. Write `no`
  only when no such task is left, when the user looks first, or when the next
  step was never asked for, serves `nothing`, waits on an open question, needs a
  permission the user has not given, or something of this session is still
  running or failing.
  These are not reasons for `no`: "one task per session" or "only task 1 now"
  (the next session is the next task's turn), an open question that blocks
  only a later task, not having asked "shall I start task 2?", a usage limit
  (the plugin waits by itself for the reset or for another account), the user
  saying that they will switch accounts (the next session goes on with the new
  one) unless they also ask to stop, or a CI run or a box that a [quota-guard]
  note told you not to wait for.
- Write what remains as concrete tasks, not "continue the work".
- Every question for the user goes under "Open questions", never only
  in "Status" or "Next step"; those only point to it
  (`blocked: Q1`, "After Q1: ..."). Give each question with a clear choice
  2 to 4 options, the recommended one first; mark open-ended topics
  `discussion`. One decision per question: split a sub-question into its
  own Qn, or it gets lost in the question dialog. With no questions, write
  `None`.
- Write down what the next step needs from what you read (facts, numbers,
  conclusions), so the next session does not read it again.
- Never put secrets, tokens or e-mail addresses in the file.
- Do not copy rules that already reach every session (CLAUDE.md, memory,
  skills, such as commit signatures or CI rules): the next session gets
  them anyway. Only write decisions and preferences from this conversation;
  the plugin keeps the earlier ones in "Lasting facts".
- Results already given to the user are "done", not "pending".
- A handoff written at a task boundary with no known next task still has
  a "Open questions" entry: "What is next?" with the options you would
  have offered (recommended first), or `discussion` if there are none.
- If `$ARGUMENTS` holds a note (anything other than a `resume` call),
  add it under "Next step".

### Step 4: tell the user

This is the last message of the work, and often the only one the user reads.
Write one summary of the whole finished work, short but complete, for someone
who read nothing before it: what was asked, what was done, the evidence that it
works, the decisions taken with their reason, and what is left. When the user
looks first, the summary tells what was finished as one whole result, not only
the last task, and where to see it. Tell the work in its final state: what a
review changed is part of it, not a story of its own. Do not count on an earlier
summary: say again what still holds. Ask no question.

Close it with the file path, how many open questions there are and what they
are about in a few words ("2 questions are open: the currency and the old CSV;
I will ask them when we resume.", or none), and:

> Run `/clear` and type **continue** (or `/handoff resume`), in the user's language.

Continuing alone is @HANDOFF_ALONE@. If it is on and the handoff says
`Continue alone: yes`, say instead that the work goes on by itself in a new
session, and that typing anything keeps this one. After the handoff is
written, do nothing else in this turn: a later change makes it stale, and
then it must be written again.

Do not paste the handoff into the chat.
