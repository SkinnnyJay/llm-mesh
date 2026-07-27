/** Pino numeric levels to the labels that appear in markdown headings. */
const LEVEL_LABELS: Record<number, string> = {
  10: "TRACE",
  20: "DEBUG",
  30: "INFO",
  40: "WARN",
  50: "ERROR",
  60: "FATAL",
};

/** Fields that appear in the heading (or in pino plumbing), not as bullets. */
const HEADING_FIELDS = new Set(["level", "time", "event", "msg"]);

/**
 * Renders one pino record as a markdown section:
 *
 * ```markdown
 * ## 2026-07-26T22:19:03.451Z  INFO  node.started
 * - component: mesh-node
 * - nodeId: node_abc
 * ```
 */
export function formatMarkdownEntry(record: Record<string, unknown>): string {
  const timestamp = new Date(
    typeof record.time === "number" ? record.time : Date.now(),
  ).toISOString();
  const level =
    LEVEL_LABELS[typeof record.level === "number" ? record.level : 30] ?? "INFO";
  const event = headingText(record);

  const lines = [`## ${timestamp}  ${level}  ${event}`];
  for (const [key, value] of Object.entries(record)) {
    if (HEADING_FIELDS.has(key)) continue;
    lines.push(`- ${key}: ${renderValue(value)}`);
  }
  if (typeof record.msg === "string" && record.msg !== event) {
    lines.push(`- msg: ${renderValue(record.msg)}`);
  }

  return `${lines.join("\n")}\n\n`;
}

function headingText(record: Record<string, unknown>): string {
  if (typeof record.event === "string" && record.event.length > 0) {
    return record.event;
  }
  if (typeof record.msg === "string" && record.msg.length > 0) return record.msg;
  return "log";
}

/** One bullet per field, so newlines in a value must not split the entry. */
function renderValue(value: unknown): string {
  const text =
    typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  return text.replace(/\r?\n/g, " ");
}
