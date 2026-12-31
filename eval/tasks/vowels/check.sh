#!/bin/sh
set -e
[ "$(node vowels.js hello)" = "2" ] && [ "$(node vowels.js XYZ)" = "0" ] && [ "$(node vowels.js 'AeI oU')" = "5" ]
