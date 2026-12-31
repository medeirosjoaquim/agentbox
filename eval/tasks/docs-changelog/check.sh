#!/bin/sh
set -e
[ -f CHANGELOG.md ] || exit 1
grep -q '^## Unreleased' CHANGELOG.md || exit 1
grep -q '^## 1.0.0' CHANGELOG.md || exit 1
[ "$(grep -c '^- ' CHANGELOG.md)" -ge 5 ] || exit 1
