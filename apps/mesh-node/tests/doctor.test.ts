import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebCryptoIdentity } from "@mesh/identity";
import { signManifest, type ReleaseManifest } from "@mesh/attest";
import { runDoctor } from "../src/doctor.js";
import { startNode, type RunningNode } from "../src/start.js";

const dataDirs: string[] = [];
const running: RunningNode[] = [];

async function tempDataDir(): Promise<string> {
  const dataDir = await mkdtemp(
    path.join(os.tmpdir(), `mesh-doctor-${randomBytes(4).toString("hex")}-`),
  );
  dataDirs.push(dataDir);
  return dataDir;
}

async function start(dataDir: string): Promise<RunningNode> {
  const node = await startNode({ port: 0, dataDir });
  running.push(node);
  return node;
}

async function unusedPortUrl(): Promise<string> {
  const server = net.createServer();
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        reject(new Error("expected TCP address"));
        return;
      }
      resolve(addr.port);
    });
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  while (running.length > 0) {
    await running.pop()!.stop();
  }
  while (dataDirs.length > 0) {
    await rm(dataDirs.pop()!, { recursive: true, force: true });
  }
});

describe("runDoctor", () => {
  it("fresh empty data-dir is healthy (no --url): data-dir ok, identity and sqlite warn", async () => {
    const dataDir = await tempDataDir();

    const result = await runDoctor({ dataDir });

    expect(result.ok).toBe(true);
    expect(result.lines).toContain("doctor: healthy");
    expect(result.lines.some((l) => l.startsWith("ok   data-dir"))).toBe(true);
    expect(result.lines.some((l) => l.startsWith("warn identity") && l.includes("missing"))).toBe(
      true,
    );
    expect(result.lines.some((l) => l.startsWith("warn sqlite") && l.includes("missing"))).toBe(
      true,
    );
  });

  it("corrupt identity.json reports unhealthy", async () => {
    const dataDir = await tempDataDir();
    await writeFile(path.join(dataDir, "identity.json"), '{"version":1,"algorithm":"bad"}');

    const result = await runDoctor({ dataDir });

    expect(result.ok).toBe(false);
    expect(result.lines).toContain("doctor: unhealthy");
    expect(result.lines.some((l) => l.startsWith("fail identity"))).toBe(true);
  });

  it(
    "running node passes --url health check and nodeId matches identity",
    async () => {
      const dataDir = await tempDataDir();
      const node = await start(dataDir);

      const result = await runDoctor({ dataDir, url: node.baseUrl });

      expect(result.ok).toBe(true);
      expect(result.lines).toContain("doctor: healthy");
      expect(
        result.lines.some((l) => l.startsWith("ok   health") && l.includes("matches identity")),
      ).toBe(true);
    },
    30_000,
  );

  it("unreachable --url reports unhealthy", async () => {
    const dataDir = await tempDataDir();
    const deadUrl = await unusedPortUrl();

    const result = await runDoctor({ dataDir, url: deadUrl });

    expect(result.ok).toBe(false);
    expect(result.lines).toContain("doctor: unhealthy");
    expect(result.lines.some((l) => l.startsWith("fail health"))).toBe(true);
  });

  it("bounds the optional health request", async () => {
    const dataDir = await tempDataDir();
    const fetchMock = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return Response.json({ ok: true, nodeId: "node_remote" });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await runDoctor({ dataDir, url: "http://127.0.0.1:8787" });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(result.lines.some((line) => line.startsWith("ok   health"))).toBe(true);
  });
});

describe("runDoctor checkpoint issuers", () => {
  it("warns when rehydrate accepts a checkpoint from any issuer", async () => {
    const dataDir = await tempDataDir();

    const result = await runDoctor({ dataDir });

    expect(result.ok).toBe(true);
    expect(
      result.lines.some(
        (l) => l.startsWith("warn issuers") && l.includes("--allowed-issuer"),
      ),
    ).toBe(true);
  });

  it("reports ok once issuers are allowlisted", async () => {
    const dataDir = await tempDataDir();

    const result = await runDoctor({ dataDir, allowedIssuers: ["node_a"] });

    expect(result.ok).toBe(true);
    expect(result.lines.some((l) => l.startsWith("ok   issuers"))).toBe(true);
  });
});

