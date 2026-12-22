#!/usr/bin/env bash
set -euo pipefail
[[ -f Dockerfile && -f package-lock.json ]]
docker buildx build --platform linux/amd64 --load -t "${PM_IMAGE:-private-memory-mcp:1.0.1}" .
