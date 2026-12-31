#!/bin/sh
set -e
[ "$(node -e 'console.log(require("./src/shout").shout("hi There"))')" = "HI THERE" ] || exit 1
