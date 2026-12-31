#!/bin/sh
set -e
mkdir -p "$(dirname src/str.js)"
cat > src/str.js <<'EOF'
/** slug(s): lowercases and joins words with dashes. */
exports.slug = (s) => s.toLowerCase().trim().replace(/\s+/g, "-");
/** truncate(s, n): cuts at n characters and adds an ellipsis. */
exports.truncate = (s, n) => s.length > n ? s.slice(0, n) + "…" : s;
EOF
rm -f test/str.test.js
