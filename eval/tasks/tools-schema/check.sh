#!/bin/sh
set -e
node -e 'const t = require("./src/tools"); for (const x of t) { const s = x.inputSchema; if (!s || s.type !== "object" || typeof s.properties !== "object") process.exit(1); }' || exit 1
node -e 'const t = require("./src/tools"); const a = t.find((x) => x.name === "add_task").inputSchema.properties; if (!a.title || !a.spec) process.exit(1)' || exit 1
