#!/bin/sh
set -e

out="$(node src/board.js)" || exit 1
[ "$(echo "$out" | head -1)" = "| Author | Title |" ] || exit 1
[ "$(echo "$out" | grep -c '^| coder-1 |')" = 1 ] || exit 1
[ "$(echo "$out" | grep -c '^| ')" = 5 ] || exit 1
[ "$(echo "$out" | sed -n 3p | cut -d'|' -f2 | tr -d ' ')" = coder-1 ] || exit 1
