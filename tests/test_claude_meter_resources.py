"""Unit tests for the CPU, memory and disk of plugins/meter/bin/claude-meter (stdlib only): `sample`, `resources` and the schemas of the ledger.

The /proc, /sys and session records are made up in a temporary folder, and so are the clock and the netlink of the kernel, so nothing real is
read or waited for. The network has its own file.
Run from the repository root:  python3 -m unittest discover -s tests -v
"""
import base64
import collections
import contextlib
import errno
import fcntl
import itertools
import json
import os
import re
import signal
import socket
import sqlite3
import struct
import subprocess
import sys
import time
import unittest
import zlib
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_claude_meter import PLUGIN, ROOT, SCRIPT, START, ZONE, Case, answer, cm, sid  # noqa: E402

T0 = START.timestamp()                 # 2026-03-02 10:00 UTC
MB, GB = 10 ** 6, 10 ** 9
KONSOLE = "/user.slice/user-1000.slice/user@1000.service/app.slice/app-org.kde.konsole-68722.scope"
TAB, OTHER = f"{KONSOLE}/tab(68731).scope", f"{KONSOLE}/tab(70000).scope"
SDA, SDB, ZRAM, DM, DM2, GONE = "8:0", "8:16", "253:0", "254:0", "254:1", "8:99"

# A ledger that the program of `main` (0.1.0, schema 1) wrote: two sessions, a response that both have, an account and a handoff. The
# bytes of its file, compressed.
SCHEMA_1 = """
c-rmVO^oAK0SEABJ73OD=52Snr0p^q_kebyPA1=(j0A#ZC%}kdhE5Z;6;#0!zsz_iiL<t|v)c<wm+gfM5(j!H5<-
XzpEs_Y3P?o)S|o&^><#fL4wT*s&vu+iGD$jRduXcvPl@e3f4t}So*h3sv7dT!N4J^MFwB-}D>-tJh$8ufq7Xtv{(hL8it%?~=(Es&&mxlbZ@v_x-yutZrwIK%y+ZFSii`h>)ndP1_*r
ayVI%tXLMZyt@MBRq^lIoh@OwTP0L-smU@075UKV;^u+@VmJ5t-
4(P&tH|KaQV<!hC)Qn~iYowDMGDys*k&KgRk{7gmp{QmamuI)doe75}Tnxb~?Bg6DY?C$Y*b!TTyX|vn*Xjnpddb{$Oy=q0--
+Ov{D|&bFQaJwTqr$xtHyL%Kqch9vE{!C?3sY82W_66V#gy&cO8L{}{h`<_W?8z?o-l^*G|vP^6|R1w`D50c-
Rm*aCd_WKn_XtvHM76!e1V6oZJ*A`KbUtqhCUp2i<!fz;S)7@1g8_Y@vF9N>IYq$PgomU=I|)%SZ_8bkLonLhx$+~N2+x+8plvMoo3%4w-
RF|QhO*APpt@F*4rAp?N4ph`cn@AF7*p%dv~k+jB;i=WpDR1P+9GVIw?==TnxoOvLe*SB2ewY@IzCU%}a4~v3zOwnv3E1%8KySt8V=nj2sNmky<n~^JzU9smQuET49yy?)H<_GHTb9+G
TX@PIp2ED0+Kx_=(96Wom`i)KQtEDcNZ<Rhzikt7iR(7wOqi4Q5XnV;|}5W4(Pit>jcbU#-
q#v?rH&%h1?Ro>?8nhRXVo8AIckc}uUenyoW)tbFQqqdQzG$8F=}Y;4L_`BT@bI~66J$k0%{ydn^H<FRfwo&4gvUc>!dJKa<=gTafvkH^CC%a?^0RCf!p7;8K4#gXm82^nmrlQL3oPTJ
%0)H1VQX&bs}4Xp~V`!#j+^NiinU<ctuG`>rEA$Y<4s=E7Je+}GeEx*4owkBTayWhZPugqxT4~*MmOYzI->eV%+V;VPD-
5#z2w%wet@t>9~pQ)+VXHJqxErjCNm!}oJzv8uwKNRc5qT%?JD?;z4n{kGz^Nrc+_b!ZNTR%`)9ZUOgVY`!zf5nd!V}E9U+VO&95$}*=*-
cJ=V$1K#BMI_Dr<P+|ZLx_ZnMldA^2uLtE#nVGJ0UM!IX7MXt<v)Q;gNLtp;Ob<?M|&>gCr+X;aN%a<EUl)p-
AsI5RS*=!rg+KMrSjz+)i*Lb#Bnqq;*vLXiCz~RA{fBTl({pw)>W?x7fseKHn`)2yYtJ#IK0MwqZ`F^NB<-6#rO!TK2drS<AS+&=*BFUwUyjUu=HBX}KL~BwyU1srh1`IZXAdQbL-
Q5O=AyjN5bC+!5!%dS7sNx4p2Npcb=L=PiyT#|cqZkJ+6GN7A>{W|xg0COeII`VYci000000002+L2yZ02{u*tf`F<C-~RER-mEwm^@B7==pX4f=v{h;4*~!H0000003ln!0O`f@8MRT
|JkYZBO>JXSW4Uxg%VtXHVme<}OPl#(E~l1?nM_XGXs~p#R4nD#20JKa8~H+`bWn^0Boa>@8f|t-
lE@SFrrOn5(&%)pWFcAH5}i2I&7ztwY1&4<kSo+nY%|X^mQELnD$_E>&2%B(*vRHKi+NVeZZvW%mr)CidcClb%W8SHk$zl|$aczZbyECi0nAJqO^pww{9mV})Q%o?+y8k&pQmroJbj6N
1qBQM000000N^MGdNJWa+y6mXiVJT0Kd>Y{A&j;EB{z--ZU2jpOWX47_P=xeU!?1VU;ST4$pQcX00000I1a@q=_O-gNQy+xwyW2@M*L~}I@w93J=vtwP3E0W$?2qrtlzMVc2oT4Bme#h
+k5e??~+$qhr<6EQRbZ^k`y<hdoTWyywZ%i?f)vF-{Tzs000000020@YM_@C-
t+SV6~0vYy*?QbbMOE68^T`z00000001yI)`S45URL{NoB>cz_;Z82`~Uxr@D~68000000L+=IQdK_BIRNkf|F1ds|9=g+1^@s60000mHzK0{WPx+u|6io96Z$%R16c<E0000005CrWP
Zl`G{r{czKe>oJ0{{R30002^AdAs&@$3IL2)#jnj@$qM000000C-S&{z$(n3Cb~9md|s4e&OXGyls7n&$xP?r58na=|W79Bj<Uh0AKolpZjS*^nU;UBYyus-
T?pr00000fcJw{sVbbOc`rKm|2xlF2Cx19TSEWNI{*Lx00000Fh4#N76cLu3Zm#;=I>wZUkb}I50<@O7I@tlJs=WYCv=_uf_@!Y2LJ#70000$NLE-OaXBbQXg@#@gh)h;a034%3oYxgm
hoEFrg%XVz9xx0JoBz1$xA#EAt=m@B-?M=2h8At8%;r6A<OTSv;)IF5?=nH_~HAeNZr|->;DqHPv~3pKK(077ytkO0001h%;~cL-
17y}g0wt12OvhIxa^**7_|TY!`uIVLw*4O000000L-JP6coH)3P|3dbMar4CI4RlUi<$KguY4t!g~M!0000005E430{mYD{r?F_7XtF2`5)!OL+yW&zDnqyc?SRh000000N(c=qr%8-
1DxCcIqiLZkAO$0Fmi7I(Z36T)BYFeuLyqu00000006+8NCmDhFDE;xY&u&^=lDYcGwx&l{Ad1U#`@X+0sLKC&j
"""
# The same after the program of 0.4.0 (schema 2) opened it and wrote two minutes of a session and of the machine 100 days before T0, which it
# deleted then and kept as an hour, and two more an hour before T0.
SCHEMA_2 = """
c-rmVeQez19S88o_Fe9r<n9Sg+v^J<uBI)?NOEt<C6PMOj)pZNYoSX9h;@f^=SxiP&WG(I?WAd>EpOU1p}lAuV$#H3{wXk|{jt9$g&~y<fmA3+`(x9xe>T|0#Iyq1K(NR5-Q|2QZaNrhs_#d4w(qeYKaU@ulRo}Eb-r-xtZFJ!PSXpr
DJ4k{;dydEk_aI__U<DawpY@sIQHg=Hy;`O;rIR4#`In5^Im5L000000000VpWU?6?wh|s*b4vv000000ImkxgnoZsHq5lH$XV|3r~mlYT!<z6X_C-C(C^XH^dwsZ000000000&4*7j#H8d8NbE&C?Y$7w2otVlh$yhF%h)>2+v9XLi
IW?9_CgsUgJf6%><dj%yGBuf0CX|KAL~d+6H@T1s`UDb*E^0+(n;?+uGkLk3RYtT@*%%ogNgd*?GUTb0JT{rlPK=Ew$1{`4)R>Z0VzKd*tYqV<so3~fZX%JKN{uP0#6&KsB;)dUE|VFbNG7sl%0z4*Cy<$_StvydimB)$T0YB`q9t9s
TgjM4R4%EVcK?5j(6{L;^qcfBTLb_A000000H#;Co@?l@3)8;U5cgsG>%6^}4|`|9zfYJEy?gzl5aH~54?ZjY&(l%DqW_~fvj6}900000mPNjktd4~E4j~w9?qQEQHw89&+9RcC%#j$erXyq4WYU_%>WtoPXvIALk6jmksT_Uaou83&
g+=avEGT~If&|Gf=>7*@B<J#-cK?5#(6ej;000000001+H}6{=;Xd;F19NPz;zxZmAY?!P?`6VX0000000026WejsZGQUHv@VEmYuW0(R^Zftc5%vNA000000DvuKK$sUda}U7z|Nj@P=l@?os{sH200000Y#Bkm`j-VZ`TT#LzG6TB
A58}U000000I+pj#`FJqtN%}W&}IMt0000009P|-{QtKIeV$DK00000007`)l43FWdE)0noEY59UkBhGd-8+hYd(IAv-61|Q4}}x{C}43ed8`?{Qu9{^Z(cc00000000241cSmnx0#y)y!HIQ&D;fW`v0#I`gb+~00000004lkV`qTl
h~LlgyfZkUGDM&^Ac`zmbRz%G)EfUU&@`bh(C@Mt0000000017zA>SnL^wYeq?H7Y<AOmx$Z+hF$Q6vmbfVHt_v!v_o_j>#$N7HJC;COtTnn1H#69*Df9<-?Q#)INV})HRTiogQ>wK4;r_=8LuM_$XeS^&a00000003YM>K6KHcMEvy
vH$iB2O%g#MEh=lGyeYtLjS@h000000001R#oI$U*H8m%_`fwifQ>8IMLE~N0KPhM!0P{V^gLlN000000002kBBH(<`}#&o(L^kfiY3`Y0^{~${;JRXi#N;@&fougnb3FH1ONa400000wuk{<AoH7f^uNFfB;<_$zd-1FYytoP00000
0A%a^jX=--KQ9O&(HZ~0M%W7g00000006E~H+0PR2mSud^!KAHn!X&BODgy1S#GU|{T+bcXa}tRKj}d`0ssI200017&8+_auFx(*|3rUHe@xF%h2BI5XfXVG`1$bJ@HfJR@R4vd+!Oj|=;hEaLf;9MLthL{unYhI00000SBdL7{Twf_
C#dtB6DZ{edS-7vAiNehAK)(TXRAftSGRhghdex2zq&s6;h1Oc!!gg?`y|iY`y{X2&;6&zD>qy1nfn6q%zc4)=05wTXYR9adgeZ}?wR|{x@Yd==RI>DKku14wdR>SwdR?dKJA&CKJAtJ+-pDb%FR}L=6>c8&)m;E;?8aL|2x8eCiErx
I5p`Zx}ALh00000007vMMz(Q&r;p5VT#(_b_iZ-%%G@w}U);Yx%C;7KO<S`&4&<+Qald``zDQ|w{nMA+{@kPYk!Nq=zIx(7??VGUpV-)bWSi*c-P<?aL=w(aw;p9%3r$-)l@TWX?NsJcn>%&kpZcj&myOLs^e2P{_7M66-Ahk~`S6>e
bm*n-=R%|16P@pOcXaL#?CBK!53>rFeXk1Vgq{4Sh|V$r003N-?$3t<k^X+}>jS2|kXLlYC}~AQF=`9+#$(e5=cc8(gP)z9mTJk;U{RVmGB^FX>0{C@$7Vi%@Yo&F&C_=bOKMh{o4$QcI&ze~=Vxc7`6Dy8&QA|ZER&&X8@Z|*3`?@v
oY*NbnU!pH&9IbX|F2KUw#cq4_mmaGOzTR{E}HFdQ7M`mIoSvOWJy!&)9zLD`r5FKa;$)j4eat|)6~_4vdK0~H|(>1m9ebm^Q~8v^5sRfu9PL&SaO%4mCaJQMFU7`v32^2u9`}EywG-4e5p-y>WbW|{R~CcGfV80Hm}MlW}7wUl3H9=
i;L~foXqm2Gpt0j^*JwSS*5PcjFO_%o$EzKt6Qh&_o^8sZK{giaDFlwtz3UrmW$d-b7|6{>6;GD&(2A)p*Zb`O!sp{EoPMy#yxqfz2vf~*`L$3Z+ALgTkKiAAry%0*ukBW?JLAkl%n+xyRHi>MH+1X70;=8rA0EUEjuRXOPf=5qwY}H
cRww=Kf4dU?y9Sm>=ZOKB;7VMclhZ1oOJByZ8L{X`MUy<zCP~s@yZd{+Zxq*cf*l5sh59&dmoIu@(bFDhP_nJ(ZIm4RMNG(m5f>c6)??wi;I8b%(6^*Ipev>P_(-va${e+lV3gXbiBG0S`BpuB7668tM}Lqr|BxYn2pM;%hha^L}{?0
?)4|z-o$;_!|u~q$z0vG@kA;?`#i4p+106RY*go>t3uV(w&$@Z7nGJ~awsZ#wNrJ+>3DUiv((|#D{0rOa#b4DdB9b#YHHhhmCJ3vVYMm`MFU<{td^0ESC@jT%f3J)65&pd+jX=q6T_bPUA425+E%S3n@eq~*7SvTzUPMel~&h%!Bh)M
%b)q|$6|~0yk@lg6|q><^cLUwp&@@q<TH_W&0`;AI&RN8zQo(@vKq15#Z*q1hCLBn?P4djZ5L~8>#x#~;8hWOuj#lw^Ra)71g(FO9OLXCx2plWLIuT?tvBzgj+G(}E-NRUQeBm~SI(D}h6~4v|NCfy&=={WG{+VI00000004kVZf}nE
SL6NMD{I2HA0(se$JgdI;{DvkR(V9;dJf+YNV`0V?P7B|wPHH7e>qt;Lixg(R$0VaDJ`>v*b#Mg{ECFN&}*TGLU(pQ(e++ew|ILXAGnSs0{{SAdD442BGG>CYxX_!jSyueN>xkftK1=<IdW+FcByGQ>FAOA=zT3<D4RpGyE`JE?B_BK
1;}P?`Pw%7W&uj~ZrR>WtGn!o!h>=92L6&()(v~I$8`(ePLc+lpyB4m1W1Kek?2gR+;UKWTo+GX(KS<XM<7>ZwJyL|Qsm_pd&#QCa=LyU+p%15eMlGN6Lo>g6}ja8<XUf+T-4Imep?jB*3?(ay{4{U_lo*5>m&49sa<fMg_AB3Om#&i
?Q>**QyRl6r{fVjK>EOx6Rc5-Wm7RKvt90xjgyEo{{K7Un>%T%g`I&&Z!dTHpfln}USY3@dz6p7VqMB@2P}M?=gHOj?#6Z<uWVLo*L1uiI|7m2ySY<N<d+5M)of+D({<ENnl#uLer|u%u2By4;aa(6va7yowq1RPx7*j$si<Aw71<hs
lda5lxN2NU+^DiE5NZv&XgH7+wPkquvW}yny4Ux1L~hvKF2ZXcAq(+3^X*^WW}k{mu-Qp;roHab6n0wMcylfA+Zb+M^<CqPM7Y!W-6I#XS}tc)=iA)Bfhwue;DWAJ#*VqmVaKtg>5Yw8Y>IX_{a6h5*vEPQid~J2R#FwinO@_nf|Di<
R)2%G9G!(>b1jC=xvr&Z^VM2ws73r=pzDObP5;Jb00000000261$7F3_T0ax_-ogBXYt7oj;{%#;1}8A`^H^P|Nr-dzC~YWGXMYp00000*kZbU9Q)G%l`emmPu#c@z?Lih|NjDfo33g
"""


class Clock:
    """A clock that only moves when a test says so. `script`: what happens at each wait, by its number."""

    def __init__(self):
        self.now, self.time, self.waits, self.script = 1000.0, T0, [], {}

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def pass_(self, seconds, wall=None):
        self.now += seconds
        self.time += seconds if wall is None else wall

    def steady(self):
        return self.now

    def wall(self):
        return self.time

    def wait(self, seconds):
        self.waits.append(seconds)
        self.pass_(max(0, seconds))
        return self.script.get(len(self.waits), lambda: False)() is True


def message(kind, turn, body=b"", flags=2):
    """A message of netlink."""
    return struct.pack("=IHHII", 16 + len(body), kind, flags, turn, 0) + body + b"\0" * (-len(body) % 4)


def attribute(kind, value):
    return struct.pack("=HH", 4 + len(value), kind) + value + b"\0" * (-len(value) % 4)


