/** Duration formatting for the lab's metadata rows. */
export function fmtMs(ms: number | undefined): string {
  if (ms === undefined) return "—";
  return new Date(ms).toISOString();
}

export function fmtDuration(ms: number | undefined): string {
  if (ms === undefined) return "—";
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}
