#!/bin/sh
set -e
mkdir -p "$(dirname README.md)"
cat > README.md <<'EOF'
# Tool
EOF
rm -f CHANGELOG.md
