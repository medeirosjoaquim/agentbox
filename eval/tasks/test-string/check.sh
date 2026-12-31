#!/bin/sh
set -e
[ -f test/str.test.js ] || exit 1
node --test test/str.test.js >/dev/null 2>&1 || exit 1
[ "$(grep -c '^test(' test/str.test.js)" -ge 2 ] || exit 1
