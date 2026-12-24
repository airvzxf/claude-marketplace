#!/usr/bin/env python3
"""lfs.py <command> ...: the Git LFS objects of a project, on their way between the owner's clone, the mirror and a box.

Runs on the host, with GIT_DIR in the mirror. A store is a folder where git-lfs keeps objects (`.git/lfs/objects`).

  fill <default branch> <owner's store> <mirror>                 stdin: `git lfs ls-files -l` of the default branch.
        Give the mirror the objects that it lacks. Prints a path for each one that the owner's clone cannot give
  show <default branch> <base> <tip> <mirror> <box folder> <clone>
        List the Git LFS files of a box's branch, and copy their objects from the box's clone to the mirror
  ready <default branch> <base> <tip> <mirror>
        Print the objects that go out with the branch, each one whole in the mirror; or why it cannot go, and exit 1
  give <mirror> <owner's store> <object>...
        Put these objects of the mirror in the owner's clone

The box writes its branch and its folder. Its paths are printed without line breaks, and the caller has to make the other
control characters visible. No step of a path in its folder is ever followed when it is a link, and none of its files is
ever linked: the box could go on writing in it.
"""
import errno
import hashlib
import os
import re
import shutil
import stat
import subprocess
import sys
from pathlib import Path

# What git-lfs writes, to the letter. It keeps an empty file as it is, without a pointer.
POINTER = re.compile(rb"version https://git-lfs\.github\.com/spec/v1\noid sha256:([0-9a-f]{64})\nsize ([1-9][0-9]{0,17})\n")
LONGEST = 200           # bytes: no pointer is longer
FILES = ("100644", "100755")      # git gives no link and no submodule to a filter


class Refused(Exception):
    pass


# ---------------------------------------------------------------- stores

def place(store: Path, oid: str) -> Path:
    return store / oid[:2] / oid[2:4] / oid


def whole(path: Path, oid: str) -> bool:
    """Whether the object is there, with the content that its name says."""
    total = hashlib.sha256()
    try:
        with open(path, "rb") as f:
            for part in iter(lambda: f.read(1 << 20), b""):
                total.update(part)
    except OSError:
        return False
    return total.hexdigest() == oid


def copy(source, draft: Path, size: int) -> None:
    """`size` bytes at most: a file of the box can grow while it is read."""
    with open(os.open(draft, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o666), "wb") as f:
        while size > 0:
            part = source.read(min(size, 1 << 20))
            if not part:
                break
            f.write(part)
            size -= len(part)
        f.flush()
        os.fsync(f.fileno())      # or a power cut could leave an empty file with a good name


def link(source: Path, draft: Path) -> None:
    """Between the owner's clone and the mirror a hard link will do, in both directions: git-lfs never writes in an object
    that is there, and a box can only read the mirror. On two disks it is a copy."""
    real = os.path.realpath(source)      # a link to a link would lead a box out of the mirror
    try:
        os.link(real, draft)
    except OSError:
        with open(real, "rb") as f:
            copy(f, draft, os.fstat(f.fileno()).st_size)


def keep(store: Path, oid: str, make) -> bool:
    """Put an object in a store, whole or not at all. `make` writes the draft, and the draft is what is checked: its source
    could change meanwhile."""
    drafts = store.parent / "tmp"        # where git-lfs has its own, and deletes the old ones
    drafts.mkdir(parents=True, exist_ok=True)
    draft = drafts / f"agent-box-{os.urandom(8).hex()}"
    try:
        make(draft)
        if not whole(draft, oid):
            return False
        target = place(store, oid)
        target.parent.mkdir(parents=True, exist_ok=True)
        os.replace(draft, target)
        return True
    finally:
        draft.unlink(missing_ok=True)


