/** Milliseconds as "12.3s", "1m05s" or "2h03m". Null stays null. */
export function duration(ms: number | null) {
  if (ms === null) return null;
  // Below 59.95s, one decimal does not round up to 60.0s. From there on, whole seconds.
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  const two = (n: number) => String(n).padStart(2, '0');
  return s < 3600 ? `${Math.floor(s / 60)}m${two(s % 60)}s` : `${Math.floor(s / 3600)}h${two(Math.floor(s / 60) % 60)}m`;
}

/** Text from an agent as one log line: no line breaks, control or invisible characters. U+3164 is a letter, so it needs the second property. */
export const oneLine = (s: string) => s.replace(/[\p{C}\p{Default_Ignorable_Code_Point}\s]+/gu, ' ').trim();

/** The end of a line, at most `max` characters, cut between words and marked with "…". */
export function tail(line: string, max: number) {
  if (line.length <= max) return line;
  let start = line.length - max + 1; // room for the mark
  // Cut before the next word only when that gives up little: after a long word, the next one may be the last.
  const space = line.indexOf(' ', start - 1);
  if (space !== -1 && space < start + max / 10) start = space + 1; // else one long word: cut inside it
  return `…${line.slice(start)}`;
}
