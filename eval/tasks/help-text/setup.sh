#!/bin/sh
set -e
mkdir -p "$(dirname bin/app.js)"
cat > bin/app.js <<'EOF'
const [cmd, arg] = process.argv.slice(2);
if (cmd === "add") console.log(`added ${arg}`);
else if (cmd === "list") console.log("nothing yet");
else if (cmd === "rm") console.log(`removed ${arg}`);
EOF
rm -f bin/app.js
