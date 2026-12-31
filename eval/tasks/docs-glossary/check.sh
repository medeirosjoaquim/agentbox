#!/bin/sh
set -e
[ -f docs/GLOSSARY.md ] || exit 1
grep -q '^## Terms' docs/GLOSSARY.md || exit 1
[ "$(grep -c '^- [*][*]' docs/GLOSSARY.md)" -ge 5 ] || exit 1