def take(folder: str, clone: str, store: Path, oid: str, size: int) -> str:
    """Copy an object from the clone of a box to `store`. Returns why it could not, or nothing."""
    at = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in (clone, ".git", "lfs", "objects", oid[:2], oid[2:4]):
            inner = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=at)
            os.close(at)
            at = inner
        inner = os.open(oid, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=at)       # a pipe would wait for ever
    except OSError as err:
        if err.errno == errno.ENOENT:
            return "its object is not in the box"
        if err.errno in (errno.ELOOP, errno.ENOTDIR):
            return "its object is behind a link, or behind what is not a folder"
        return f"its object cannot be read: {err.strerror}"
    finally:
        os.close(at)
    now = os.fstat(inner)
    if not stat.S_ISREG(now.st_mode):
        os.close(inner)
        return "its object is not a normal file"
    with open(inner, "rb") as source:
        if now.st_size != size:
            return f"its object has {now.st_size} bytes, and the pointer says {size}"
        if not keep(store, oid, lambda draft: copy(source, draft, size)):
            return "its object has another content"
    return ""


# ---------------------------------------------------------------- git, in the mirror

def git(*args: str, given: str = "") -> bytes:
    # Only the rules that are in the commits count, not those that the owner has for all their repositories.
    return subprocess.run(["git", "-c", "core.attributesFile=/dev/null", *args], input=given.encode("utf-8", "surrogateescape"),
                          env={**os.environ, "GIT_ATTR_NOSYSTEM": "1"}, stdout=subprocess.PIPE, check=True).stdout


def fields(out: bytes) -> list:
    """The values that end in a NUL. A name can have any other byte."""
    return out.decode("utf-8", "surrogateescape").split("\0")[:-1]


def tree(commit: str) -> dict:
    """The normal files of a commit: path -> blob."""
    found = {}
    for line in fields(git("ls-tree", "-r", "-z", "--full-tree", commit)):
        facts, path = line.split("\t", 1)
        mode, _, blob = facts.split()
        if mode in FILES:
            found[path] = blob
    return found


def changes(base: str, tip: str) -> list:
    """What each commit adds or changes, the oldest first: (commit, path, blob). The blob is empty when what is there now is
    not a normal file."""
    commits = git("rev-list", "--reverse", "--topo-order", f"{base}..{tip}").decode()
    values = iter(fields(git("diff-tree", "--stdin", "-r", "-z", "--no-renames", "--no-abbrev", given=commits)))
    found, commit = [], ""
    for value in values:
        if value.startswith(":"):
            _, mode, _, blob, _ = value.split()
            found.append((commit, next(values), blob if mode in FILES else ""))
        else:
            commit = value
    return found


def of_lfs(commit: str, paths) -> set:
    """Those of these paths that the `.gitattributes` files of a commit give to Git LFS."""
    out = fields(git("check-attr", "-z", "--stdin", f"--source={commit}", "filter", given="".join(f"{x}\0" for x in paths)))
    return {path for path, value in zip(out[0::3], out[2::3]) if value == "lfs"}


def pointers(blobs) -> dict:
    """The blobs that Git LFS could have left: blob -> (object, size), or None for an empty file."""
    names = "".join(f"{x}\n" for x in sorted(set(blobs)))
    small = []
    for line in git("cat-file", "--batch-check=%(objectname) %(objectsize)", given=names).decode().splitlines():
        blob, size = line.split()
        if int(size) <= LONGEST:
            small.append(blob)
    out, at, found = git("cat-file", "--batch=%(objectname) %(objectsize)", given="".join(f"{x}\n" for x in small)), 0, {}
    while at < len(out):
        end = out.index(b"\n", at)
        blob, size = out[at:end].decode().split()
        text = out[end + 1:end + 1 + int(size)]
        at = end + 1 + int(size) + 1
        pointer = POINTER.fullmatch(text)
        if pointer:
            found[blob] = (pointer[1].decode(), int(pointer[2]))
        elif not text:
            found[blob] = None
    return found


# ---------------------------------------------------------------- the branch of a box

def limit(name: str) -> int:
    value = os.environ.get(name, "200")
    if not re.fullmatch(r"[0-9]{1,9}", value):
        raise Refused(f"{name} has to be a whole number")
    return int(value)


