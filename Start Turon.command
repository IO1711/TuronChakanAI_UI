#!/bin/bash
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
cd -P "$(dirname "$0")"
umask 077
printf '\n  Turon Library\n\n'

if [[ "$(uname -m)" != arm64 && "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" != 1 ]]; then
  echo "This download requires a Mac with Apple silicon (M1 or later)."
  exit 1
fi
if [[ ! -f portable/server/main.mjs || ! -f portable/web/index.html || ! -f portable/runtime/node.tar.xz ]]; then
  echo "Please unzip the entire download and keep Start Turon.command in its original folder."
  exit 1
fi

mkdir -p .turon/runtime || { echo "Move the entire folder to a writable location, such as Documents."; exit 1; }
runtime=.turon/runtime/node
expected=$(cat portable/runtime/node.sha256)
matches() {
  [[ "$(shasum -a 256 "$1" | cut -d ' ' -f 1)" == "$expected" ]]
}

if [[ ! -x "$runtime" ]] || ! matches "$runtime"; then
  echo "Preparing Turon for this Mac…"
  temporary=$(mktemp .turon/runtime/node.XXXXXXXX)
  trap 'rm -f "$temporary"' EXIT
  tar -xOf portable/runtime/node.tar.xz node > "$temporary"
  chmod 700 "$temporary"
  if ! matches "$temporary" || ! codesign --verify --strict "$temporary"; then
    echo "Could not verify the bundled runtime. Please download a fresh copy of Turon."
    exit 1
  fi
  mv -f "$temporary" "$runtime"
  trap - EXIT
fi

exec "$runtime" portable/server/main.mjs
