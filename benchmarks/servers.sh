#!/bin/bash
# Starts (or stops) everything the measurements need. Run as root on a disposable machine:
# it creates a local account `bench` with a public password, reachable from 127.0.0.1 only.
#   servers.sh start | stop
set -euo pipefail
source "$(dirname "$0")/env.sh"
R=$BENCH_ROOT
stop() {
  for f in "$R"/run/*.pid; do [ -f "$f" ] && kill "$(cat "$f")" 2>/dev/null; rm -f "$f"; done || true
  docker rm -f orbit-bench-s3 >/dev/null 2>&1 || true
}
if [ "${1:-start}" = stop ]; then stop; exit; fi

id bench >/dev/null 2>&1 || useradd -m -s /bin/bash bench
echo "bench:$BENCH_PASSWORD" | chpasswd
# Files on tmpfs: the disk is not what is being compared.
mkdir -p "$R"; mountpoint -q "$R" || mount -t tmpfs -o size=9g tmpfs "$R"
stop
mkdir -p "$R"/{run,src,remote,dst,s3,log}; chmod 755 "$R"; chown bench: "$R"/{remote,dst}

[ -f "$R/run/hostkey" ] || ssh-keygen -q -t ed25519 -N '' -f "$R/run/hostkey"
[ -f "$R/run/id" ] || ssh-keygen -q -t ed25519 -N '' -f "$R/run/id"
install -d -o bench -g bench -m700 ~bench/.ssh
install -o bench -g bench -m600 "$R/run/id.pub" ~bench/.ssh/authorized_keys
mkdir -p /run/sshd
cat > "$R/run/sshd_config" <<C
Port $SFTP_PORT
ListenAddress 127.0.0.1
HostKey $R/run/hostkey
PidFile $R/run/sshd.pid
AllowUsers bench
PasswordAuthentication yes
UsePAM yes
LogLevel ${SSHD_LOG:-INFO}
Subsystem sftp /usr/lib/openssh/sftp-server
C
/usr/sbin/sshd -f "$R/run/sshd_config" -E "$R/log/sshd.log"

[ -x "$R/run/relay" ] || rustc --edition 2024 -O "$BENCH_DIR/relay.rs" -o "$R/run/relay"
for rtt in 30 100; do
  for base in $SFTP_PORT $S3_PORT; do
    nohup "$R/run/relay" $((base + rtt)) "$base" $rtt >/dev/null 2>&1 &
    echo $! > "$R/run/relay-$base-$rtt.pid"
  done
done

docker run -d --name orbit-bench-s3 --network host --tmpfs /data:size=6g \
  -v "$BENCH_DIR/../src-tauri/tests/servers/s3.json:/s3.json:ro" chrislusf/seaweedfs:4.59 \
  server -dir=/data -s3 -s3.port=$S3_PORT -s3.config=/s3.json -ip=127.0.0.1 -ip.bind=127.0.0.1 \
  -master.volumeSizeLimitMB=1024 -volume.max=40 >/dev/null
for _ in $(seq 60); do curl -fs "http://127.0.0.1:$S3_PORT/healthz" >/dev/null && break; sleep 1; done

python3 "$BENCH_DIR/dataset.py"
echo ready
