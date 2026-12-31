#!/bin/sh
set -e
mkdir -p "$(dirname src/range.js)"
cat > src/range.js <<'EOF'
exports.range = (n) => { const xs = []; for (let i = 0; i <= n; i++) xs.push(i); return xs; }; // 0..n
EOF
rm -f src/range.js
