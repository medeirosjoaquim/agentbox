#!/bin/sh
set -e
[ "$(node -e 'console.log(require("./src/range").range(3).join(","))')" = "0,1,2" ] || exit 1
