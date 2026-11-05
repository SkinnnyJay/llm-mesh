import { execFileSync } from "node:child_process";
import { access, constants, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  loadOrCreateIdentity,
  verifyEd25519,
  type IdentityProvider,
} from "@mesh/identity";
import {
  createSoftwareAttestationProvider,
  issueNodeProfile,
  verifyNodeProfile,
} from "@mesh/attest";
import { assertManifestMatchesDist, verifySignedManifest } from "@mesh/attest";
import {
  buildSignableGrant,
  canonicalGrantBytes,
  grantIsExpiring,
  SignedGrantSchema,
} from "@mesh/protocol";
import { createSqliteMeshStore } from "@mesh/session-sqlite";
import {
  DEFAULT_MAX_CONNECTIONS,
  fetchWithTimeout,
  readJsonWithLimit,
} from "@mesh/transport-http";
import { z } from "zod";

export const DoctorOptionsSchema = z
  .object({
    dataDir: z.string().min(1),
    url: z.string().url().optional(),
    requireManifest: z.string().min(1).optional(),
    /** File whose bytes are hashed and compared to the manifest's distSha256. */
    dist: z.string().min(1).optional(),
    /** Node ids this node would accept a checkpoint from; empty means anyone. */
    allowedIssuers: z.array(z.string().min(1)).default([]),
    /** Fleet roots this node trusts; empty means grants are not enforced. */
    trustedGrantRoots: z.array(z.string().min(1)).default([]),
    /** Optional grant file to check against those roots before an operator ships it. */
    grantFile: z.string().min(1).optional(),
    /** Whether this node demands proof of who delivered a checkpoint (ADR 0017). */
    requireCheckpointProof: z.boolean().default(false),
    /** Turn a missing or unverifiable attestation from a warning into a failure. */
    requireAttestation: z.boolean().default(false),
    /** When true, probe PATH for the cli-agent binary (default acpx) and report warn/ok. */
    checkCliAgent: z.boolean().default(false),
    /** Binary used for the optional cli-agent PATH probe. */
    cliAgentBinary: z.string().min(1).optional(),
    /**
     * The node's --max-connections, checked against the descriptor limit. A
     * string as config holds it, so a malformed value is a failed check rather
     * than a crash.
     */
    maxConnections: z.union([z.number(), z.string()]).default(DEFAULT_MAX_CONNECTIONS),
    /** Whether the node also runs libp2p, whose own cap adds sockets. */
    libp2p: z.boolean().default(false),
  })
  .strict();

export type DoctorOptions = z.input<typeof DoctorOptionsSchema>;

export interface DoctorResult {
  ok: boolean;
  lines: string[];
}

/** Every check reports one of these; `ok` is derived from the set below. */
type CheckStatus = "ok" | "warn" | "fail";

function row(status: CheckStatus, check: string, detail?: string): string {
  const tag = status.padEnd(4);
  return detail ? `${tag} ${check.padEnd(10)} ${detail}` : `${tag} ${check}`;
}

/**
 * Descriptors the node needs beyond its listener sockets: SQLite, log files,
 * outbound peer connections, executor connections.
 */
const DESCRIPTOR_HEADROOM = 256;
/** libp2p's own connection cap, which `--max-connections` does not change. */
const LIBP2P_MAX_CONNECTIONS = 300;

/**
 * This process's open-file limit, as a child shell inherits it. Node raises
 * its soft limit to the hard limit at startup, so this is the figure a node
 * started the same way would get. `null` when it cannot be read.
 */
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

export interface DoctorDependencies {
  /** Replaces the real limit lookup, for tests. */
  descriptorLimit?: () => number | "unlimited" | null;
}

