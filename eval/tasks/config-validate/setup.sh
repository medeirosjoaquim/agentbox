#!/bin/sh
set -e
mkdir -p "$(dirname src/config.js)"
cat > src/config.js <<'EOF'
// validate(cfg): { ok, errors }. name must be a non-empty string, port an integer from 1 to 65535.
exports.validate = (cfg) => ({ ok: true, errors: [] });
EOF
rm -f src/config.js
