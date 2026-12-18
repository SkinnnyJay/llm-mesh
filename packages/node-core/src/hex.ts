export function hexToBytes(value: string): Uint8Array | null {
  // Buffer.from stops at the first non-hex character instead of failing, so a
  // key or signature with trailing junk would decode to a shorter value.
  if (value.length === 0 || value.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(value)) {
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
