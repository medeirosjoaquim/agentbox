#!/bin/sh
set -e
out="$(node src/board.js)" || exit 1
echo "$out" | grep -q '^- The schema has no mi…: Delete hub.db after a change. (coder-1)' || exit 1
echo "$out" | grep -q '^- Use pnpm, not npm: The lockfile is pnpm. (coder-2)' || exit 1
[ "$(echo "$out" | grep -c '^- ')" = 4 ] || exit 1