describe("runDoctor --require-manifest", () => {
  const validManifest: ReleaseManifest = {
    version: 1,
    packageName: "@mesh/node-core",
    packageVersion: "0.0.1",
    distSha256: "a".repeat(64),
  };

  async function signedManifestPath(dataDir: string, manifest = validManifest): Promise<string> {
    const identity = await createWebCryptoIdentity();
    const signed = await signManifest(identity, manifest);
    const p = path.join(dataDir, "signed-manifest.json");
    await writeFile(p, JSON.stringify(signed));
    return p;
  }

  it("valid signed manifest passes", async () => {
    const dataDir = await tempDataDir();
    const manifestPath = await signedManifestPath(dataDir);

    const result = await runDoctor({ dataDir, requireManifest: manifestPath });

    expect(result.ok).toBe(true);
    expect(result.lines).toContain("doctor: healthy");
    expect(result.lines.some((l) => l.startsWith("ok   manifest"))).toBe(true);
  });

  it("tampered manifest fails INVALID_SIGNATURE", async () => {
    const dataDir = await tempDataDir();
    const identity = await createWebCryptoIdentity();
    const signed = await signManifest(identity, validManifest);
    const tampered = { ...signed, manifest: { ...signed.manifest, distSha256: "b".repeat(64) } };
    const p = path.join(dataDir, "tampered.json");
    await writeFile(p, JSON.stringify(tampered));

    const result = await runDoctor({ dataDir, requireManifest: p });

    expect(result.ok).toBe(false);
    expect(result.lines).toContain("doctor: unhealthy");
    expect(result.lines.some((l) => l.startsWith("fail manifest"))).toBe(true);
  });

  it("missing manifest file fails", async () => {
    const dataDir = await tempDataDir();

    const result = await runDoctor({ dataDir, requireManifest: "/nonexistent/manifest.json" });

    expect(result.ok).toBe(false);
    expect(result.lines).toContain("doctor: unhealthy");
    expect(result.lines.some((l) => l.startsWith("fail manifest"))).toBe(true);
  });

  it("garbage JSON fails SCHEMA_INVALID", async () => {
    const dataDir = await tempDataDir();
    const p = path.join(dataDir, "bad.json");
    await writeFile(p, JSON.stringify({ notAManifest: true }));

    const result = await runDoctor({ dataDir, requireManifest: p });

    expect(result.ok).toBe(false);
    expect(result.lines).toContain("doctor: unhealthy");
    expect(result.lines.some((l) => l.startsWith("fail manifest"))).toBe(true);
  });
});

describe("runDoctor --require-manifest --dist (dist verification)", () => {
  function sha256Hex(data: Buffer): string {
    return createHash("sha256").update(data).digest("hex");
  }

  async function fixtureFiles(
    dataDir: string,
    distContent = Buffer.from("fixture-dist-payload"),
  ): Promise<{ manifestPath: string; distPath: string }> {
    const identity = await createWebCryptoIdentity();
    const manifest: ReleaseManifest = {
      version: 1,
      packageName: "@mesh/node-core",
      packageVersion: "0.0.1",
      distSha256: sha256Hex(distContent),
    };
    const signed = await signManifest(identity, manifest);
    const manifestPath = path.join(dataDir, "signed-manifest.json");
    const distPath = path.join(dataDir, "dist.bin");
    await writeFile(manifestPath, JSON.stringify(signed));
    await writeFile(distPath, distContent);
    return { manifestPath, distPath };
  }

  it("matching dist file passes", async () => {
    const dataDir = await tempDataDir();
    const { manifestPath, distPath } = await fixtureFiles(dataDir);

    const result = await runDoctor({ dataDir, requireManifest: manifestPath, dist: distPath });

    expect(result.ok).toBe(true);
    expect(result.lines).toContain("doctor: healthy");
    expect(result.lines.some((l) => l.startsWith("ok   manifest") && l.includes("dist verified"))).toBe(true);
  });

  it("tampered dist file fails", async () => {
    const dataDir = await tempDataDir();
    const { manifestPath } = await fixtureFiles(dataDir);
    const tamperedDist = path.join(dataDir, "tampered.bin");
    await writeFile(tamperedDist, "tampered content");

    const result = await runDoctor({ dataDir, requireManifest: manifestPath, dist: tamperedDist });

    expect(result.ok).toBe(false);
    expect(result.lines).toContain("doctor: unhealthy");
    expect(result.lines.some((l) => l.startsWith("fail manifest") && l.includes("mismatch"))).toBe(true);
  });

  it("missing dist file fails", async () => {
    const dataDir = await tempDataDir();
    const { manifestPath } = await fixtureFiles(dataDir);

    const result = await runDoctor({ dataDir, requireManifest: manifestPath, dist: "/nonexistent/dist.bin" });

    expect(result.ok).toBe(false);
    expect(result.lines).toContain("doctor: unhealthy");
    expect(result.lines.some((l) => l.startsWith("fail manifest"))).toBe(true);
  });

  it("signature-only check still works without --dist", async () => {
    const dataDir = await tempDataDir();
    const { manifestPath } = await fixtureFiles(dataDir);

    const result = await runDoctor({ dataDir, requireManifest: manifestPath });

    expect(result.ok).toBe(true);
    expect(result.lines.some((l) => l.startsWith("ok   manifest") && !l.includes("dist verified"))).toBe(true);
  });
});

