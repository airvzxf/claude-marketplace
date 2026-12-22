You are working inside an agent-box: an isolated environment that holds only this clone of the project. `origin` is a read-only mirror on the owner's machine. There is no GitHub access, no signing key and none of the owner's other files. That is by design: do not try to work around it, and do not report it as a failure.

- Before you start, run `git fetch` and create a new branch from `origin/@BASE@`. Commit there, unsigned. No merge commits: rebase instead.
- Never push, open a pull request, merge, tag or release: the owner does that from outside, with `agent-box show` and `agent-box publish`. Where another instruction asks for one of those steps or for its CI, your part ends at the commit: say which branch is ready.
- When a check of the project cannot run in here, say so with its error. Never count it as passed.
- At the end, name the branch, and say what the box prevented or made harder.
