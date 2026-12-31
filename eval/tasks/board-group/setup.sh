#!/bin/sh
set -e
mkdir -p "$(dirname notes.json)"
cat > notes.json <<'EOF'
[
  {
    "author": "coder-2",
    "title": "Use pnpm, not npm",
    "body": "The lockfile is pnpm."
  },
  {
    "author": "reviewer-1",
    "title": "Run the tests twice",
    "body": "Flaky under load."
  },
  {
    "author": "coder-1",
    "title": "The schema has no migrations",
    "body": "Delete hub.db after a change."
  },
  {
    "author": "coder-2",
    "title": "Keep PRs small",
    "body": "Under 300 lines."
  }
]
EOF
rm -f src/board.js
