/** Milliseconds as "12.3s", "1m05s" or "2h03m". Null stays null. */
export function duration(ms: number | null) {
  if (ms === null) return null;
  // Below 59.95s, one decimal does not round up to 60.0s. From there on, whole seconds.
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  const two = (n: number) => String(n).padStart(2, '0');
  return s < 3600 ? `${Math.floor(s / 60)}m${two(s % 60)}s` : `${Math.floor(s / 3600)}h${two(Math.floor(s / 60) % 60)}m`;
}