def tcp_info(got, sent, length=280):
    return (bytes(120) + struct.pack("=QQ", sent, got) + bytes(144))[:length]


def diag(cookie, there, here="192.168.1.5", *attributes, state=1, timer=0):
    """A `struct inet_diag_msg`. An address with a dot is of IPv4, also inside IPv6 when it starts with ::ffff:"""
    family = socket.AF_INET6 if ":" in here + there else socket.AF_INET
    source, other = (socket.inet_pton(family, x).ljust(16, b"\0") for x in (here, there))
    return (struct.pack("=BBBB", family, state, timer, 0) + struct.pack("!HH", 40000, 443) + source + other + struct.pack("=IQ", 3, cookie) + bytes(12)
            + struct.pack("=II", 1000, 7) + b"".join(attributes))


class Kernel:
    """The netlink of a made-up machine: its TCP connections, by their cookie, and the ends that nobody heard yet."""
    INFO, CGROUP = 2, 21

    def __init__(self, machine):
        self.machine, self.connections, self.ends, self.skipped = machine, {}, [], set()
        self.cookies, self.sockets, self.dumps = itertools.count(1), [], 0
        self.fails = None       # the error of whatever is asked
        self.answer = None      # the bytes of a dump instead of the made-up ones: a function of its turn, or a list

    def connect(self, path, got=0, sent=0, there="93.184.216.34", here="192.168.1.5"):
        """A connection of a cgroup. `path`: its path, or the number of its folder."""
        cookie = next(self.cookies)
        cgroup = path if isinstance(path, int) else Path(f"{self.machine.cgroups}{path}").stat().st_ino
        self.connections[cookie] = {"cgroup": cgroup, "got": got, "sent": sent, "there": there, "here": here}
        return cookie

    def move(self, cookie, got=0, sent=0):
        self.connections[cookie]["got"] += got
        self.connections[cookie]["sent"] += sent

    def end(self, cookie, got=0, sent=0, heard=True):
        """A connection ends, after it moved some more."""
        self.move(cookie, got, sent)
        x = self.connections.pop(cookie)
        if heard:
            self.ends.append(message(20, 0, diag(cookie, x["there"], x["here"], attribute(10, b"\0"), attribute(self.INFO, tcp_info(x["got"], x["sent"])), state=7), flags=0))

    def dump(self, turn):
        bodies = [diag(cookie, x["there"], x["here"], attribute(8, b"\0"), attribute(self.CGROUP, struct.pack("=Q", x["cgroup"])), attribute(22, b"\0\0"),
                       attribute(self.INFO, tcp_info(x["got"], x["sent"]))) for cookie, x in self.connections.items() if cookie not in self.skipped]
        self.skipped = set()
        parts = [b"".join(message(18, turn, body) for body in bodies[i:i + 3]) for i in range(0, len(bodies), 3)]
        return [*parts, message(3, turn, bytes(4))]

    def socket(self, family, kind, protocol):
        if family != socket.AF_NETLINK or kind != socket.SOCK_RAW or protocol != 4:
            raise AssertionError("a real socket")
        if self.fails:
            raise self.fails
        self.sockets.append(Socket(self))
        return self.sockets[-1]


class Socket:
    """One of netlink."""

    def __init__(self, kernel):
        self.kernel, self.answers, self.groups, self.options, self.timeout, self.closed = kernel, [], 0, [], None, False

    def bind(self, address):
        self.groups = address[1]
        self.kernel.ends.clear()    # what ended before is not told

    def setsockopt(self, *option):
        self.options.append(option)

    def setblocking(self, flag):
        self.timeout = None if flag else 0

    def settimeout(self, seconds):
        self.timeout = seconds

    def close(self):
        self.closed = True

    def send(self, data):
        self.kernel.dumps += 1
        length, kind, flags, turn, _ = struct.unpack_from("=IHHII", data)
        if (length, kind, flags, len(data)) != (76, 18, 0x301, 76) or data[16:20] != b"\2\0\0\2" or struct.unpack_from("=II", data, 68) != (0xbbf, 0):
            raise AssertionError("not the question that the kernel understands")
        self.answers = (self.kernel.answer(turn) if callable(self.kernel.answer) else list(self.kernel.answer)) if self.kernel.answer is not None else self.kernel.dump(turn)

    def recv(self, size, flags=0):
        if self.closed or self.timeout is None or size < 1 << 15:
            raise AssertionError("it could wait for ever, or lose a part")
        if self.kernel.fails:
            raise self.kernel.fails
        waiting = self.kernel.ends if self.groups else self.answers
        if not waiting:
            raise BlockingIOError(errno.EAGAIN, "nothing") if self.groups else socket.timeout("timed out")
        data = waiting.pop(0)
        if isinstance(data, Exception):
            raise data
        return data


Six = collections.namedtuple("Six", "cpu read wrote wait ram swap")    # what is used, without the network


class Machine:
    """A made-up machine: what the kernel says of it, in files."""

    def __init__(self, root, records):
        self.root, self.records, self.groups = root, records, {}
        self.kernel, self.nets = Kernel(self), root / "net"
        self.proc, self.cgroups, self.blocks = root / "proc", root / "cgroup", root / "block"
        for folder in (self.proc / "self", self.proc / "net", self.cgroups, self.blocks, self.nets, records):
            folder.mkdir(parents=True)
        (self.proc / "self/cgroup").write_text("0::/user.slice/x.service\n")
        for device, content in ((SDA, ("device",)), (SDB, ("device",)), (ZRAM, ("slaves",)), (DM, ("slaves/sda1",)), (DM2, ("slaves/dm-0",))):
            for name in content:
                (self.blocks / device / name).mkdir(parents=True)
        (self.blocks / DM / "holders/dm-1").mkdir(parents=True)
        self.cgroup("")
        self.swap(0)

    def swap(self, used):
        (self.proc / "swaps").write_text(f"Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n/dev/zram0   partition\t65787900\t{used // 1024}\t100\n")

    def cgroup(self, path, **counters):
        """Make a cgroup, or change its counters: cpu and wait in seconds."""
        self.groups.setdefault(path, {"cpu": 100, "wait": 1, "disks": {SDA: (1000, 2000)}, "anon": 0, "shmem": 0, "swap": 0, "populated": 1}).update(counters)
        folder, x = Path(f"{self.cgroups}{path}"), self.groups[path]
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "cpu.stat").write_text(f"usage_usec {round(x['cpu'] * 1e6)}\nuser_usec 5\nsystem_usec 5\n")
        (folder / "cpu.pressure").write_text(f"some avg10=0.00 avg60=0.00 avg300=0.00 total={round(x['wait'] * 1e6)}\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=7\n")
        (folder / "io.stat").write_text("".join(f"{device} rbytes={r} wbytes={w} rios=1 wios=2 dbytes=0 dios=0\n" for device, (r, w) in x["disks"].items()))
        (folder / "memory.stat").write_text(f"anon {x['anon']}\nfile 3700000000\nkernel 1\nshmem {x['shmem']}\n")
        if path:
            (folder / "memory.swap.current").write_text(f"{x['swap']}\n")
            (folder / "cgroup.events").write_text(f"populated {x['populated']}\nfrozen 0\n")
        return folder

    def use(self, path, cpu=0.0, wait=0.0, **disks):
        """Some work in a cgroup: the ones above it, and the machine, count it too. A disk: sda=(read, written)."""
        while True:
            if path in self.groups:
                x = self.groups[path]
                for name, (r, w) in disks.items():
                    device = {"sda": SDA, "sdb": SDB, "zram": ZRAM, "dm": DM, "dm2": DM2, "gone": GONE}[name]
                    was = x["disks"].get(device, (0, 0))
                    x["disks"] = {**x["disks"], device: (was[0] + r, was[1] + w)}
                self.cgroup(path, cpu=x["cpu"] + cpu, wait=x["wait"] + wait)
            if not path:
                return
            path = path.rpartition("/")[0]

    def process(self, pid, cgroup, parent=1, start="500", name="claude"):
        folder = self.proc / str(pid)
        folder.mkdir(exist_ok=True)
        (folder / "stat").write_text(f"{pid} ({name}) S {parent} 1 1 0 -1 4194304 141 0 0 0 0 0 0 0 16 -4 1 0 {start} 7143424 1024 5 6 7\n")
        (folder / "cgroup").write_text(f"0::{cgroup}\n")
        if cgroup not in self.groups and cgroup.startswith("/") and cgroup != "/" and ".." not in cgroup:
            self.cgroup(cgroup)

    def session(self, session, pid, cgroup=TAB, cwd="/work/api", record=None, **process):
        """An open session: its process and its record."""
        self.process(pid, cgroup, **process)
        self.record(session, pid, cwd=cwd, procStart=process.get("start", "500"), **(record or {}))

    def record(self, session, pid, **more):
        (self.records / f"{pid}.json").write_text(json.dumps({"pid": pid, "sessionId": session if isinstance(session, str) else sid(session), "name": "a private title",
                                                             "status": "busy", **more}))

    def end(self, pid):
        """A process ends. Its record can stay."""
        for path in (self.proc / str(pid)).iterdir():
            path.unlink()
        (self.proc / str(pid)).rmdir()

    def remove(self, path):
        for file in Path(f"{self.cgroups}{path}").iterdir():
            file.unlink()
        Path(f"{self.cgroups}{path}").rmdir()
        del self.groups[path]


class Base(Case):
    """A made-up machine, its clock and a sampler of 10 seconds."""

    def setUp(self):
        super().setUp()
        self.m = Machine(self.home.parent / "machine", self.home / ".claude/sessions")
        machine = self.m

        class Places(cm.Places):
            def __init__(self):
                super().__init__()
                self.proc, self.cgroups, self.blocks, self.nets = map(str, (machine.proc, machine.cgroups, machine.blocks, machine.nets))

        for patch in (mock.patch.object(cm, "Places", Places), mock.patch.object(socket, "socket", self.m.kernel.socket), mock.patch.object(cm.time, "time", lambda: self.clock.time), mock.patch.object(cm.os, "cpu_count", lambda: 8)):
            patch.start()
            self.addCleanup(patch.stop)
        self.clock, self.log = Clock(), []
        self.program = self.home / "claude-meter"
        self.program.write_text("a version")
        self.sampler = self.new_sampler()

    def new_sampler(self, every=10):
        sampler = cm.Sampler(cm.Places(), every, self.clock, str(self.program))
        sampler.say = self.log.append
        self.addCleanup(sampler.close)
        return sampler

    def tick(self, seconds=10, wall=None):
        self.clock.pass_(seconds, wall)
        self.sampler.tick()

    def totals(self):
        """What the sampler has in memory: the key of an owner, its sessions by number -> the CPU seconds."""
        out = {}
        for tick in self.sampler.ticks:
            for key, used in tick.used.items():
                name = "machine" if not key else tuple(int(x[:8], 16) for x in key.split()) if " " in key else int(key[:8], 16)
                out[name] = round(out.get(name, 0) + used.cpu / 1e6, 6)
        return out

    def last(self, n=1):
        """The last interval of a session."""
        return Six(*self.sampler.ticks[-1].used[sid(n)][:6])

    def ask(self, *argv, since="all"):
        return json.loads(self.run_it("resources", "--json", "--since", since, *argv))

    def values(self, by, value="cpu_seconds", *argv, since="all"):
        """{key: value} of an answer. The key of a row apart is its sessions, by number."""
        keys, out = by.split(","), {}
        for r in self.ask("--by", by, "--top", "0", *argv, since=since)["rows"]:
            key = tuple(r[k] for k in keys) if keys[1:] else r[by]
            out[tuple(int(x[:8], 16) for x in r["shared"]) if r["shared"] else key] = r[value]
        return out


