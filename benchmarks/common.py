"""Process measurements and FileZilla driving, shared by bench.py and gui.py."""
import os, pathlib, shutil, sqlite3, subprocess, threading, time

ROOT = pathlib.Path(os.environ["BENCH_ROOT"])
HZ = os.sysconf("SC_CLK_TCK")
DISPLAY = os.environ["BENCH_DISPLAY"]
FZ_HOME = pathlib.Path(f"/home/bench/fz{DISPLAY.replace(':', '-')}")


def tree(root):
    """root and all its descendants."""
    children = {}
    for p in os.listdir("/proc"):
        if p.isdigit():
            try:
                stat = open(f"/proc/{p}/stat").read()
            except OSError:
                continue
            children.setdefault(int(stat.rsplit(")", 1)[1].split()[1]), []).append(int(p))
    found, todo = [], [root]
    while todo:
        pid = todo.pop()
        found.append(pid)
        todo += children.get(pid, [])
    return found


def pss_kib(pid):
    try:
        for line in open(f"/proc/{pid}/smaps_rollup"):
            if line.startswith("Pss:"):
                return int(line.split()[1])
    except OSError:
        pass
    return 0


def cpu_s(pid):
    try:
        f = open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()
        return (int(f[11]) + int(f[12])) / HZ
    except OSError:
        return 0


def name(pid):
    try:
        return open(f"/proc/{pid}/comm").read().strip()
    except OSError:
        return "?"


class Monitor(threading.Thread):
    """Samples PSS and CPU time of a whole process tree."""

    def __init__(self, pid, interval=0.1):
        super().__init__(daemon=True)
        self.pid, self.interval, self.stopped = pid, interval, threading.Event()
        self.peak, self.detail, self.first, self.last = 0, {}, {}, {}
        for p in tree(pid):
            self.first[p] = cpu_s(p)
        self.start()

    def sample(self):
        now = {}
        for p in tree(self.pid):
            self.last[p] = max(self.last.get(p, 0), cpu_s(p))
            now[p] = pss_kib(p)
        if sum(now.values()) > self.peak:
            self.peak = sum(now.values())
            self.detail = {}
            for p, v in now.items():
                self.detail[name(p)] = round(self.detail.get(name(p), 0) + v / 1024, 1)

    def run(self):
        while not self.stopped.is_set():
            self.sample()
            self.stopped.wait(self.interval)

    def finish(self):
        """(CPU seconds since the start, peak PSS in MiB, PSS per process at the peak)"""
        self.stopped.set()
        self.join()
        self.sample()
        cpu = sum(v - self.first.get(p, 0) for p, v in self.last.items())
        return round(cpu, 2), round(self.peak / 1024, 1), self.detail


def as_bench(cmd, home="/home/bench", **env):
    """Command run by the `bench` account, without the variables of this shell."""
    env = {"HOME": str(home), "USER": "bench", "LOGNAME": "bench", "DISPLAY": DISPLAY,
           "PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8", **env}
    return ["setpriv", "--reuid=bench", "--regid=bench", "--init-groups", "env", "-i",
            *(f"{k}={v}" for k, v in env.items()), *map(str, cmd)]


def xdo(*args):
    return subprocess.run(["xdotool", *map(str, args)], env={**os.environ, "DISPLAY": DISPLAY},
                          capture_output=True, text=True).stdout.split()


def wait_window(title, timeout=30):
    """Waits for a mapped window whose title matches; polls every 10 ms."""
    end = time.time() + timeout
    while time.time() < end:
        if found := xdo("search", "--onlyvisible", "--name", title):
            return found[-1]
        time.sleep(0.01)
    raise TimeoutError(f"no window {title!r}")


def fz_config(port=2200, jobs=(), parallel=3):
    """Fresh FileZilla profile, with `jobs` = (upload, local dir, remote dir, file name, size)."""
    shutil.rmtree(FZ_HOME, ignore_errors=True)
    conf = FZ_HOME / ".config/filezilla"
    conf.mkdir(parents=True)
    settings = {"Number of Transfers": parallel, "Greeting version": "3.66.5",
                "Prompt password save": 1}
    conf.joinpath("filezilla.xml").write_text(
        '<?xml version="1.0" encoding="UTF-8"?><FileZilla3 version="3.66.5" platform="*nix"><Settings>'
        + "".join(f'<Setting name="{k}">{v}</Setting>' for k, v in settings.items())
        + "</Settings></FileZilla3>")
    # Host key already trusted, in PuTTY's format: 0x<x>,0x<y> of the Ed25519 point.
    putty = FZ_HOME / ".putty"
    putty.mkdir()
    putty.joinpath("sshhostkeys").write_text(
        "".join(f"ssh-ed25519@{p}:127.0.0.1 {ed25519_point()}\n" for p in (2200, 2230, 2300)))
    db = sqlite3.connect(conf / "queue.sqlite3")
    db.executescript("""
CREATE TABLE servers (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, host TEXT NOT NULL, port INTEGER, user TEXT, password TEXT, account TEXT, keyfile TEXT, protocol INTEGER, type INTEGER, logontype INTEGER, timezone_offset INTEGER, transfer_mode TEXT, max_connections INTEGER, encoding TEXT, bypass_proxy INTEGER, post_login_commands TEXT, name TEXT, parameters TEXT, site_path TEXT DEFAULT NULL);
CREATE TABLE files (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, server INTEGER NOT NULL, source_file TEXT, target_file TEXT, local_path INTEGER, remote_path INTEGER, size INTEGER, error_count INTEGER, priority INTEGER, flags INTEGER, default_exists_action INTEGER, extra_flags TEXT, persistent_state BLOB);
CREATE INDEX server_index ON files (server);
CREATE TABLE local_paths (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, path TEXT NOT NULL);
CREATE TABLE remote_paths (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, path TEXT NOT NULL);
PRAGMA user_version = 8;""")
    db.execute("INSERT INTO servers (host,port,user,password,protocol,type,logontype,timezone_offset,"
               "transfer_mode,max_connections,encoding,bypass_proxy) VALUES "
               "('127.0.0.1',?,?,?,1,0,1,0,'default',0,'Auto',0)",
               (port, os.environ["BENCH_USER"], os.environ["BENCH_PASSWORD"]))
    paths = {}
    for upload, local, remote, file, size in jobs:
        if not paths:
            parts = [p for p in str(remote).split("/") if p]
            db.execute("INSERT INTO local_paths (path) VALUES (?)", (f"{str(local).rstrip('/')}/",))
            db.execute("INSERT INTO remote_paths (path) VALUES (?)",
                       ("1 0 " + " ".join(f"{len(p)} {p}" for p in parts),))
            paths = True
        db.execute("INSERT INTO files (server,source_file,local_path,remote_path,size,priority,flags)"
                   " VALUES (1,?,1,1,?,2,?)", (file, size, 0 if upload else 16))
    db.commit()
    db.close()
    subprocess.run(["chown", "-R", "bench:", FZ_HOME], check=True)


def ed25519_point():
    import base64
    raw = base64.b64decode((ROOT / "run/hostkey.pub").read_text().split()[1])[-32:]
    y = int.from_bytes(raw, "little")
    sign, y = y >> 255, y & ((1 << 255) - 1)
    p = 2**255 - 19
    d = -121665 * pow(121666, -1, p) % p
    x2 = (y * y - 1) * pow(d * y * y + 1, -1, p) % p
    x = pow(x2, (p + 3) // 8, p)
    if x * x % p != x2:
        x = x * pow(2, (p - 1) // 4, p) % p
    if x & 1 != sign:
        x = p - x
    return f"0x{x:x},0x{y:x}"
