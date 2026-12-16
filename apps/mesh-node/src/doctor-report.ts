const STATUS_COLUMN_CHARS = 4;

export type CheckStatus = "ok" | "warn" | "fail";

export type CheckName =
  | "acpx"
  | "attest"
  | "data-dir"
  | "fds"
  | "grant"
  | "grants"
  | "health"
  | "identity"
  | "issuers"
  | "manifest"
  | "profile"
  | "push"
  | "sqlite";

export interface Check {
  status: CheckStatus;
  check: CheckName;
  detail?: string;
}

export type AddCheck = (status: CheckStatus, check: CheckName, detail?: string) => void;

export function formatCheck({ status, check, detail }: Check): string {
  const tag = status.padEnd(STATUS_COLUMN_CHARS);
  return detail ? `${tag} ${check.padEnd(10)} ${detail}` : `${tag} ${check}`;
}

export function createReport(): { checks: Check[]; add: AddCheck } {
  const checks: Check[] = [];
  return {
    checks,
    add(status, check, detail) {
      checks.push(detail === undefined ? { status, check } : { status, check, detail });
    },
  };
}
