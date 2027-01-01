"""Measurements in the real interfaces (Orbit and FileZilla), driven with xdotool under Xvfb.

    gui.py transfers OUT.jsonl [--reps 3] [--only REGEX]   Orbit transfers, started from its menus
    gui.py startup   OUT.jsonl [--reps 10]                 start-up time and memory at rest

Click positions are those of Orbit 0.7.0 in its default 1180x760 window on a 1400x900 screen."""
import argparse, hashlib, json, os, pathlib, random, re, shutil, subprocess, sys, time
from common import *

HOME, REMOTE, MOUNT = ROOT / "gui", ROOT / "remote/gui", pathlib.Path("/00-bench")
ORBIT = os.environ.get("ORBIT", "/usr/local/bin/orbit")
DEVNULL = dict(stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def orbit_home(profiles):
    """New home folder: one saved connection, history question already answered."""
    shutil.rmtree(HOME, ignore_errors=True)
    conf = HOME / ".config/com.orbit.app"
    for d in (conf, HOME / ".ssh", HOME / ".cache", HOME / ".local"):
        d.mkdir(parents=True)
    (conf / "connections.json").write_text(json.dumps(profiles))
    (conf / "history_settings.json").write_text('{"enabled": false, "maxEntries": 100}')
    shutil.copy(ROOT / "run/id", HOME / ".ssh/id")
    key = " ".join((ROOT / "run/hostkey.pub").read_text().split()[:2])
    (HOME / ".ssh/known_hosts").write_text(
        "".join(f"[127.0.0.1]:{2200 + r} {key}\n" for r in (0, 30, 100)))
    (HOME / ".ssh/id").chmod(0o600)
    (HOME / ".ssh").chmod(0o700)
    (HOME / ".cache").chmod(0o700)
    subprocess.run(["chown", "-R", "bench:", HOME], check=True)


def profile(proto, rtt, bucket):
    common = {"id": f"bench-{proto}", "name": f"{proto} {rtt} ms", "type": proto}
    if proto == "s3":
        return {**common, "endpoint": f"http://127.0.0.1:{9000 + rtt}", "bucket": bucket,
                "region": "us-east-1", "accessKey": "orbit-access"}
    return {**common, "host": "127.0.0.1", "port": 2200 + rtt, "username": "bench",
            "authType": "key", "keyPath": str(HOME / ".ssh/id")}


def start_orbit():
    dbus = (ROOT / "run/dbus").read_text().strip()
    return subprocess.Popen(as_bench([ORBIT], HOME, DBUS_SESSION_BUS_ADDRESS=dbus), **DEVNULL)


def stop(p):
    for pid in tree(p.pid):
        subprocess.run(["kill", str(pid)], stderr=subprocess.DEVNULL)
    try:
        p.wait(5)
    except subprocess.TimeoutExpired:
        p.kill(); p.wait()


def click(x, y, button=1, repeat=1):
    xdo("mousemove", x, y, "click", "--repeat", repeat, "--delay", 80, button)


def shot(path):
    subprocess.run(["import", "-window", "root", str(path)], env={**os.environ, "DISPLAY": DISPLAY})


def digest(path):
    files = sorted(path.iterdir()) if path.is_dir() else [path]
    h = hashlib.sha256()
    for f in files:
        h.update(f.name.encode() + hashlib.sha256(f.read_bytes()).digest())
    return h.hexdigest()


def rclone(*args):
    env = {k: v for k, v in os.environ.items() if not k.lower().endswith("_proxy")}
    env |= dict(RCLONE_CONFIG="/dev/null", RCLONE_CONFIG_R_TYPE="s3", RCLONE_CONFIG_R_PROVIDER="SeaweedFS",
                RCLONE_CONFIG_R_ACCESS_KEY_ID="orbit-access", RCLONE_CONFIG_R_REGION="us-east-1",
                RCLONE_CONFIG_R_SECRET_ACCESS_KEY="orbit-secret",
                RCLONE_CONFIG_R_ENDPOINT="http://127.0.0.1:9000")
    return subprocess.run([os.environ["RCLONE"], *map(str, args)], env=env, capture_output=True, text=True)


def transfer(proto, data, rtt, direction, screenshot=None):
    up, src = direction == "up", ROOT / "src" / data
    names = {f.name for f in src.iterdir()} if src.is_dir() else {data}
    orbit_home([profile(proto, rtt, "bench-gui")])
    shutil.rmtree(REMOTE, ignore_errors=True)
    REMOTE.mkdir(parents=True)
    MOUNT.mkdir(exist_ok=True)
    subprocess.run(["umount", "-q", MOUNT])
    subprocess.run(["mount", "--bind", REMOTE, MOUNT], check=True)
    if proto == "s3":
        rclone("purge", "R:bench-gui"); rclone("mkdir", "R:bench-gui")
    if up or proto == "sftp":
        subprocess.run(["cp", "-r", src, HOME if up else REMOTE], check=True)
    else:
        rclone("copyto", src, f"R:bench-gui/{data}")
    subprocess.run(["chown", "-R", "bench:", HOME, REMOTE], check=True)

    p = start_orbit()
    try:
        wait_window("^Orbit$")
        time.sleep(4 + rtt / 25)
        if proto == "sftp":  # /00-bench is the first folder of the server
            click(402, 173, repeat=2); time.sleep(1.5 + rtt / 50)
        xdo("key", "ctrl+b"); time.sleep(1.5)
        # The only entry after the four hidden folders / the only entry of the remote pane.
        x, y = (430, 469) if up else (900, 257 if proto == "sftp" else 208)
        click(x, y, 3); time.sleep(1.2)
        if screenshot:
            shot(screenshot)
        mon = Monitor(p.pid, 0.2)
        t = time.perf_counter()
        # "Send to remote" / "Download to local folder" in the menu of the entry
        click(x + 77, y + (19 if src.is_dir() else 50 if up else 78))
        if proto == "s3" and up:
            done = lambda: f"{src.stat().st_size};{data}" in rclone("lsf", "--format", "sp", "R:bench-gui").stdout
        else:
            dest = (REMOTE if up else HOME) / data
            if src.is_dir():
                done = lambda: dest.is_dir() and len(names.intersection(os.listdir(dest))) == len(names)
            else:
                done = dest.exists  # final name: given by a rename once complete
        curve, last = [], 0
        while not done():
            now = time.perf_counter() - t
            if src.is_dir() and now - last >= 5 and dest.is_dir():
                curve.append((round(now, 1), len(names.intersection(os.listdir(dest))))); last = now
            if now > 600:
                raise TimeoutError
            time.sleep(0.03)
        dt = time.perf_counter() - t
        first = dict(mon.first)
        cpu, pss, detail = mon.finish()
        by = {}
        for pid, v in mon.last.items():
            by[mon_name(pid)] = round(by.get(mon_name(pid), 0) + v - first.get(pid, 0), 2)
    finally:
        stop(p)
    if proto == "s3" and up:
        rclone("copyto", f"R:bench-gui/{data}", REMOTE / data)
    if digest((REMOTE if up else HOME) / data) != digest(src):
        raise RuntimeError("integrity check failed")
    return dict(seconds=round(dt, 3), files=len(names), cpu_s=cpu, cpu_detail=by, peak_pss_mib=pss,
                pss_detail=detail, curve=curve, sha256_ok=True)


_names = {}
def mon_name(pid):
    n = name(pid)
    if n != "?":
        _names[pid] = n
    return _names.get(pid, "?")


def frame():
    raw = subprocess.run(["xwd", "-root", "-silent"], env={**os.environ, "DISPLAY": DISPLAY},
                         capture_output=True).stdout
    return raw[-1400 * 900 * 4::44]  # one byte every 11 pixels


def startup(app, cold):
    """Window shown, then last visible change of the screen; memory 10 s later."""
    if app == "orbit":
        orbit_home([])
    else:
        fz_config()
    if app == "orbit" and not cold or app == "filezilla" and not cold:  # fill the caches of the new profile
        p = start_orbit() if app == "orbit" else subprocess.Popen(as_bench(["filezilla"], FZ_HOME), **DEVNULL)
        time.sleep(4); stop(p); time.sleep(0.5)
    if cold:
        subprocess.run(["sync"])
        pathlib.Path("/proc/sys/vm/drop_caches").write_text("3")
        frame(); xdo("getmouselocation")  # reload the measuring tools themselves
    frames = []
    t = time.perf_counter()
    p = start_orbit() if app == "orbit" else subprocess.Popen(as_bench(["filezilla"], FZ_HOME), **DEVNULL)
    try:
        while (now := time.perf_counter() - t) < (12 if cold else 5):
            frames.append((now, frame()))
        blank, final = frames[0][1], frames[-1][1]
        diff = lambda a, b: sum(x != y for x, y in zip(a, b)) / len(a)
        window = next(s for s, f in frames if diff(f, blank) > 0.05)
        ready = next(s for s, f in frames if diff(f, final) < 0.005)
        time.sleep(10)
        c0 = {q: cpu_s(q) for q in tree(p.pid)}
        time.sleep(5)
        idle = sum(cpu_s(q) - v for q, v in c0.items()) / 5
        detail = {}
        for q in tree(p.pid):
            detail[name(q)] = round(detail.get(name(q), 0) + pss_kib(q) / 1024, 1)
        return dict(window_s=round(window, 3), ready_s=round(ready, 3), frames=len(frames),
                    idle_pss_mib=round(sum(detail.values()), 1), pss_detail=detail,
                    idle_cpu_pct=round(idle * 100, 1))
    finally:
        stop(p)


GUI = [("sftp", "big-1024.bin", 0), ("sftp", "big-256.bin", 100), ("sftp", "small-5000", 0),
       ("sftp", "small-1000", 0), ("sftp", "small-300", 0),
       ("s3", "big-1024.bin", 0), ("s3", "big-256.bin", 100)]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("what", choices=["transfers", "startup"])
    ap.add_argument("out")
    ap.add_argument("--reps", type=int, default=3)
    ap.add_argument("--only", default=".")
    ap.add_argument("--screenshot")
    a = ap.parse_args()
    out, rng = pathlib.Path(a.out), random.Random(42)
    seen = {json.loads(l)["id"] for l in out.open()} if out.exists() else set()
    if a.what == "transfers":
        plan = [(*s, d) for s in GUI for d in ("up", "down")]
        run = lambda s: transfer(*s, a.screenshot)
    else:
        plan = [(app, mode) for app in ("orbit", "filezilla") for mode in ("warm", "cold")]
        run = lambda s: startup(s[0], s[1] == "cold")
    failures = 0
    for rep in range(1, a.reps + 1):
        for s in rng.sample(plan, len(plan)):
            key = " ".join(map(str, s))
            if f"{key} #{rep}" in seen or not re.search(a.only, key):
                continue
            try:
                row = dict(id=f"{key} #{rep}", scenario=s, rep=rep, **run(s))
            except Exception as e:
                failures += 1
                print("FAILED", key, rep, repr(e), flush=True)
                shot(ROOT / "log/failure.png")
                continue
            with out.open("a") as f:
                f.write(json.dumps(row) + "\n")
            print(json.dumps(row)[:330], flush=True)
    sys.exit(failures > 0)


if __name__ == "__main__":
    main()
