#!/bin/sh
set -e
[ "$(node -e 'console.log(require("./src/sort").sort([3, 1, 2]).join(","))')" = "1,2,3" ] || exit 1
[ -f test/sort.test.js ] || exit 1
node --test test/sort.test.js >/dev/null 2>&1 || exit 1