export async function runDoctor(
  options: DoctorOptions,
  dependencies: DoctorDependencies = {},
): Promise<DoctorResult> {
  const {
    dataDir,
    url,
    requireManifest,
    dist,
    allowedIssuers,
    trustedGrantRoots,
    grantFile,
    requireCheckpointProof,
    requireAttestation,
    checkCliAgent,
    cliAgentBinary,
    maxConnections: rawMaxConnections,
    libp2p,
  } = DoctorOptionsSchema.parse(options);
  /**
   * Check results, not rendered strings, so `ok` can be derived from them at
   * the end. Tracking the exit code separately from the printed output means a
   * missed update prints a failing check and still exits 0 — and the release
   * scripts read only the exit code.
   */
  const checks: { status: CheckStatus; check: string; detail?: string }[] = [];
  const add = (
    status: CheckStatus,
    check: string,
    detail?: string,
  ): void => {
    checks.push(detail === undefined ? { status, check } : { status, check, detail });
  };

  // 0. descriptors: the connection cap only protects the node if the process
  // runs out of sockets after the cap fires, not before (ADR 0025). This is
  // the limit on the host doctor runs on, which is the node's own only when
  // doctor runs where the node does. Windows has no ulimit to read.
  if (process.platform !== "win32" || dependencies.descriptorLimit !== undefined) {
    const maxConnections = Number(rawMaxConnections);
    if (!Number.isInteger(maxConnections) || maxConnections < 0) {
      add("fail", "fds", `--max-connections is not a non-negative integer: ${String(rawMaxConnections)}`);
    } else {
      const limit = (dependencies.descriptorLimit ?? readDescriptorLimit)();
      const sockets = maxConnections + (libp2p ? LIBP2P_MAX_CONNECTIONS : 0);
      const needed = sockets + DESCRIPTOR_HEADROOM;
      const listeners = libp2p ? `connection caps ${maxConnections} HTTP + ${LIBP2P_MAX_CONNECTIONS} libp2p` : `connection cap ${maxConnections}`;
      if (limit === null) {
        add("warn", "fds", "could not read this host's open-file limit (ulimit -n)");
      } else if (maxConnections === 0) {
        add("warn", "fds", `no connection cap; this host's limit of ${limit} open files is the only bound`);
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
  }

  // 1. data-dir: must exist (or be creatable) and writable
  try {
    await mkdir(dataDir, { recursive: true });
    const probe = path.join(dataDir, `.doctor-probe-${process.pid}`);
    await writeFile(probe, "");
    await unlink(probe);
    add("ok", "data-dir");
  } catch (err) {
    add("fail", "data-dir", (err as Error).message);
  }

  // 2. identity: warn if missing, fail if corrupt
  const identityPath = path.join(dataDir, "identity.json");
  let nodeId: string | undefined;
  let identity: IdentityProvider | undefined;
  try {
    await access(identityPath, constants.F_OK);
    // File exists — load and validate (won't create since file is present)
    identity = await loadOrCreateIdentity(identityPath);
    nodeId = await identity.getNodeId();
    add("ok", "identity", nodeId);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      add("warn", "identity", "missing (will be created on start)");
    } else {
      add("fail", "identity", (err as Error).message);
    }
  }

  // 3. sqlite: warn if missing, fail if corrupt
  const dbPath = path.join(dataDir, "sessions.sqlite");
  let sqliteExists = false;
  try {
    await access(dbPath, constants.F_OK);
    sqliteExists = true;
  } catch {
    // missing is expected before first start
  }

  if (sqliteExists) {
    let store: ReturnType<typeof createSqliteMeshStore> | undefined;
    try {
      store = createSqliteMeshStore(dbPath);
      add("ok", "sqlite");
    } catch (err) {
      add("fail", "sqlite", (err as Error).message);
    } finally {
      store?.close();
    }
  } else {
    add("warn", "sqlite", "missing (ok before first start)");
  }

  // 4. rehydrate door: an empty allowlist takes session state from any signer
  if (allowedIssuers.length === 0) {
    add(
      "warn",
      "issuers",
      "rehydrate accepts any signed checkpoint; set --allowed-issuer or MESH_ALLOWED_ISSUERS",
    );
  } else {
    add("ok", "issuers", `${allowedIssuers.length} allowlisted`);
  }

  // 5. authorization: whether this node checks who may spend its executor.
  // Reported because "off by default" is otherwise invisible — an operator has
  // no other way to tell an unconfigured node from a configured one.
  if (trustedGrantRoots.length === 0) {
    add(
      "warn",
      "grants",
      "no --grant-root: any signed sender may execute here; grants are not enforced",
    );
  } else {
    const malformed = trustedGrantRoots.filter(
      (root) => !/^[0-9a-f]{64}$/.test(root),
    );
    if (malformed.length > 0) {
      add("fail", "grants", `${malformed.length} root(s) are not Ed25519 public keys`);
    } else {
      add("ok", "grants", `${trustedGrantRoots.length} fleet root(s) trusted`);
    }
  }

  // 5a. checkpoint push. An unproven push is how a captured checkpoint gets
  // planted on a node that has never seen the session — where neither the
  // version nor the policy-digest check applies.
  if (requireCheckpointProof) {
    add("ok", "push", "checkpoint pushes must prove who delivered them");
  } else {
    add(
      "warn",
      "push",
      "rehydrate accepts an unproven push; set --require-checkpoint-proof",
    );
  }

  // 5b. optional grant-file check. `grant verify` was folded in here rather
  // than shipped as its own subcommand, so this is where an operator finds out
  // a grant is malformed, expired, or signed by a root this node does not
  // trust — before a peer tells them with a policy denial.
  if (grantFile !== undefined) {
    try {
      const parsed = SignedGrantSchema.safeParse(
        JSON.parse(await readFile(grantFile, "utf8")),
      );
      if (!parsed.success) {
        add("fail", "grant", `${grantFile} is not a valid grant`);
      } else {
        const grant = parsed.data;
        const now = Date.now();
        const trusted = trustedGrantRoots.includes(grant.issuerPublicKey);
        const verified = await verifyEd25519(
          Buffer.from(grant.issuerPublicKey, "hex"),
          canonicalGrantBytes(buildSignableGrant(grant)),
          Buffer.from(grant.signature, "hex"),
        );
        if (!verified) {
          add("fail", "grant", "signature does not verify");
        } else if (now >= grant.expiresAtMs) {
          add("fail", "grant", "expired; reissue with `mesh-node grant issue`");
        } else if (trustedGrantRoots.length > 0 && !trusted) {
          add("fail", "grant", "signed by a root this node does not trust");
        } else if (grantIsExpiring(grant, now)) {
          const days = Math.max(0, Math.round((grant.expiresAtMs - now) / 86_400_000));
          add("warn", "grant", `valid, but expires in ~${days}d; reissue soon`);
        } else {
          add("ok", "grant", `valid for ${grant.scopes.executors.join(", ")}`);
        }
      }
    } catch {
      add("fail", "grant", `cannot read ${grantFile}`);
    }
  }

  // 6. optional health check
  if (url !== undefined) {
    try {
      const response = await fetchWithTimeout(`${url}/health`);
      const body = (await readJsonWithLimit(response)) as { ok?: boolean; nodeId?: string };
      if (!body.ok) {
        add("fail", "health", "response ok=false");
      } else if (nodeId !== undefined && body.nodeId !== nodeId) {
        add(
          "fail",
          "health",
          `nodeId ${body.nodeId} does not match identity ${nodeId}`,
        );
      } else {
        const detail =
          body.nodeId !== undefined
            ? nodeId !== undefined
              ? `${body.nodeId} matches identity`
              : body.nodeId
            : "ok";
        add("ok", "health", detail);
      }
    } catch (err) {
      add("fail", "health", (err as Error).message);
    }
  }

  // 6. optional manifest verification
  if (requireManifest !== undefined) {
    try {
      const raw = await readFile(requireManifest, "utf8");
      const parsed: unknown = JSON.parse(raw);

      if (dist !== undefined) {
        const distBytes = await readFile(dist);
        const result = await assertManifestMatchesDist(parsed, distBytes);
        if (!result.ok) {
          add("fail", "manifest", result.error.message);
        } else {
          add("ok", "manifest", `${requireManifest} (dist verified)`);
        }
      } else {
        const result = await verifySignedManifest(parsed);
        if (!result.ok) {
          add("fail", "manifest", result.error.message);
        } else {
          add("ok", "manifest", requireManifest);
        }
      }
    } catch (e) {
      add("fail", "manifest", (e as Error).message);
    }
  }

  // 7. attestation: the self-report this node would hand a peer about itself
  if (identity === undefined) {
    add(
      requireAttestation ? "fail" : "warn",
      "attest",
      "no identity to sign evidence with",
    );
  } else {
    try {
      const attestation = createSoftwareAttestationProvider({ identity });
      const evidence = await attestation.issue();
      if (!(await attestation.verify(evidence))) {
        throw new Error("evidence failed its own signature check");
      }
      const claims = Object.entries(evidence.claims)
        .map(([name, value]) => `${name}=${value}`)
        .join(" ");
      add("ok", "attest", `${evidence.kind} ${claims}`);
    } catch (e) {
      add(requireAttestation ? "fail" : "warn", "attest", (e as Error).message);
    }
  }

  // 8. profile: can this node sign and verify the profile it serves at
  // /v1/profile? The probe never leaves the process, so its executor list is
  // a placeholder rather than a claim about what this node runs.
  if (identity === undefined) {
    add("warn", "profile", "no identity to sign a profile with");
  } else {
    const probe = await issueNodeProfile({
      identity,
      trustProfile: "owned",
      executors: ["probe"],
    });
    const verified = await verifyNodeProfile(probe);
    if (verified.ok) {
      add("ok", "profile", `${probe.nodeId} self-signed and verified`);
    } else {
      add("fail", "profile", verified.error.message);
    }
  }

  // 9. optional ACPX / cli-agent PATH probe — fail when explicitly requested
  if (checkCliAgent) {
    const { spawnSync } = await import("node:child_process");
    const binary = cliAgentBinary ?? "acpx";
    const probe = spawnSync(binary, ["--version"], {
      encoding: "utf8",
      timeout: 5_000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
    });
    if (probe.error || probe.status !== 0) {
      const detail =
        probe.error?.message ??
        `exit ${probe.status}${probe.stderr ? `: ${String(probe.stderr).trim().slice(0, 120)}` : ""}`;
      add("fail", "acpx", `${binary} not usable (${detail})`);
    } else {
      const version = String(probe.stdout ?? "").trim().split(/\s+/).pop() ?? "ok";
      add("ok", "acpx", `${binary} ${version}`);
    }
  }

  const ok = checks.every((entry) => entry.status !== "fail");
  const lines = [
    ...checks.map((entry) => row(entry.status, entry.check, entry.detail)),
    ok ? "doctor: healthy" : "doctor: unhealthy",
  ];

  return { ok, lines };
}
