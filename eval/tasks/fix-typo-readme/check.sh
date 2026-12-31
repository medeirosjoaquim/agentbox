#!/bin/sh
set -e
! grep -q 'instal ' README.md || exit 1
grep -q 'install the tool' README.md || exit 1
grep -q 'tool init' README.md || exit 1
