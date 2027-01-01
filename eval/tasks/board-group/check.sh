#!/bin/sh
set -e
out="$(node src/board.js)" || exit 1
expected='# coder-1
- The schema has no migrations
# coder-2
- Keep PRs small
- Use pnpm, not npm
# reviewer-1
- Run the tests twice'
[ "$out" = "$expected" ] || { echo "$out"; exit 1; }
