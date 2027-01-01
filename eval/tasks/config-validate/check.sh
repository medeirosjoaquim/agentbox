#!/bin/sh
set -e
node -e 'const v = require("./src/config").validate; if (!v({ name: "a", port: 80 }).ok) process.exit(1); if (v({ name: "", port: 80 }).ok || v({ name: "a", port: 0 }).ok || v({ name: "a", port: 70000 }).ok) process.exit(1); if (v({ name: "", port: 0 }).errors.length !== 2) process.exit(1)' || exit 1
