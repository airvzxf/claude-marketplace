"""Unit tests for the network of plugins/meter/bin/claude-meter (stdlib only): `sample` and `resources`.

The netlink of the kernel is made up byte by byte, with the machine of test_claude_meter_resources.py, so nothing real is asked.
Run from the repository root:  python3 -m unittest discover -s tests -v
"""
import contextlib
import errno
import json
import os
import random
import socket
import sqlite3
import struct
import sys
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_claude_meter import cm, sid  # noqa: E402
from test_claude_meter_resources import KONSOLE, MB, OTHER, TAB, Base, attribute, diag, message, tcp_info  # noqa: E402

CGROUP, INFO = 21, 2


def cgroup(n):
    return attribute(CGROUP, struct.pack("=Q", n))


def info(got, sent, length=280):
    return attribute(INFO, tcp_info(got, sent, length))


class Parser(unittest.TestCase):
    def test_a_connection_of_each_family(self):
        v4, v6 = socket.inet_aton, lambda x: socket.inet_pton(socket.AF_INET6, x)
        for here, there, want in (("192.168.1.5", "93.184.216.34", (v4("192.168.1.5"), v4("93.184.216.34"))), ("2001:db8::5", "2606:2800::1", (v6("2001:db8::5"), v6("2606:2800::1"))),
                                  ("::ffff:192.168.1.5", "::ffff:93.184.216.34", (v4("192.168.1.5"), v4("93.184.216.34")))):
            got = cm.connection(diag(2 ** 63 + 7, there, here, cgroup(2 ** 40), info(5000, 70)))
            self.assertEqual(got, (2 ** 63 + 7, *want, 5000, 70, 2 ** 40))

    def test_the_attributes_come_in_any_order_and_can_be_unknown(self):
        for parts in ((info(5, 7), cgroup(9)), (cgroup(9), info(5, 7)), (attribute(99, b"x" * 13), cgroup(9), attribute(8, b"\0"), info(5, 7), attribute(1, b""))):
            self.assertEqual(cm.connection(diag(1, "1.2.3.4", "5.6.7.8", *parts))[3:], (5, 7, 9))
        self.assertEqual(cm.connection(diag(1, "1.2.3.4", "5.6.7.8", info(5, 7, 136), cgroup(9)))[3:], (5, 7, 9))    # an older kernel: just enough of them

    def test_what_is_missing_is_none(self):
        for parts, want in (((), (None,) * 3), ((info(5, 7),), (5, 7, None)), ((cgroup(9),), (None, None, 9)), ((info(5, 7), attribute(CGROUP, b"\1\0\0\0")), (5, 7, None)),
                            ((info(5, 7), cgroup(9)[:-1]), (5, 7, None)), ((info(5, 7), b"\0\0\0\0", cgroup(9)), (5, 7, None)), ((info(5, 7), b"\1\0"), (5, 7, None)), ((cgroup(9), info(5, 7)[:200]), (None, None, 9))):
            self.assertEqual(cm.connection(diag(1, "1.2.3.4", "5.6.7.8", *parts))[3:], want, parts)

    def test_what_cannot_be_trusted_is_refused(self):
        whole = diag(1, "1.2.3.4", "5.6.7.8")
        for body in (whole[:71], b"", whole + info(5, 7, 100), whole + info(5, 7, 135)):
            with self.assertRaises(cm.Unable):
                cm.connection(body)

    def test_the_messages_of_a_recv(self):
        data = message(18, 4, b"abcde") + message(18, 4, b"") + message(3, 4, bytes(4))
        self.assertEqual(list(cm.messages(data)), [(18, 4, b"abcde"), (18, 4, b""), (3, 4, bytes(4))])
        self.assertEqual(list(cm.messages(b"")), [])
        for cut in (data[:18], struct.pack("=IHHII", 15, 18, 2, 4, 0), struct.pack("=IHHII", 0, 18, 2, 4, 0), struct.pack("=IHHII", 2 ** 32 - 1, 18, 2, 4, 0)):
            with self.assertRaises(cm.Unable):
                list(cm.messages(cut))


class Net(Base):
    """A made-up machine with a session in a tab, a real interface and a connection of nobody."""

    def setUp(self):
        super().setUp()
        self.kernel = self.m.kernel
        self.m.session(1, 10)
        self.interface("wlan0", 1000, 2000)
        self.interface("lo", 10 ** 9, 10 ** 9, real=False)

    def interface(self, name, got, sent, real=True):
        (self.m.nets / name / "device" if real else self.m.nets / name).mkdir(parents=True, exist_ok=True)
        self.cards = {**getattr(self, "cards", {}), name: (got, sent)}
        self.dev()

    def dev(self):
        (self.m.proc / "net/dev").write_text("Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    "
                                             "packets errs drop fifo colls carrier compressed\n"
                                             + "".join(f"{name:>6}: {got:7} 5 0 0 0 0 0 0 {sent:8} 6 0 0 0 0 0 0\n" for name, (got, sent) in self.cards.items()))

    def route(self, *rows):
        """Each one: the interface, the network, the gateway and the mask."""
        def word(address):
            return f"{int.from_bytes(socket.inet_aton(address), sys.byteorder):08X}"

        (self.m.proc / "net/route").write_text("Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n" + "".join(
            f"{name}\t{word(net)}\t{word(gateway)}\t0001\t0\t0\t0\t{word(mask)}\t0\t0\t0\n" for name, net, gateway, mask in rows))

    def net(self, n=1):
        """What a session, or the machine without a number, got and sent in the last interval."""
        used = self.sampler.ticks[-1].used.get(sid(n) if n else "")
        return used and (used.got, used.sent)

    @property
    def unseen(self):
        return self.sampler.ticks[-1].used[""].unseen


