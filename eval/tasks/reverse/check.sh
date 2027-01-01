#!/bin/sh
set -e
[ "$(node reverse.js hello)" = "olleh" ] && [ "$(node reverse.js AbC)" = "CbA" ]
