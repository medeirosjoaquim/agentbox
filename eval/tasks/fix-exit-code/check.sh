#!/bin/sh
set -e
node bin/check.js >/dev/null 2>&1 && exit 1
[ "$(node bin/check.js README.md)" = "ok README.md" ] || exit 1
