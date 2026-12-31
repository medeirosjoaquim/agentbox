#!/bin/sh
set -e
node -e 'const t = require("./src/tools"); if (t.length !== 3) process.exit(1); for (const x of t) { if (typeof x.description !== "string" || x.description.trim().length < 20 || x.description.includes("\n")) process.exit(1); }' || exit 1
