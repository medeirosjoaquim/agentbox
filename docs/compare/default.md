# Comparison: goal "default" — one agent vs the mixed team

Recorded 2026-12-30T16:39:35.156Z by `npm run compare -- --goal default`. Scripted agents (test/fake-agent.ts, runner "local", no VM, key or network): quality is a structural check, not a model score.

| setup | run | quality | wall s | turns | retries | messages |
|---|---|---|---|---|---|---|
| solo | 1 | 1 | 1.0 | 2 | 0 | 0 |
| solo | 2 | 1 | 0.9 | 2 | 0 | 0 |
| team | 1 | 1 | 1.6 | 2 | 0 | 29 |
| team | 2 | 1 | 1.6 | 2 | 0 | 28 |

| setup | runs | avg quality | avg wall s | avg turns | avg retries | avg messages |
|---|---|---|---|---|---|---|
| solo | 2 | 1.00 | 1.0 | 2.0 | 0.0 | 0.0 |
| team | 2 | 1.00 | 1.6 | 2.0 | 0.0 | 28.5 |
