#!/bin/sh
set -e
[ "$(node sum.js 2 3)" = "5" ] && [ "$(node sum.js -4 10)" = "6" ]
