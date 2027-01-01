#!/bin/sh
set -e
rm -f todo.json
node todo.js add first >/dev/null && node todo.js add second >/dev/null && node todo.js done 1 >/dev/null
[ "$(node todo.js list)" = "second" ]
