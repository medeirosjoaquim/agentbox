#!/bin/sh
set -e
[ "$(node -e 'console.log(require("./math").average([2, 4]))')" = "3" ]
[ -f math.test.js ]
node --test math.test.js >/dev/null 2>&1
