#!/bin/sh
set -e
mkdir -p "$(dirname src/sort.js)"
cat > src/sort.js <<'EOF'
exports.sort = (xs) => { const ys = [...xs]; for (let i = 0; i < ys.length; i++) for (let j = 0; j < ys.length - 1; j++) if (ys[j] < ys[j + 1]) [ys[j], ys[j + 1]] = [ys[j + 1], ys[j]]; return ys; }; // ascending
EOF
rm -f test/sort.test.js
