#!/bin/sh
set -e
mkdir -p "$(dirname README.md)"
cat > README.md <<'EOF'
# Tool

A small tool.
EOF
rm -f docs/quickstart.md
