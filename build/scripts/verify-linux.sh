#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Run the packaged smoke with an actual systemd user manager and no runner credentials.
set -euo pipefail

: "${MERMAIDE_BUILD_ROOT:?Set the directory containing the Linux app and its matching remote server}"
build_root="$MERMAIDE_BUILD_ROOT"
arch="$(node -p 'process.arch')"
app="VSCode-linux-$arch"
server="vscode-reh-linux-$arch"
node_dir="$(dirname "$(command -v node)")"

test "$(uname -s)" = Linux
test -x /usr/sbin/sshd
test -d "$build_root/$app"
test -d "$build_root/$server"

fixture_user="mermaide-smoke-$$"
fixture_home="/home/$fixture_user"
fixture_uid=
created=false
as_fixture() { sudo -u "$fixture_user" -- "$@"; }
cleanup() {
  local status=$? name
  trap - EXIT
  set +e
  if "$created"; then
    if [[ -n "$fixture_uid" ]]; then
      sudo systemctl stop "user@$fixture_uid.service" || status=1
    fi
    while IFS= read -r name; do
      as_fixture cat "$fixture_home/build/$name" > "$build_root/$name" || status=1
    done < <(as_fixture find "$fixture_home/build" -maxdepth 1 -type f \
      \( -name 'network-*.json' -o -name 'app-*.log' -o -name 'screenshot-*.png' \) -printf '%f\n')
    sudo userdel --remove "$fixture_user" || status=1
  fi
  exit "$status"
}
trap cleanup EXIT

# An invalid password hash leaves local public-key authentication available to
# the fixture sshd. Both password and keyboard-interactive login are disabled.
test ! -e "$fixture_home"
test ! -L "$fixture_home"
sudo useradd --create-home --home-dir "$fixture_home" --shell /bin/bash --password '*' "$fixture_user"
created=true
fixture_uid="$(id -u "$fixture_user")"
sudo chmod 0700 "$fixture_home"
if [[ ! -d /run/sshd ]]; then
  sudo install -d -o root -g root -m 0755 /run/sshd
fi
as_fixture mkdir "$fixture_home/source" "$fixture_home/build"
# Keep Git credentials, local environment files, and native build caches out of the fixture.
tar -c --exclude='./.git' --exclude='.env*' --exclude='./build/output' -f - . \
  | as_fixture tar -xf - -C "$fixture_home/source"
tar -cf - -C "$build_root" "$app" "$server" | as_fixture tar -xf - -C "$fixture_home/build"

sudo systemctl start "user@$fixture_uid.service"
runtime="/run/user/$fixture_uid"
run_in_session() {
  as_fixture env -i HOME="$fixture_home" USER="$fixture_user" LOGNAME="$fixture_user" \
    PATH="$node_dir:/usr/bin:/bin" SHELL=/bin/bash LANG=C.UTF-8 CI="${CI:-}" \
    XDG_RUNTIME_DIR="$runtime" DBUS_SESSION_BUS_ADDRESS="unix:path=$runtime/bus" \
    MERMAIDE_BUILD_ROOT="$fixture_home/build" MERMAIDE_VERIFY_LINUX_USER="$fixture_user" "$@"
}
run_in_session systemctl --user show-environment >/dev/null
(
  # sudo inherits this accessible directory. The smoke itself runs in the isolated source copy.
  cd /
  # shellcheck disable=SC2016
  run_in_session bash -c 'cd "$HOME/source" && exec "$@"' smoke xvfb-run -a node build/scripts/verify-build.mjs
)
# Package the original output only after confirming the tested copy has identical bytes and links.
for bundle in "$app" "$server"; do
  sudo diff --recursive --quiet --no-dereference "$build_root/$bundle" "$fixture_home/build/$bundle"
done
