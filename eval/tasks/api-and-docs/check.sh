#!/bin/sh
set -e
[ "$(node api.js 2 3)" = "5 6" ]
grep -q '^# API' docs.md && grep -q 'add(a, b)' docs.md && grep -q 'mul(a, b)' docs.md
