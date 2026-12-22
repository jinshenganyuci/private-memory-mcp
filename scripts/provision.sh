#!/usr/bin/env bash
# Run once as root inside a NEW Compose directory. Keep access files outside this directory.
set +x
set -euo pipefail
umask 077
ip=$1; port=$2; access=$3; uid=${PM_UID:-24378}
[[ $EUID = 0 && -f compose.yaml && $access = /* && $ip =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ && $uid =~ ^[1-9][0-9]{3,6}$ && $port =~ ^[1-9][0-9]{3,4}$ && $port -lt 65536 ]]
for p in .env secrets backups data "$access"; do
  if [[ -e $p || -L $p ]]; then printf '已存在 %s，终止初始化\n' "$p" >&2; exit 1; fi
done
mkdir -m 700 secrets data backups "$access"
openssl rand -hex 32 | tr -d '\n' > "$access/token"
sha256sum < "$access/token" | cut -d' ' -f1 > secrets/token.sha256
openssl rand 32 > secrets/vault.key
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -sha256 -nodes -days 365 \
  -subj "/CN=$ip" -addext "subjectAltName=IP:$ip,IP:127.0.0.1" \
  -addext 'extendedKeyUsage=serverAuth' -addext 'basicConstraints=critical,CA:FALSE' \
  -keyout secrets/server.key -out secrets/server.crt
cp secrets/server.crt "$access/server.crt"
cp secrets/vault.key "$access/recovery.key"
chmod 600 secrets/* "$access"/*
chown "$uid:$uid" secrets secrets/* data backups
printf 'PM_HOST=%s\nPM_PORT=%s\nPM_UID=%s\n' "$ip" "$port" "$uid" > .env
openssl x509 -in "$access/server.crt" -noout -fingerprint -sha256
