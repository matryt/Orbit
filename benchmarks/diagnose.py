"""Why is the interface slower than its own providers? Two experiments on Orbit's window.

frozen: WebKitWebProcess is stopped (SIGSTOP) during a 1 GiB SFTP transfer.
hidden: the window is minimised while 1,000 small files are sent, so nothing is drawn.
Prints the CPU time per thread of WebKitWebProcess."""
import json, os, signal, sys
import gui
from common import *

def web(root):
    return next(p for p in tree(root) if name(p).startswith("WebKitWeb"))

def threads(pid):
    out = {}
    for t in os.listdir(f"/proc/{pid}/task"):
        f = open(f"/proc/{pid}/task/{t}/stat").read()
        n = f[f.index("(") + 1:f.rindex(")")]
        v = f.rsplit(")", 1)[1].split()
        out[n] = out.get(n, 0) + (int(v[11]) + int(v[12])) / HZ
    return out

real_click, real_monitor = gui.click, gui.Monitor
for mode, data, direction in [(m, "big-1024.bin", d) for d in ("up", "down") for m in ("normal", "frozen")] + \
                             [(m, "small-1000", "up") for m in ("normal", "hidden")]:
    for rep in range(3):
        state = {}
        def monitor(pid, interval):
            state["web"], state["armed"] = web(pid), True
            state["t0"] = threads(state["web"])
            return real_monitor(pid, interval)
        def click(*a, **k):
            real_click(*a, **k)
            if state.pop("armed", False) and mode != "normal":
                time.sleep(0.1)  # lets the click reach the backend
                if mode == "frozen":
                    os.kill(state["web"], signal.SIGSTOP)
                else:
                    xdo("search", "--onlyvisible", "--name", "^Orbit$", "windowminimize")
        def stop(p, _stop=gui.stop.__wrapped__ if hasattr(gui.stop, "__wrapped__") else gui.stop):
            if mode == "frozen":
                os.kill(state["web"], signal.SIGCONT)
            now = threads(state["web"])
            d = {n: round(v - state["t0"].get(n, 0), 2) for n, v in now.items()}
            state["threads"] = dict(sorted(((n, v) for n, v in d.items() if v > .05), key=lambda x: -x[1])[:8])
            _stop(p)
        saved = gui.stop
        gui.click, gui.Monitor, gui.stop = click, monitor, stop
        try:
            r = gui.transfer("sftp", data, 0, direction)
        finally:
            gui.click, gui.Monitor, gui.stop = real_click, real_monitor, saved
        print(json.dumps(dict(mode=mode, data=data, dir=direction, seconds=r["seconds"],
                              cpu=r["cpu_detail"], web_threads=state["threads"])), flush=True)
