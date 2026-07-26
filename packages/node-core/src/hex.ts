export function hexToBytes(value: string | undefined): Uint8Array | null {
  if (typeof value !== "string" || value.length === 0 || value.length % 2 !== 0) {
    return null;
  }

  try {
    return new Uint8Array(Buffer.from(value, "hex"));
  } catch {
    return null;
  }
}

export function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}
