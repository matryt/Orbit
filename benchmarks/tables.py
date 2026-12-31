"""Prints the Markdown tables of the report from results/*.jsonl. Median [min - max]."""
import json, pathlib, statistics as st
R = pathlib.Path(__file__).parent / "results"


def load(name):
    p = R / name
    return [json.loads(l) for l in p.open()] if p.exists() else []


def cell(v, d=1):
    return f"{st.median(v):.{d}f} [{min(v):.{d}f} - {max(v):.{d}f}]" if v else "-"


def table(head, rows):
    print("| " + " | ".join(head) + " |\n|" + "---|" * len(head))
    for r in rows:
        print("| " + " | ".join(map(str, r)) + " |")
    print()


def group(rows, key):
    g = {}
    for r in rows:
        g.setdefault(key(r), []).append(r)
    return g


mibs = lambda r: r["bytes"] / r["seconds"] / 2**20
ORDER = ["orbit", "filezilla", "sftp", "rclone-1", "rclone"]
cli = load("cli.jsonl")
g = group(cli, lambda r: (r["proto"], r["data"], r["rtt"], r["dir"], r["client"]))
scen = list(dict.fromkeys(k[:3] for k in g))
scen.sort(key=lambda s: (s[0] != "sftp", s[1][:3], s[2]))
for title, f, d in (("Débit (Mio/s, ou fichiers/s pour small-*)", None, 1),
                    ("Durée totale (s)", lambda r: r["seconds"], 2),
                    ("CPU (s)", lambda r: r["cpu_s"], 2),
                    ("Pic de RAM (Mio, PSS)", lambda r: r["peak_pss_mib"], 0)):
    print(f"### {title}\n")
    rows = []
    for s in scen:
        for direction in ("up", "down"):
            fn = f or ((lambda r: r["files"] / r["seconds"]) if s[1].startswith("small") else mibs)
            row = [s[0], s[1], f"{s[2]} ms", {"up": "envoi", "down": "récep."}[direction]]
            row += [cell([fn(r) for r in g.get((*s, direction, c), [])], d) for c in ORDER]
            rows.append(row)
    table(["Protocole", "Données", "Latence", "Sens", *ORDER], rows)
print("Répétitions par case :", sorted({len(v) for v in g.values()}), "- exécutions :", len(cli), "\n")

print("### Prototypes (Mio/s)\n")
p = group(load("proto.jsonl"), lambda r: tuple(r["scenario"]))
for proto in ("sftp", "s3"):
    variants = list(dict.fromkeys(k[3] for k in p if k[0] == proto))
    first = {"today": -2, "same settings": -1}
    variants.sort(key=lambda v: (first.get(v, 0), int(v.split()[0]) if v[0].isdigit() else 0, v))
    table([proto, *(f"{r} ms {'envoi' if d == 'up' else 'récep.'}" for d in ("up", "down") for r in (0, 30, 100))],
          [[v, *(cell([mibs(r) for r in p.get((proto, r_, d, v), [])]) for d in ("up", "down") for r_ in (0, 30, 100))]
           for v in variants])

print("### Interface réelle d'Orbit\n")
rows = []
for k, v in sorted(group(load("gui.jsonl"), lambda r: tuple(r["scenario"])).items(), key=str):
    size = {"big-1024.bin": 1024, "big-256.bin": 256}.get(k[1])
    rows.append([*k, len(v), cell([r["seconds"] for r in v], 2),
                 cell([(size or r["files"]) / r["seconds"] for r in v]),
                 cell([r["cpu_s"] for r in v]), cell([r["peak_pss_mib"] for r in v], 0),
                 " + ".join(f"{n} {st.median(r['pss_detail'].get(n, 0) for r in v):.0f}" for n in v[0]["pss_detail"])])
table(["Protocole", "Données", "Latence", "Sens", "n", "Durée (s)", "Mio/s ou fichiers/s", "CPU (s)", "Pic PSS (Mio)", "Détail PSS"], rows)

print("### Démarrage et repos\n")
rows = []
for k, v in sorted(group(load("startup.jsonl"), lambda r: tuple(r["scenario"])).items()):
    rows.append([*k, len(v), cell([r["window_s"] for r in v], 2), cell([r["ready_s"] for r in v], 2),
                 cell([r["idle_pss_mib"] for r in v], 0), cell([r["idle_cpu_pct"] for r in v]),
                 " + ".join(f"{n} {m:.0f}" for n, m in v[0]["pss_detail"].items())])
table(["Application", "Démarrage", "n", "Fenêtre (s)", "Interface affichée (s)", "RAM au repos (Mio)", "CPU au repos (%)", "Détail"], rows)
