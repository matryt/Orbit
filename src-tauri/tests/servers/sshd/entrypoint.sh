#!/bin/sh
# Keys are generated on each start, so that no private key is committed. The tests download
# the client key over SFTP with the password account.
set -e

ssh-keygen -A

ssh_dir=/home/orbit/.ssh
mkdir -p "$ssh_dir"
[ -f "$ssh_dir/id_ed25519" ] || ssh-keygen -q -t ed25519 -N '' -f "$ssh_dir/id_ed25519"
cp "$ssh_dir/id_ed25519.pub" "$ssh_dir/authorized_keys"
chmod 700 "$ssh_dir"
chmod 600 "$ssh_dir/authorized_keys"
chown -R orbit:orbit "$ssh_dir"

# The tests connect in parallel and fail logins on purpose: lift the throttling meant for
# brute-force attacks.
exec /usr/sbin/sshd -D -e \
  -o PasswordAuthentication=yes \
  -o MaxStartups=100 \
  -o PerSourcePenalties=no \
  "$@"
