#!/bin/sh
set -e
[ -f test/cart.test.js ] || exit 1
node --test test/cart.test.js >/dev/null 2>&1 || exit 1
grep -q fixture test/cart.test.js || exit 1
[ "$(grep -c '^test(' test/cart.test.js)" -ge 3 ] || exit 1
