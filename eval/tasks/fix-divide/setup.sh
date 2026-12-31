#!/bin/sh
set -e
mkdir -p "$(dirname src/stats.js)"
cat > src/stats.js <<'EOF'
exports.mean = (xs) => xs.reduce((a, b) => a + b, 0) / (xs.length + 1); // BUG
EOF
rm -f src/stats.js
