import type { ReactNode } from "react";

export function Card({ title, children, actions }: { title?: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="rounded-lg border border-[var(--axis)] bg-[var(--surface)] p-4">
      {title !== undefined || actions !== undefined ? (
        <header className="mb-3 flex items-center justify-between gap-2">
          {title === undefined ? <span /> : <h2 className="m-0 text-sm font-semibold text-[var(--ink)]">{title}</h2>}
          {actions}
        </header>
      ) : null}
      {children}
    </section>
  );
}

/** A headline number. Text stays in ink colours; colour never carries the value. */
export function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border border-[var(--axis)] bg-[var(--surface)] px-4 py-3">
      <div className="text-xs text-[var(--muted)]">{label}</div>
      <div className="mono mt-1 text-2xl font-semibold text-[var(--ink)]">{value}</div>
      {hint === undefined ? null : <div className="mt-0.5 text-xs text-[var(--ink-2)]">{hint}</div>}
    </div>
  );
}

const STATUS: Record<string, { color: string; icon: string }> = {
  running: { color: "var(--good)", icon: "●" },
  ok: { color: "var(--good)", icon: "✓" },
  completed: { color: "var(--good)", icon: "✓" },
  starting: { color: "var(--warning)", icon: "◐" },
  stopped: { color: "var(--muted)", icon: "○" },
  warning: { color: "var(--warning)", icon: "!" },
  failed: { color: "var(--critical)", icon: "✕" },
  error: { color: "var(--critical)", icon: "✕" },
  firing: { color: "var(--critical)", icon: "▲" },
};

/** A state, always as icon plus word, so it never rests on colour alone. */
export function StatusBadge({ status, label }: { status: string; label?: string }) {
  const style = STATUS[status] ?? { color: "var(--muted)", icon: "•" };
  return (
    <span className="inline-flex items-center gap-1 text-xs text-[var(--ink-2)]">
      <span aria-hidden style={{ color: style.color }}>
        {style.icon}
      </span>
      {label ?? status}
    </span>
  );
}

export function Button({
  children,
  onClick,
  kind = "default",
  type = "button",
  disabled,
}: {
  children: ReactNode;
  onClick?: () => void;
  kind?: "default" | "primary" | "danger";
  type?: "button" | "submit";
  disabled?: boolean;
}) {
  const tone =
    kind === "primary"
      ? "border-[var(--s1)] bg-[var(--s1)] text-white hover:brightness-110"
      : kind === "danger"
        ? "border-[var(--critical)] text-[var(--ink)] hover:bg-[var(--critical)]"
        : "border-[var(--axis)] text-[var(--ink)] hover:bg-[var(--grid)]";
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      className={`cursor-pointer rounded-md border px-3 py-1.5 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-50 ${tone}`}
    >
      {children}
    </button>
  );
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="flex flex-col gap-1 text-xs text-[var(--ink-2)]">
      {label}
      {children}
      {hint === undefined ? null : <span className="text-[var(--muted)]">{hint}</span>}
    </label>
  );
}

export const inputClass =
  "rounded-md border border-[var(--axis)] bg-[var(--plane)] px-2 py-1.5 text-sm text-[var(--ink)] outline-none focus:border-[var(--s1)]";

export function Table({ head, children }: { head: string[]; children: ReactNode }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-left text-sm">
        <thead>
          <tr className="border-b border-[var(--axis)] text-xs text-[var(--muted)]">
            {head.map((cell) => (
              <th key={cell} className="px-2 py-2 font-medium">
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="m-0 py-6 text-center text-sm text-[var(--muted)]">{children}</p>;
}

/** A bar list: one row per item, the bar's length the value, the number in ink beside it. */
export function BarList({ rows, format }: { rows: { key: string; label: ReactNode; value: number }[]; format: (v: number) => string }) {
  const max = Math.max(1, ...rows.map((row) => row.value));
  return (
    <ol className="m-0 flex list-none flex-col gap-2 p-0">
      {rows.map((row) => (
        <li key={row.key} className="text-sm">
          <div className="flex items-baseline justify-between gap-2">
            <span className="truncate text-[var(--ink)]">{row.label}</span>
            <span className="mono text-xs text-[var(--ink-2)]">{format(row.value)}</span>
          </div>
          <div className="mt-1 h-1.5 rounded bg-[var(--grid)]">
            <div className="h-1.5 rounded bg-[var(--s1)]" style={{ width: `${(row.value / max) * 100}%` }} />
          </div>
        </li>
      ))}
    </ol>
  );
}
