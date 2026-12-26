"""After a heavy command of Claude, remind it that `claude-meter run` makes the next ones yield to the other sessions.

A hook of PostToolUse and PostToolUseFailure for Bash: it reads the JSON of the event, and answers with `additionalContext`
or with nothing. It denies nothing and changes nothing. It runs after every command, so it imports only what is quick, and
whatever goes wrong it ends well and without a word.
"""
import json
import os
import re
import sys
import time

AGAIN = 3600                  # seconds: a session forgets it when its conversation is compacted
LONGEST = 1 << 16             # characters of a command: a longer one is a file that somebody writes
TEXT = ("That was heavy work. From the next one on, run it as `claude-meter run -- COMMAND [ARG...]` (for a line of shell, `claude-meter run -- bash -c '...'`): "
        "it gets the CPU that nobody else wants, so it yields to the other sessions and to the desktop, and with the machine idle it takes about the same time. "
        "Not for a command that has a time limit of its own (`timeout`), nor for one whose time is being measured.")

UUID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
ASSIGNED = re.compile(r"[A-Za-z_]\w*\+?=", re.A)
KEYWORDS = {"if", "then", "elif", "else", "while", "until", "do", "!", "{"}    # what goes before a command
BEFORE = {"env", "nice", "ionice", "nohup", "setsid", "exec", "command", "builtin"}    # programs that run the one after them
ANY = {"make", "ninja", "pytest", "gradle", "gradlew", "mvn", "mvnw", "ffmpeg"}
NODE = ("npm", "pnpm", "yarn", "bun")
ONLY = {"cargo": {"build", "test", "clippy", "nextest", "install"}, "go": {"build", "test"}, "podman": {"build"},    # not docker: its daemon does the work
        **dict.fromkeys(NODE, {"ci", "install", "test"})}
NAMES = re.compile("|".join(sorted({*ANY, *ONLY, "cmake", "unittest"})))


class Shell:
    """Just enough of the grammar of a shell to know which programs a line runs: a word in a message, in a `grep` or in a
    here-document is no program. `found`: the words of each simple command, also of those inside a $( )."""

    def __init__(self, text):
        self.text, self.i, self.found, self.waiting = text, 0, [], []
        self.commands("")

    def starts(self, *what):
        return self.text.startswith(what, self.i)

    def skip_to(self, end):
        """To after the next `end`. What was in between."""
        start, at = self.i, self.text.find(end, self.i)
        self.i = len(self.text) if at < 0 else at + len(end)
        return self.text[start:self.i - len(end)] if at >= 0 else self.text[start:]

    def commands(self, closer):
        """Read commands, up to the closer or to the end."""
        words, word, target = [], None, False    # target: the next word is the file of a redirection

        def end_word():
            nonlocal word, target
            if word is not None and not target:
                words.append(word)
            target = target and word is None
            word = None

        def end_command():
            nonlocal words, target
            end_word()
            if words:
                self.found.append(words)
            words, target = [], False

        while self.i < len(self.text):
            c = self.text[self.i]
            if c == closer:
                self.i += 1
                break
            if c == "#" and word is None:
                self.i = (self.text + "\n").index("\n", self.i)
            elif c in " \t\r":
                self.i += 1
                end_word()
            elif c == "\n":
                self.i += 1
                end_command()
                self.documents()
            elif c in "<>" or self.starts("&>"):
                if word is not None and word.isdigit():    # the number of the file: 2>
                    word = None
                end_word()
                if self.starts("<(", ">("):
                    self.i += 2
                    self.commands(")")
                    word = "$"
                elif self.starts("<<") and not self.starts("<<<"):
                    self.i += 2
                    self.document()
                else:
                    while self.i < len(self.text) and self.text[self.i] in "<>&|":
                        self.i += 1
                    target = True
            elif c == "(" and word is not None and word.endswith("="):    # the words of an array
                self.i += 1
                kept, self.found = self.found, []
                self.commands(")")
                self.found = kept
            elif c in ";&|()":
                self.i += 1
                end_command()
            else:
                word = (word or "") + self.piece(c)
        end_command()

    def piece(self, c):
        """The next piece of a word, without its quotes. A $ stands for what only the shell knows."""
        self.i += 1
        if c == "\\":
            self.i += 1
            taken = self.text[self.i - 1:self.i]
            return "" if taken == "\n" else taken
        if c == "'":
            return self.skip_to("'")
        if c == "`":
            self.skip_to("`")
            return "$"
        if c == "$" and self.starts("("):
            self.i += 1
            self.commands(")")
            return "$"
        if c == "$" and self.starts("{"):
            self.skip_to("}")
            return "$"
        if c == '"':
            taken = ""
            while self.i < len(self.text) and self.text[self.i] != '"':
                c = self.text[self.i]
                if c in "\\$`":
                    taken += self.piece(c)
                else:
                    self.i += 1
                    taken += c
            self.i += 1
            return taken
        return c

    def document(self):
        """The start of a here-document: its text comes after the line."""
        tabs = self.starts("-")
        self.i += tabs
        while self.starts(" ", "\t"):
            self.i += 1
        word = ""
        while self.i < len(self.text) and self.text[self.i] not in " \t\r\n;&|()<>":
            word += self.piece(self.text[self.i])
        self.waiting.append((word, tabs))

    def documents(self):
        """Go past the here-documents that the line before asked for."""
        for word, tabs in self.waiting:
            while self.i < len(self.text):
                line = self.skip_to("\n")
                if (line.lstrip("\t") if tabs else line) == word:
                    break
        self.waiting = []