class Whose(Net):
    def test_a_connection_new_one_that_goes_on_and_one_that_ends(self):
        self.sampler.tick()
        c = self.kernel.connect(TAB, got=500, sent=40)
        self.tick()
        self.assertEqual(self.net(), (500, 40))    # all of it: it is new
        self.kernel.move(c, got=7)
        self.tick()
        self.assertEqual(self.net(), (7, 0))
        self.tick()
        self.assertEqual(self.net(), (0, 0))
        self.kernel.end(c, got=1000, sent=3)
        self.tick()
        self.assertEqual((self.net(), self.unseen), ((1000, 3), 0))
        self.tick()
        self.assertEqual((self.net(), self.unseen, self.sampler.network.known), ((0, 0), 0, {}))
        self.assertEqual(self.log, [])

    def test_the_first_sample_only_remembers(self):
        old = self.kernel.connect(TAB, got=10 ** 9, sent=10 ** 9)
        self.sampler.tick()
        self.assertEqual(len(self.sampler.ticks), 0)
        self.kernel.move(old, sent=5)
        self.tick()
        self.assertEqual((self.net(), self.unseen), ((0, 5), 0))

    def test_one_that_ends_unseen_is_only_of_the_machine(self):
        self.sampler.tick()
        self.kernel.end(self.kernel.connect(TAB, got=900, sent=100))
        self.kernel.end(self.kernel.connect(TAB, got=900, sent=100, there="127.0.0.1", here="127.0.0.1"))
        self.kernel.end(self.kernel.connect(TAB, got=900, sent=100, there="192.168.1.5"))
        self.tick()
        self.assertEqual((self.net(), self.unseen, self.sampler.ticks[-1].used[sid(1)].unseen), ((0, 0), 1000, None))
        self.tick()
        self.assertEqual(self.unseen, 0)

    def test_one_of_a_browser_that_ends_is_not_unseen(self):
        self.m.cgroup("/browser.scope")
        self.sampler.tick()
        c = self.kernel.connect("/browser.scope", got=10 ** 6)
        self.tick()
        self.kernel.end(c, got=10 ** 6)
        self.tick()
        self.assertEqual((self.net(), self.unseen), ((0, 0), 0))

    def test_a_scope_below_a_tab_and_a_cgroup_that_is_made_later(self):
        for name in ("run-1.scope", "run-1.scope/deep/deeper"):
            path = f"{TAB}/{name}"
            Path(f"{self.m.cgroups}{path}").mkdir(parents=True)
            self.sampler.tick() if name == "run-1.scope" else self.tick()
            self.kernel.connect(path, got=11)
            self.tick()
            self.assertEqual(self.net(), (11, 0), name)

    def test_the_deepest_cgroup_that_is_followed_wins(self):
        """A session with a cgroup of its own inside the one of another: a container, or what `run` launched."""
        box = f"{TAB}/{'ab' * 32}"
        self.m.session(2, 20, box)
        Path(f"{self.m.cgroups}{box}/inner").mkdir()
        self.sampler.tick()
        for path, got in ((TAB, 1), (box, 10), (f"{box}/inner", 100)):
            self.kernel.connect(path, got=got)
        self.m.cgroup("/elsewhere")
        self.kernel.connect("/elsewhere", got=1000)
        self.kernel.connect(KONSOLE, got=10_000)    # above a followed one: another program of the terminal
        self.tick()
        self.assertEqual((self.net(1), self.net(2)), ((1, 0), (110, 0)))

    def test_the_slice_of_run_with_two_scopes_is_of_its_session(self):
        path = f"{cm.outer_slice()}/claudeheavy-{sid(1).replace('-', '')}.slice"
        self.m.cgroup(path, cpu=0, wait=0, disks={})
        scopes = [f"{path}/claudeheavy-run-{n}-0a1b2c3d.scope" for n in (1, 2)]
        for scope in scopes:
            self.m.cgroup(scope)
        self.sampler.tick()
        one, _ = [self.kernel.connect(scope, got=10) for scope in scopes]
        self.kernel.connect(TAB, got=1)
        self.tick()
        self.assertEqual(self.net(), (21, 0))
        self.m.remove(scopes[0])    # the command ended, and its cgroup is gone: the last bytes are still told
        self.kernel.end(one, got=700)
        self.m.end(10)
        self.tick()
        self.assertEqual(self.net(), (700, 0))
        self.m.cgroup(path, populated=0)
        self.kernel.end(self.kernel.connect(path, sent=1))
        self.tick()
        self.assertIsNone(self.net())    # nothing ran in it, and its session is closed

    def test_the_last_bytes_of_a_slice_that_is_already_empty(self):
        path = f"{cm.outer_slice()}/claudeheavy-{sid(2).replace('-', '')}.slice"
        self.m.cgroup(path, cpu=0, wait=0, disks={}, anon=5)
        self.sampler.tick()
        c = self.kernel.connect(path, sent=10)
        self.tick()
        self.m.cgroup(path, populated=0)
        self.kernel.end(c, sent=300)    # what the kernel still had to send when the program ended
        self.tick()
        self.assertEqual((self.net(2), self.last(2)), ((0, 300), (0, 0, 0, 0, 0, 0)))

    def test_two_sessions_that_share_a_cgroup(self):
        self.m.session(2, 20)
        self.sampler.tick()
        self.kernel.connect(TAB, got=6)
        self.tick()
        used = self.sampler.ticks[-1].used
        self.assertEqual((set(used), used[f"{sid(1)} {sid(2)}"].got), ({"", f"{sid(1)} {sid(2)}"}, 6))

    def test_a_session_in_two_cgroups_adds_up(self):
        self.m.session(1, 20, OTHER)
        self.sampler.tick()
        self.kernel.connect(TAB, got=6, sent=1)
        self.kernel.connect(OTHER, got=10, sent=2)
        self.tick()
        self.assertEqual(self.net(), (16, 3))

    def test_a_clear_leaves_the_interval_to_the_session_that_worked(self):
        self.sampler.tick()
        c = self.kernel.connect(TAB, got=5)
        self.m.session(2, 10)    # the same process
        self.tick()
        self.assertEqual((self.net(1), self.net(2)), ((5, 0), None))
        self.kernel.move(c, got=8)
        self.tick()
        self.assertEqual((self.net(1), self.net(2)), (None, (8, 0)))

    def test_what_begins_in_the_interval_in_which_its_session_ends(self):
        self.sampler.tick()
        scope = f"{TAB}/run-1.scope"
        Path(f"{self.m.cgroups}{scope}").mkdir()
        self.kernel.connect(scope, got=5)
        self.m.end(10)
        self.tick()
        self.assertEqual(self.net(), (5, 0))

    def test_a_cgroup_of_nobody_that_is_later_of_a_session(self):
        """What its connections moved before is not of the session, and they are found again although they were known."""
        inner = f"{OTHER}/inner"
        Path(f"{self.m.cgroups}{inner}").mkdir(parents=True)
        self.sampler.tick()
        first = [self.kernel.connect(path, got=10 ** 9) for path in (OTHER, inner)]
        for _ in range(2):
            self.tick()
            self.assertEqual(self.net(), (0, 0))
        self.m.session(2, 20, OTHER)
        self.kernel.move(first[0], got=50)
        self.tick()
        self.assertIsNone(self.net(2))
        self.kernel.move(first[0], got=3)
        self.kernel.move(first[1], got=4)
        self.tick()
        self.assertEqual((self.net(2), self.net(1)), ((7, 0), (0, 0)))

    def test_the_last_bytes_of_a_cgroup_that_goes_with_its_session(self):
        """They are of nobody, as its CPU, and of the machine."""
        self.sampler.tick()
        c = self.kernel.connect(TAB, got=5)
        self.tick()
        self.kernel.end(c, got=50)
        self.m.remove(TAB)
        self.m.end(10)
        self.tick()
        self.assertEqual((set(self.sampler.ticks[-1].used), self.unseen), ({""}, 0))

    def test_what_goes_with_an_inner_cgroup_is_of_the_one_around_it_as_its_cpu(self):
        inner = f"{TAB}/run-1.scope"
        self.m.session(2, 20, inner)
        self.sampler.tick()
        c = self.kernel.connect(inner, got=5)
        self.tick()
        self.assertEqual((self.net(1), self.net(2)), ((0, 0), (5, 0)))
        self.m.use(inner, cpu=2)
        self.kernel.end(c, got=50)
        self.m.remove(inner)
        self.m.end(20)
        self.tick()
        self.assertEqual((self.last(1).cpu, self.net(1), self.net(2)), (2 * MB, (50, 0), None))

    def test_one_that_ends_between_the_two_looks(self):
        """It is in no dump, and its end comes in the next sample."""
        self.sampler.tick()
        c = self.kernel.connect(TAB, got=100)
        self.tick()
        self.kernel.answer = lambda turn: (self.kernel.end(c, got=20), setattr(self.kernel, "answer", None), self.kernel.dump(turn))[-1]
        self.tick()
        self.assertEqual((self.net(), self.unseen), ((0, 0), 0))
        self.tick()
        self.assertEqual((self.net(), self.unseen), ((20, 0), 0))

    def test_one_that_a_dump_skips_and_comes_back(self):
        self.sampler.tick()
        c = self.kernel.connect(TAB, got=10 ** 6)
        self.tick()
        for skips in (1, 2):
            for _ in range(skips):
                self.kernel.skipped = {c}
                self.tick()
                self.assertEqual(self.net(), (0, 0))
            self.kernel.move(c, got=30)
            self.tick()
            self.assertEqual(self.net(), (30, 0), skips)
        self.kernel.end(c, got=1)
        self.tick()
        self.assertEqual((self.net(), self.unseen), ((1, 0), 0))

    def test_one_that_was_forgotten_never_counts_twice(self):
        """A connection that broke is in no dump, and its end is told only when its program lets go of it, maybe hours later."""
        self.sampler.tick()
        a, b = (self.kernel.connect(TAB, got=10 ** 6) for _ in range(2))
        self.tick()
        for i in range(5):
            self.kernel.skipped = {a, b}
            self.tick()
            self.assertEqual(len(self.sampler.network.known), 2 if i < 2 else 0, i)
        self.kernel.end(a)
        self.kernel.move(b, got=9)
        self.tick()
        self.assertEqual((self.net(), self.unseen), ((0, 0), 0))
        self.kernel.move(b, got=8)
        self.tick()
        self.assertEqual((self.net(), self.sampler.network.lost), ((8, 0), {}))

    def test_the_memory_of_the_ones_that_never_end_is_not_endless(self):
        self.sampler.tick()
        with mock.patch.object(cm, "MANY", 10):
            for _ in range(8):
                for _ in range(5):
                    path = f"{TAB}/{next(self.kernel.cookies)}"
                    Path(f"{self.m.cgroups}{path}").mkdir()
                    self.kernel.connect(path, got=1)
                self.tick()
                self.assertEqual(self.net(), (5, 0))
                for c in list(self.kernel.connections):
                    self.kernel.end(c, heard=False)
                for folder in Path(f"{self.m.cgroups}{TAB}").iterdir():
                    if folder.is_dir():
                        folder.rmdir()
            network = self.sampler.network
            self.assertEqual((len(network.known), len(network.lost)), (15, 10))
            self.assertLess(len(network.paths), 30)

    def test_a_counter_that_goes_back(self):
        """A program that resets a connection leaves it without its counters."""
        self.sampler.tick()
        c, d = (self.kernel.connect(TAB, got=1000, sent=1000) for _ in range(2))
        self.tick()
        self.kernel.connections[c].update(got=0, sent=0)
        self.kernel.end(c)
        self.kernel.connections[d].update(got=10, sent=1005)
        self.tick()
        self.assertEqual((self.net(), self.unseen), ((0, 5), 0))
        self.kernel.move(d, got=2)
        self.tick()
        self.assertEqual(self.net(), (2, 0))

    def test_more_ends_than_what_fits(self):
        self.sampler.tick()
        c = self.kernel.connect(TAB, got=1)
        self.tick()
        self.kernel.ends.append(OSError(errno.ENOBUFS, "No buffer space available"))
        self.kernel.end(self.kernel.connect(TAB, got=70))
        self.kernel.end(c, got=6)
        self.tick()
        self.assertEqual((self.net(), self.unseen, self.log), ((6, 0), 70, []))

    def test_an_interval_that_is_too_long_with_ends_waiting(self):
        self.sampler.tick()
        ends, stays = (self.kernel.connect(TAB, got=1) for _ in range(2))
        self.tick()
        self.kernel.end(ends, got=500)
        self.kernel.end(self.kernel.connect(TAB, got=600))
        self.kernel.move(stays, got=700)
        self.interface("wlan0", 5000, 5000)
        new = self.kernel.connect(TAB, got=800)
        self.tick(500)
        self.assertEqual(len(self.sampler.ticks), 1)
        self.kernel.move(stays, got=2)
        self.kernel.move(new, got=3)
        self.interface("wlan0", 5007, 5001)
        self.tick()
        self.assertEqual((self.net(), self.unseen, self.net(0)), ((5, 0), 0, (7, 1)))

    def test_what_is_left_of_a_connection_that_ended_is_no_older_kernel(self):
        """One that waits for the other side to end is in the dump without any attribute."""
        self.sampler.tick()
        c = self.kernel.connect(TAB, got=5)
        self.tick()
        self.kernel.end(c, got=5)
        self.kernel.answer = lambda turn: [message(18, turn, diag(c, "93.184.216.34", state=5, timer=3)), *self.kernel.dump(turn)]
        for want in ((5, 0), (0, 0)):
            self.tick()
            self.assertEqual((self.net(), self.unseen, self.log), (want, 0, []))