def human(size: int) -> str:
    if size < 1024:
        return f"{size} B"
    return f"{size / 1024:.1f} KiB" if size < 1 << 20 else f"{size / (1 << 20):.1f} MiB"


def clean(path: str) -> str:
    return path.replace("\n", "?")


class Branch:
    """The Git LFS files of every commit of a branch: a server refuses the push if it lacks the object of any of them."""

    def __init__(self, default: str, base: str, tip: str):
        self.most, self.mib = limit("AGENT_BOX_LFS_FILES"), limit("AGENT_BOX_LFS_MIB")
        self.stops, self.warnings = [], []      # what publish refuses, and what is only to be seen
        self.files = {}         # (path, pointer) -> blob
        self.before, self.after = tree(base), tree(tip)
        changed = changes(base, tip)
        paths = {path for _, path, _ in changed}
        known = pointers(blob for _, _, blob in changed if blob)
        # The box can change the rules, or skip them, so those of the default branch count too. A pointer that only a later
        # commit gives to Git LFS needs its object as well, and a file that is still whole in the last commit is an error.
        rules, last = of_lfs(default, paths), of_lfs(tip, paths)
        own, told = {}, set()
        for commit, path, _ in changed:
            own.setdefault(commit, []).append(path)
        own = {commit: of_lfs(commit, names) for commit, names in own.items()}
        for commit, path, blob in changed:
            if not blob:
                continue
            pointer = known.get(blob)
            if path in rules or path in own[commit] or (path in last and (pointer or self.after.get(path) == blob)):
                if pointer:
                    self.files.setdefault((path, pointer), blob)
                elif blob not in known:
                    told.add(path)
                    self.stops.append(f"{clean(path)} is not a pointer in {commit[:9]}: the file itself went into git")
            elif pointer:
                told.add(path)
                self.warnings.append(f"{clean(path)} is a pointer in {commit[:9]}, and no rule gives that path to Git LFS: "
                                     "it stays as text, and its object is not sent")
        if any(path.rpartition("/")[2] == ".gitattributes" for path in paths):
            self.compare(base, tip, told)

        # What the base has in Git LFS is out already: a pointer that is only text there says nothing of its object. An object
        # counts once, whatever the number of its paths.
        listed = set(self.files.values())
        out = {self.before[path] for path in of_lfs(base, [path for path, blob in self.before.items() if blob in listed])}
        self.needed = {}        # pointer -> a path that has it
        for (path, pointer), blob in self.files.items():
            if blob not in out:
                self.needed.setdefault(pointer, path)
        self.size = sum(size for _, size in self.needed)
        self.over = len(self.needed) > self.most or self.size > self.mib << 20
        if self.over:
            self.stops.append(f"{len(self.needed)} object(s), {human(self.size)}, are more than {self.most} or than {self.mib} MiB: none "
                              "was copied (AGENT_BOX_LFS_FILES and AGENT_BOX_LFS_MIB change the limits)")

    def compare(self, base: str, tip: str, told: set) -> None:
        """New rules also reach the files that nobody changed: those that did fit the rules and now do not."""
        def misfits(commit, files):
            lfs, known = of_lfs(commit, files), pointers(files.values())
            return ({(path, blob) for path, blob in files.items() if path in lfs and blob not in known},
                    {(path, blob) for path, blob in files.items() if path not in lfs and known.get(blob)})
        for old, new, what in zip(misfits(base, self.before), misfits(tip, self.after),
                                  ("now of Git LFS, and are not pointers", "not of Git LFS any more, and are pointers: they will be seen as text")):
            paths = sorted({path for path, _ in new - old} - told)
            if paths:
                self.warnings.append(f"by the .gitattributes of the branch, {len(paths)} file(s) are {what}, such as {clean(paths[0])}")

    def lines(self) -> list:
        if not self.files:
            return []
        found = [f"== Git LFS: {len(self.needed)} object(s) to send, {human(self.size)}"]
        for (path, pointer), blob in self.files.items():
            notes = []
            if self.after.get(path) != blob:
                notes.append("not in the last commit")
            if pointer not in self.needed:
                notes.append("its object is out already")
            found.append(f"{'changed' if path in self.before else 'new':7} {human(pointer[1]):>10}  {clean(path)}"
                         + (f" ({', '.join(notes)})" if notes else ""))
        return found


