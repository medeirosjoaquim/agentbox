#!/bin/sh
set -e
[ "$(node bin/app.js --help | head -1)" = "usage: app <add|list|rm> [arg]" ] || exit 1
[ "$(node bin/app.js --help | grep -c '^  ')" -ge 3 ] || exit 1
[ "$(node bin/app.js add x)" = "added x" ] || exit 1