class Outside(Net):
    """What is of this same machine does not count."""

    def moved(self, there, here="192.168.1.5"):
        """What counts of a connection: of the session while it is there, and of the machine when it ends unseen."""
        c = self.kernel.connect(TAB, got=10, there=there, here=here)
        self.tick()
        got = self.net()[0]
        self.kernel.end(c)
        self.kernel.end(self.kernel.connect(TAB, got=10, there=there, here=here))
        self.tick()
        self.assertEqual(self.unseen, got, there)
        return got

    def test_the_addresses(self):
        self.sampler.tick()
        for there, here, want in (("127.0.0.1", "127.0.0.1", 0), ("127.8.9.1", "127.0.0.1", 0), ("::1", "::1", 0), ("::ffff:127.0.0.1", "::ffff:127.0.0.1", 0), ("192.168.1.5", "192.168.1.5", 0),
                                  ("192.168.1.9", "192.168.1.5", 10), ("::ffff:192.168.1.9", "::ffff:192.168.1.5", 10), ("2606:2800::1", "2001:db8::5", 10), ("::2", "2001:db8::5", 10),
                                  ("128.0.0.1", "192.168.1.5", 10)):
            self.assertEqual(self.moved(there, here), want, there)

    def test_an_own_address_of_another_connection(self):
        self.sampler.tick()
        self.assertEqual(self.moved("10.8.0.2"), 10)
        for prefix in ("", "::ffff:"):
            other = self.kernel.connect("", there=f"{prefix}9.9.9.9", here=f"{prefix}10.8.0.2")
            self.assertEqual(self.moved("10.8.0.2"), 0)
            self.kernel.end(other)

    def test_a_container_behind_a_bridge(self):
        self.sampler.tick()
        self.assertEqual(self.moved("172.17.0.2"), 10)
        self.route(("wlan0", "0.0.0.0", "192.168.1.1", "0.0.0.0"), ("docker0", "172.17.0.0", "0.0.0.0", "255.255.0.0"), ("wlan0", "192.168.1.0", "0.0.0.0", "255.255.255.0"),
                   ("br0", "10.1.0.0", "0.0.0.0", "255.255.0.0"), ("br0", "10.2.0.0", "10.1.0.1", "255.255.0.0"), ("br1", "10.3.0.0", "10.1.0.1", "255.255.0.0"), ("br1", "0.0.0.0", "0.0.0.0", "0.0.0.0"))
        for bridge, port in (("docker0", "veth1"), ("br0", "enp3s0"), ("br1", None)):
            (self.m.nets / bridge / "bridge").mkdir(parents=True)
            (self.m.nets / bridge / "brif").mkdir()
            if port:
                (self.m.nets / port / ("device" if port == "enp3s0" else "x")).mkdir(parents=True)
                (self.m.nets / bridge / "brif" / port).mkdir()
        for there, want in (("172.17.0.2", 0), ("172.17.255.1", 0), ("172.18.0.2", 10), ("192.168.1.7", 10), ("10.1.0.9", 10), ("10.2.0.9", 10), ("10.3.0.9", 10), ("8.8.8.8", 10)):
            self.assertEqual(self.moved(there), want, there)

    def test_odd_routes(self):
        self.sampler.tick()
        for text in ("", "x", "docker0 1 2 3 4 5 6 7\n", "docker0\t000011AC\t00000000\t0001\t0\t0\t0\n", "docker0 " + "\u0661" * 8 + " 00000000 1 0 0 0 0000FFFF\n"):
            (self.m.proc / "net/route").write_text(text)
            self.assertEqual(self.moved("172.17.0.2"), 10, text)


