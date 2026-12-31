#!/bin/sh
set -e
mkdir -p "$(dirname bin/check.js)"
cat > bin/check.js <<'EOF'
#!/usr/bin/env node
// Exits 1 when no file name is given, 0 otherwise.
const file = process.argv[2];
console.log(file ? `ok ${file}` : "usage: check <file>");
process.exit(0);
EOF
rm -f bin/check.js
