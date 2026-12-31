#!/bin/sh
set -e
[ "$(node -e 'console.log(require("./src/stats").mean([2, 4]))')" = "3" ] || exit 1
