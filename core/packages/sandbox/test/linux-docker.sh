#!/bin/sh
# Run the sandbox and egress tests (the Linux escape corpus and the Landlock tests included) in
# Docker, from any machine with Docker, on the host's own architecture (nothing runs emulated).
# The repository is copied into the container so the host's node_modules stay untouched; the
# Landlock helper is built for both Linux targets (the image's gcc for this one, Debian's cross
# compiler for the other); the tests run as the image's unprivileged `node` user, like CI's
# runner, with the sandbox and Landlock both required. `timeout` ends a hung run, and --rm
# removes the container either way.
#
# Usage: sh core/packages/sandbox/test/linux-docker.sh   (from the repository root)
# SPDX-License-Identifier: Apache-2.0
set -eu
image="${MERMAIDE_DOCKER_IMAGE:-node:24.21.0-bookworm}"
docker run --rm --privileged -v "$PWD":/src:ro "$image" timeout --kill-after=30 600 sh -euc '
  case "$(dpkg --print-architecture)" in
    arm64) cross="gcc-x86-64-linux-gnu libc6-dev-amd64-cross" ;;
    amd64) cross="gcc-aarch64-linux-gnu libc6-dev-arm64-cross" ;;
    *) cross="" ;;
  esac
  apt-get update -qq >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends bubblewrap python3 $cross >/dev/null
  mkdir /work && chown node:node /work
  tar -C /src --exclude=node_modules --exclude=.git --exclude=dist -cf - . | su node -c "tar -C /work -xf -"
  su node -c "cd /work && npm ci --ignore-scripts --no-audit --no-fund >/dev/null && MERMAIDE_LANDLOCK_TARGETS=all npm run build:core --silent && bwrap --version && MERMAIDE_SANDBOX_REQUIRED=1 MERMAIDE_LANDLOCK_REQUIRED=1 npx vitest run core/packages/sandbox core/packages/egress --maxWorkers=6"
'