class Interfaces(Net):
    def used(self, **cards):
        self.cards = {**self.cards, **cards}
        self.dev()
        self.tick()
        return self.net(0)

    def test_the_real_ones_add_up(self):
        self.interface("enp3s0", 10, 10)
        self.interface("veth1", 10, 10, real=False)
        self.sampler.tick()
        self.assertEqual(self.used(wlan0=(1100, 2010), enp3s0=(15, 16), veth1=(10 ** 6, 10 ** 6), lo=(5 * 10 ** 9, 0)), (105, 16))
        self.assertEqual(self.net(1), (0, 0))

    def test_one_that_appears_goes_away_or_starts_again(self):
        self.sampler.tick()
        self.interface("usb0", 10 ** 6, 10 ** 6)
        self.assertEqual(self.used(wlan0=(1001, 2000)), (1, 0))    # what it had is from before
        self.assertEqual(self.used(usb0=(10 ** 6 + 5, 10 ** 6)), (5, 0))
        self.assertEqual(self.used(usb0=(3, 10 ** 6 + 9), wlan0=(1003, 2000)), (2, 0))    # one of its two went back
        self.assertEqual(self.used(usb0=(4, 10 ** 6 + 9)), (1, 0))
        del self.cards["usb0"]
        self.assertEqual(self.used(wlan0=(1004, 2000)), (1, 0))
        self.interface("usb0", 50, 50)
        self.assertEqual(self.used(), (0, 0))

    def test_without_a_real_one_it_is_unknown(self):
        self.cards = {"lo": (5, 5)}
        self.dev()
        self.sampler.tick()
        self.assertEqual(self.used(), (None, None))
        self.assertEqual((self.net(1), self.unseen), ((0, 0), 0))    # and nothing else is
        self.assertEqual(self.used(wlan0=(7, 7)), (None, None))
        self.assertEqual(self.used(wlan0=(8, 7)), (1, 0))

    def test_what_cannot_be_read(self):
        self.sampler.tick()
        file = self.m.proc / "net/dev"
        for text in (None, "", "x", "wlan0: 1 2 3\n", "wlan0: x 1 2 3 4 5 6 7 8\n", "wlan0: 99999999999999999999999 1 2 3 4 5 6 7 8\n", "\0" * 50):
            file.unlink() if text is None else file.write_text(text)
            self.m.use(TAB, cpu=1)
            self.tick()
            self.assertEqual((self.net(0), self.net(1), self.last().cpu), ((None, None), (0, 0), MB), text)
        self.dev()
        self.tick()
        self.assertEqual(self.used(wlan0=(1001, 2000)), (1, 0))
        self.assertEqual(self.used(wlan0=(10 ** 17, 2000)), (None, None))    # no machine does that in ten seconds
        self.assertTrue(self.sampler.write(), self.log)


