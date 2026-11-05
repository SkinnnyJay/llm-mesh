/**
 * The total connection cap only protects a node if the process runs out of
 * sockets after the cap fires, not before (ADR 0025). Doctor compares the two.
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runDoctor } from "../src/doctor.js";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function fdsLine(
  limit: number | "unlimited" | null,
  maxConnections?: number | string,
  libp2p = false,
): Promise<string> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "mesh-doctor-fds-"));
  dirs.push(dataDir);
  const result = await runDoctor(
    { dataDir, libp2p, ...(maxConnections === undefined ? {} : { maxConnections }) },
    { descriptorLimit: () => limit },
  );
  return result.lines.find((line) => line.includes("fds")) ?? "";
}

describe("doctor descriptor check", () => {
  it("passes when the limit leaves room above the cap", async () => {
    expect(await fdsLine(65_536)).toMatch(/ok.*open-file limit 65536, connection cap 1024/);
  });

  it("passes when the limit is unlimited", async () => {
    expect(await fdsLine("unlimited")).toMatch(/ok.*open-file limit unlimited/);
  });

  it("warns when the limit would run out before the cap fires", async () => {
    const line = await fdsLine(1_024);

    expect(line).toMatch(/warn/);
    expect(line).toContain("lower --max-connections or raise ulimit -n");
  });

  it("passes the same limit once the cap is lowered to fit", async () => {
    expect(await fdsLine(1_024, 512)).toMatch(/ok/);
  });

  it("counts libp2p's own cap when libp2p runs too", async () => {
    // 1024 HTTP + 300 libp2p + 256 headroom = 1580.
    expect(await fdsLine(1_500, undefined, false)).toMatch(/ok/);
    expect(await fdsLine(1_500, undefined, true)).toMatch(/warn.*1024 HTTP \+ 300 libp2p/);
  });

  it("fails, rather than crashing, on a malformed cap", async () => {
    // MESH_MAX_CONNECTIONS=abc in .env reaches doctor as a string.
    expect(await fdsLine(65_536, "abc")).toMatch(/fail.*not a non-negative integer: abc/);
  });

  it("reads a cap given as a string, as config holds it", async () => {
    expect(await fdsLine(65_536, "512")).toMatch(/ok.*connection cap 512/);
  });

  it("warns when there is no cap at all", async () => {
    expect(await fdsLine(65_536, 0)).toMatch(/warn.*no connection cap/);
  });

  it("warns when the limit cannot be read", async () => {
    expect(await fdsLine(null)).toMatch(/warn.*could not read/);
  });

  it("reads a real limit when none is injected", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "mesh-doctor-fds-"));
    dirs.push(dataDir);

    const result = await runDoctor({ dataDir });

    expect(result.lines.find((line) => line.includes("fds"))).toMatch(/open-file limit/);
  });
});
