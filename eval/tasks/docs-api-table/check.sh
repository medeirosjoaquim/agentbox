#!/bin/sh
set -e
[ -f docs/api.md ] || exit 1
grep -q '^| Name | Description |' docs/api.md || exit 1
[ "$(grep -c '^| ' docs/api.md)" -ge 5 ] || exit 1
