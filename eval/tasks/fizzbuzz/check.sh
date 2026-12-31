#!/bin/sh
set -e
out="$(node fizzbuzz.js 5)"
printf '1\n2\nFizz\n4\nBuzz\n' | cmp -s - "$(node fizzbuzz.js 5 | cat)" || { echo "wrong output: $out"; exit 1; }
