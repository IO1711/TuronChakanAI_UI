#!/bin/bash
# Maintainer only. Rebuild the small archive from the official Mac distribution.
set -euo pipefail
cd "$(dirname "$0")/.."
version=v24.24.0
package="node-$version-darwin-arm64"
sha=b44dda7ea8b483f634fc68905757ce3f75f20a52467d748a12dfc364eb605960
cache=.turon/build
archive="$cache/$package.tar.xz"
mkdir -p "$cache" portable/runtime
if [[ ! -f "$archive" ]]; then
  curl -fSL "https://nodejs.org/dist/$version/$package.tar.xz" -o "$archive"
fi
printf '%s  %s\n' "$sha" "$archive" | shasum -a 256 -c -
tar -xf "$archive" -C "$cache" "$package/bin/node" "$package/LICENSE"
bin="$cache/$package/bin"
codesign --verify --strict "$bin/node"
cp "$cache/$package/LICENSE" portable/runtime/LICENSE.txt
COPYFILE_DISABLE=1 tar --uid 0 --gid 0 --uname root --gname wheel -cJf portable/runtime/node.tar.xz -C "$bin" node
shasum -a 256 "$bin/node" | cut -d ' ' -f 1 > portable/runtime/node.sha256
