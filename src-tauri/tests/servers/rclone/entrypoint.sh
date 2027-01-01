#!/bin/sh
# Encrypts files with rclone itself (default `crypt` settings), then serves the encrypted
# bucket over S3: the tests check that Orbit reads what rclone really writes.
set -e

data=${1:-/data}
port=${2:-8333}
bucket=$data/orbit-crypt
mkdir -p "$bucket"

RCLONE_CONFIG_CRYPT_TYPE=crypt
RCLONE_CONFIG_CRYPT_REMOTE=$bucket
RCLONE_CONFIG_CRYPT_PASSWORD=$(rclone obscure 'correct horse')
RCLONE_CONFIG_CRYPT_PASSWORD2=$(rclone obscure 'sel de mer')
export RCLONE_CONFIG_CRYPT_TYPE RCLONE_CONFIG_CRYPT_REMOTE
export RCLONE_CONFIG_CRYPT_PASSWORD RCLONE_CONFIG_CRYPT_PASSWORD2

# zeros <size> <path>: sizes around the 64 KiB blocks of the format.
zeros() {
  head -c "$1" /dev/zero | rclone rcat "crypt:$2"
}

printf 'Bonjour Orbit !\n' | rclone rcat crypt:hello.txt
zeros 0 sizes/0
zeros 1 sizes/1
zeros 65535 sizes/65535
zeros 65536 sizes/65536
zeros 65537 sizes/65537
zeros 131072 sizes/131072
# About 22 MB, every line different: a block out of place cannot go unnoticed.
seq 1 3000000 | rclone rcat "crypt:été 2024/sub folder/big.txt"
printf 'not encrypted' > "$bucket/stray.txt"
# Encrypted folder whose only file is not encrypted.
strays=$bucket/$(rclone cryptdecode --reverse crypt: strays | awk '{print $2}')
mkdir -p "$strays"
printf 'not encrypted' > "$strays/stray.txt"

exec rclone serve s3 "$data" --addr "0.0.0.0:$port" --auth-key orbit-access,orbit-secret
