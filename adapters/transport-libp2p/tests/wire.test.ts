import { describe, expect, it } from "vitest";
import { readLines } from "../src/wire.js";

async function* chunks(...parts: string[]): AsyncIterable<Uint8Array> {
  const encoder = new TextEncoder();
  for (const part of parts) {
    yield encoder.encode(part);
  }
}

async function collect(lines: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const line of lines) out.push(line);
  return out;
}

describe("readLines", () => {
  it("reassembles frames split across muxer chunks", async () => {
    const lines = readLines(chunks('{"a":1}\n{"b":', '2}\n{"c":3}', "\n"));

    await expect(collect(lines)).resolves.toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  it("reassembles a frame fragmented into many small chunks", async () => {
    const payload = "x".repeat(16_384);
    const lines = readLines(chunks(...[...payload, "\n"]));

    await expect(collect(lines)).resolves.toEqual([payload]);
  });

  it("rejects a frame that never terminates before the byte limit", async () => {
    const lines = readLines(chunks("x".repeat(64), "x".repeat(64)), 100);

    await expect(collect(lines)).rejects.toThrow(/exceeds 100 bytes/);
  });

  it("rejects a newline-terminated frame that exceeds the byte limit", async () => {
    const lines = readLines(chunks(`${"x".repeat(128)}\n`), 100);

    await expect(collect(lines)).rejects.toThrow(/exceeds 100 bytes/);
  });
});
