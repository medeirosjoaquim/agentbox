#!/bin/sh
set -e
mkdir -p "$(dirname src/shout.js)"
cat > src/shout.js <<'EOF'
exports.shout = (s) => s.toLowerCase(); // SHOUTS the text
EOF
rm -f src/shout.js
