#!/bin/sh
set -e
[ -f src/greet.js ] || exit 1
[ -f test/greet.test.js ] || exit 1
node --test test/greet.test.js >/dev/null 2>&1 || exit 1