class Attribution(Base):
    def test_one_session(self):
        self.m.session(1, 10)
        self.sampler.tick()
        self.assertEqual(self.totals(), {})
        self.m.cgroup(TAB, anon=100 * MB, shmem=20 * MB, swap=8 * GB)
        self.m.cgroup("", anon=9 * GB, shmem=GB)
        self.m.swap(20 * GB)
        self.m.use(TAB, cpu=25, wait=2, sda=(5 * MB, 7 * MB))
        self.m.use("", cpu=10)
        self.tick()
        self.assertEqual(self.totals(), {1: 25, "machine": 35})
        self.assertEqual(self.last(), (25 * MB, 5 * MB, 7 * MB, 2 * MB, 120 * MB, 8 * GB))
        self.assertEqual(self.sampler.ticks[-1].used[""][:6], (35 * MB, 5 * MB, 7 * MB, 2 * MB, 10 * GB, 20 * GB // 1024 * 1024))
        self.assertEqual((self.sampler.ticks[-1].ms, self.sampler.ticks[-1].at), (10_000, round((T0 + 10) * 1000)))
        self.assertEqual(self.log, [])

    def test_a_clear_and_an_exit_leave_the_interval_to_the_session_that_worked(self):
        self.m.session(1, 10)
        self.sampler.tick()
        self.m.use(TAB, cpu=3)
        self.m.session(2, 10)    # /clear: the same process
        self.tick()
        self.assertEqual(self.totals(), {1: 3, "machine": 3})
        self.m.use(TAB, cpu=4)
        self.m.end(10)
        self.tick()
        self.m.use(TAB, cpu=5)    # a shell that goes on in the tab is of nobody
        self.tick()
        self.assertEqual(self.totals(), {1: 3, 2: 4, "machine": 12})

    def test_a_new_session_in_an_old_tab_does_not_get_what_the_tab_used_before(self):
        self.m.cgroup(TAB, cpu=5000, disks={SDA: (GB, GB)})
        self.sampler.tick()
        self.m.session(1, 10)
        self.tick()
        self.m.use(TAB, cpu=1)
        self.tick()
        self.assertEqual(self.totals(), {1: 1, "machine": 1})
        self.assertEqual(self.last()[1:3], (0, 0))
        self.m.end(10)
        self.tick()
        self.m.use(TAB, cpu=100)
        self.tick()
        self.m.session(2, 11)    # another one, later, in the same tab
        self.m.use(TAB, cpu=100)
        self.tick()
        self.m.use(TAB, cpu=2)
        self.tick()
        self.assertEqual(self.totals(), {1: 1, 2: 2, "machine": 203})

    def test_a_record_of_a_process_that_is_gone_or_is_another_one(self):
        self.m.session(1, 10)
        self.m.session(2, 11, OTHER, start="600")
        self.m.record(2, 11, procStart="599")
        self.m.record(3, 12, procStart="500")    # no such process
        for start in (500, "500", None, ""):    # as text, as a number, or without it
            self.m.record(1, 10, procStart=start)
            sessions, _, odd = cm.open_sessions(cm.Places())
            self.assertEqual(([s.sid for s in sessions], odd), ([sid(1)], []), start)

    def test_a_session_that_another_one_launched_counts_for_it(self):
        """A box of srt or a `claude -p`: 10 is the session, 20 what it launches, and 30 what that one does."""
        self.m.process(9, TAB, name="bash) (x")
        self.m.session(1, 10, parent=9)
        self.m.process(15, TAB, parent=10, name="a) S 1 (b")
        self.m.session(2, 20, parent=15, name="claude) (2")
        self.m.session(3, 30, parent=20)
        self.sampler.tick()
        self.m.use(TAB, cpu=7)
        self.tick()
        self.assertEqual(self.totals(), {1: 7, "machine": 7})
        self.m.end(10)    # the first one ends, and the second one has no parent here
        self.m.use(TAB, cpu=2)
        self.tick()
        self.m.use(TAB, cpu=1)
        self.tick()
        self.assertEqual(self.totals(), {1: 9, 2: 1, "machine": 10})
        self.assertTrue(self.sampler.write())
        self.assertEqual(self.values("session"), {sid(1): 9, sid(2): 1})
        got = self.ask("--session", sid(3))
        self.assertEqual((got["rows"], [x["inside"] for x in got["coverage"]["counted_inside"]]), ([], [[sid(1)], [sid(2)]]))
        self.assertIn(f"Session {sid(3)[:8]} was counted inside {sid(1)[:8]}, which launched it, from 2026-03-02 10:00 to 2026-03-02 10:00.", self.run_it("resources", "--session", sid(3)))
        self.assertEqual(self.values("session", "cpu_seconds", "--session", sid(2)), {sid(2): 1})    # and its own row, for the rest
        self.assertEqual(len(self.ask("--session", sid(2))["coverage"]["counted_inside"]), 1)

    def test_a_broken_stat_with_parents_that_go_round(self):
        self.m.session(1, 10, parent=20)
        self.m.session(2, 20, parent=10)
        self.sampler.tick()
        self.m.use(TAB, cpu=1)
        self.tick()
        self.assertEqual(self.totals(), {(1, 2): 1, "machine": 1})
        self.m.session(3, 30, parent=31)    # a loop that this one is not in
        self.m.process(31, TAB, parent=32)
        self.m.process(32, TAB, parent=31)
        self.m.session(4, 40, parent=40)
        for content in ("", "garbage", "1 (x", "1 (x) S y 1", ") " * 5000):
            (self.m.proc / "20/stat").write_text(content)
            self.tick()
        self.assertEqual(self.sampler.last.owners, {TAB: " ".join(sid(n) for n in (1, 3, 4))})

    def test_two_sessions_that_share_a_cgroup_are_never_split(self):
        """The panes of a tmux."""
        self.m.session(1, 10)
        self.m.session(2, 20)
        self.sampler.tick()
        self.m.use(TAB, cpu=6)
        self.tick()
        self.m.use(TAB, cpu=4)
        self.m.end(20)    # one leaves: the interval is of both
        self.tick()
        self.m.use(TAB, cpu=1)
        self.tick()
        self.assertEqual(self.totals(), {(1, 2): 10, 1: 1, "machine": 11})

    def test_a_podman_box_has_its_own_cgroup(self):
        box = f"{KONSOLE}/{'ab' * 32}"
        self.m.session(1, 10)
        self.m.session(2, 20, box, parent=10)
        self.sampler.tick()
        self.m.use(TAB, cpu=1)
        self.m.use(box, cpu=30)
        self.tick()
        self.assertEqual(self.totals(), {1: 1, 2: 30, "machine": 31})

    def test_a_session_in_two_cgroups_adds_up(self):
        self.m.session(1, 10, cwd="/first")
        self.m.session(1, 20, OTHER, cwd="/second")
        for path in (TAB, OTHER):
            self.m.cgroup(path, anon=100, swap=7)
        self.sampler.tick()
        self.m.use(TAB, cpu=1, wait=1, sda=(10, 20))
        self.m.use(OTHER, cpu=2, wait=2, sda=(1, 2))
        self.tick()
        self.assertEqual(self.last(), (3 * MB, 11, 22, 3 * MB, 200, 14))
        self.sampler.write()
        self.assertEqual(self.query("SELECT count(*) FROM raw r JOIN owners o ON o.n = r.owner WHERE o.key = ?", sid(1)), [(1,)])

    def test_a_cgroup_inside_another_is_taken_out_of_it(self):
        inner, deep = f"{TAB}/run-1.scope", f"{TAB}/run-1.scope/{'0' * 64}"
        for n, path in enumerate((TAB, inner, deep), 1):
            self.m.session(n, n * 10, path)
        self.sampler.tick()
        for path, cpu in ((TAB, 1), (inner, 2), (deep, 4)):
            self.m.use(path, cpu=cpu, wait=cpu, sda=(cpu * MB, cpu * MB))
        for path, ram in ((TAB, 700), (inner, 600), (deep, 400)):    # what is below is in it
            self.m.cgroup(path, anon=ram, swap=ram)
        self.tick()
        self.assertEqual(self.totals(), {1: 1, 2: 2, 3: 4, "machine": 7})
        self.assertEqual([self.last(n)[1:] for n in (1, 2, 3)], [(MB, MB, MB, 100, 100), (2 * MB, 2 * MB, 2 * MB, 200, 200), (4 * MB, 4 * MB, 4 * MB, 400, 400)])
        self.m.cgroup(deep, cpu=self.m.groups[deep]["cpu"] + 50)    # read a moment later than the ones above
        self.m.use(TAB, cpu=3)
        self.tick()
        self.assertEqual(self.last(2).cpu, 0)
        (self.m.cgroups / deep[1:] / "io.stat").unlink()    # nobody knows how much of the others' it is
        self.m.use(deep, cpu=1, sda=(5, 5))
        (self.m.cgroups / deep[1:] / "io.stat").unlink()
        self.tick()
        self.assertEqual([self.last(n).read for n in (1, 2, 3)], [0, None, None])

    def test_the_sessions_never_add_up_to_more_than_the_machine(self):
        inner = f"{TAB}/run-1.scope"
        self.m.session(1, 10)
        self.m.session(2, 20, inner)
        self.m.session(2, 30, OTHER)
        self.m.session(3, 40, OTHER)
        self.sampler.tick()
        for path, cpu in ((TAB, 1), (inner, 2), (OTHER, 4), (KONSOLE, 8)):
            self.m.use(path, cpu=cpu)
        self.tick()
        self.assertEqual(self.totals(), {1: 1, 2: 2, (2, 3): 4, "machine": 15})


class Counters(Base):
    def setUp(self):
        super().setUp()
        self.m.session(1, 10)
        self.sampler.tick()

    def test_a_counter_that_goes_back_is_a_new_start(self):
        for lower in ({"cpu": 1}, {"wait": 0, "cpu": 5000}):    # the cgroup was made again
            self.m.use(TAB, cpu=1)
            self.tick()
            before = self.totals()[1]
            self.m.cgroup(TAB, **lower)
            self.tick()
            self.assertNotIn(sid(1), self.sampler.ticks[-1].used)
            self.m.use(TAB, cpu=2)
            self.tick()
            self.assertEqual(self.totals()[1], before + 2)

    def test_a_cgroup_that_goes_between_two_samples(self):
        self.m.use(TAB, cpu=9)
        self.m.remove(TAB)
        self.m.end(10)
        self.tick()
        self.assertEqual(self.totals(), {"machine": 9})
        self.m.session(1, 11)    # and its path again
        self.tick()
        self.m.use(TAB, cpu=1)
        self.tick()
        self.assertEqual(self.totals(), {1: 1, "machine": 10})

    def disk(self, **used):
        self.m.use(TAB, **used)
        self.tick()
        return self.last()[1:3]

    def test_only_physical_disks_count(self):
        self.assertEqual(self.disk(sda=(1, 2), sdb=(10, 20)), (11, 22))
        self.assertEqual(self.disk(sda=(1, 2), zram=(59 * GB, 59 * GB)), (1, 2))
        self.m.cgroup(TAB, disks={ZRAM: (5, 5)})
        self.tick()
        self.assertEqual(self.disk(zram=(GB, GB)), (0, 0))

    def test_a_disk_over_another_counts_once(self):
        """LUKS or LVM: the traffic is in the upper one, in the lower one, or in both."""
        self.assertEqual(self.disk(sda=(5, 7), dm2=(5, 7)), (5, 7))
        self.assertEqual(self.disk(dm2=(9, 11)), (9, 11))
        self.assertEqual(self.disk(sda=(3, 1), sdb=(3, 1), dm2=(3, 9)), (6, 9))
        self.assertEqual(self.disk(dm=(50, 50), dm2=(40, 60)), (40, 60))    # the one between them is in none of the sums

    def test_a_device_appears_and_another_starts_again(self):
        self.assertEqual(self.disk(sdb=(40, 50)), (40, 50))    # its first use: all of it is new
        self.m.cgroup(TAB, disks={SDA: (1, 1), SDB: (45, 55)})    # one lower than before
        self.tick()
        self.assertEqual(self.last()[1:3], (5, 5))
        self.m.cgroup(TAB, disks={SDB: (46, 56)})    # and one that goes
        self.tick()
        self.assertEqual(self.last()[1:3], (1, 1))
        self.assertEqual(self.disk(sda=(0, 3)), (0, 3))

    def test_what_nobody_knows_is_unknown_and_not_0(self):
        self.assertEqual(self.disk(gone=(1, 1)), (None, None))
        self.assertEqual(self.disk(sda=(1, 1)), (1, 1))    # it is still listed, but nothing more went through it
        self.m.cgroup(TAB, disks={SDA: (5000, 5000), GONE: (0, 0)})    # or it started again
        self.tick()
        self.assertEqual(self.disk(sda=(1, 1)), (1, 1))
        folder = self.m.cgroups / TAB[1:]
        for name, i in (("io.stat", 1), ("cpu.pressure", 3), ("memory.stat", 4), ("memory.swap.current", 5)):
            self.m.use(TAB, cpu=1, sda=(1, 1))
            (folder / name).unlink()
            self.tick()
            got = self.last()
            self.assertIsNone(got[i], name)
            self.assertEqual([x is None for x in got].count(True), 2 if name == "io.stat" else 1, name)
            self.m.cgroup(TAB)
            self.tick()    # the first one to compare with
            self.m.cgroup(TAB)
            self.tick()
            self.assertNotIn(None, self.last(), name)
        (self.m.proc / "swaps").unlink()
        self.tick()
        self.assertIsNone(self.sampler.ticks[-1].used[""].swap)
        (self.m.proc / "swaps").write_text("Filename Type Size Used Priority\n")    # there is none
        self.tick()
        self.assertEqual(self.sampler.ticks[-1].used[""].swap, 0)

    def test_the_machine_without_its_counters_is_said_once(self):
        (self.m.cgroups / "cpu.stat").unlink()
        for _ in range(3):
            self.m.use(TAB, cpu=1)
            (self.m.cgroups / "cpu.stat").unlink()
            self.tick()
        self.assertEqual(self.totals(), {1: 3})
        self.assertEqual(len(self.log), 1)
        self.assertIn("the usage of the whole machine is not known", self.log[0])

    ODD = ["", "x", "\0" * 50, "usage_usec -5\n", "usage_usec 99999999999999999999999\n", "usage_usec 1.5\n", "usage_usec\n", "anon 7", "8:0 rbytes=x wbytes=1\n", "8:0 rbytes=1\n",
           "8:0\n", "rbytes=1 wbytes=2\n", "8:0 rbytes=99999999999999999999 wbytes=1\n", "8:0 rbytes=900000000000000000 wbytes=1\n", "some total=-1\n", "some total=\n",
           "some avg10=0 total=9999999999999999999999\n", "anon 99999999999999999999\nshmem 1\n", "anon 1\nshmem x\n", "=\n", "8:0 =\n", "a b c d e f\n" * 100, "\xff\xfe\x80"]

    def test_odd_values_in_every_file_never_end_it(self):
        files = [folder / name for folder in (self.m.cgroups / TAB[1:], self.m.cgroups) for name in ("cpu.stat", "io.stat", "memory.stat", "cpu.pressure", "memory.swap.current")]
        files += [self.m.proc / "10/stat", self.m.proc / "10/cgroup", self.m.proc / "swaps"]
        for file, odd in itertools.product(files, self.ODD):
            self.m.cgroup(TAB)
            self.m.cgroup("")
            self.m.swap(5000)
            self.m.process(10, TAB)
            self.tick()
            file.write_text(odd, encoding="latin-1")
            self.tick()
        self.assertTrue(self.sampler.write(), self.log)
        self.m.process(10, TAB)
        for row in self.query("SELECT * FROM raw"):
            self.assertLessEqual(max(x or 0 for x in row[2:]), cm.MOST)
            self.assertGreaterEqual(min(x or 0 for x in row[2:]), 0)
        self.ask()
        self.run_it("resources")

    def test_a_device_without_use_can_be_written_before_the_next_one(self):
        self.assertEqual(cm.disk_counters("7:7 7:6 8:0 rbytes=5 wbytes=6 rios=1\n8:16 \n\n"), {"8:0": (5, 6)})


class Records(Base):
    ODD = [None, True, 0, -5, 3.5, 10 ** 30, "", "7", "x\033[31m", [], {}, [1], {"a": 1}, float("nan"), float("inf"), "/\0", "\ud800", "x" * 5000, "../..", " "]

    def test_odd_values_in_every_field_never_end_it(self):
        self.m.session(1, 10)
        self.m.session(2, 20, OTHER)
        whole = json.loads((self.m.records / "10.json").read_text())
        for key, odd in itertools.product(whole, [*self.ODD, KeyError]):
            record = {k: v for k, v in {**whole, key: odd}.items() if v is not KeyError}
            (self.m.records / "10.json").write_text(json.dumps(record))
            self.sampler.records = {}
            self.tick()
            sids = set(self.sampler.last.owners.values())
            self.assertIn(sid(2), sids, (key, odd))
            if key in ("name", "status", "cwd"):
                self.assertIn(sid(1), sids, (key, odd))
        for content in (b"", b"{", b"[]", b"null", b"7", b"[" * 100_000, b"\xff\xfe", b'{"sessionId": "x", "pid": 1' + b"0" * 5000 + b"}"):
            (self.m.records / "10.json").write_bytes(content)
            self.sampler.records = {}
            self.tick()
            self.assertEqual(self.sampler.last.owners, {OTHER: sid(2)})
        for name in ("x.json", "10.json.tmp", "99999999999999999999.json", ".json", "-1.json"):
            (self.m.records / name).write_text(json.dumps(whole))
        (self.m.records / "10.json").unlink()
        os.mkfifo(self.m.records / "10.json")
        (self.m.records / "30.json").symlink_to("20.json")
        (self.m.records / "31.json").mkdir()
        self.tick()
        self.assertEqual(self.sampler.last.owners, {OTHER: sid(2)})
        self.assertTrue(self.sampler.write(), self.log)
        self.ask()

    def test_a_record_that_is_half_written_does_not_lose_its_session(self):
        self.m.session(1, 10)
        self.sampler.tick()
        file = self.m.records / "10.json"
        whole = file.read_text()
        for content in (whole[:30], "", '{"sessionId": null, "pid": 10}'):
            file.write_text(content)
            self.m.use(TAB, cpu=1)
            self.tick()
        self.assertEqual(self.totals(), {1: 3, "machine": 3})
        self.m.end(10)    # but not when its process is gone
        self.tick()
        self.assertEqual(self.sampler.last.owners, {})
        self.assertEqual(self.log, [])

    def test_a_record_that_never_says_its_session_is_said_once(self):
        self.m.session(1, 10, record={"sessionId": 5})
        for _ in range(5):
            self.tick()
        self.assertEqual(len(self.log), 1)
        self.assertIn("10.json says nothing of its session", self.log[0])

    def test_the_cgroups_that_cannot_tell(self):
        for path in ("/", "/a/../b", "/..", f"{TAB} (deleted)", "x"):
            self.setUp()
            self.m.session(1, 10, path)
            for _ in range(4):
                self.tick()
            self.assertEqual((self.sampler.last.owners, len(self.log)), ({}, 1), path)
            self.assertIn("it is not followed", self.log[0])
        self.setUp()
        self.m.session(1, 10)
        (self.m.proc / "10/cgroup").write_text("12:cpu:/x\n1:name=systemd:/y\n")    # the old cgroups
        self.tick()
        self.assertEqual(self.sampler.last.owners, {})

    def test_wide_is_a_cgroup_that_can_hold_other_programs(self):
        own = ("tab(5).scope", "tmux-spawn-1b2c-3d.scope", "vte-spawn-1b2c-3d.scope", "run-r12ab.scope", "run-p5-i6.service", "ab" * 32, f"libpod-{'0' * 64}.scope", f"docker-{'0' * 64}.scope",
               f"libpod-{'0' * 64}.scope/container")
        wide = ("app-code-5.scope", "tab(x).scope", "session-2.scope", "kitty.service", "ab" * 31, f"libpod-{'0' * 63}.scope", "tab(5).scope.d", "xtab(5).scope", "libpod-conmon-" + "0" * 64 + ".scope",
                "app-code-5.scope/container", "container")
        for i, name in enumerate(own + wide):
            self.m.session(i + 1, i + 10, f"/{i}/{name}")
        self.sampler.tick()
        self.assertEqual([int(s[:8], 16) for s, row in sorted(self.sampler.watched.items()) if row[1]], list(range(len(own) + 1, len(own + wide) + 1)))
        for i, name in enumerate(own + wide):
            self.m.use(f"/{i}/{name}", cpu=1)
        self.m.session(1, 10, "/0/app-code-7.scope")    # it is remembered
        self.tick()
        self.m.session(1, 10, "/0/tab(5).scope")
        self.tick()
        self.sampler.write()
        self.tick()
        self.sampler.write()    # also when the next write did not see it
        self.assertEqual(self.ask()["coverage"]["wide_sessions"], [sid(1), *(sid(n) for n in range(len(own) + 1, len(own + wide) + 1))])
        self.assertIn(f"Their cgroup may hold other programs too, an editor for example: {sid(1)[:8]}, {sid(len(own) + 1)[:8]}, ", self.run_it("resources"))

    def test_the_folder_of_a_session_is_the_first_one_that_it_says(self):
        for cwd, kept in ((7, ""), ("/first", "/first"), ("/second", "/first")):
            self.m.session(1, 10, cwd=cwd)
            self.tick()
            self.sampler.write()
            self.assertEqual(self.query("SELECT cwd, last - first FROM watched"), [(kept, {7: 0, "/first": 10_000, "/second": 20_000}[cwd])])

    def test_only_ids_and_folders_of_a_record_are_kept(self):
        self.m.session(1, 10, cwd="/work/api")
        self.m.session(2, 11, cwd="/work/\ud800x")
        self.sampler.tick()
        self.sampler.write()
        kept = b"".join(p.read_bytes() for p in self.ledger.parent.iterdir())
        self.assertNotIn(b"private", kept)
        self.assertEqual(self.query("SELECT id, cwd FROM watched"), [(sid(1), "/work/api"), (sid(2), "/work/?x")])


class Heavy(Base):
    """The slices that `claude-meter run` makes for the sessions."""

    def setUp(self):
        super().setUp()
        self.calls, self.answer = [], None
        self.enterContext_(mock.patch.object(cm, "ask", lambda wait, *command: self.calls.append(command) or self.answer))
        self.runtime = self.home / "runtime"
        self.runtime.mkdir()
        os.environ["XDG_RUNTIME_DIR"] = str(self.runtime)
        self.sampler = self.new_sampler()

    def enterContext_(self, patch):    # unittest has one since Python 3.11
        patch.start()
        self.addCleanup(patch.stop)

    @staticmethod
    def name(n):
        return f"claudeheavy-{sid(n).replace('-', '')}.slice"

    def slice(self, name, **counters):
        """Make a slice, as `run` leaves it: without anything used. A number is that of its session."""
        path = f"{cm.outer_slice()}/{self.name(name) if isinstance(name, int) else name}"
        self.m.cgroup(path, **{"cpu": 0, "wait": 0, "disks": {}, **counters})
        return path

    def rows(self, *argv):
        return {r["session"]: r for r in self.ask("--by", "session", *argv)["rows"]}

    def test_a_tab_and_a_slice_are_one_row(self):
        self.m.session(1, 10)
        self.m.cgroup(TAB, anon=100 * MB, swap=GB)
        self.sampler.tick()
        self.m.use(TAB, cpu=2, wait=1, sda=(MB, 2 * MB))
        self.m.use(self.slice(1, anon=300 * MB, shmem=MB, swap=MB), cpu=30, wait=4, sda=(5 * MB, 7 * MB))
        self.tick()
        self.assertEqual(self.last(), (32 * MB, 6 * MB, 9 * MB, 5 * MB, 401 * MB, GB + MB))
        self.assertEqual(self.totals(), {1: 32, "machine": 32})
        self.assertTrue(self.sampler.write())
        self.assertEqual(self.sampler.db.execute("SELECT count(*), sum(ms), sum(cpu) FROM minutes WHERE owner = (SELECT n FROM owners WHERE key = ?)", (sid(1),)).fetchone(), (1, 10_000, 32 * MB))
        row, = self.ask("--by", "session")["rows"]
        self.assertEqual((row["session"], row["cpu_seconds"], row["observed_seconds"], row["average_cores"], row["live"]), (sid(1), 32, 10, 3.2, True))

    def test_a_build_in_the_background_outlives_a_clear_and_the_session(self):
        self.m.session(1, 10)
        path = self.slice(1)
        self.sampler.tick()
        self.m.session(2, 10)    # /clear: the same process
        self.m.use(path, cpu=5)
        self.tick()
        self.m.use(TAB, cpu=1)
        self.m.use(path, cpu=6)
        self.tick()
        self.assertEqual(self.totals(), {1: 11, 2: 1, "machine": 12})
        self.m.end(10)
        self.m.use(path, cpu=7)
        self.tick()
        self.assertEqual(self.totals(), {1: 18, 2: 1, "machine": 19})
        self.sampler.write()
        self.assertEqual({s: (r["cpu_seconds"], r["live"], r["project"]) for s, r in self.rows().items()}, {sid(1): (18, False, "/work/api"), sid(2): (1, False, "/work/api")})

    def test_a_session_that_never_had_a_sample(self):
        """Its project is that of the ledger, or of the folder in a record that it left, or unknown as any other."""
        self.write(1, answer("m1", sid(1), cwd=self.api))
        self.m.record(1, 71, cwd="/other")
        self.m.record(2, 72, cwd="/work/web")    # no process has it any more
        self.sampler.tick()
        for n in (1, 2, 3):
            self.m.use(self.slice(n), cpu=n)
        self.tick()
        self.sampler.write()
        self.ingest()
        self.assertEqual({s: (r["cpu_seconds"], r["project"], r["live"]) for s, r in self.rows().items()},
                         {sid(1): (1, str(self.api), False), sid(2): (2, "/work/web", False), sid(3): (3, None, False)})
        self.assertEqual(self.values("project"), {str(self.api): 1, "/work/web": 2, None: 3})
        for content in ("", "[]", "7", "{", '{"sessionId": 5}', json.dumps({"sessionId": sid(4), "cwd": ["x"]})):
            (self.m.records / "74.json").write_text(content)
            self.assertEqual(self.sampler.recorded(sid(4)), "", content)

    def test_one_that_was_there_before_the_sampler_starts_from_its_counters(self):
        old = self.slice(1, cpu=500, disks={SDA: (GB, GB)})
        self.sampler.tick()
        self.m.use(old, cpu=1, sda=(MB, 0))
        self.m.use(self.slice(2, cpu=20, disks={SDA: (3 * MB, 4 * MB)}), cpu=2)    # born since
        self.tick()
        self.assertEqual({n: self.last(n)[:3] for n in (1, 2)}, {1: (MB, MB, 0), 2: (22 * MB, 3 * MB, 4 * MB)})

    def test_a_counter_that_goes_back_is_of_a_slice_made_again(self):
        path = self.slice(1, cpu=50, wait=9, disks={SDA: (GB, GB)})
        self.sampler.tick()
        for counters, want in (({"cpu": 3, "wait": 1, "disks": {SDA: (MB, 0)}}, (3 * MB, MB, 0)), ({"cpu": 4, "wait": 0.5, "disks": {SDA: (2 * MB, 0)}}, (4 * MB, 2 * MB, 0)),
                               ({"cpu": 5, "wait": 2, "disks": {SDA: (MB, MB)}}, (5 * MB, MB, MB)), ({"cpu": 6, "wait": 3, "disks": {SDA: (MB, 2 * MB)}}, (MB, 0, MB))):
            self.m.cgroup(path, **counters)
            self.tick()
            self.assertEqual(self.last()[:3], want, counters)

    def test_a_figure_that_is_missing_is_no_counter_that_goes_back(self):
        path = self.slice(1, cpu=50, wait=9, disks={SDA: (GB, GB)})
        self.sampler.tick()
        self.m.use(path, cpu=1)
        for name in ("cpu.pressure", "io.stat"):
            Path(f"{self.m.cgroups}{path}/{name}").unlink()
        self.tick()
        self.assertEqual(self.last()[:4], (MB, None, None, None))

    def test_after_a_long_gap_nothing_is_counted(self):
        path = self.slice(1)
        self.sampler.tick()
        self.m.use(path, cpu=100)
        self.m.use(self.slice(2, populated=0), cpu=100)
        self.tick(500)
        self.m.use(path, cpu=1)
        self.tick()
        self.assertEqual(self.totals(), {1: 1, "machine": 1})

    def test_one_without_use_and_without_a_process_is_not_observed(self):
        """What a build left in a tmpfs is still memory of its slice."""
        self.m.session(2, 10)
        path = self.slice(1, anon=GB)
        self.slice(2, populated=0, anon=GB, swap=GB)
        self.sampler.tick()
        self.tick()
        self.assertEqual((self.last(1)[0], self.last(1).ram, self.last(2)), (0, GB, (0, 0, 0, 0, 0, 0)))    # it only waits, but it is there
        self.m.use(path, cpu=1)
        self.m.cgroup(path, populated=0, shmem=GB)
        self.tick()
        self.assertEqual((self.last(1).ram, self.last(1).swap), (0, 0))
        self.tick()
        self.assertEqual(set(self.sampler.ticks[-1].used), {"", sid(2)})

    def test_the_slice_of_the_others_is_only_of_the_machine(self):
        self.m.session(1, 10)
        self.sampler.tick()
        self.m.use(TAB, cpu=1)
        self.m.use(self.slice("claudeheavy-other.slice"), cpu=9)
        self.tick()
        self.assertEqual(self.totals(), {1: 1, "machine": 10})
        self.sampler.write()
        self.assertEqual(self.ask()["machine"]["other_programs_percent"], 90)

    def test_names_that_look_like_ours_and_are_not(self):
        id_ = sid(1).replace("-", "")
        for name in (f"claudeheavy-{id_[:-1]}.slice", f"claudeheavy-{id_}0.slice", f"claudeheavy-{id_[:-1]}A.slice", f"claudeheavy-{sid(1)}.slice", f"claudeheavy-{id_}.scope", f"claudeheavy-{id_}.slice\n",
                     f"xclaudeheavy-{id_}.slice", f"claudeheavy-{id_}-x.slice", f"claude-{id_}.slice", f"claudeheavy-{id_[:-1]}\u0661.slice"):
            self.slice(name, populated=0)
        self.m.cgroup(f"/user.slice/{self.name(1)}", populated=0)    # the right name, and another place
        self.m.cgroup(f"{self.slice(2)}/{self.name(1)}", populated=0)
        (self.m.cgroups / f"{cm.outer_slice()[1:]}/{self.name(3)}").symlink_to(self.m.cgroups)
        self.assertEqual(cm.session_slices(cm.Places()), {f"{cm.outer_slice()}/{self.name(2)}": sid(2)})
        self.sampler.tick()
        for _ in range(61):
            self.tick(60)
        self.assertEqual((set(self.totals()), self.calls), ({2, "machine"}, []))

    def test_a_session_that_runs_in_the_slice_of_another(self):
        """`claude-meter run -- claude -p`, in a scope of the slice."""
        path = self.slice(1)
        scope = f"{path}/claudeheavy-run-20-0a1b2c3d.scope"
        self.m.session(1, 10)
        self.m.session(2, 20, scope)
        self.sampler.tick()
        self.m.use(scope, cpu=4)
        self.m.use(path, cpu=3)
        self.tick()
        self.assertEqual(self.totals(), {1: 3, 2: 4, "machine": 7})
        self.assertFalse(self.sampler.watched[sid(2)][1])    # nothing else is in that scope

    # ---- the only thing that the sampler does apart from reading

    def hour(self, seconds=3600):
        for _ in range(seconds // 60):
            self.tick(60)

    def stopped(self):
        out, self.calls = [c for c in self.calls], []
        self.assertEqual({c[:3] for c in out} - {("systemctl", "--user", "stop")}, set())
        return [c[3] for c in out if len(c) == 4]

    def test_an_old_and_empty_one_is_stopped(self):
        path = self.slice(1, cpu=5, populated=0)
        self.slice("claudeheavy-other.slice", populated=0)
        self.slice(3)    # a process that only waits
        self.sampler.tick()
        self.hour(3540)
        self.assertEqual(self.stopped(), [])
        self.m.use(self.slice(2, populated=0), cpu=1)
        self.tick(60)
        self.assertEqual(self.stopped(), [self.name(1)])
        self.m.remove(path)
        self.hour(3000)    # the second one was used less than an hour ago
        self.assertEqual(self.stopped(), [])
        self.hour(600)
        self.assertEqual(self.stopped(), [self.name(2)])
        self.assertEqual(self.log, [])
        self.assertEqual(self.totals()[2], 1)

    def test_one_that_was_used_ten_minutes_ago_stays(self):
        path = self.slice(1, populated=0)
        self.sampler.tick()
        self.hour(3000)
        self.m.use(path, sda=(0, 1))    # only the disk
        self.hour(600)
        self.assertEqual(self.stopped(), [])
        self.hour(3060)
        self.assertEqual(self.stopped(), [self.name(1)])

    def test_with_the_lock_taken_it_is_for_the_next_time(self):
        self.slice(1, populated=0)
        self.sampler.tick()
        self.hour(3540)
        with contextlib.closing(cm.slices_lock(cm.Places(), fcntl.LOCK_SH, 0)):    # as `run` holds it
            self.tick(60)
            self.assertEqual(self.stopped(), [])
        self.tick()
        self.assertEqual(self.stopped(), [self.name(1)])
        with contextlib.closing(cm.slices_lock(cm.Places(), fcntl.LOCK_SH, 0)) as f:    # it let go
            self.assertIsNotNone(f)
        self.assertEqual((self.runtime / "claude-meter").stat().st_mode & 0o777, 0o700)

    def test_it_looks_again_with_the_lock_in_its_hand(self):
        real = cm.slices_lock
        for change in ({"populated": 1}, {"populated": 0, "cpu": 9}):    # a `run` that came, or that came and went, between the two looks
            path = self.slice(1, populated=0)
            self.sampler = self.new_sampler()
            self.sampler.tick()
            self.hour(3540)
            with mock.patch.object(cm, "slices_lock", lambda *args: self.m.cgroup(path, **change) and real(*args)):
                self.tick(60)
            self.assertEqual(self.stopped(), [], change)

    def test_one_that_is_made_again_before_the_next_sample_starts_from_zero(self):
        """Its new counters are over the old ones, so they cannot tell. When it could not be stopped, it is the old one."""
        for answer_, cpu, disk in ((None, 9, 9), ("systemctl: no", 4, 8)):
            path, self.answer = self.slice(1, cpu=5, disks={SDA: (MB, MB)}, populated=0), answer_
            self.sampler = self.new_sampler()
            self.sampler.tick()
            self.hour()
            self.assertEqual(self.stopped(), [self.name(1)])
            self.assertEqual(self.totals(), {"machine": 0})
            self.m.cgroup(path, cpu=9, disks={SDA: (9 * MB, 9 * MB)})
            self.tick()
            self.assertEqual(self.last()[:3], (cpu * MB, disk * MB, disk * MB), answer_)

    def test_one_that_is_still_there_is_stopped_again_in_an_hour(self):
        self.slice(1, populated=0)
        self.sampler.tick()
        self.hour(2 * 3600 + 60)
        self.assertEqual(len(self.stopped()), 2)

    def test_one_that_cannot_be_stopped_is_said_once_and_tried_every_hour(self):
        self.answer = "systemctl: no"
        for n in (1, 2):    # after a no, the other one waits too: each can take some seconds
            self.slice(n, populated=0)
        self.sampler.tick()
        self.hour(3 * 3600 + 120)
        self.assertEqual(len(self.stopped()), 3)
        self.assertEqual(self.log, [f"{self.name(1)}, which nobody uses, could not be stopped: systemctl: no"])

    def test_without_a_place_for_the_lock_nothing_is_stopped(self):
        self.slice(1, populated=0)
        for runtime in (None, str(self.home / "gone")):
            os.environ.pop("XDG_RUNTIME_DIR", None)
            if runtime:
                os.environ["XDG_RUNTIME_DIR"] = runtime
            self.sampler = self.new_sampler()
            self.sampler.tick()
            self.hour(3660)
            self.assertEqual((self.calls, self.log), ([], []))
        self.assertFalse((self.home / "gone").exists())


class Time(Base):
    def setUp(self):
        super().setUp()
        self.m.session(1, 10)
        self.sampler.tick()

    def test_a_long_interval_is_dropped_and_said(self):
        for seconds, kept in ((60, 1), (61, 1), (10, 2)):    # after the long one, it goes on from there
            self.m.use(TAB, cpu=1)
            self.tick(seconds)
            self.assertEqual(self.totals()[1], kept, seconds)
        self.assertEqual(self.log, ["61 s went by without a sample: what was used in them is not counted"])
        self.sampler = self.new_sampler(every=60)    # but one every minute can be a moment late
        self.sampler.tick()
        self.m.use(TAB, cpu=1)
        self.tick(61)
        self.assertEqual(self.totals()[1], 1)

    def test_the_length_of_an_interval_is_of_the_clock_that_never_jumps(self):
        """The wall clock goes back an hour, and later forward: only the moment of a sample follows it."""
        for wall in (10, 10 - 3600, 10, 10 + 7200, 10):
            self.m.use(TAB, cpu=20)
            self.tick(10, wall)
        self.assertEqual({tick.ms for tick in self.sampler.ticks}, {10_000})
        self.assertEqual([round(tick.at / 1000 - T0) for tick in self.sampler.ticks], [10, -3580, -3570, 3640, 3650])
        self.sampler.write()
        self.assertEqual(self.values("hour", "observed_seconds"), {"2026-03-02T09:00+00:00": 20, "2026-03-02T10:00+00:00": 10, "2026-03-02T11:00+00:00": 20})
        self.assertEqual(self.log, [])

    def test_a_minute_that_comes_twice_has_more_than_60_seconds(self):
        for turn in range(2):
            for _ in range(5):
                self.m.use(TAB, cpu=5 + 10 * turn)
                self.tick()
            self.clock.time -= 50
        self.sampler.write()
        self.clock.time += 600
        row, = self.ask()["rows"]
        self.assertEqual((row["observed_seconds"], row["cpu_seconds"], row["p50_cores"], row["peak_cores"]), (100, 100, 1, 1.5))
        self.assertEqual(self.query("SELECT count(*), sum(ms) FROM raw"), [(10, 200_000)])    # the same moments, added up: two owners

    def test_a_minute_is_that_of_the_end_of_the_interval(self):
        self.clock.time = T0 + 49.999
        self.tick()     # ends at 10:00:59.999
        self.tick(0.001)    # ends at 10:01:00.000
        self.assertEqual([tick.at - round(T0 * 1000) for tick in self.sampler.ticks], [59_999, 60_000])
        self.sampler.write()
        self.assertEqual(self.query("SELECT at - ?, ms FROM minutes JOIN owners ON n = owner WHERE key = '' ORDER BY at", round(T0 * 1000)), [(0, 10_000), (60_000, 1)])


class Writing(Base):
    """What goes from the samples to the ledger."""

    def setUp(self):
        super().setUp()
        self.m.session(1, 10)
        self.sampler.tick()

    def work(self, ticks, cpu=5, **used):
        for _ in range(ticks):
            self.m.use(TAB, cpu=cpu, **used)
            self.tick()

    PARTS = "ms, cpu, read, wrote, wait, peak, disk_peak, ram, ram_max, swap, swap_max"

    def part(self, table, key=None):
        return self.query(f"SELECT {self.PARTS} FROM {table} JOIN owners ON n = owner WHERE key = ? ORDER BY at", sid(1) if key is None else key)

    def test_a_minute_written_in_two_parts_adds_up(self):
        self.m.cgroup(TAB, anon=100, swap=10)
        self.work(1, cpu=10, sda=(1000, 0), wait=1)
        self.assertTrue(self.sampler.write())
        self.sampler.close()
        self.sampler = self.new_sampler()    # a restart
        self.sampler.tick()
        self.m.cgroup(TAB, anon=400, swap=0)
        self.work(2, cpu=20, sda=(0, 5000), wait=2)
        self.assertTrue(self.sampler.write())
        self.assertEqual(self.part("minutes"), [(30_000, 50 * MB, 1000, 10_000, 5 * MB, 2000, 500, 300, 400, 3, 10)])
        self.assertEqual(self.part("hours"), self.part("minutes"))
        self.assertEqual(self.query("SELECT count(*) FROM raw"), [(6,)])

    def test_the_hours_are_the_sum_of_their_minutes_also_after_restarts(self):
        for turn in range(12):
            self.work(20 + turn, cpu=turn, sda=(turn, 2 * turn), wait=0.5)
            self.sampler.write()
            self.sampler.close()
            self.sampler = self.new_sampler()
            self.sampler.tick()
        for sums in ("sum(ms), sum(cpu), sum(read), sum(wrote), sum(wait), max(peak), max(disk_peak), max(ram_max)",):
            by_hour = self.query(f"SELECT owner, at, {sums} FROM hours GROUP BY owner, at")
            self.assertEqual(by_hour, self.query(f"SELECT owner, at - at % 3600000 AS h, {sums} FROM minutes GROUP BY owner, h"))
            self.assertEqual(by_hour, self.query(f"SELECT owner, at - at % 3600000 AS h, sum(ms), sum(cpu), sum(read), sum(wrote), sum(wait), max(cpu / ms), "
                                                 "max((read + wrote) * 1000 / ms), max(ram) FROM raw GROUP BY owner, h"))
        self.assertEqual(self.query("SELECT top FROM hours"), self.query("SELECT max(cpu / ms) FROM minutes GROUP BY owner, at - at % 3600000"))

    def test_a_figure_that_is_known_for_a_part_of_a_minute(self):
        self.m.cgroup(TAB, anon=500)
        self.work(2, sda=(20 * MB, 0))
        (self.m.cgroups / TAB[1:] / "memory.stat").unlink()
        self.clock.pass_(10)
        self.sampler.tick()
        (self.m.cgroups / TAB[1:] / "io.stat").unlink()
        self.clock.pass_(10)
        self.sampler.tick()
        self.sampler.write()
        self.assertEqual(self.query("SELECT ms, read, ram, no_disk, no_wait, no_ram, no_swap FROM minutes JOIN owners ON n = owner WHERE key = ?", sid(1)), [(40_000, 40 * MB, 500, 10_000, 0, 20_000, 0)])
        data = self.ask()
        self.assertEqual(data["coverage"]["unknown_figures"], {"disk": [sid(1)], "cpu_wait": [], "ram": [sid(1)], "swap": [], "network": []})
        self.assertEqual((data["rows"][0]["ram_average_bytes"], data["rows"][0]["disk_read_bytes"]), (500, 40 * MB))
        self.assertIn(f"The RAM is not known, for all or part of the time, of: {sid(1)[:8]}.", self.run_it("resources"))

    def test_no_io_at_all_is_a_dash(self):
        (self.m.cgroups / TAB[1:] / "io.stat").unlink()
        self.sampler = self.new_sampler()
        self.sampler.tick()
        self.clock.pass_(10)
        self.sampler.tick()
        self.sampler.write()
        row, = self.ask()["rows"]
        self.assertEqual([row[k] for k in ("disk_read_bytes", "disk_written_bytes", "disk_peak_bytes_per_second", "disk_hard_seconds")], [None] * 4)
        self.assertRegex(self.run_it("resources").splitlines()[3], r"  -  +-  +0 B  +0 B  +-$")

    def test_a_locked_ledger_keeps_the_samples_in_memory(self):
        self.sampler.write()
        self.work(3)
        self.sampler.patience = 0.01
        self.sampler.close()
        with contextlib.closing(sqlite3.connect(self.ledger, isolation_level=None)) as other:
            other.execute("BEGIN IMMEDIATE")
            for _ in range(3):
                self.assertFalse(self.sampler.write())
            other.execute("ROLLBACK")
        self.assertEqual(len(self.sampler.ticks), 3)
        self.assertEqual(len(self.log), 1)
        self.assertIn("database is locked: the samples wait in memory", self.log[0])
        self.assertTrue(self.sampler.write())
        self.assertEqual((len(self.sampler.ticks), self.log[1:]), (0, ["the ledger is written again"]))
        self.assertEqual(self.values("session"), {sid(1): 15})

    def test_it_never_waits_long_for_the_ledger(self):
        self.assertEqual([self.new_sampler(every).patience for every in (1, 2, 3, 10, 60)], [0.5, 1, 1.5, 2, 2])

    def test_after_an_hour_without_a_ledger_the_oldest_samples_go(self):
        with mock.patch.object(cm, "connect", side_effect=sqlite3.OperationalError("database or disk is full")):
            for _ in range(8):
                self.work(50, cpu=1)
                self.assertFalse(self.sampler.write())
        self.assertEqual(self.sampler.ticks[0].clock, self.clock.now - 3600)
        self.assertEqual(len(self.log), 2)
        self.assertIn("the oldest samples are lost from now on", self.log[1])
        self.assertTrue(self.sampler.write())
        self.assertEqual(self.log[2], "the ledger is written again: 6 minutes of samples were lost")
        self.assertEqual(self.values("session"), {sid(1): 361})

    def test_another_file_in_the_place_of_the_ledger(self):
        self.work(1)
        self.sampler.write()
        for path in self.ledger.parent.glob("meter.db*"):
            path.unlink()
        self.m.use(TAB, cpu=2)
        self.m.end(10)    # and the session ends before anybody writes there
        self.tick()
        self.assertTrue(self.sampler.write())
        self.assertEqual((self.values("session"), self.query("SELECT id, cwd FROM watched")), ({sid(1): 2}, [(sid(1), "/work/api")]))
        self.tick()
        self.assertTrue(self.sampler.write())
        self.assertEqual(self.sampler.watched, {})

    def test_a_ledger_of_a_newer_version_ends_it(self):
        self.work(1)
        self.sampler.write()
        with contextlib.closing(sqlite3.connect(self.ledger)) as db:
            db.execute(f"PRAGMA user_version = {cm.SCHEMA + 1}")
        self.work(1)
        with self.assertRaises(cm.Problem) as e:
            self.sampler.write()
        self.assertEqual(e.exception.code, 1)
        self.assertIn("newer claude-meter", str(e.exception))

    def test_an_ingest_and_the_sampler_do_not_stop_each_other(self):
        self.write(1, answer("msg_1", sid(1), cwd=self.api))
        self.work(1)
        self.sampler.write()
        self.assertEqual(self.ingest()["new"], 1)
        self.work(1)
        with open(self.ledger.parent / "meter.lock", "w") as f:    # that of an ingest that goes on
            fcntl.flock(f, fcntl.LOCK_EX)
            self.assertTrue(self.sampler.write())
        self.assertEqual(self.values("project"), {str(self.api): 10})


class Kept(Base):
    """What is deleted, when, and the answers that need it."""
    HOUR = 3_600_000

    def put(self, *minutes):
        """Minutes of a session, and of the machine too: the moment when each ends (in milliseconds) and its cores."""
        ticks = []
        for at, cores in minutes:
            used = cm.Used(round(cores * 60 * MB), 10, 20, 5, 1000, 2000)
            ticks.append(cm.Tick(0, at, 60_000, {"": used, sid(1): used}))
        with contextlib.closing(cm.connect(cm.Places(), True)) as db, cm.transaction(db):
            cm.store(db, ticks, {sid(1): ["/work/api", False, minutes[0][0], minutes[-1][0]]}, {})

    def prune(self, now):
        with contextlib.closing(cm.connect(cm.Places(), True)) as db, cm.transaction(db):
            cm.prune(db, now)

    def test_the_edges(self):
        now = round(T0 * 1000) + 25 * 60_000    # 10:25
        minutes, raw = now - 90 * 86_400_000, now - 7 * 86_400_000
        first = minutes - 25 * 60_000    # 10:00 of that day
        for at in (first - 1, first, first + self.HOUR - 1, first + self.HOUR, raw - 1, raw):
            self.put((at, 1))
        self.prune(now)
        self.assertEqual(self.query("SELECT DISTINCT at FROM minutes ORDER BY at"), [(x - x % 60_000,) for x in (first, first + self.HOUR - 1, first + self.HOUR, raw - 1, raw)])
        self.assertEqual(self.query("SELECT DISTINCT at FROM raw"), [(raw,)])
        self.assertEqual(self.query("SELECT DISTINCT at, closed FROM hours ORDER BY at LIMIT 2"), [(first - self.HOUR, 1), (first, 0)])
        self.prune(now + 35 * 60_000 - 1)
        self.assertEqual(self.query("SELECT min(at) FROM minutes"), [(first,)])
        self.prune(now + 35 * 60_000)
        self.assertEqual(self.query("SELECT min(at) FROM minutes"), [(first + self.HOUR,)])

    def fill(self):
        """Six hours of 90 days ago, of which three are left without their minutes: 1, 2... 6 cores, and a minute of each hour with 7."""
        now = round(T0 * 1000)
        start = now - 90 * 86_400_000 - 3 * self.HOUR
        self.put(*((start + hour * self.HOUR + minute * 60_000, 7 if minute == 30 else hour + 1) for hour, minute in itertools.product(range(6), range(60))))
        self.prune(now)
        return datetime.fromtimestamp(start / 1000, timezone.utc)

    def test_a_range_that_goes_from_the_hours_to_the_minutes_counts_nothing_twice(self):
        start = self.fill()
        text = start.strftime("%Y-%m-%d %H:%M")
        self.assertEqual((self.query("SELECT count(*) FROM minutes"), self.query("SELECT sum(closed), count(*) FROM hours")), ([(360,)], [(6, 12)]))
        want = [59 * hour + 7 for hour in range(1, 7)]
        data = self.ask(since=text)
        row, = data["rows"]
        self.assertEqual((row["observed_seconds"], row["cpu_seconds"], row["cpu_wait_seconds"], row["disk_read_bytes"]), (6 * 3600, 60 * sum(want), 0.002, 3600))
        self.assertEqual((row["peak_cores"], row["highest_minute_cores"], row["ram_average_bytes"], row["swap_max_bytes"]), (7, 7, 1000, 2000))
        self.assertEqual((row["p50_cores"], row["active_seconds"], row["intense_seconds"], row["longest_intense_seconds"]), (5, 3 * 3600, 2 * 3600 + 60, 2 * 3600))    # only the second half
        self.assertEqual(data["coverage"]["only_sums_until"]["epoch"], (start + timedelta(hours=3)).timestamp())
        self.assertIn("only the sums, averages and maximums of each hour are left", self.run_it("resources", "--since", text))
        by_hour = self.ask("--by", "hour", since=text)["rows"][::-1]
        self.assertEqual([r["cpu_seconds"] for r in by_hour], [60 * x for x in want])
        self.assertEqual([r["class"] for r in by_hour], [None, None, None, "medium", "intense", "intense"])
        self.assertEqual({(r["share_of_used_percent"], r["peak_cores"]) for r in by_hour} >= {(round(100 * want[0] / sum(want), 2), 7)}, True)
        self.assertEqual(data["machine"]["cpu_seconds"], 60 * sum(want))

    def test_a_range_of_only_hours_has_no_class(self):
        start = self.fill()
        data = self.ask("--until", (start + timedelta(hours=3)).strftime("%Y-%m-%d %H:%M"))
        row, = data["rows"]
        self.assertEqual([row[k] for k in ("p50_cores", "p95_cores", "class", "active_seconds", "active_percent", "intense_seconds", "intense_percent", "longest_intense_seconds",
                                           "disk_hard_seconds")], [None] * 9)
        self.assertEqual((row["observed_seconds"], row["peak_cores"], row["average_cores"]), (3 * 3600, 7, round(60 * 60 * (6 * 59 + 21) / 60 / 10800, 3)))
        out = self.run_it("resources", "--since", "all", "--until", (start + timedelta(hours=3)).strftime("%Y-%m-%d %H:%M"))
        self.assertIn("too old to tell its class", out)

    def test_a_whole_hour_counts_when_it_starts_in_the_range(self):
        start = self.fill()
        for minute, hours in ((0, 6), (1, 5), (59, 5)):
            self.assertEqual(len(self.ask("--by", "hour", since=(start + timedelta(minutes=minute)).strftime("%Y-%m-%d %H:%M"))["rows"]), hours, minute)

    def test_the_clock_of_the_machine_goes_back_to_an_hour_without_its_minutes(self):
        start = round(self.fill().timestamp() * 1000)
        before = self.query("SELECT sum(ms), sum(cpu) FROM hours")
        for _ in range(2):
            self.put((start + 5 * 60_000, 9))
        self.assertEqual(self.query("SELECT ms, cpu, top, closed FROM hours WHERE at = ? LIMIT 1", start), [(62 * 60_000, (59 + 7 + 18) * 60 * MB, 9000, 1)])
        self.assertEqual(self.query("SELECT sum(ms), sum(cpu) FROM hours"), [(before[0][0] + 4 * 60_000, before[0][1] + 4 * 9 * 60 * MB)])
        self.assertEqual(self.query("SELECT count(*) FROM minutes WHERE at < ?", start + 3 * self.HOUR), [(0,)])

    def test_what_is_gone_is_refused(self):
        start = self.fill()
        self.run_it("resources", "--by", "minute", "--since", "all", code=2)
        self.assertIn("the minutes are kept for 90 days, and the range starts before", self.stderr)
        self.ask("--by", "minute", since=(start + timedelta(hours=3)).strftime("%Y-%m-%d %H:%M"))
        now = round(T0 * 1000)
        self.put((now - 86_400_000, 1))
        self.run_it("resources", "--by", "session,sample", "--since", "91d", code=2)
        self.assertIn("the samples are kept for 7 days, here since 2026-03-01 10:00, and the range starts before", self.stderr)
        self.assertEqual(len(self.ask("--by", "sample", since="7d")["rows"]), 1)

    def test_a_sampler_that_started_later_is_not_a_gap(self):
        self.put((round(T0 * 1000) - 3_600_000, 1))
        self.assertEqual(len(self.ask("--by", "sample", since="30d")["rows"]), 1)
        self.assertEqual(len(self.ask("--by", "minute", since="100d")["rows"]), 1)

    def test_it_prunes_after_an_hour_and_not_at_the_start(self):
        """At the start the clock of a machine can still be wrong."""
        self.put((round(T0 * 1000) - 91 * 86_400_000, 1))
        self.m.session(1, 10)
        for hours, left in ((0, 1), (0.9, 1), (1, 0), (1.5, 0)):
            self.clock.now, self.clock.time = 1000 + hours * 3600, T0 + hours * 3600
            self.sampler.tick()
            self.sampler.write()
            self.assertEqual(self.query("SELECT count(*) > 0 FROM minutes WHERE at < ?", round(T0 * 1000) - 90 * 86_400_000), [(left,)], hours)


class Loop(Base):
    """`Sampler.run`, with a clock that does not wait."""

    def test_the_ticks_do_not_drift_and_it_ends_when_asked(self):
        self.m.session(1, 10)
        tick, late = self.sampler.tick, iter([0.5, 3, 0, 0, 25, 0, 0, 0, 0, 0, 0, 0])

        def slow():
            tick()
            self.clock.pass_(next(late))

        self.sampler.tick = slow
        self.sampler.run(100)
        starts = [round(t.clock - 1000, 3) for t in self.sampler.ticks]
        self.assertEqual(starts, [])    # all of it was written
        self.assertEqual(self.query("SELECT DISTINCT (at - ?) / 1000.0 FROM raw", round(T0 * 1000)), [(x,) for x in (10, 20, 30, 40, 70, 80, 90, 100)])
        self.assertEqual((self.sampler.count, self.values("day", "observed_seconds")), (9, {"2026-03-02": 100}))

    def test_it_writes_once_a_minute(self):
        self.m.session(1, 10)
        write, at = self.sampler.write, []
        self.sampler.write = lambda: (at.append(self.clock.now - 1000), write())[1]
        self.sampler.run(200)
        self.assertEqual(at, [0, 60, 120, 180, 200])

    def test_a_signal_takes_a_last_sample_and_writes(self):
        self.m.session(1, 10)
        self.clock.script = {1: lambda: self.m.use(TAB, cpu=1), 2: lambda: (self.m.use(TAB, cpu=2), self.clock.pass_(-4), True)[2]}
        self.sampler.run()
        self.assertEqual(self.query("SELECT ms, cpu FROM raw JOIN owners ON n = owner WHERE key = ? ORDER BY at", sid(1)), [(10_000, MB), (6000, 2 * MB)])
        self.sampler = self.new_sampler()
        self.clock.script = {n: lambda: (self.clock.pass_(-9.5), True)[1] for n in range(1, 9)}
        self.sampler.run()    # but not of an instant: its peak would mean nothing
        self.assertEqual(self.sampler.count, 1)

    def test_a_new_version_of_the_program_writes_and_ends(self):
        self.m.session(1, 10)
        self.clock.script = {3: lambda: self.program.unlink(), 8: lambda: self.program.write_text("another version")}
        with mock.patch.object(cm, "FLUSH", 30):    # it is gone for a while, in the middle of the update
            self.sampler.run()
        self.assertEqual((self.clock.now, len(self.sampler.ticks), len(self.query("SELECT DISTINCT at FROM raw"))), (1090, 0, 9))

    def test_a_new_version_waits_until_the_samples_are_written(self):
        self.m.session(1, 10)
        self.clock.script = {1: lambda: self.program.write_text("another version")}
        connect, tries = cm.connect, []

        def locked(*args):
            tries.append(self.clock.now)
            if len(tries) < 4:
                raise sqlite3.OperationalError("database is locked")
            return connect(*args)

        with mock.patch.object(cm, "connect", locked):
            self.sampler.run()
        self.assertEqual((tries, len(self.query("SELECT DISTINCT at FROM raw"))), ([1000, 1060, 1120, 1180], 18))

    def test_an_end_without_a_ledger_says_what_is_lost(self):
        self.m.session(1, 10)
        with mock.patch.object(cm, "connect", side_effect=sqlite3.OperationalError("database is locked")):
            self.sampler.run(30)
        self.assertEqual(self.log[-1], "it ends, and the last 30 s of samples could not be written")


class Migration(Base):
    NEW = ("owners", "watched", "inside", "raw", "minutes", "hours", "measures", "space", "disks")

    def old(self, schema=1):
        self.ledger.parent.mkdir(parents=True, exist_ok=True)
        self.ledger.write_bytes(zlib.decompress(base64.b85decode("".join({1: SCHEMA_1, 2: SCHEMA_2}[schema].split()))))

    def rows(self, skip=NEW):
        with contextlib.closing(sqlite3.connect(self.ledger)) as db:
            names = [name for name, in db.execute("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name") if name not in skip]
            return {name: db.execute(f"SELECT * FROM {name}").fetchall() for name in names}

    def version(self):
        return self.query("PRAGMA user_version")[0][0]

    def test_a_ledger_of_schema_1_gets_the_new_tables_and_keeps_its_rows(self):
        self.old()
        before = self.rows()
        self.assertEqual((self.version(), len(before["responses"]), len(before["copies"]), len(before["handoffs"])), (1, 3, 2, 1))
        schema = self.query("SELECT name, sql FROM sqlite_master ORDER BY name")
        self.m.session(1, 10)
        self.sampler.tick()
        self.assertTrue(self.sampler.write(), self.log)
        self.assertEqual((self.version(), self.rows()), (3, before))
        self.assertLess(set(schema), set(self.query("SELECT name, sql FROM sqlite_master")))
        self.assertEqual(self.query("PRAGMA journal_mode"), [("wal",)])

    def test_a_migrated_ledger_and_a_new_one_are_the_same(self):
        found = []
        for schema in (1, 2, None, 0):
            for path in self.ledger.parent.glob("meter.db*"):
                path.unlink()
            if schema:
                self.old(schema)
                self.assertEqual(self.version(), schema)
            elif schema == 0:
                self.ledger.write_bytes(b"")
            cm.connect(cm.Places(), True).close()
            found.append((self.version(), set(self.query("SELECT type, name, tbl_name, sql FROM sqlite_master"))))
        self.assertEqual((found[0][0], len({name for _, name, _, sql in found[0][1] if sql})), (3, 22))    # 20 tables and 2 indexes
        for other in found[1:]:
            self.assertEqual(other, found[0])

    HAD = {"raw": "at, owner, ms, cpu, read, wrote, wait, ram, swap", "minutes": "owner, at, ms, cpu, read, wrote, wait, peak, disk_peak, ram, ram_max, swap, swap_max, no_disk, no_wait, no_ram, no_swap"}
    HAD["hours"] = f"{HAD['minutes']}, top, closed"

    def test_a_ledger_of_schema_2_keeps_its_rows_and_their_network_is_unknown(self):
        self.old(2)
        before, had = self.rows(skip=self.NEW[3:]), {name: self.query(f"SELECT {columns} FROM {name}") for name, columns in self.HAD.items()}
        self.assertEqual({name: len(rows) for name, rows in had.items()}, {"raw": 24, "minutes": 6, "hours": 4})
        cm.connect(cm.Places(), True).close()
        self.assertEqual((self.version(), self.rows(skip=self.NEW[3:])), (3, before))
        self.assertEqual({name: self.query(f"SELECT {columns} FROM {name}") for name, columns in self.HAD.items()}, had)
        self.assertEqual(self.query("SELECT DISTINCT got, sent, unseen FROM raw"), [(None,) * 3])
        for name in ("minutes", "hours"):
            self.assertEqual(self.query(f"SELECT DISTINCT got, sent, unseen, net_peak, no_net - ms FROM {name}"), [(None, None, None, None, 0)], name)
        self.assertEqual(self.query("SELECT name FROM sqlite_master WHERE name LIKE 'old%'"), [])

    def test_a_ledger_of_schema_2_goes_on_with_the_network(self):
        """A range with the rows of before and the new ones."""
        self.old(2)
        self.m.session(1, 10)
        self.sampler.tick()
        self.m.use(TAB, cpu=1)
        self.m.kernel.connect(TAB, got=700, sent=30)
        self.tick()
        self.assertTrue(self.sampler.write(), self.log)
        self.assertEqual(self.version(), 3)
        for since, cpu, seconds, unknown in (("2026-03-02 08:00", 61, 130, [sid(1)]), ("5m", 1, 10, [])):
            data = self.ask(since=since)
            row, = data["rows"]
            self.assertEqual((row["cpu_seconds"], row["observed_seconds"], row["network_received_bytes"], row["network_sent_bytes"]), (cpu, seconds, 700, 30), since)
            self.assertEqual(data["coverage"]["unknown_figures"]["network"], unknown)

    def test_a_ledger_of_schema_2_is_read_without_changing_it(self):
        self.old(2)
        before = self.ledger.read_bytes()
        for argv in ((), ("--by", "project,day"), ("--by", "sample")):
            data = self.ask(*argv, since="2026-03-02 08:00")
            self.assertEqual({(r["network_received_bytes"], r["network_sent_bytes"], r["network_peak_bytes_per_second"]) for r in data["rows"]}, {(None,) * 3})
            self.assertEqual((data["coverage"]["unknown_figures"]["network"], data["coverage"]["network_observed_seconds"], data["coverage"]["observed_seconds"]), ([sid(1)], 0, 120))
        self.assertEqual(self.values("session"), {sid(1): 120})    # also the hour whose minutes were deleted
        out = self.run_it("resources", "--since", "all")
        self.assertIn(f"The network is not known, for all or part of the time, of: {sid(1)[:8]}.\n", out)
        self.assertIn("The network of the machine is not known.", out)
        self.assertEqual(json.loads(self.run_it("status", "--json"))["sample_rows"], {"raw": 24, "minutes": 6, "hours": 4})
        self.assertEqual((self.version(), self.ledger.read_bytes()), (2, before))

    def test_it_is_all_or_nothing(self):
        for schema in (1, 2):
            self.old(schema)
            before = self.rows(skip=())
            with mock.patch.dict(cm.STEPS, {schema: (*cm.STEPS[schema], "CREATE TABLE owners (x)")}), self.assertRaises(sqlite3.OperationalError):
                cm.connect(cm.Places(), True)
            self.assertEqual((self.version(), self.rows(skip=())), (schema, before))

    def test_a_schema_1_ledger_is_read_without_changing_it(self):
        self.old()
        self.clock.pass_(3600)
        before = self.ledger.read_bytes()
        self.assertEqual(self.report("--no-refresh")["total"]["responses"], 3)
        got = json.loads(self.run_it("status", "--json"))
        self.assertEqual((got["responses"], got["first_sample"], got["last_sample"], got["sample_rows"]), (3, None, None, {"raw": 0, "minutes": 0, "hours": 0}))
        data = self.ask()
        self.assertEqual((data["rows"], data["machine"], data["coverage"]["first_sample"]), ([], None, None))
        self.assertEqual((self.version(), self.ledger.read_bytes()), (1, before))

    def test_an_older_program_refuses_the_new_ledger(self):
        """Its two checks are these same ones: only the number was another."""
        cm.connect(cm.Places(), True).close()
        before = self.ledger.read_bytes()
        with mock.patch.object(cm, "SCHEMA", 2):
            for command in ("ingest", "report", "status"):
                self.run_it(command, code=1)
                self.assertIn("written by a newer claude-meter (its schema is 3", self.stderr)
        self.assertEqual(self.ledger.read_bytes(), before)

    OPEN = ("import importlib.machinery, importlib.util, os, sys, time\nl = importlib.machinery.SourceFileLoader('cm', sys.argv[1])\n"
            "s = importlib.util.spec_from_loader('cm', l); cm = importlib.util.module_from_spec(s); l.exec_module(cm)\n"
            "print('ready', flush=True); sys.stdin.readline()\ncm.connect(cm.Places(), True, 5).close()\n")

    def together(self, count):
        env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1"}
        ps = [subprocess.Popen([sys.executable, "-c", self.OPEN, str(SCRIPT)], env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) for _ in range(count)]
        for p in ps:
            p.stdout.readline()
        for p in ps:
            p.stdin.write("\n")
            p.stdin.flush()
        done = [p.communicate(timeout=30) for p in ps]
        self.assertEqual([(p.returncode, err) for p, (_, err) in zip(ps, done)], [(0, "")] * count)

    def test_two_programs_open_it_at_once(self):
        """The timer and the sampler start together: on a ledger of schema 1 or 2, and where there is none."""
        for schema in (1, 2):
            self.old(schema)
            before = self.rows()
            self.together(4)
            self.assertEqual((self.version(), self.rows()), (3, before))
            self.assertEqual(self.query("SELECT count(*) FROM minutes"), [({1: 0, 2: 6}[schema],)])
            for path in self.ledger.parent.glob("meter.db-*"):
                path.unlink()
        for _ in range(3):
            self.ledger.unlink()
            self.together(4)
            self.assertEqual((self.version(), self.rows(skip=())["owners"]), (3, []))

    def test_another_program_changes_it_between_the_two_looks(self):
        for schema in (1, 2):
            with self.subTest(schema):
                self.old(schema)
                self.changes_between(schema)

    def changes_between(self, schema):
        version_of, looks = cm.version_of, []

        def slow(db, path):
            found = version_of(db, path)
            if not looks:
                looks.append(found)
                cm.connect(cm.Places(), True).close()    # the other one
            return found

        with mock.patch.object(cm, "version_of", slow):
            cm.connect(cm.Places(), True).close()
        self.assertEqual((looks, self.version()), ([schema], 3))
        self.ledger.unlink()


class Command(Base):
    """The real program, with the made-up machine."""
    MAIN = ("import importlib.machinery, importlib.util, sys\nl = importlib.machinery.SourceFileLoader('cm', sys.argv[1])\n"
            "s = importlib.util.spec_from_loader('cm', l); cm = importlib.util.module_from_spec(s); l.exec_module(cm)\ninit = cm.Places.__init__\n"
            "def fake(self):\n    init(self); self.proc, self.cgroups, self.blocks = (f'{sys.argv[2]}/{x}' for x in ('proc', 'cgroup', 'block'))\n"
            "cm.Places.__init__ = fake\nsys.exit(cm.main(sys.argv[3:]))\n")

    def start(self, *argv, **env):
        env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", **env}
        return subprocess.Popen([sys.executable, "-c", self.MAIN, str(SCRIPT), str(self.m.root), *argv], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def wait_for(self, what, seconds=20):
        until = time.monotonic() + seconds
        while not what():
            self.assertLess(time.monotonic(), until)
            time.sleep(0.02)

    def lock_is_taken(self):
        return cm.sampler_runs(cm.Places())

    def test_a_signal_writes_what_it_has_and_ends_well(self):
        self.m.session(1, 10)
        self.addCleanup(signal.signal, signal.SIGINT, signal.signal(signal.SIGINT, signal.default_int_handler))    # a shell's & leaves it ignored
        folders = {name: self.home / name for name in ("SIGTERM", "SIGINT")}
        ps = {name: self.start("sample", "--every", "1", CLAUDE_METER_DIR=str(folder)) for name, folder in folders.items()}
        for p in ps.values():
            self.addCleanup(p.kill)
        for folder in folders.values():
            self.wait_for((folder / "meter.db").exists)
        self.m.use(TAB, cpu=1)
        for _ in range(2):    # more than one interval
            time.sleep(0.7)
        for name, p in ps.items():
            p.send_signal(getattr(signal, name))
        for name, p in ps.items():
            out, err = p.communicate(timeout=20)
            self.assertEqual((p.returncode, out, err), (0, "", ""), name)
            with contextlib.closing(sqlite3.connect(folders[name] / "meter.db")) as db:
                self.assertGreater(db.execute("SELECT count(*) FROM raw").fetchone()[0], 1, name)

    def test_a_second_sampler_says_so_and_ends(self):
        self.assertFalse(self.lock_is_taken())
        with contextlib.closing(cm.lock(cm.Places(), 1, "sampler.lock")):
            self.assertTrue(self.lock_is_taken())
            with mock.patch.object(cm.time, "sleep"), mock.patch.object(cm.time, "monotonic", side_effect=itertools.count()):
                self.assertEqual(self.run_it("sample", code=1), "")
            self.assertIn("another `claude-meter sample` is writing in", self.stderr)
        self.assertFalse(self.lock_is_taken())

    def test_for_a_time_it_says_what_it_cost(self):
        self.m.session(1, 10)
        with mock.patch.object(cm, "Clock", lambda: self.clock), mock.patch.object(cm, "sampler_runs", lambda places: False):
            out = self.run_it("sample", "--for", "60")
        self.assertRegex(out, r"^7 samples in 60 s, 1 session seen; this program used \d+\.\d\d s of CPU and holds \d+(\.\d)? MB of memory\n$")
        self.assertEqual(self.stderr, "")

    def test_where_it_can_never_work(self):
        for spoil in (lambda: (self.m.cgroups / "cpu.stat").unlink(), lambda: (self.m.proc / "self/cgroup").write_text("3:cpu:/x\n")):
            self.setUp()
            spoil()
            self.run_it("sample", "--for", "1", code=78)
            self.assertIn("the sampler needs Linux with cgroup v2", self.stderr)
            self.assertFalse(self.ledger.exists())
        self.setUp()
        with mock.patch.object(cm.sys, "platform", "darwin"):
            self.run_it("sample", code=78)

    def test_a_newer_ledger_is_tried_again(self):
        cm.connect(cm.Places(), True).close()
        with contextlib.closing(sqlite3.connect(self.ledger)) as db:
            db.execute(f"PRAGMA user_version = {cm.SCHEMA + 1}")
        self.run_it("sample", "--for", "1", code=1)
        self.assertIn("newer claude-meter", self.stderr)

    def test_bad_options(self):
        for argv, text in ((("--every", "0"), "from 1 to 60"), (("--every", "61"), "from 1 to 60"), (("--every", "x"), "not a whole number"), (("--for", "0"), "from 1 to")):
            self.run_it("sample", *argv, code=2)
            self.assertIn(text, self.stderr)

    def test_the_real_clock(self):
        with cm.Clock() as clock:
            start = clock.steady()
            self.assertFalse(clock.wait(0.02))
            self.assertGreaterEqual(clock.steady() - start, 0.02)
            os.kill(os.getpid(), signal.SIGTERM)
            self.assertTrue(clock.wait(5))
            os.kill(os.getpid(), signal.SIGINT)    # one that nobody waited for ends nothing afterwards
        self.assertEqual(signal.pthread_sigmask(signal.SIG_BLOCK, ()) & {signal.SIGTERM, signal.SIGINT}, set())

    def test_the_help_has_the_definitions(self):
        env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "COLUMNS": "100"}
        whole, own, _ = (subprocess.run([sys.executable, SCRIPT, *argv, "--help"], env=env, capture_output=True, text=True, timeout=30, check=True).stdout
                         for argv in ((), ("resources",), ("sample",)))
        for text in ("relaxed   under 1 core; medium, 1 to 4; intense, over 4", "p50, p95  of the active minutes, those with 0.1 cores or more", "peak      the highest interval of 10 seconds"):
            self.assertIn(text, whole)
            self.assertIn(text, own)

    def test_the_unit(self):
        unit = (PLUGIN / "systemd/claude-meter-sampler.service").read_text()
        self.assertRegex(unit, r"(?m)^ExecStart=%h/\.local/bin/claude-meter sample$")
        for line in ("Type=simple", "Restart=always", "RestartSec=30", "RestartPreventExitStatus=78", "WantedBy=default.target"):
            self.assertIn(f"\n{line}\n", unit)
        self.assertNotRegex(unit, r"(?m)^(Protect|Private|ProcSubset|TemporaryFileSystem)")
        self.assertEqual(cm.NEVER, 78)


class MadeUp(Base):
    """Minutes made up without a sampler."""

    def setUp(self):
        super().setUp()
        self.minutes: dict = {}

    def put(self, key, cores, start=0, seconds=60, step=1, cwd="/work/api", **used):
        """Some minutes in a row of a session, or of several that share a cgroup: the cores of each, from a minute after 08:00. A list
        in them: the intervals of that minute, None where it was not there."""
        key = " ".join(sid(n) for n in key) if isinstance(key, tuple) else sid(key) if isinstance(key, int) else key
        for i, value in enumerate(cores):
            parts = value if isinstance(value, list) else [value]
            for j, x in enumerate(parts):
                if x is None:
                    continue
                ms = round(seconds * 1000 / len(parts))
                at = round((T0 - 7200 + 60 * (start + i * step)) * 1000) + (j + 1) * ms - 1
                figures = {"read": 0, "wrote": 0, "wait": 0, "ram": GB, "swap": 0, **used}
                self.minutes.setdefault((at, ms), {})[key] = cm.Used(round(x * ms * 1000), *figures.values())
        self.cwds = {**getattr(self, "cwds", {}), **{x: cwd for x in key.split()}}

    def save(self, others=0.0):
        """Write them, with the machine: all of them and some other programs."""
        ticks = []
        for (at, ms), used in sorted(self.minutes.items()):
            if "" not in used:
                whole = [sum(x[i] for x in used.values() if x[i] is not None) for i in range(6)]
                used = {**used, "": cm.Used(whole[0] + round(others * ms * 1000), *whole[1:])}
            ticks.append(cm.Tick(0, at, ms, used))
        first, last = ticks[0].at, ticks[-1].at
        with contextlib.closing(cm.connect(cm.Places(), True)) as db, cm.transaction(db):
            cm.store(db, ticks, {x: [cwd, False, first, last] for x, cwd in self.cwds.items()}, {})
        self.minutes = {}

    def one(self, *argv, since="all"):
        row, = self.ask(*argv, since=since)["rows"]
        return row


class Answers(MadeUp):
    """What `resources` works out of the minutes."""

    def test_the_figures_of_a_session(self):
        self.put(1, [0.05, 0.1, 0.5, 1, 4, 4.5, [2, 2, 2, 2, 2, 8]], read=30 * MB, wrote=20 * MB, wait=1000)
        self.save(others=1)
        row = self.one()
        want = {"observed_seconds": 420, "cpu_seconds": round((0.05 + 0.1 + 0.5 + 1 + 4 + 4.5 + 3) * 60, 3), "core_hours": 0.2192, "average_cores": 1.879, "active_seconds": 360,
                "active_percent": 85.71, "p50_cores": 1, "p95_cores": 4.5, "highest_minute_cores": 4.5, "peak_cores": 8, "peak_is_lower_bound": False,
                "class": "medium, with intense peaks", "intense_seconds": 60, "intense_percent": 14.29, "longest_intense_seconds": 60, "cpu_wait_seconds": 0.012, "ram_average_bytes": GB,
                "ram_max_bytes": GB, "swap_average_bytes": 0, "swap_max_bytes": 0, "disk_read_bytes": 360 * MB, "disk_written_bytes": 240 * MB, "disk_peak_bytes_per_second": 5 * MB,
                "disk_hard_seconds": 0, "share_of_used_percent": 65.26, "share_of_all_percent": 23.48}
        self.assertEqual({k: row[k] for k in want}, want)
        machine = self.ask()["machine"]
        self.assertEqual((machine["cpu_seconds"], machine["threads"], machine["other_programs_cpu_seconds"], machine["other_programs_percent"], machine["share_of_all_percent"]),
                         (1209, 8, 420, 34.74, 35.98))

    def test_percentiles_are_of_the_nearest_rank_of_the_active_minutes(self):
        self.assertEqual([cm.ranked(list(range(1, n + 1)), p) for n, p in ((1, 50), (1, 95), (2, 50), (3, 50), (4, 50), (19, 95), (20, 95), (21, 95), (100, 95), (100, 50))],
                         [1, 1, 1, 2, 2, 19, 19, 20, 95, 50])
        self.put(1, [0.099, 0] * 50 + [3, 1, 2])
        self.save()
        row = self.one()
        self.assertEqual((row["p50_cores"], row["p95_cores"], row["active_seconds"]), (2, 3, 180))

    def test_the_classes_at_their_limits(self):
        def of(*cores, idle=0, argv=()):
            self.setUp()
            self.put(1, [*cores, *[0] * idle])
            self.save()
            return self.one(*argv)["class"]

        for cores, name in (((0.1,), "relaxed"), ((0.999,), "relaxed"), ((1,), "medium"), ((4,), "medium"), ((4.001,), "intense"), ((0.0999,), "idle"),
                            ((0.5, 2), "relaxed, with medium peaks"), ((0.5, 5), "relaxed, with intense peaks"), ((2, 5), "medium, with intense peaks"), ((5, 6), "intense")):
            self.assertEqual(of(*cores), name, cores)
        self.assertEqual(of(5, idle=9), "intense")    # exactly a tenth of its time
        self.assertEqual(of(5, idle=10), "mostly idle, intense when it works")
        self.assertEqual(of(0.5, 5, idle=30), "mostly idle, relaxed when it works, with intense peaks")
        self.assertEqual(of(2, argv=("--cores", "2,2")), "medium")
        self.assertEqual(of(2, argv=("--cores", "2.5,3")), "relaxed")
        self.assertEqual(of(2, argv=("--cores", "0.5,1.9")), "intense")

    def test_the_thresholds(self):
        self.put(1, [1], read=25 * MB, wrote=25 * MB, seconds=1)
        self.put(1, [2], start=1, read=2000 * MB, wrote=1000 * MB + 1)
        self.save()
        self.assertEqual(self.one()["disk_hard_seconds"], 60)    # over 50 MB/s, not at 50
        self.assertEqual(self.one("--disk", "49.9")["disk_hard_seconds"], 61)
        self.assertIn(" >49.9MB/s\n", self.run_it("resources", "--disk", "49.9"))
        with mock.patch.dict(os.environ, CLAUDE_METER_CORES="0.5,1.5", CLAUDE_METER_DISK="100"):
            data = self.ask()
            self.assertEqual(data["thresholds"], {"active_cores": 0.1, "relaxed_under_cores": 0.5, "intense_over_cores": 1.5, "disk_over_mb_per_second": 100})
            self.assertEqual((data["rows"][0]["intense_seconds"], data["rows"][0]["disk_hard_seconds"]), (60, 0))
            self.assertEqual(self.one("--cores", "1,4", "--disk", "50")["disk_hard_seconds"], 60)    # the option wins
        for argv in (("--cores", "4,1"), ("--cores", "1"), ("--cores", "1,2,3"), ("--cores", "nan,inf"), ("--cores=-1,2",), ("--cores", "a,b"), ("--disk", "x"), ("--disk=-5",), ("--disk", "1e3")):
            self.run_it("resources", *argv, code=2)
            self.assertIn("is not", self.stderr)
        with mock.patch.dict(os.environ, CLAUDE_METER_CORES="many"):
            self.run_it("resources", code=2)
            self.assertIn("CLAUDE_METER_CORES", self.stderr)

    def test_the_longest_stretch(self):
        """A relaxed minute cuts it, and so does one that is missing."""
        self.put(1, [5, 5, 5, 3, 5, 5, 5, 5])
        self.put(1, [5, 5, 5], start=9)    # the minute 8 is not there
        self.put(1, [5], start=12, seconds=10)
        self.save()
        row = self.one()
        self.assertEqual((row["longest_intense_seconds"], row["intense_seconds"]), (240, 610))
        self.assertEqual(self.one("--since", "2026-03-02 08:09")["longest_intense_seconds"], 190)

    def test_the_longest_stretch_of_intervals(self):
        self.put(1, [[5] * 6] * 3 + [[5, 1, 5, 5, None, 5]])
        self.save()
        self.assertEqual(self.ask("--by", "sample")["machine"]["longest_intense_seconds"], 190)
        for spans, most in (([(10_000, 10_000), (20_900, 10_000), (31_950, 10_000)], 20_000),    # the clock was adjusted
                            ([(10_000, 10_000), (19_200, 10_000)], 20_000), ([(1000, 1000), (3000, 1000), (4000, 1000)], 2000)):
            self.assertEqual(cm.longest_stretch(spans, True), most)

    def test_one_intense_minute_in_two_idle_days(self):
        self.put(1, [0.02] * 2000 + [5] + [0.02] * 800)
        self.clock.time = T0 - 7200 + 2801 * 60
        self.save()
        row = self.one(since="2d")
        self.assertEqual((row["class"], row["p50_cores"], row["intense_seconds"], row["intense_percent"], row["active_percent"]),
                         ("mostly idle, intense when it works", 5, 60, 0.04, 0.04))

    def test_a_project_with_two_sessions_in_the_same_minute(self):
        """Together they are what one cgroup with both would have shown: the second one is there for half of two minutes."""
        self.put(1, [1, [3, 3], [3, 3]], read=5 * MB)
        self.put(2, [[None, 2], [None, 2]], start=1, wrote=40 * MB)
        self.save()
        row = self.one("--by", "project", "--cores", "1,3.9")
        self.assertEqual((row["project"], row["sessions"], row["observed_seconds"], row["cpu_seconds"]), ("/work/api", 2, 180, 60 * 7 + 30 * 4))
        self.assertEqual((row["p50_cores"], row["p95_cores"], row["peak_cores"], row["intense_seconds"], row["longest_intense_seconds"]), (4, 4, 4, 120, 120))
        self.assertEqual((row["ram_max_bytes"], row["ram_average_bytes"], row["disk_read_bytes"], row["disk_written_bytes"]), (1.5 * GB, round(4 * GB / 3), 25 * MB, 80 * MB))
        self.assertEqual(row["disk_peak_bytes_per_second"], round(40 * MB / 30))
        self.assertTrue(row["peak_is_lower_bound"])
        self.assertIn("The peak of a row with several sessions can be higher", self.run_it("resources", "--by", "project"))
        self.assertEqual({r["peak_is_lower_bound"] for r in self.ask("--by", "session")["rows"]}, {False})
        by_minute = self.ask("--by", "minute")["rows"]
        self.assertEqual([(r["minute"][11:16], r["sessions"], r["peak_is_lower_bound"]) for r in by_minute], [("08:02", 2, True), ("08:01", 2, True), ("08:00", 1, False)])

    def test_two_sessions_that_follow_each_other_in_a_minute_are_not_two_at_once(self):
        """After a /clear: 30 seconds of each one, with 3 cores and 1 GB."""
        def figures():
            row = self.one("--by", "project", "--project", "/work/api")
            return tuple(row[k] for k in ("observed_seconds", "p50_cores", "peak_cores", "class", "ram_max_bytes", "ram_average_bytes", "disk_hard_seconds"))

        self.put(1, [[3, None]], read=1200 * MB)    # 40 MB/s
        self.put(2, [[None, 3]], read=1200 * MB)
        self.save()
        self.assertEqual(figures(), (60, 3, 3, "medium", GB, GB, 0))
        with contextlib.closing(sqlite3.connect(self.ledger)) as db, db:    # without the machine nobody can tell: the greatest of theirs
            db.execute("DELETE FROM minutes WHERE owner = (SELECT n FROM owners WHERE key = '')")
        self.assertEqual(figures()[:3], (30, 6, 6))
        self.setUp()
        self.put(1, [[3, None, None]], read=None, wrote=None)    # and with another project between them
        self.put(2, [[None, None, 3]], ram=None)
        self.put(3, [[1, 1, 1]], cwd="/work/web")
        self.save()
        self.assertEqual(figures(), (40, 3, 3, "medium", GB, GB, 0))
        self.setUp()
        self.put(1, [[3, None]])
        self.put(2, [[None, 3]])
        self.put(4, [[1, 1]])    # and one that is there all the time
        self.save()
        self.assertEqual(figures(), (60, 4, 4, "medium", 2 * GB, 2 * GB, 0))

    def test_two_sessions_that_follow_each_other_in_an_hour_without_its_minutes(self):
        self.put(1, [3] * 30)
        self.put(2, [3] * 30, start=30)
        self.save(others=1)
        self.clock.time += 91 * 86400
        with contextlib.closing(cm.connect(cm.Places(), True)) as db, cm.transaction(db):
            cm.prune(db, round(self.clock.time * 1000))
        for by in ("project", "day", "project,hour"):
            data = self.ask("--by", by)
            row, = data["rows"]
            self.assertEqual([row[k] for k in ("observed_seconds", "average_cores", "highest_minute_cores", "peak_cores", "ram_average_bytes", "ram_max_bytes", "class")], [3600, 3, 3, 3, GB, GB, None], by)
            self.assertEqual(data["machine"]["observed_seconds"], 3600)

    def test_the_peak_of_two_sessions_is_the_greatest_that_is_sure(self):
        self.put(1, [[1, 1, 7], 2])
        self.put(2, [[1, 1, 1], 3])
        self.save()
        self.assertEqual(self.one("--by", "project")["peak_cores"], 7)    # an interval of one of them
        self.setUp()
        self.put(1, [[1, 1, 4], 4])
        self.put(2, [[1, 1, 1], 4])
        self.save()
        row = self.one("--by", "project")
        self.assertEqual((row["peak_cores"], row["p95_cores"]), (8, 8))    # a minute of both
        self.assertIs(self.one("--by", "project,sample", "--sort", "peak", "--top", "1")["peak_is_lower_bound"], False)    # these are matched

    def test_two_sessions_one_after_the_other_have_an_exact_peak(self):
        self.put(1, [2, 3])
        self.put(2, [5], start=2)
        self.save()
        row = self.one("--by", "project")
        self.assertEqual((row["peak_is_lower_bound"], row["peak_cores"], row["observed_seconds"], row["sessions"]), (False, 5, 180, 2))

    def test_a_shared_cgroup_of_one_project_and_of_two(self):
        self.put((1, 2), [3])
        self.put(1, [1], start=1)
        self.put((1, 3), [2], start=2)
        self.put(3, [1], start=3, cwd="/work/web")
        self.save()
        self.assertEqual(self.values("session"), {sid(1): 60, sid(3): 60, (1, 2): 180, (1, 3): 120})
        self.assertEqual(self.values("project"), {"/work/api": 240, "/work/web": 60, (1, 3): 120})
        out = self.run_it("resources", "--by", "project")
        self.assertRegex(out, rf"(?m)^shared: {sid(1)[:8]} \+ {sid(3)[:8]} +no +1m ")
        self.assertRegex(out, r"(?m)^/work/api +no +2m +0\.07 ")
        self.assertIn("nobody can tell which of them used it", out)
        row = next(r for r in self.ask("--by", "project")["rows"] if r["shared"])
        self.assertEqual((row["project"], row["shared"], row["sessions"]), (None, [sid(1), sid(3)], 2))
        self.assertEqual(self.values("project,session"), {("/work/api", sid(1)): 60, ("/work/web", sid(3)): 60, (1, 2): 180, (1, 3): 120})
        row = next(r for r in self.ask("--by", "session")["rows"] if r["shared"] == [sid(1), sid(2)])
        self.assertEqual((row["session"], row["project"], row["chain"]), (None, "/work/api", None))

    def test_a_filter_shows_apart_what_is_shared_with_others(self):
        self.put((1, 2), [3])
        self.put(1, [1], start=1)
        self.put(2, [9], start=1)
        self.put((2, 3), [2], start=2)
        self.put(3, [1], start=3, cwd="/work/web")
        self.save()
        self.assertEqual(self.values("session", "cpu_seconds", "--session", sid(1)), {sid(1): 60, (1, 2): 180})
        self.assertEqual(self.values("project", "cpu_seconds", "--session", sid(1)), {"/work/api": 60, (1, 2): 180})
        self.assertEqual(self.values("project", "cpu_seconds", "--project", "/work/api"), {"/work/api": 180 + 60 + 540, (2, 3): 120})
        self.assertEqual(self.values("day", "cpu_seconds", "--session", sid(1)), {"2026-03-02": 60, (1, 2): 180})
        self.assertEqual(self.values("day"), {"2026-03-02": 60 * (3 + 1 + 9 + 2 + 1)})
        out = self.run_it("resources", "--by", "day", "--session", sid(1))
        self.assertRegex(out, rf"(?m)^day +shared +live .*\n2026-03-02 +no .*\n2026-03-02  shared: {sid(1)[:8]} \+ {sid(2)[:8]} +no ")

    def test_the_rows_and_the_other_programs_are_the_whole_machine(self):
        self.put(1, [2, 1])
        self.put((2, 3), [1, 1])
        self.save(others=4)
        data = self.ask("--session", sid(1))
        self.assertEqual((data["machine"]["cpu_seconds"], data["machine"]["other_programs_cpu_seconds"], data["rows"][0]["share_of_used_percent"]), (13 * 60, 8 * 60, 23.08))
        out = self.run_it("resources", "--session", sid(1))
        self.assertIn("The whole machine: 0.22 core-hours, 6.50 cores on average, 81% of its 8 threads, up to 2.0 GB of RAM and 0 B of swap, 0 B read and 0 B written. 62% of its CPU is "
                      "of other programs, not of any session.", " ".join(out.split()))

    def test_the_sessions_that_are_open_now(self):
        self.put(1, [2])
        self.put((2, 3), [1])
        self.put(4, [9])
        self.save()
        self.assertEqual(self.ask("--live")["rows"], [])
        self.assertIn("No session that is open now was observed in this range.", self.run_it("resources", "--live"))
        self.m.session(1, 10)
        self.m.session(3, 11, OTHER)
        self.m.session(4, 12)
        self.m.end(12)
        self.m.session(5, 13)    # one that has nothing yet
        self.assertEqual(self.values("session", "live"), {sid(1): True, (2, 3): True, sid(4): False})
        self.assertEqual(self.values("session", "cpu_seconds", "--live"), {sid(1): 120, (2, 3): 60})
        self.assertEqual(self.values("project", "live"), {"/work/api": True})
        out = self.run_it("resources")
        self.assertRegex(out, rf"(?m)^{sid(4)[:8]} +no .*\n  /work/api · intense · last observed 2026-03-02 08:00$")
        self.assertRegex(out, rf"(?m)^{sid(1)[:8]} +yes .*\n  /work/api · medium$")

    def test_a_record_that_is_half_written_is_read_again(self):
        self.put(1, [2])
        self.save()
        self.m.session(1, 10)
        file = self.m.records / "10.json"
        whole = file.read_text()
        file.write_text(whole[:20])
        with mock.patch.object(cm.time, "sleep", side_effect=lambda s: file.write_text(whole)) as sleep:
            self.assertEqual(self.values("session", "live"), {sid(1): True})
        self.assertEqual(sleep.call_count, 1)

    def test_the_order(self):
        self.put(1, [3, 3, 3], ram=1, read=1)
        self.put(2, [5, 0, 0], start=1, ram=3, read=None, wrote=None)
        self.put(3, [[0, 0, 0, 0, 0, 9]], start=9, ram=2, wrote=500)
        self.save()
        for sort, want in ((None, "123"), ("cpu", "123"), ("peak", "321"), ("intense", "213"), ("ram", "231"), ("disk", "312"), ("time", "321")):
            data = self.ask(*(("--sort", sort) if sort else ()))
            self.assertEqual("".join(r["session"][7] for r in data["rows"]), want, sort)
            self.assertEqual(data["sort"], sort or "cpu")
        data = self.ask("--top", "1")
        self.assertEqual((len(data["rows"]), data["more"]), (1, 2))
        self.assertIn("… and 2 more", self.run_it("resources", "--top", "1"))
        self.assertEqual([r["minute"][11:16] for r in self.ask("--by", "minute", "--top", "2")["rows"]], ["08:09", "08:03"])

    def test_the_keys_and_what_they_refuse(self):
        self.put(1, [1])
        self.save()
        for by in cm.RESOURCE_KEYS:
            row = self.one("--by", by)
            self.assertIn(by, row)
            self.run_it("resources", "--by", by)
        self.assertEqual(self.one("--by", "sample")["sample"], "2026-03-02T08:00:59.999+00:00")
        self.assertRegex(self.run_it("resources", "--by", "sample"), r"(?m)^2026-03-02 08:00:59 ")
        self.assertEqual(self.one("--by", "week")["week"], "2026-03-02")
        for by in ("account", "model", "folder", "project,account"):
            self.assertEqual(self.run_it("resources", "--by", by, code=2), "")
            self.assertIn("they are of a process, which can change its account", " ".join(self.stderr.split()))
        for by in ("", "session,session", "cost", "session,"):
            self.run_it("resources", "--by", by, code=2)
        self.run_it("report", "--by", "sample", code=2)

    def test_errors_of_a_filter(self):
        self.put(1, [1])
        self.save()
        for argv, text in ((("--session", "abc"), "too short"), (("--session", "ffff"), "no session 'ffff'"), (("--chain", "ffff"), "no session 'ffff'"), (("--project", "none"), "no project 'none'"),
                           (("--project", ""), "it is empty"), (("--since", "soon"), "is not a time"), (("--since", "today", "--until", "yesterday"), "ends before it starts"),
                           (("--sort", "usd"), "invalid choice"), (("--account", "work"), "unrecognized")):
            self.assertEqual(self.run_it("resources", "--json", *argv, code=2), "", argv)
            self.assertIn(text, self.stderr)
        self.assertEqual(self.ask("--project", "/work/other")["rows"], [])

    def test_no_data_at_all_says_how_to_start(self):
        for argv in ((), ("--since", "all"), ("--by", "sample"), ("--by", "project,day", "--live")):
            out = self.run_it("resources", *argv)
            self.assertIn("systemctl --user enable --now claude-meter-sampler.service", " ".join(out.split()))
            data = json.loads(self.run_it("resources", "--json", *argv))
            self.assertEqual((data["rows"], data["more"], data["machine"]), ([], 0, None))
            self.assertEqual({k: data["coverage"][k] for k in ("first_sample", "last_sample", "starts_before_data", "observed_seconds", "sampler_running", "only_sums_until")},
                             {"first_sample": None, "last_sample": None, "starts_before_data": True, "observed_seconds": 0, "sampler_running": False, "only_sums_until": None})
            self.assertIn("nothing was sampled yet", data["coverage"]["note"])
        self.assertFalse(self.ledger.parent.exists())
        self.ledger.parent.mkdir(parents=True)
        self.ledger.write_bytes(b"")
        self.assertEqual(self.ask()["rows"], [])
        self.assertEqual(self.ledger.read_bytes(), b"")
        with contextlib.closing(cm.lock(cm.Places(), 1, "sampler.lock")):    # it started a moment ago
            self.assertIn("Nothing was sampled yet: the sampler is running", self.run_it("resources"))

    def test_the_coverage(self):
        self.put(1, [1] * 90, start=30)    # 08:30 to 10:00, and the question is of the last 2 hours and a half
        self.save()
        data = self.ask(since="2026-03-02 07:30")
        facts = data["coverage"]
        self.assertEqual((facts["first_sample"]["iso"], facts["starts_before_data"], facts["observed_seconds"], facts["range_seconds"]), ("2026-03-02T08:29:59+00:00", True, 5400, 9000))
        out = self.run_it("resources", "--since", "2026-03-02 07:30")
        self.assertIn("Observed 1 h 30 min of 2 h 30 min: the sampler started 2026-03-02 08:29.", out)
        self.assertIn("Last sample 2026-03-02 09:59 (just now). The sampler is not running", out)
        self.assertIn("Observed 1 h of 1 h.", self.run_it("resources", "--since", "1h", "--until", "2099-01-01"))
        with contextlib.closing(cm.lock(cm.Places(), 1, "sampler.lock")):
            self.assertIn("The sampler is running, and writes once a minute.", self.run_it("resources"))
            self.assertTrue(self.ask()["coverage"]["sampler_running"])
        self.assertIn("No session was observed in this range.", self.run_it("resources", "--since", "2026-03-01", "--until", "2026-03-01"))

    def test_a_session_that_the_sampler_never_saw(self):
        self.write(7, answer("msg_1", sid(7), cwd=self.api))
        self.ingest()
        self.put(1, [1])
        self.save()
        data = self.ask("--session", sid(7))
        self.assertEqual((data["rows"], data["filters"]["session"], data["coverage"]["note"]), ([], sid(7), "the sampler never saw that session open"))

    def test_control_characters_never_reach_the_terminal(self):
        cwd = "/work/\033]0;evil\a\x9b31mred\u202e\nline"
        self.put(1, [1], cwd=cwd)
        self.save()
        for by in ("project", "session", "chain", "project,day"):
            out = self.run_it("resources", "--by", by)
            self.assertIn("/work/]0;evil31mred line", out)
            self.assertEqual(re.findall(r"[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]", out), [])
        out = self.run_it("resources", "--json", "--by", "project")
        self.assertTrue(out.isascii())
        self.assertEqual(json.loads(out)["rows"][0]["project"], cwd)
        self.run_it("resources", "--project", "\033[31mx", code=2)
        self.assertNotIn("\033", self.stderr)
        self.run_it("resources", "--cores", "\033[31mx", code=2)
        self.assertNotIn("\033", self.stderr)

    def test_it_fits_the_terminal(self):
        self.put(1, [5] * 100, cwd="/work/" + "deep/" * 30 + "日本語の長いプロジェクト", read=10 ** 11, ram=10 ** 12, swap=10 ** 11)
        self.put((2, 3), [1] * 5)
        self.save()
        for width in (40, 60, 80, 120, 200):
            with mock.patch.dict(os.environ, COLUMNS=str(width)):
                for by in ("session", "project", "sample", "chain,day", "minute,session"):
                    out = self.run_it("resources", "--by", by)
                    self.assertLessEqual(max(map(cm.dwidth, out.splitlines())), width, (width, by))
                    if width > 40:
                        self.assertRegex(out.splitlines()[2], r"live  observed  core-h", (width, by))
        self.assertRegex(self.run_it("resources", "--by", "hour").splitlines()[2],
                         r"^hour +live +observed +core-h +used +p50 +p95 +peak +intense +longest +RAM +swap +read +written +received +sent +>50MB/s$")

    def test_sizes_and_times(self):
        for n, text in ((None, "-"), (0, "0 B"), (999, "999 B"), (1000, "1 kB"), (999_499, "999 kB"), (999_500, "1.0 MB"), (177 * MB, "177 MB"), (99_940_000, "99.9 MB"),
                        (8_118_000_000, "8.1 GB"), (5 * 10 ** 15, "5000 TB")):
            self.assertEqual(cm.size(n), text)
        for seconds, short, long in ((None, "-", "-"), (0, "0s", "0 s"), (59.4, "59s", "59 s"), (59.6, "1m", "1 min"), (3600, "1h", "1 h"), (11_400, "3h10m", "3 h 10 min"), (172_800, "48h", "48 h")):
            self.assertEqual((cm.lasted(seconds), cm.lasted(seconds, " ")), (short, long))
        self.assertEqual([cm.number(x) for x in (None, 0, 0.004, 1.234, 9.994, 9.996, 1234.56)], ["-", "0.00", "0.00", "1.23", "9.99", "10.0", "1,234.6"])


class Zone(MadeUp):
    """Days, weeks and hours are of local time: New York, where the 8th of March has 23 hours and the 1st of November 25."""
    zone = ZONE

    def test_a_day_when_the_clock_changes(self):
        def fill(first, hours):
            self.setUp()
            start = datetime.fromisoformat(first).timestamp()
            self.put(1, [1] * hours, start=round((start - T0 + 7200) / 60), step=60)
            self.clock.time = start + hours * 3600
            self.save()

        fill("2026-03-07T22:00:00-05:00", 30)
        self.assertEqual(self.values("day", "observed_seconds"), {"2026-03-07": 120, "2026-03-08": 23 * 60, "2026-03-09": 300})
        self.assertEqual(self.values("week", "observed_seconds"), {"2026-03-02": 25 * 60, "2026-03-09": 300})
        self.assertEqual(self.ask(since="2026-03-08")["coverage"]["range_seconds"], 28 * 3600)
        fill("2026-10-31T22:00:00-04:00", 30)
        self.assertEqual(self.values("day", "observed_seconds"), {"2026-10-31": 120, "2026-11-01": 25 * 60, "2026-11-02": 180})
        hours = [r["hour"] for r in self.ask("--by", "hour", "--top", "0", since="2026-11-01")["rows"]]
        self.assertEqual((len(set(hours)), hours[-3:]), (28, ["2026-11-01T01:00-05:00", "2026-11-01T01:00-04:00", "2026-11-01T00:00-04:00"]))
        self.assertEqual(len(self.ask("--by", "hour", "--top", "0", "--until", "2026-11-01", since="2026-11-01")["rows"]), 25)


class Ledgers(MadeUp):
    """What the rest of the ledger tells of a session: its project and its chain."""

    def test_the_project_is_that_of_the_transcript_and_before_it_is_read_that_of_the_folder(self):
        self.repository(self.api, "git@github.com:me/api.git")
        web = self.repository(self.home / "projects/web")
        (self.api / "src").mkdir()
        self.put(1, [1], cwd=str(self.api / "src"))
        self.put(2, [1], cwd=str(self.box() / "api/x"))
        self.put(3, [1], cwd="")
        self.save()
        self.assertEqual(self.values("project"), {str(self.api): 60, "me/api": 60, None: 60})
        self.write(1, answer("msg_1", sid(1), cwd=web))    # its transcript says that it started in another one
        self.write(4, answer("msg_4", sid(4), cwd=self.api))
        self.write(5, answer("msg_5", sid(5), cwd=self.box("github.com/me/other") / "other"))
        self.ingest()
        self.assertEqual(self.values("project"), {str(web): 60, str(self.api): 60, None: 60})    # the origin of the box is known now
        self.assertEqual(self.values("session", "cpu_seconds", "--project", "web"), {sid(1): 60})
        self.assertEqual(self.values("session", "cpu_seconds", "--project", str(self.api / "src")), {sid(2): 60})
        self.assertEqual(self.query("SELECT count(*) FROM sessions"), [(3,)])    # the answer writes nothing
        self.assertRegex(self.run_it("resources", "--by", "project"), r"(?m)^unknown +no ")

    def test_a_folder_that_is_gone_is_of_the_project_that_held_it(self):
        self.write(1, answer("msg_1", sid(1), cwd=self.api))
        self.ingest()
        self.put(2, [1], cwd=str(self.api / "deep/gone"))
        self.save()
        self.assertEqual(self.values("project"), {str(self.api): 60})

    def test_a_chain_joins_also_the_sessions_whose_transcript_was_not_read(self):
        self.write(1, answer("msg_1", sid(1), cwd=self.api))
        self.brief(f"20260302-080000-{sid(1)[:8]}.claimed-{sid(2)[:8]}.md")
        self.ingest()
        self.brief(f"20260302-090000-{sid(2)[:8]}.claimed-{sid(3)[:8]}.md")    # after the last read
        self.brief(f"20260302-100000-{sid(3)[:8]}.md", "The last task", folder="-p")
        for n in (1, 2, 3):
            self.put(n, [n], start=n, cwd=str(self.api) if n < 3 else "/work/web")
        self.put(4, [1])
        self.put((1, 2), [1], start=9, cwd=str(self.api))
        self.save()
        rows = {r["chain"]: r for r in self.ask("--by", "chain")["rows"]}
        first = sid(2)[:8]    # it was seen before the first response of the other
        self.assertEqual(set(rows), {first, sid(4)[:8]})
        self.assertEqual((rows[first]["cpu_seconds"], rows[first]["sessions"], rows[first]["title"], rows[first]["project"], rows[first]["shared"]), (60 * 7, 3, "The last task", str(self.api), None))
        self.assertEqual(rows[sid(4)[:8]]["title"], None)
        self.assertIn("  ~/projects/api · 3 sessions · medium · last observed 2026-03-02 08:09 · The last task", self.run_it("resources", "--by", "chain"))
        self.assertEqual(self.values("session", "cpu_seconds", "--chain", sid(3)[:8]), {sid(1): 60, sid(2): 120, sid(3): 180, (1, 2): 60})
        self.assertEqual({r["chain"] for r in self.ask("--by", "session", "--chain", sid(1))["rows"]}, {first})
        self.assertEqual(self.ask("--chain", sid(1))["filters"]["chain"], first)
        self.assertEqual(self.values("session", "cpu_seconds", "--chain", sid(1), "--session", sid(4)), {})
        self.assertEqual(self.query("SELECT count(*) FROM handoffs"), [(1,)])

    def test_a_session_without_its_row_has_an_unknown_folder(self):
        """The file of the ledger was replaced just before it ended."""
        self.put(1, [1])
        self.put((1, 2), [2], start=1)
        self.save()
        with contextlib.closing(sqlite3.connect(self.ledger)) as db, db:
            db.execute("DELETE FROM watched")
        for by in cm.RESOURCE_KEYS:
            self.run_it("resources", "--by", by)
        self.assertEqual(self.values("project"), {None: 180})
        row = next(r for r in self.ask("--by", "session")["rows"] if not r["shared"])
        self.assertEqual((row["session"], row["project"], row["chain"], row["cpu_seconds"]), (sid(1), None, sid(1)[:8], 60))
        self.assertEqual(self.values("session", "cpu_seconds", "--chain", sid(2)), {(1, 2): 120})

    def test_a_shared_cgroup_of_two_chains(self):
        self.put((1, 2), [1])
        self.save()
        row = self.one("--by", "chain")
        self.assertEqual((row["chain"], row["shared"], row["project"], row["title"]), (None, [sid(1), sid(2)], "/work/api", None))

    def test_status(self):
        self.ingest()
        got = json.loads(self.run_it("status", "--json"))
        self.assertEqual((got["sampler_running"], got["first_sample"], got["last_sample"], got["sample_rows"]), (False, None, None, {"raw": 0, "minutes": 0, "hours": 0}))
        self.assertIn("Sampler    not running (claude-meter --help says how to turn it on)", self.run_it("status"))
        self.put(1, [1] * 90)
        self.save()
        self.clock.time -= 600
        with contextlib.closing(cm.lock(cm.Places(), 1, "sampler.lock")):
            got = json.loads(self.run_it("status", "--json"))
            out = self.run_it("status")
        self.assertEqual((got["sampler_running"], got["first_sample"]["iso"], got["last_sample"]["iso"], got["sample_rows"]),
                         (True, "2026-03-02T07:59:59+00:00", "2026-03-02T09:29:59+00:00", {"raw": 180, "minutes": 180, "hours": 4}))
        self.assertIn("Sampler    running, last sample 2026-03-02 09:29 (20m ago)\nSamples    since 2026-03-02 07:59: 180 rows of samples (7 days), 180 of minutes (90 days) and 4 of hours", out)


class Contract(MadeUp):
    def test_the_fields_of_the_json_are_those_of_the_readme(self):
        """Other programs read them: one that goes away or changes its name breaks them."""
        answer_ = {"schema", "version", "range", "by", "filters", "thresholds", "sort", "rows", "more", "machine", "coverage"}
        row = {"shared", "sessions", "live", "last_observed", "observed_seconds", "cpu_seconds", "core_hours", "average_cores", "active_seconds", "active_percent", "p50_cores", "p95_cores",
               "highest_minute_cores", "peak_cores", "peak_is_lower_bound", "class", "intense_seconds", "intense_percent", "longest_intense_seconds", "cpu_wait_seconds", "ram_average_bytes",
               "ram_max_bytes", "swap_average_bytes", "swap_max_bytes", "disk_read_bytes", "disk_written_bytes", "disk_peak_bytes_per_second", "disk_hard_seconds", "share_of_used_percent",
               "share_of_all_percent", "network_received_bytes", "network_sent_bytes", "network_peak_bytes_per_second"}
        coverage = {"first_sample", "starts_before_data", "observed_seconds", "range_seconds", "sampler_running", "last_sample", "only_sums_until", "wide_sessions", "unknown_figures",
                    "counted_inside", "note", "network_observed_seconds"}
        self.put(1, [1])
        self.put((2, 3), [1])
        self.save()
        for by, more in (("project", ()), ("day", ()), ("week", ()), ("hour", ()), ("minute", ()), ("sample", ()), ("session", ("project", "chain")), ("chain", ("project", "title")),
                         ("chain,session", ("project",)), ("project,day", ())):
            data = self.ask("--by", by)
            self.assertEqual((set(data), set(data["coverage"])), (answer_, coverage))
            for x in data["rows"]:
                self.assertEqual(set(x), {*row, *by.split(","), *more}, by)
        self.assertEqual(set(data["machine"]), row - {"shared", "sessions", "live", "last_observed", "share_of_used_percent"} | {
            "threads", "other_programs_cpu_seconds", "other_programs_percent", "network_unseen_bytes", "network_received_by_sessions_percent", "network_sent_by_sessions_percent"})
        self.assertEqual((set(data["filters"]), set(data["thresholds"])), ({"project", "session", "chain", "live"}, {"active_cores", "relaxed_under_cores", "intense_over_cores", "disk_over_mb_per_second"}))
        self.assertEqual(set(data["coverage"]["unknown_figures"]), {"disk", "cpu_wait", "ram", "swap", "network"})
        self.assertIsNone(data["coverage"]["counted_inside"])
        self.assertEqual(self.ask("--session", sid(1))["coverage"]["counted_inside"], [])
        text = (ROOT / "README.md").read_text().partition("**`claude-meter resources --json`**")[2].partition("\n**`claude-meter status --json`**")[0]
        whole, rows, coverage_text = re.split(r"(?m)^\*\*(?=A row|`coverage)", text)
        self.assertEqual([set(re.findall(r"(?m)^\| `(\w+)` \|", part)) for part in (whole, rows, coverage_text)], [answer_, row, coverage])


if __name__ == "__main__":
    unittest.main()
