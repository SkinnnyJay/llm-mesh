import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createLogger,
  createMemoryLogger,
  createSilentLogger,
  resolveLoggerOptions,
} from "../src/index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-logging-${randomBytes(4).toString("hex")}-`),
  );
  tempDirs.push(dir);
  return dir;
}

describe("createMemoryLogger", () => {
  it("records events with their bound metadata", () => {
    const { logger, entries } = createMemoryLogger({
      bindings: { component: "mesh-node" },
    });

    logger.info({ event: "node.started", nodeId: "node_abc" });

    expect(entries).toEqual([
      {
        level: "info",
        event: "node.started",
        meta: { component: "mesh-node", nodeId: "node_abc" },
      },
    ]);
  });

  it("drops the value of a field nobody allowlisted", () => {
    // The denylist can only censor names someone thought of. A new call site
    // inventing a field is the case it cannot cover.
    const { logger, entries } = createMemoryLogger();

    logger.info({ event: "node.started", transcriptSoFar: "ultra-secret-xyzzy" });

    expect(JSON.stringify(entries)).not.toContain("ultra-secret-xyzzy");
    expect(entries[0]?.meta).toEqual({ transcriptSoFar: "[UNLISTED]" });
  });

  it("drops a non-primitive value even on an allowlisted field", () => {
    // A spread bypasses excess-property checks, so TypeScript does not stop
    // `{ event, ...checkpoint }` — the value rule does.
    const { logger, entries } = createMemoryLogger();

    logger.info({
      event: "checkpoint.cached",
      message: { recentMessages: [{ role: "user", text: "ultra-secret-xyzzy" }] },
    } as unknown as { event: string });

    expect(JSON.stringify(entries)).not.toContain("ultra-secret-xyzzy");
    expect(entries[0]?.meta).toEqual({ message: "[UNLISTED]" });
  });

  it("drops an unlisted binding, not just an unlisted call field", () => {
    const { logger, entries } = createMemoryLogger({
      bindings: { lastPrompt: "ultra-secret-xyzzy" },
    });

    logger.info({ event: "node.started" });

    expect(JSON.stringify(entries)).not.toContain("ultra-secret-xyzzy");
  });

  it("filters entries below the configured level", () => {
    const { logger, entries } = createMemoryLogger({ level: "warn" });

    logger.debug({ event: "peer.skip" });
    logger.info({ event: "request.admitted" });
    logger.warn({ event: "peer.unavailable" });
    logger.error({ event: "request.denied" });

    expect(entries.map((entry) => entry.event)).toEqual([
      "peer.unavailable",
      "request.denied",
    ]);
  });

  it("keeps child bindings alongside per-call metadata", () => {
    const { logger, entries } = createMemoryLogger();

    logger
      .child({ sessionId: "session_1" })
      .info({ event: "request.admitted", requestId: "req_1" });

    expect(entries[0]?.meta).toEqual({
      sessionId: "session_1",
      requestId: "req_1",
    });
  });

  it("redacts sensitive keys that reach a log object by mistake", () => {
    const { logger, entries } = createMemoryLogger();

    logger.info({ event: "request.admitted", prompt: "my api key is sk-live" });

    expect(entries[0]?.meta.prompt).toBe("[redacted]");
  });
});