class Fails(Net):
    """Without netlink, all the rest is as before."""

    def work(self):
        """An interval with the same work in each one, and what is known of it."""
        self.m.use(TAB, cpu=2, wait=1, sda=(30, 40))
        self.interface("wlan0", self.cards["wlan0"][0] + 9, self.cards["wlan0"][1] + 1)
        self.tick()
        used = self.sampler.ticks[-1].used
        self.assertEqual((self.last(), self.net(0), used[""][:4]), ((2 * MB, 30, 40, MB, 0, 0), (9, 1), (2 * MB, 30, 40, MB)))
        return self.net(), self.unseen

    def test_it_cannot_be_opened(self):
        self.kernel.fails = PermissionError(errno.EPERM, "Operation not permitted")
        self.sampler.tick()
        for _ in range(3):
            self.assertEqual(self.work(), ((None, None), None))
        self.assertEqual(self.log, ["what the sessions use of the network is not known: [Errno 1] Operation not permitted"])
        self.assertTrue(self.sampler.write(), self.log)
        self.assertEqual(self.query("SELECT DISTINCT got, sent, unseen, net_peak, no_net - ms FROM minutes JOIN owners ON n = owner WHERE key = ?", sid(1)), [(None, None, None, None, 0)])
        self.assertEqual(self.query("SELECT got, sent, unseen, net_peak, no_net FROM minutes JOIN owners ON n = owner WHERE key = ''"), [(27, 3, None, 1, 0)])

    def test_a_system_without_netlink(self):
        with mock.patch.object(socket, "AF_NETLINK", create=True):
            del socket.AF_NETLINK
            self.sampler.tick()
            self.assertEqual(self.work(), ((None, None), None))
        self.assertEqual(len(self.log), 1)

    def test_it_fails_after_an_hour_and_comes_back(self):
        """The interval in which it failed is unknown, and the next one too: there is nothing to compare with."""
        self.sampler.tick()
        c = self.kernel.connect(TAB, got=1)
        self.assertEqual(self.work(), ((1, 0), 0))
        for _ in range(360):
            self.tick()
        for answer in ([], [message(2, 1, struct.pack("=i", -errno.EBUSY))], [message(2, 1, b"")], [b"\1" * 40], [b""], [message(3, 1, struct.pack("=i", -errno.ENOMEM))]):
            self.kernel.answer = lambda turn, answer=answer: [x[:8] + struct.pack("=I", turn) + x[12:] for x in answer]
            with mock.patch.object(cm, "ANSWER", 0.05):
                self.assertEqual(self.work(), ((None, None), None), answer)
            self.assertTrue(all(x.closed for x in self.kernel.sockets))
            self.kernel.answer = None
            self.kernel.move(c, got=50)
            self.kernel.end(self.kernel.connect(TAB, got=90))
            self.assertEqual(self.work(), ((None, None), None))
            self.kernel.move(c, got=2)
            self.assertEqual(self.work(), ((2, 0), 0))
        self.assertEqual(len(self.log), 1)
        self.assertIn("what the sessions use of the network is not known", self.log[0])

    def test_an_answer_that_never_ends(self):
        self.sampler.tick()

        class Endless(list):
            def pop(self, _):
                return message(18, 0, b"")

            def __len__(self):
                return 1

        self.kernel.answer = lambda turn: Endless()    # of another question
        with mock.patch.object(cm, "ANSWER", 0.05):
            self.assertEqual(self.work(), ((None, None), None))
        self.assertIn("did not tell the connections in time", self.log[0])

    def test_a_kernel_that_tells_less(self):
        for parts, text in (((info(5, 5),), "Linux 5.9"), ((info(5, 5, 100), cgroup(7)), "the bytes of a connection"), ((cgroup(7),), "the bytes of a connection")):
            self.setUp()
            self.kernel.answer = lambda turn, parts=parts: [message(18, turn, diag(1, "1.2.3.4", "5.6.7.8", *parts)), message(3, turn)]
            self.sampler.tick()
            self.assertEqual(self.work(), ((None, None), None))
            self.assertEqual(len(self.log), 1)
            self.assertIn(text, self.log[0])

    def test_more_bytes_than_what_any_machine_moves(self):
        self.sampler.tick()
        for huge in (cm.MOST + 1, 2 ** 64 - 1):
            c = self.kernel.connect(TAB, got=huge)
            self.assertEqual(self.work(), ((None, None), None))
            self.kernel.end(c)
            self.assertEqual(self.work(), ((0, 0), 0))
            self.kernel.end(self.kernel.connect(TAB, got=huge))
            self.assertEqual(self.work(), ((None, None), None))
        self.assertTrue(self.sampler.write(), self.log)

    def test_the_sockets(self):
        self.sampler.tick()
        self.tick()
        ends, asks = self.kernel.sockets
        self.assertEqual((ends.groups, ends.options, ends.timeout, asks.groups, asks.timeout), (0b0101, [(socket.SOL_SOCKET, socket.SO_RCVBUF, 1 << 20)], 0, 0, cm.ANSWER))
        with contextlib.suppress(cm.Unable):
            self.sampler.run(1)
        self.assertTrue(ends.closed and asks.closed)

    def test_random_bytes_never_hang_nor_end_it(self):
        chance = random.Random(5)
        bodies = [diag(9, "1.2.3.4", "5.6.7.8", cgroup(7), info(10 ** 17, 5)), diag(9, "::1", "::2", info(2 ** 64 - 1, 2 ** 64 - 1), cgroup(2 ** 64 - 1)), bytes(80), b""]

        def noise(turn):
            data = bytearray(b"".join(message(chance.choice((2, 3, 18, 18, 18, 20)), turn, chance.choice(bodies)) for _ in range(chance.randrange(4))))
            for _ in range(chance.randrange(6)):
                if data:
                    data[chance.randrange(len(data))] = chance.randrange(256)
            return [bytes(data[:chance.randrange(len(data) + 1)] if chance.random() < 0.3 else data), bytes(chance.randrange(256) for _ in range(chance.randrange(60)))]

        self.sampler.tick()
        self.kernel.answer = noise
        with mock.patch.object(cm, "ANSWER", 0.05):
            for _ in range(600):
                self.kernel.ends += noise(0)
                self.work()
        self.assertTrue(self.sampler.write(), self.log)
        for row in self.query("SELECT got, sent, unseen, net_peak FROM minutes"):
            self.assertTrue(all(x is None or 0 <= x <= cm.MOST for x in row), row)
        self.ask()


