#!/bin/bash
# Replays the whole campaign (about 1 h 30). Run as root, after `servers.sh start`.
# CPU-bound measurements run alone. Those limited by the simulated latency run side by side:
# together they use a fraction of the processor (see "Contrôles" in the report).
set -uo pipefail
cd "$(dirname "$0")"; source ./env.sh
mkdir -p results; T=$BENCH_ROOT/run
steps=${*:-cli latency proto gui startup extra}
./gui-session.sh ":77 :78 :79 :80"
lane() { BENCH_DISPLAY=$1 python3 bench.py "$T/lane-$2.jsonl" --only "$3" > "$BENCH_ROOT/log/lane-$2.log" 2>&1; }
for step in $steps; do case $step in
  cli) python3 bench.py results/cli.jsonl --only ' 0 (up|down)' ;;
  latency)
    lane :77 big30 'sftp big.* 30 ' & lane :78 big100 'sftp big.* 100 ' &
    lane :79 small30 'sftp small.* 30 ' & lane :80 small100 'sftp small.* 100 ' &
    wait $(jobs -p)
    cat "$T"/lane-*.jsonl >> results/cli.jsonl; rm "$T"/lane-*.jsonl
    python3 bench.py results/cli.jsonl --only 's3 .* (30|100) ' ;;  # fast enough to need the processor
  proto)
    python3 proto.py results/proto.jsonl --only '\| 0 \||s3'
    python3 proto.py "$T/p-sftp.jsonl" --only 'sftp \| 30' &
    python3 proto.py "$T/p-sftp100.jsonl" --reps 3 --only 'sftp \\| 100' &
    wait $(jobs -p); cat "$T"/p-*.jsonl >> results/proto.jsonl; rm "$T"/p-*.jsonl ;;
  gui) BENCH_DISPLAY=:78 python3 gui.py transfers results/gui.jsonl ;;
  startup) BENCH_DISPLAY=:78 python3 gui.py startup results/startup.jsonl --reps 5 ;;
  extra)
    BENCH_DISPLAY=:78 python3 diagnose.py > results/diagnose.jsonl
    python3 small_files.py > results/small_files.jsonl
    python3 bench.py results/control.jsonl --reps 1 --only 'sftp .* 30 ' ;;
esac; done
