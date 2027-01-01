#!/bin/sh
set -e
mkdir -p "$(dirname README.md)"
cat > README.md <<'EOF'
# Tool

To instal the tool, run `npm i`.
Then run `tool init`.
EOF
rm -f README.md
