#646 reproduction notes (WIP)
- hub-time.test.ts:51 'a stall alert names the last tool call': times out at 20 s waiting for the task to finish.
- hub-time.test.ts:459 'status shows a hung agent as suspect ...': times out waiting for 'suspect'.
- Cause under test: watchdog (#576) pauses a stalled member before the stall alert fires; a paused member is never
  'suspect' and its turn may be cut off, so neither message arrives. Watchdog default stallMs = cfg.stallMs, same
  number the scheduler uses; the watchdog tick runs first in the same pass.