class Real(unittest.TestCase):
    """The netlink of this machine, where there is one."""

    def test_a_connection_to_itself(self):
        try:
            kernel = cm.Netlink()
            self.addCleanup(kernel.close)
            kernel.now()
        except (OSError, cm.Unable) as e:
            self.skipTest(f"no netlink here: {e}")
        with socket.create_server(("127.0.0.1", 0)) as server, socket.create_connection(server.getsockname()) as a:
            b, _ = server.accept()
            size = 5000 + a.getsockname()[1]    # one that no other connection has: another run of this test can be at it
            with b:
                a.sendall(b"x" * size)
                got = 0
                while got < size:
                    got += len(b.recv(size))
                mine = [c for c in kernel.now() if c.there == c.here == socket.inet_aton("127.0.0.1") and c.got == size]
                if mine and mine[0].cgroup is None:
                    self.skipTest("this kernel is older than Linux 5.9")
                self.assertEqual(len(mine), 1)
                own = cm.cgroup_of(cm.Places(), "self")
                if own and os.path.isdir(f"/sys/fs/cgroup{own}"):
                    self.assertEqual(mine[0].cgroup, os.stat(f"/sys/fs/cgroup{own}").st_ino)
        ended, until = [], time.monotonic() + 10
        while mine[0].cookie not in {c.cookie for c in ended} and time.monotonic() < until:    # the kernel tells it a moment later
            ended += kernel.ended()
            time.sleep(0.01)
        self.assertEqual([c.got for c in ended if c.cookie == mine[0].cookie], [size + 1])    # the end of the other side counts as one


