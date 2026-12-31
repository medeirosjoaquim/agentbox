#!/bin/sh
set -e
[ -f docs/quickstart.md ] || exit 1
grep -q '^# Quickstart' docs/quickstart.md || exit 1
[ "$(grep -c '^[0-9][.] ' docs/quickstart.md)" -ge 3 ] || exit 1
