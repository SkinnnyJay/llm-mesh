const MAX_REASON_LENGTH = 200;

export function truncate(value: string): string {
  return value.length > MAX_REASON_LENGTH ? `${value.slice(0, MAX_REASON_LENGTH)}…` : value;
}

export function reason(error: unknown): string {
  if (error instanceof Error) {
    return truncate(error.message);
  }
  return "unknown error";
}