class Kept(Net):
    """What goes to the ledger."""

    def test_a_minute_in_two_parts(self):
        self.sampler.tick()
        c = self.kernel.connect(TAB)
        for got, sent, unseen in ((1000, 0, 0), (0, 500, 70), (3000, 1000, 5)):
            self.kernel.move(c, got, sent)
            self.kernel.end(self.kernel.connect(TAB, got=unseen))
            self.interface("wlan0", self.cards["wlan0"][0] + 2 * got, self.cards["wlan0"][1] + sent)
            self.tick()
            self.assertTrue(self.sampler.write())
        figures = "got, sent, unseen, net_peak, no_net"
        for table in ("minutes", "hours"):
            self.assertEqual(self.query(f"SELECT {figures} FROM {table} JOIN owners ON n = owner ORDER BY key"), [(8000, 1500, 75, 700, 0), (4000, 1500, None, 400, 0)], table)
        self.assertEqual(self.query("SELECT got, sent, unseen FROM raw JOIN owners ON n = owner WHERE key = '' ORDER BY at"), [(2000, 0, 0), (0, 500, 70), (6000, 1000, 5)])
        self.kernel.fails = OSError(errno.EPERM, "no")
        self.tick()
        self.sampler.write()
        self.assertEqual(self.query(f"SELECT {figures}, ms FROM minutes JOIN owners ON n = owner ORDER BY key"), [(8000, 1500, 75, 700, 0, 40_000), (4000, 1500, None, 400, 10_000, 40_000)])

    def test_the_same_moment_again(self):
        """The clock of the machine went back, and the interval ends when another one did."""
        self.sampler.tick()
        c = self.kernel.connect(TAB, got=5)
        self.tick()
        self.kernel.move(c, got=7, sent=1)
        self.tick(10, wall=0)
        self.sampler.write()
        self.assertEqual(self.query("SELECT got, sent, unseen, ms FROM raw JOIN owners ON n = owner ORDER BY key"), [(0, 0, 0, 20_000), (12, 1, None, 20_000)])


