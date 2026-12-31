# Shared settings, sourced by the other scripts. Everything lives outside the repository.
export BENCH_ROOT=${BENCH_ROOT:-/mnt/orbit-bench}
export BENCH_USER=bench BENCH_PASSWORD=bench-password
export BENCH_DISPLAY=:77
export RCLONE=${RCLONE:-rclone-1.76.1}
# Port of each round-trip time: 0 ms is a direct connection, the others go through relay.rs.
export SFTP_PORT=2200 S3_PORT=9000
BENCH_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
export BENCH_DIR
