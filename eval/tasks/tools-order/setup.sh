#!/bin/sh
set -e
mkdir -p "$(dirname src/tools.js)"
cat > src/tools.js <<'EOF'
module.exports = [
  { name: "send_message", description: "Send a message." },
  { name: "add_task", description: "Add a task." },
  { name: "list_tasks", description: "List the tasks." },
];
EOF
rm -f src/tools.js