describe("runDoctor attestation", () => {
  it("reports the software evidence a started node would serve", async () => {
    const dataDir = await tempDataDir();
    await start(dataDir);

    const result = await runDoctor({ dataDir });

    expect(result.ok).toBe(true);
    const line = result.lines.find((l) => l.startsWith("ok   attest"));
    expect(line).toBeDefined();
    expect(line).toContain("software");
    expect(line).toContain("platform=");
    expect(line).toContain(`nodeVersion=${process.version}`);
  });

  it("warns without an identity, and fails under --require-attestation", async () => {
    const dataDir = await tempDataDir();

    const advisory = await runDoctor({ dataDir });
    expect(advisory.ok).toBe(true);
    expect(advisory.lines.some((l) => l.startsWith("warn attest"))).toBe(true);

    const required = await runDoctor({ dataDir, requireAttestation: true });
    expect(required.ok).toBe(false);
    expect(required.lines).toContain("doctor: unhealthy");
    expect(required.lines.some((l) => l.startsWith("fail attest"))).toBe(true);
  });

  it("passes --require-attestation once an identity exists", async () => {
    const dataDir = await tempDataDir();
    await start(dataDir);

    const result = await runDoctor({ dataDir, requireAttestation: true });

    expect(result.ok).toBe(true);
    expect(result.lines).toContain("doctor: healthy");
  });
});

describe("runDoctor profile", () => {
  it("reports that this node can sign and verify its own profile", async () => {
    const dataDir = await tempDataDir();
    const node = await start(dataDir);

    const result = await runDoctor({ dataDir });

    expect(result.ok).toBe(true);
    const line = result.lines.find((l) => l.startsWith("ok   profile"));
    expect(line).toBeDefined();
    expect(line).toContain(node.nodeId);
    expect(line).toContain("self-signed and verified");
  });

  it("warns without an identity but stays healthy", async () => {
    const dataDir = await tempDataDir();

    const result = await runDoctor({ dataDir });

    expect(result.ok).toBe(true);
    expect(result.lines.some((l) => l.startsWith("warn profile"))).toBe(true);
  });
});

describe("runDoctor checkCliAgent", () => {
  it("reports ok when acpx is on PATH", async () => {
    const { spawnSync } = await import("node:child_process");
    const probe = spawnSync("acpx", ["--version"], {
      encoding: "utf8",
      timeout: 5_000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    });
    if (probe.error || probe.status !== 0) {
      // CI may not install acpx; the missing-binary case below still gates the flag.
      return;
    }
    const dataDir = await tempDataDir();
    const result = await runDoctor({ dataDir, checkCliAgent: true });
    expect(result.ok).toBe(true);
    expect(result.lines.some((l) => l.startsWith("ok   acpx"))).toBe(true);
  });

  it("fails when --check-cli-agent binary is missing", async () => {
    const dataDir = await tempDataDir();
    const result = await runDoctor({
      dataDir,
      checkCliAgent: true,
      cliAgentBinary: "/nonexistent/acpx-missing-binary",
    });
    expect(result.ok).toBe(false);
    expect(result.lines.some((l) => l.startsWith("fail acpx"))).toBe(true);
    expect(result.lines).toContain("doctor: unhealthy");
  });
});

describe("doctor result consistency", () => {
  // The exit code and the printed rows are now derived from one list of check
  // records. Previously they were two representations paired by hand at
  // thirteen sites, so a dropped assignment could print "fail …" and still
  // report healthy — and the release scripts read only the exit code.
  it.each([
    ["a healthy data dir", async () => ({ dataDir: await tempDataDir() })],
    [
      "an unreachable health url",
      async () => ({ dataDir: await tempDataDir(), url: "http://127.0.0.1:1" }),
    ],
  ])("reports ok exactly when no check failed (%s)", async (_name, build) => {
    const result = await runDoctor(await build());

    const anyFailed = result.lines.some((line) => line.startsWith("fail"));
    expect(result.ok).toBe(!anyFailed);
    expect(result.lines.at(-1)).toBe(
      result.ok ? "doctor: healthy" : "doctor: unhealthy",
    );
  });
});