class Answers(Net):
    """What `resources` says."""

    DAY = 86_400_000

    def put(self, *ticks):
        """Intervals of ten seconds: when each one ends, in seconds from T0, and what each owner used."""
        at = round(self.clock.time * 1000)
        with contextlib.closing(cm.connect(cm.Places(), True)) as db, cm.transaction(db):
            cm.store(db, [cm.Tick(0, at + 1000 * end, 10_000, {" ".join(sid(n) for n in ([key] if isinstance(key, int) else key)) if key else "": cm.Used(MB, 0, 0, 0, 0, 0, *net)
                                                               for key, net in used.items()}) for end, used in ticks],
                     {sid(n): ["/work/api" if n < 3 else "/work/web", False, at, at] for n in (1, 2, 3)}, {})

    def test_the_figures_and_the_part_that_the_sessions_explain(self):
        self.put((-60, {"": (4000, 1000, 12 * MB), 1: (2000, 100), 3: (1000, 50)}), (-50, {"": (0, 0, 0), 1: (0, 1000), 3: (0, 0)}))
        data = self.ask()
        got = {r["session"]: (r["network_received_bytes"], r["network_sent_bytes"], r["network_peak_bytes_per_second"]) for r in data["rows"]}
        self.assertEqual(got, {sid(1): (2000, 1100, 210), sid(3): (1000, 50, 105)})
        machine = data["machine"]
        self.assertEqual([machine[f"network_{x}"] for x in ("received_bytes", "sent_bytes", "peak_bytes_per_second", "unseen_bytes", "received_by_sessions_percent", "sent_by_sessions_percent")],
                         [4000, 1000, 500, 12 * MB, 75, 100])    # never more than all of it
        self.assertEqual((data["coverage"]["network_observed_seconds"], data["coverage"]["unknown_figures"]["network"]), (20, []))
        out = " ".join(self.run_it("resources").split())
        self.assertIn("0 B read and 0 B written, 4 kB received and 1 kB sent. ", out)
        self.assertIn("of its CPU is of other programs, not of any session. The sessions explain 75% of what it received and 100% of what it sent.", out)
        self.assertNotIn("The network of the machine is", out)
        row = self.run_it("resources", "--project", "/work/web").splitlines()[3]
        self.assertRegex(row, r" 0 B +0 B +1 kB +50 B +0s$")

    def test_the_note(self):
        note, tail = "The network of a session is approximate: its TCP to other computers, without headers or UDP", "; in the whole machine, 12.0 MB or more were of connections too short to tell whose."
        self.put((-10, {"": (4000, 1000, 12 * MB), 1: (2000, 100)}))
        for argv, want in (((), note + tail), (("--live",), None), (("--by", "day"), note + tail), (("--session", sid(1)), f"{note}."), (("--project", "/work/api"), f"{note}."), (("--chain", sid(1)), f"{note}.")):
            if argv == ("--live",):
                self.m.end(10)
            out = " ".join(self.run_it("resources", *argv).split())
            self.assertIn(want, out) if want else self.assertNotIn(note, out)
        self.put((-10, {"": (0, 0, 0), 1: (0, 0)}), (-70, {"": (0, 0, 0), 1: (0, 0)}))
        self.assertIn(f"{note}. ", " ".join(self.run_it("resources", "--until", "1m").split()))

    def test_the_order(self):
        self.put((-10, {"": (0, 0, 0), 1: (5, 0), 2: (3, 9), 3: ()}))
        data = self.ask("--sort", "net")
        self.assertEqual(([r["session"] for r in data["rows"]], data["sort"]), ([sid(2), sid(1), sid(3)], "net"))
        self.assertIsNone(data["rows"][2]["network_received_bytes"])

    def test_the_peak_of_two_sessions_at_once(self):
        self.put(*((-60 + 10 * i, {"": (0, 0, 0), 1: (1000, 0), 2: (0, 2000)}) for i in range(3)))
        row, = self.ask("--by", "project")["rows"]
        self.assertEqual((row["network_received_bytes"], row["network_sent_bytes"], row["network_peak_bytes_per_second"]), (3000, 6000, 300))
        self.assertEqual([r["network_received_bytes"] for r in self.ask("--by", "sample")["rows"]], [1000] * 3)

    def test_a_range_with_and_without_it_never_looks_complete(self):
        self.put((-120, {"": (), 1: (), 3: ()}), (-60, {"": (4000, 1000, 0), 1: (2000, 100), 3: (0, 0)}))
        data = self.ask()
        self.assertEqual((data["coverage"]["observed_seconds"], data["coverage"]["network_observed_seconds"], data["coverage"]["unknown_figures"]["network"]), (20, 10, [sid(1), sid(3)]))
        self.assertEqual((data["rows"][0]["network_received_bytes"], data["machine"]["network_received_by_sessions_percent"]), (2000, 50))
        out = " ".join(self.run_it("resources").split())
        self.assertIn("The network of the machine is known only for 10 s of that: it was more than what is here.", out)
        self.assertIn(f"The network is not known, for all or part of the time, of: {sid(1)[:8]}, {sid(3)[:8]}.", out)
        late = self.ask(since="1m")
        self.assertEqual((late["coverage"]["network_observed_seconds"], late["coverage"]["unknown_figures"]["network"]), (10, []))
        early = self.ask("--until", "2m")
        self.assertEqual((early["machine"], early["rows"]), (None, []))

    def test_nothing_of_it_is_known(self):
        self.put((-60, {"": (), 1: ()}))
        data = self.ask()
        self.assertEqual({v for x in (data["machine"], *data["rows"]) for k, v in x.items() if k.startswith("network")}, {None})
        out = self.run_it("resources")
        self.assertNotIn("is approximate", out)
        self.assertNotIn(" received", out.partition("\n\n")[2].partition("\n\n")[2])
        self.assertIn("The network of the machine is not known.", out)
        self.assertRegex(out.splitlines()[3], r" 0 B +0 B +- +- +0s$")

    def test_an_hour_whose_minutes_were_deleted(self):
        self.put((-3600 * 24 * 100, {"": (4000, 1000, 9), 1: (2000, 100)}), (-3600 * 24 * 100 + 10, {"": (4000, 1000, 9), 1: ()}), (-60, {"": (40, 10, 1), 1: (20, 1)}))
        with contextlib.closing(cm.connect(cm.Places(), True)) as db, cm.transaction(db):
            cm.prune(db, round(self.clock.time * 1000))
        self.assertEqual(self.query("SELECT count(*) FROM minutes"), [(2,)])
        data = self.ask()
        row, = data["rows"]
        self.assertEqual((row["network_received_bytes"], row["network_sent_bytes"], row["network_peak_bytes_per_second"]), (2020, 101, 210))
        self.assertEqual((data["machine"]["network_received_bytes"], data["machine"]["network_unseen_bytes"], data["coverage"]["unknown_figures"]["network"]), (8040, 19, [sid(1)]))
        self.assertEqual((self.query("SELECT got FROM raw WHERE at < 0"), json.loads(self.run_it("resources", "--json", "--since", "1d"))["rows"][0]["network_received_bytes"]), ([], 20))


if __name__ == "__main__":
    unittest.main()
