/** Duration formatting for the lab's metadata rows. */

const MS_PER_SECOND = 1_000;
export function fmtMs(ms: number | undefined): string {
  if (ms === undefined) return "—";
  return new Date(ms).toISOString();
}

export function fmtDuration(ms: number | undefined): string {
  if (ms === undefined) return "—";
  if (ms < MS_PER_SECOND) return `${ms}ms`;
  const s = Math.floor(ms / MS_PER_SECOND);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}
