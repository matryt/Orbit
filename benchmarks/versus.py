"""Orbit against FileZilla, both in their real interface, on the same machine and in turn.

    versus.py OUT.jsonl [--reps 3] [--only REGEX]

Small files: FileZilla is measured with 3 and 8 simultaneous transfers, Orbit with its default (8).
FileZilla's time includes opening its connections, Orbit is already connected to show the folders.
Every transferred file is checked with SHA-256. Ends with the medians of OUT.jsonl."""
import argparse, json, pathlib, re, statistics as st, sys
import bench, gui

SCENARIOS = [("small-5000", 0), ("small-300", 30), ("big-1024.bin", 0), ("big-256.bin", 30), ("big-256.bin", 100)]


def measure(client, data, rtt, direction):
    if client == "orbit":
        r = gui.transfer("sftp", data, rtt, direction)
        return r["seconds"], r["cpu_s"], r["peak_pss_mib"]
    return bench.one("sftp", data, rtt, direction, "filezilla", int(client.split("-")[1]))[:3]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out", type=pathlib.Path)
    ap.add_argument("--reps", type=int, default=3)
    ap.add_argument("--only", default=".")
    a = ap.parse_args()
    failures = 0
    for rep in range(1, a.reps + 1):
        for data, rtt in SCENARIOS:
            clients = ["orbit", "filezilla-3"] + ["filezilla-8"] * data.startswith("small")
            first = (rep - 1) % len(clients)  # each one goes first in turn
            for direction in ("up", "down"):
                for client in clients[first:] + clients[:first]:
                    key = f"{data} {rtt} {direction} {client}"
                    if not re.search(a.only, key):
                        continue
                    try:
                        seconds, cpu, pss = measure(client, data, rtt, direction)
                    except Exception as e:
                        failures += 1
                        print("FAILED", key, rep, repr(e), flush=True)
                        continue
                    # The number in the name is the number of files, or the size in MiB.
                    rate = round(int(re.search(r"\d+", data)[0]) / seconds, 1)
                    row = dict(data=data, rtt=rtt, dir=direction, client=client, rep=rep,
                               seconds=round(seconds, 3), rate=rate, cpu_s=cpu, peak_pss_mib=pss)
                    with a.out.open("a") as f:
                        f.write(json.dumps(row) + "\n")
                    print(f"{key} #{rep}: {rate}", flush=True)
    groups = {}
    for r in map(json.loads, a.out.open()):
        groups.setdefault((r["data"], r["rtt"], r["dir"], r["client"]), []).append(r)
    print("\nMedians: files/s or MiB/s [min - max], peak memory in MiB")
    for key, rows in groups.items():
        rates = [r["rate"] for r in rows]
        print(*key, f"{st.median(rates)} [{min(rates)} - {max(rates)}]",
              round(st.median(r["peak_pss_mib"] for r in rows)), f"({len(rows)} runs)")
    sys.exit(failures > 0)


if __name__ == "__main__":
    main()