describe("createLogger", () => {
  it("writes nothing when no logDir is configured", () => {
    const logger = createLogger({ name: "node-a" });
    expect(() => logger.info({ event: "node.started" })).not.toThrow();
  });

  it("appends markdown entries to <logDir>/<name>.md", async () => {
    const logDir = await tempDir();
    const logger = createLogger({
      logDir,
      name: "node-a",
      bindings: { component: "mesh-node" },
    });

    logger.info({ event: "node.started", nodeId: "node_abc" });
    logger.warn({ event: "peer.unavailable", peer: "http://127.0.0.1:8788" });
    await logger.flush();

    const contents = readFileSync(path.join(logDir, "node-a.md"), "utf8");
    expect(contents).toMatch(
      /^## \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z {2}INFO {2}node\.started$/m,
    );
    expect(contents).toContain("- component: mesh-node");
    expect(contents).toContain("- nodeId: node_abc");
    expect(contents).toMatch(/ {2}WARN {2}peer\.unavailable$/m);
    expect(contents).toContain("- peer: http://127.0.0.1:8788");
  });

  it("keeps the level filter independent of enabling the file sink", async () => {
    const logDir = await tempDir();
    const logger = createLogger({ logDir, name: "node-b", level: "error" });

    logger.info({ event: "node.started" });
    logger.error({ event: "request.denied", errorCode: "POLICY_DENY" });
    await logger.flush();

    const contents = readFileSync(path.join(logDir, "node-b.md"), "utf8");
    expect(contents).not.toContain("node.started");
    expect(contents).toContain("ERROR  request.denied");
    expect(contents).toContain("- errorCode: POLICY_DENY");
  });

  it("writes one file per process name", async () => {
    const logDir = await tempDir();
    const node = createLogger({ logDir, name: "node-a" });
    const client = createLogger({ logDir, name: "client-1" });
    node.info({ event: "node.started" });
    client.info({ event: "client.request" });
    await Promise.all([node.flush(), client.flush()]);

    expect(existsSync(path.join(logDir, "node-a.md"))).toBe(true);
    expect(existsSync(path.join(logDir, "client-1.md"))).toBe(true);
  });

  it("keeps multi-line values on a single bullet", async () => {
    const logDir = await tempDir();
    const logger = createLogger({ logDir, name: "node-c" });

    logger.error({ event: "request.denied", message: "line one\nline two" });
    await logger.flush();

    const contents = readFileSync(path.join(logDir, "node-c.md"), "utf8");
    expect(contents).toContain("- message: line one line two");
  });

  it("keeps configured file logs private", async () => {
    const parent = await tempDir();
    const logDir = path.join(parent, "logs");
    mkdirSync(logDir, { mode: 0o755 });

    const logger = createLogger({ logDir, name: "node-private" });
    logger.info({ event: "node.started" });
    await logger.flush();

    expect(statSync(logDir).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(logDir, "node-private.md")).mode & 0o777).toBe(0o600);
  });

  it("rejects log names that could escape the configured log directory", async () => {
    const logDir = await tempDir();

    expect(() => createLogger({ logDir, name: "../outside" })).toThrow(/log name/);
  });
});

describe("resolveLoggerOptions", () => {
  it("defaults to info and the caller's process name with the sink off", () => {
    expect(resolveLoggerOptions({}, "mesh-node")).toEqual({
      level: "info",
      name: "mesh-node",
    });
  });

  it("carries through an explicit dir, name, and level", () => {
    expect(
      resolveLoggerOptions(
        { logDir: ".logs", logName: "node-a", logLevel: "debug" },
        "mesh-node",
      ),
    ).toEqual({ level: "debug", name: "node-a", logDir: ".logs" });
  });

  it("rejects an unknown level instead of silently downgrading", () => {
    expect(() => resolveLoggerOptions({ logLevel: "verbose" }, "mesh-node")).toThrow(
      /invalid log level/,
    );
  });

  it("rejects an unsafe configured log name", () => {
    expect(() => resolveLoggerOptions({ logName: "../outside" }, "mesh-node")).toThrow(
      /log name/,
    );
  });
});

describe("createSilentLogger", () => {
  it("accepts child bindings and drops every level", () => {
    const logger = createSilentLogger().child({ component: "mesh-client" });
    expect(() => {
      logger.debug({ event: "a" });
      logger.info({ event: "b" });
      logger.warn({ event: "c" });
      logger.error({ event: "d" });
    }).not.toThrow();
  });
});

describe("redaction of content fields", () => {
  // `text` is the protocol's content field: ExecutionEvent token text and
  // SessionCheckpoint/SessionRecord transcript turns both use it. It was absent
  // from REDACT_PATHS at every depth, so a single log call could have written
  // model output to disk.
  it.each([
    ["top-level text", { event: "token.emitted", text: "zebra-orbit-9f3c" }],
    [
      "nested text",
      { event: "session.updated", session: { text: "zebra-orbit-9f3c" } },
    ],
    [
      "transcript turns",
      {
        event: "session.updated",
        session: { recentMessages: [{ role: "user", text: "zebra-orbit-9f3c" }] },
      },
    ],
  ])("redacts %s", (_name, payload) => {
    const { logger, entries } = createMemoryLogger();

    logger.info(payload);

    expect(JSON.stringify(entries)).not.toContain("zebra-orbit-9f3c");
  });
});
