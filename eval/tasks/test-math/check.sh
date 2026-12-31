#!/bin/sh
set -e
[ -f test/math.test.js ] || exit 1
node --test test/math.test.js >/dev/null 2>&1 || exit 1
[ "$(grep -c '^test(' test/math.test.js)" -ge 2 ] || exit 1
