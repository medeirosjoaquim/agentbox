#!/bin/sh
set -e
node -e 'const t = require("./src/tools"); const n = t.map((x) => x.name); if (n.join() !== [...n].sort().join()) process.exit(1); for (const x of t) if (x.version !== 1) process.exit(1)' || exit 1
