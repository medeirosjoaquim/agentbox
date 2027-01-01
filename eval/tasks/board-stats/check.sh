#!/bin/sh
set -e
[ "$(node src/board.js | head -1)" = "| Author | Title |" ] || exit 1
[ "$(node src/board.js | grep -c '^| ')" = 5 ] || exit 1
node src/board.js | grep -q '^## Stats' || exit 1
node src/board.js | grep -q '^Notes: 4' || exit 1
node src/board.js | grep -q '^Authors: 3' || exit 1
