"""Tests for the text of plugins/handoff/skills/handoff/SKILL.md (stdlib only; needs bash and find).

The model runs the commands of the skill as they are written, so the test takes them from there.
Run from the repository root:  python3 -m unittest discover -s tests -v
"""
import os
import re
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

PLUGIN = Path(__file__).resolve().parent.parent / "plugins/handoff"


def handoff(letter):
    return f"20261205-114800-{letter * 8}.md"


class PickTheHandoff(unittest.TestCase):
    """Mode 1, point 1: which handoffs a bare `resume` counts as recent."""

    def setUp(self):
        skill = (PLUGIN / "skills/handoff/SKILL.md").read_text(encoding="utf-8")
        self.point = skill.split("\n1. Pick the handoff:\n")[1].split("\n2. ")[0]
        [self.command] = re.findall(r"`(find [^`]+)`", self.point)
        guard = (PLUGIN / "hooks/guard.ts").read_text(encoding="utf-8")
        self.days = int(re.search(r"\bMAX_AGE_MS = (\d+) \* DAY_MS\b", guard)[1])
        self.name = re.search(r"\bHANDOFF_NAME = /(.+)/", guard)[1]

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        real = Path(tmp.name) / "real folder"
        (real / "archive").mkdir(parents=True)
        self.folder = Path(tmp.name) / "a link"
        self.folder.symlink_to(real)

    def put(self, name, days):
        path = self.folder / name
        path.touch()
        when = time.time() - days * 86400
        os.utime(path, (when, when))
        return path

    def listed(self):
        run = subprocess.run(["bash", "-c", self.command], env={**os.environ, "d": str(self.folder)},
                             capture_output=True, text=True)
        self.assertEqual((run.returncode, run.stderr), (0, ""))
        return sorted(Path(line) for line in run.stdout.splitlines())

    def test_lists_only_the_recent_ones(self):
        recent = [self.put(handoff("a"), 0), self.put(handoff("b"), self.days - 0.1)]
        self.put(handoff("c"), self.days + 0.1)
        self.put(handoff("d"), self.days + 1)
        (self.folder / handoff("e")).mkdir()
        for name in ("archive/" + handoff("f"), "design.md", "2026-12-05-design.md", "20261205-114800-00000000.txt"):
            self.put(name, 0)
        self.assertEqual(self.listed(), recent)
        for path in recent:
            self.assertRegex(path.name, self.name)  # the hook takes them for handoffs too

    def test_lists_nothing_when_all_are_old(self):
        self.put(handoff("a"), self.days + 1)
        self.put(handoff("b"), self.days + 30)
        self.assertEqual(self.listed(), [])

    def test_same_limit_as_the_notice(self):
        self.assertEqual(re.findall(r"-mtime -(\d+)", self.command), [str(self.days)])
        self.assertEqual(set(re.findall(r"(\d+) days", self.point)), {str(self.days)})


class OpenQuestions(unittest.TestCase):
    """Mode 1, point 5: `fillSkill`, in guard.ts, writes when the open questions come first. Its tests cannot read the skill."""

    def setUp(self):
        self.skill = (PLUGIN / "skills/handoff/SKILL.md").read_text(encoding="utf-8")
        self.guard = (PLUGIN / "hooks/guard.ts").read_text(encoding="utf-8")
        self.point = self.skill.split("\n5. ")[1].split("\n6. ")[0]

    def rule(self, name):
        text = re.search(rf"\bconst {name} = (['`])((?:(?!\1)[^\\]|\\.)*)\1", self.guard)[2]
        self.assertNotIn("${", text)
        return re.sub(r"\\(.)", r"\1", text)

    def filled(self, name):
        self.assertEqual(self.point.count("@HANDOFF_QUESTIONS@"), 1)
        return self.point.replace("@HANDOFF_QUESTIONS@", self.rule(name))

    def test_every_placeholder_is_filled_in(self):
        names = dict(re.findall(r"\bconst (\w+_PLACEHOLDER) = '(@\w+@)'", self.guard))
        filled = {names[name] for name in re.findall(r"\.replaceAll\((\w+_PLACEHOLDER),", self.guard)}
        self.assertEqual(set(re.findall(r"@HANDOFF_\w+?@", self.skill)), filled)

    def test_both_texts(self):
        off, on = self.filled("QUESTIONS_FIRST_RULE"), self.filled("QUESTIONS_LATER_RULE")
        first = ('\n\n   Without it, open questions come before any work. If "Open questions" lists\n'
                 "   anything other than `None`:\n")
        self.assertEqual(off.count(first), 1)
        unattended, ask = off.split(first)
        self.assertTrue(unattended.startswith("With `unattended`, "))
        self.assertTrue(unattended.endswith("when point 3 found a mismatch you cannot explain."))
        self.assertTrue(ask.startswith("   - Ask every question with options "))
        # Only what is between the part of `unattended` and that sentence changes.
        self.assertTrue(on.startswith(unattended + "\n\n   Without it, look at `Continue alone` in the header of the handoff. A `yes`\n"))
        self.assertTrue(on.endswith("\n\n   With a `no`, without that line in the header, or when the user asks for the\n"
                                    "   questions when resuming," + first.removeprefix("\n\n   Without it,") + ask))

    def test_readable_where_nobody_fills_it_in(self):
        self.assertIn('\n\n   @HANDOFF_QUESTIONS@ open questions come before any work. If "Open questions" lists\n', self.point)


if __name__ == "__main__":
    unittest.main()
