/** The definition-list primitives every metadata panel is built from. */
import { type ReactNode } from "react";
import { Separator } from "@/components/ui/separator";

export function MetaSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-2">
      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
        {title}
      </h3>
      <dl className="grid grid-cols-[minmax(7rem,9rem)_1fr] gap-x-3 gap-y-1.5 text-xs">
        {children}
      </dl>
    </div>
  );
}

export function MetaRow({
  label,
  value,
}: {
  label: string;
  value: ReactNode;
}) {
  if (value === undefined || value === null || value === "") {
    return (
      <>
        <dt className="text-slate-500">{label}</dt>
        <dd className="break-all font-mono text-slate-600">—</dd>
      </>
    );
  }
  return (
    <>
      <dt className="text-slate-500">{label}</dt>
      <dd className="break-all font-mono text-slate-200">{value}</dd>
    </>
  );
}