def program(words):
    """The words of a command from the program that it really runs."""
    while words:
        first = words[0]
        if first in KEYWORDS or ASSIGNED.match(first):
            words = words[1:]
        elif os.path.basename(first) in BEFORE:
            words = words[1:]
            while words and (words[0].startswith("-") or words[0].isdigit()):
                words = words[1:]
        else:
            return [os.path.basename(first), *words[1:]]
    return []


def heavy(words):
    name, rest = words[0], words[1:]
    if {"--help", "--version"} & set(rest):
        return False
    if name in ANY:
        return True
    if name == "cmake":
        return "--build" in rest
    if re.fullmatch(r"python[\d.]*", name, re.A):
        module = rest[rest.index("-m") + 1:] if "-m" in rest else []
        return module[:1] == ["pytest"] or module[:2] == ["unittest", "discover"]
    plain = [x for x in rest if not x.startswith(("-", "+"))]    # cargo +nightly build
    if name in NODE and plain[:1] == ["run"]:
        return plain[1:2] in (["build"], ["test"])
    return bool(plain) and plain[0] in ONLY.get(name, ())


def deserves(command):
    """Whether a command does heavy work that does not yield yet."""
    if len(command) > LONGEST or not NAMES.search(command):
        return False
    runs = [words for words in map(program, Shell(command).found) if words]
    if any(words[0] == "claude-meter" and words[1:2] in (["run"], ["bench"]) for words in runs):
        return False
    return any(map(heavy, runs))


def first_time(session):
    """Whether it was not said to this session in the last hour. From now on, it was."""
    folder = os.environ["XDG_RUNTIME_DIR"] + "/claude-meter"
    if not os.path.isdir(folder):
        os.mkdir(folder, 0o700)
    path, now = f"{folder}/reminded-{session.lower()}", time.time()
    try:
        os.close(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
    except FileExistsError:
        if 0 <= now - os.stat(path).st_mtime < AGAIN:
            return False
    os.utime(path, (now, now))
    return True


def main():
    if "AGENT_BOX_LINKS" in os.environ or not os.environ.get("XDG_RUNTIME_DIR"):
        return
    event = json.load(sys.stdin)
    name, session, command = event["hook_event_name"], event["session_id"], event["tool_input"]["command"]
    if name in ("PostToolUse", "PostToolUseFailure") and event["tool_name"] == "Bash" and UUID.fullmatch(session) and deserves(command) and first_time(session):
        print(json.dumps({"hookSpecificOutput": {"hookEventName": name, "additionalContext": TEXT}}))


if __name__ == "__main__":
    try:
        main()
    except Exception:    # nothing here is worth a word in the way of a command
        pass
