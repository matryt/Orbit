"""Creates the files to transfer (random content, fixed seed)."""
import os, pathlib, random
src = pathlib.Path(os.environ["BENCH_ROOT"]) / "src"
rng = random.Random(1)
for mib in (1024, 256):
    f = src / f"big-{mib}.bin"
    if not f.exists():
        with open(f, "wb") as out:
            for _ in range(mib // 16):
                out.write(rng.randbytes(16 << 20))
for count in (5000, 1000, 300, 100):
    d = src / f"small-{count}"
    if not d.exists():
        d.mkdir()
        for i in range(count):
            (d / f"file-{i:05}.bin").write_bytes(rng.randbytes(10_000))
os.system(f"chmod -R a+rX {src}")
