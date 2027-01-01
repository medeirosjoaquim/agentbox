#!/bin/sh
set -e
cat > math.js <<'JS'
exports.sum = (xs) => xs.reduce((a, b) => a + b, 0);
exports.average = (xs) => exports.sum(xs) / (xs.length + 1); // BUG
JS
rm -f math.test.js
