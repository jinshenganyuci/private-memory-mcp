#!/usr/bin/env bash
# On Debian, set PM_URL to the isolated HTTPS /mcp endpoint and PM_ACCESS
# to its protected credential directory (token and server.crt). A synthetic
# PM_QUERY and PM_EXPECT_MATCH=1 can assert that a seeded fixture is found.
set +x
set -euo pipefail

fail() { printf '%s\n' "$1" >&2; exit 2; }

: "${PM_URL:?Set PM_URL to the test HTTPS /mcp URL}"
: "${PM_ACCESS:?Set PM_ACCESS to the test credential directory}"
script_dir=$(dirname -- "$(realpath -e -- "${BASH_SOURCE[0]}")")
task_root=$(realpath -e -- "${PM_TASK_ROOT:?Specify a dedicated test directory}")
[[ -d "$task_root" && "$task_root" != / ]] || fail 'Use a dedicated test directory.'
access=$(realpath -e -- "$PM_ACCESS")
[[ -d "$access" && "$access" == "$task_root"/* && "$access" != *,* && "$script_dir" != *,* ]] \
  || fail 'Use the private credential directory inside this task.'
for file in token server.crt; do
  [[ -f "$access/$file" && ! -L "$access/$file" && -r "$access/$file" ]] \
    || fail 'PM_ACCESS must contain readable regular token and server.crt files.'
done
mode=$(stat --format=%a -- "$access/token")
(( (8#$mode & 077) == 0 )) || fail 'The token file must be private to its owner.'
[[ -f "$script_dir/hermes-probe.py" && ! -L "$script_dir/hermes-probe.py" ]] \
  || fail 'Keep hermes-probe.py next to hermes-probe.sh.'

image="${PM_HERMES_IMAGE:-nousresearch/hermes-agent:stable}"
image_id=$(docker image inspect --format '{{.Id}}' "$image")
[[ "$image_id" =~ ^sha256:[0-9a-f]{64}$ ]] || fail 'Could not identify the local Hermes image.'
uid=$(id -u)
gid=$(id -g)
task_id="${task_root##*/}"
name="private-memory-hermes-probe-$$-$RANDOM-$RANDOM"
export PM_URL
export PM_QUERY="${PM_QUERY:-私人记忆库Hermes验收样例}"
export PM_EXPECT_MATCH="${PM_EXPECT_MATCH:-0}"

exec docker run --rm --init --pull=never --name "$name" \
  --label "buildlab.task=$task_id" --label buildlab.purpose=private-memory-hermes-probe \
  --network bridge --read-only --cap-drop ALL --security-opt no-new-privileges \
  --user "$uid:$gid" --log-driver none \
  --tmpfs "/opt/data:rw,nosuid,nodev,noexec,mode=0700,uid=$uid,gid=$gid" \
  --tmpfs "/tmp:rw,nosuid,nodev,noexec,mode=1777" \
  --env HOME=/opt/data --env HERMES_HOME=/opt/data/.hermes \
  --env PM_URL --env PM_QUERY --env PM_EXPECT_MATCH \
  --mount "type=bind,src=$script_dir/hermes-probe.py,dst=/probe.py,readonly" \
  --mount "type=bind,src=$access/token,dst=/probe-token,readonly" \
  --mount "type=bind,src=$access/server.crt,dst=/probe-server.crt,readonly" \
  --entrypoint /opt/hermes/.venv/bin/python3 "$image_id" -IB /probe.py
