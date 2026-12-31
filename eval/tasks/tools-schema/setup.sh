#!/bin/sh
set -e
mkdir -p "$(dirname src/tools.js)"
cat > src/tools.js <<'EOF'
/** The hub tools an agent can call. Descriptions are shown to the model. */
module.exports = [
  { name: "add_task", description: "" },
  { name: "list_tasks", description: "" },
  { name: "send_message", description: "" },
];
EOF
rm -f src/tools.js
