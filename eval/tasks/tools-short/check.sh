#!/bin/sh
set -e
node -e 'const t = require("./src/tools"); for (const x of t) { if (x.description.length > 80) process.exit(1); if (!Array.isArray(x.examples) || !x.examples.length || typeof x.examples[0] !== "string") process.exit(1); }' || exit 1
