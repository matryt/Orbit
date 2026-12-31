"""Round trips per small file, by number of simultaneous transfers on Orbit's single SSH connection.
Uses Orbit's real provider on 100 files. One JSON line per run on standard output."""
import json, shutil, subprocess, sys, time
from common import *
from bench import ENV, HARNESS, check, cli_run
relay, src = ROOT / "run/relay-check", ROOT / "src/small-100"
subprocess.run(["rustc", "--edition", "2024", "-O", os.environ["BENCH_DIR"] + "/relay.rs", "-o", relay], check=True)
def runs(case):
    rtt, parallel, ack, port = case
    p = subprocess.Popen([relay, str(port), "2200", str(rtt), ack]); time.sleep(.3)
    for rep in range(1, 4):
        for up in (True, False):
            here, there = ROOT / f"dst/s{port}", ROOT / f"remote/s{port}"
            for d in (here, there):
                shutil.rmtree(d, ignore_errors=True); d.mkdir()
            shutil.chown(there, "bench", "bench")
            args = [src, there / "x"] if up else [here / "x", f"{src}/"]
            t = cli_run([HARNESS, "sftp", port, "up" if up else "down", *args, parallel], ENV)[4]["transfer_s"]
            check("small-100", (there if up else here) / "x")
            print(json.dumps(dict(rtt=rtt, parallel=parallel, ack=ack, dir="up" if up else "down", rep=rep,
                files_per_s=round(100 / t, 1), rtt_per_file=round(t * parallel * 10 / rtt, 1))), flush=True)
    p.kill()
cases = [(r, n, a) for r in (30, 100) for n in (1, 3, 8) for a in ("normal", "quickack")]
threads = [threading.Thread(target=runs, args=((*c, 2600 + i),)) for i, c in enumerate(cases)]
[t.start() for t in threads]; [t.join() for t in threads]
