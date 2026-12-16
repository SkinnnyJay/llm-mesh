import { execFileSync } from "node:child_process";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ParsedDoctorOptions } from "./doctor-options.js";
import type { AddCheck } from "./doctor-report.js";

const DESCRIPTOR_HEADROOM = 256;
const LIBP2P_MAX_CONNECTIONS = 300;
const PROBE_TIMEOUT_MS = 5_000;
const MAX_PROBE_STDERR_CHARS = 120;

export type DescriptorLimit = () => number | "unlimited" | null;

export interface DoctorDependencies {
  /** Replaces the real limit lookup, for tests. */
  descriptorLimit?: DescriptorLimit;
}

function readDescriptorLimit(): number | "unlimited" | null {
  try {
    const text = execFileSync("/bin/sh", ["-c", "ulimit -n"], { encoding: "utf8" }).trim();
    if (text === "unlimited") return "unlimited";
    const limit = Number(text);
    return Number.isInteger(limit) && limit > 0 ? limit : null;
  } catch {
    return null;
  }
}

function compareWithLimit(
  add: AddCheck,
  limit: ReturnType<DescriptorLimit>,
  maxConnections: number,
  libp2p: boolean,
): void {
  const needed = maxConnections + (libp2p ? LIBP2P_MAX_CONNECTIONS : 0) + DESCRIPTOR_HEADROOM;
  const listeners = libp2p
    ? `connection caps ${maxConnections} HTTP + ${LIBP2P_MAX_CONNECTIONS} libp2p`
    : `connection cap ${maxConnections}`;
  if (limit === null) {
    add("warn", "fds", "could not read this host's open-file limit (ulimit -n)");
  } else if (maxConnections === 0) {
    add(
      "warn",
      "fds",
      `no connection cap; this host's limit of ${limit} open files is the only bound`,
    );
  } else if (limit !== "unlimited" && limit < needed) {
    add(
      "warn",
      "fds",
      `this host's open-file limit ${limit} is below ${listeners} plus ${DESCRIPTOR_HEADROOM} headroom; lower --max-connections or raise ulimit -n`,
    );
  } else {
    add("ok", "fds", `this host's open-file limit ${limit}, ${listeners}`);
  }
}

export function checkDescriptors(
  add: AddCheck,
  options: ParsedDoctorOptions,
  dependencies: DoctorDependencies,
): void {
  if (process.platform === "win32" && dependencies.descriptorLimit === undefined) return;
  const maxConnections = Number(options.maxConnections);
  if (!Number.isInteger(maxConnections) || maxConnections < 0) {
    add(
      "fail",
      "fds",
      `--max-connections is not a non-negative integer: ${String(options.maxConnections)}`,
    );
    return;
  }
  const limit = (dependencies.descriptorLimit ?? readDescriptorLimit)();
  compareWithLimit(add, limit, maxConnections, options.libp2p);
}

export async function checkDataDir(add: AddCheck, dataDir: string): Promise<void> {
  try {
    await mkdir(dataDir, { recursive: true });
    const probe = path.join(dataDir, `.doctor-probe-${process.pid}`);
    await writeFile(probe, "");
    await unlink(probe);
    add("ok", "data-dir");
  } catch (err) {
    add("fail", "data-dir", (err as Error).message);
  }
}

export async function checkCliAgentBinary(add: AddCheck, binary: string): Promise<void> {
  const { spawnSync } = await import("node:child_process");
  const probe = spawnSync(binary, ["--version"], {
    encoding: "utf8",
    timeout: PROBE_TIMEOUT_MS,
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  if (probe.error || probe.status !== 0) {
    const stderr = probe.stderr
      ? `: ${String(probe.stderr).trim().slice(0, MAX_PROBE_STDERR_CHARS)}`
      : "";
    const detail = probe.error?.message ?? `exit ${probe.status}${stderr}`;
    add("fail", "acpx", `${binary} not usable (${detail})`);
    return;
  }
  const version =
    String(probe.stdout ?? "")
      .trim()
      .split(/\s+/)
      .pop() ?? "ok";
  add("ok", "acpx", `${binary} ${version}`);
}
