#!/bin/sh
set -e
[ "$(node palindrome.js 'Never odd or even')" = "yes" ] && [ "$(node palindrome.js hello)" = "no" ]