# ---------------------------------------------------------------- commands

def fill(default: str, owner: str, mirror: str) -> list:
    store, seen, lacking = Path(mirror, "lfs/objects"), set(), []
    lines = sys.stdin.buffer.read().decode("utf-8", "surrogateescape").split("\n")
    # The rest of a name with a line break is not an object. Its first part is not a file, and the object is needed.
    listed = [found.groups() for found in (re.fullmatch(r"([0-9a-f]{64}) [*-] (.*)", line) for line in lines) if found]
    # git-lfs also lists a pointer that no rule gives to it. That one is only text, and maybe nobody has its object.
    files = {path for _, path in listed} & tree(default).keys()
    text = files - of_lfs(default, files)
    for oid, path in listed:
        if path in text or oid in seen:
            continue
        seen.add(oid)
        if place(store, oid).is_file():
            continue
        source = place(Path(owner), oid)
        if not source.is_file():
            lacking.append(path)
        elif not keep(store, oid, lambda draft: link(source, draft)):
            # git-lfs looks at the size alone, so it could take this one for a good one and not bring it again.
            lacking.append(f"{path} (delete its damaged object first: {source})")
    return lacking


def show(default: str, base: str, tip: str, mirror: str, folder: str, clone: str) -> list:
    branch, store = Branch(default, base, tip), Path(mirror, "lfs/objects")
    for (oid, size), path in [] if branch.over else branch.needed.items():
        there = place(store, oid)
        if whole(there, oid):       # from another branch, or from the last time
            why = "" if there.stat().st_size == size else f"its object has {there.stat().st_size} bytes, and the pointer says {size}"
        else:
            why = take(folder, clone, store, oid, size)
        if why:
            branch.stops.append(f"{clean(path)}: {why}")
    return (branch.lines() + [f"!! Git LFS: {x}" for x in branch.warnings]
            + [f"!! Git LFS, and publish will refuse it: {x}" for x in branch.stops])


def ready(default: str, base: str, tip: str, mirror: str) -> list:
    """The box is not read any more: what goes out is what `show` took."""
    branch, store = Branch(default, base, tip), Path(mirror, "lfs/objects")
    for (oid, size), path in [] if branch.over else branch.needed.items():
        there = place(store, oid)
        if not whole(there, oid) or there.stat().st_size != size:
            branch.stops.append(f"{clean(path)}: show could not take its object")
    if branch.stops:
        raise Refused("\n".join(f"!! Git LFS: {x}" for x in branch.stops))
    return sorted({oid for oid, _ in branch.needed})


def give(mirror: str, owner: str, *oids: str) -> list:
    for oid in oids:
        source = place(Path(mirror, "lfs/objects"), oid)
        if not whole(place(Path(owner), oid), oid) and not keep(Path(owner), oid, lambda draft: link(source, draft)):
            raise Refused(f"the object {oid} of the mirror is damaged")
    return []


def main() -> int:
    code = 0
    try:
        lines = {"fill": fill, "show": show, "ready": ready, "give": give}[sys.argv[1]](*sys.argv[2:])
    except Refused as err:
        lines, code = [str(err)], 1
    except (OSError, subprocess.CalledProcessError) as err:
        lines, code = [f"lfs.py {sys.argv[1]}: {err}"], 2
    sys.stdout.buffer.write("".join(f"{x}\n" for x in lines).encode("utf-8", "surrogateescape"))
    return code


if __name__ == "__main__":
    sys.exit(main())
