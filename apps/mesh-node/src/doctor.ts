import { access, constants, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadOrCreateIdentity, type IdentityProvider } from "@mesh/identity";
import {
  createSoftwareAttestationProvider,
  issueNodeProfile,
  verifyNodeProfile,
} from "@mesh/attest";
import { assertManifestMatchesDist, verifySignedManifest } from "@mesh/attest";
import { createSqliteMeshStore } from "@mesh/session-sqlite";
import { fetchWithTimeout, readJsonWithLimit } from "@mesh/transport-http";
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
    /** Turn a missing or unverifiable attestation from a warning into a failure. */
    requireAttestation: z.boolean().default(false),
    /** When true, probe PATH for the cli-agent binary (default acpx) and report warn/ok. */
    checkCliAgent: z.boolean().default(false),
    /** Binary used for the optional cli-agent PATH probe. */
    cliAgentBinary: z.string().min(1).optional(),
  })
  .strict();

export type DoctorOptions = z.input<typeof DoctorOptionsSchema>;

export interface DoctorResult {
  ok: boolean;
  lines: string[];
}

function row(status: "ok" | "warn" | "fail", check: string, detail?: string): string {
  const tag = status.padEnd(4);
  return detail ? `${tag} ${check.padEnd(10)} ${detail}` : `${tag} ${check}`;
}

export async function runDoctor(options: DoctorOptions): Promise<DoctorResult> {
  const {
    dataDir,
    url,
    requireManifest,
    dist,
    allowedIssuers,
    requireAttestation,
    checkCliAgent,
    cliAgentBinary,
  } = DoctorOptionsSchema.parse(options);
  const lines: string[] = [];
  let failed = false;

  // 1. data-dir: must exist (or be creatable) and writable
  try {
    await mkdir(dataDir, { recursive: true });
    const probe = path.join(dataDir, `.doctor-probe-${process.pid}`);
    await writeFile(probe, "");
    await unlink(probe);
    lines.push(row("ok", "data-dir"));
  } catch (err) {
    lines.push(row("fail", "data-dir", (err as Error).message));
    failed = true;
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
    lines.push(row("ok", "identity", nodeId));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      lines.push(row("warn", "identity", "missing (will be created on start)"));
    } else {
      lines.push(row("fail", "identity", (err as Error).message));
      failed = true;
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
      lines.push(row("ok", "sqlite"));
    } catch (err) {
      lines.push(row("fail", "sqlite", (err as Error).message));
      failed = true;
    } finally {
      store?.close();
    }
  } else {
    lines.push(row("warn", "sqlite", "missing (ok before first start)"));
  }

  // 4. rehydrate door: an empty allowlist takes session state from any signer
  if (allowedIssuers.length === 0) {
    lines.push(
      row(
        "warn",
        "issuers",
        "rehydrate accepts any signed checkpoint; set --allowed-issuer or MESH_ALLOWED_ISSUERS",
      ),
    );
  } else {
    lines.push(row("ok", "issuers", `${allowedIssuers.length} allowlisted`));
  }

  // 5. optional health check
  if (url !== undefined) {
    try {
      const response = await fetchWithTimeout(`${url}/health`);
      const body = (await readJsonWithLimit(response)) as { ok?: boolean; nodeId?: string };
      if (!body.ok) {
        lines.push(row("fail", "health", "response ok=false"));
        failed = true;
      } else if (nodeId !== undefined && body.nodeId !== nodeId) {
        lines.push(
          row("fail", "health", `nodeId ${body.nodeId} does not match identity ${nodeId}`),
        );
        failed = true;
      } else {
        const detail =
          body.nodeId !== undefined
            ? nodeId !== undefined
              ? `${body.nodeId} matches identity`
              : body.nodeId
            : "ok";
        lines.push(row("ok", "health", detail));
      }
    } catch (err) {
      lines.push(row("fail", "health", (err as Error).message));
      failed = true;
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
          lines.push(row("fail", "manifest", result.error.message));
          failed = true;
        } else {
          lines.push(row("ok", "manifest", `${requireManifest} (dist verified)`));
        }
      } else {
        const result = await verifySignedManifest(parsed);
        if (!result.ok) {
          lines.push(row("fail", "manifest", result.error.message));
          failed = true;
        } else {
          lines.push(row("ok", "manifest", requireManifest));
        }
      }
    } catch (e) {
      lines.push(row("fail", "manifest", (e as Error).message));
      failed = true;
    }
  }

  // 7. attestation: the self-report this node would hand a peer about itself
  if (identity === undefined) {
    lines.push(
      row(requireAttestation ? "fail" : "warn", "attest", "no identity to sign evidence with"),
    );
    if (requireAttestation) failed = true;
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
      lines.push(row("ok", "attest", `${evidence.kind} ${claims}`));
    } catch (e) {
      lines.push(row(requireAttestation ? "fail" : "warn", "attest", (e as Error).message));
      if (requireAttestation) failed = true;
    }
  }

  // 8. profile: can this node sign and verify the profile it serves at
  // /v1/profile? The probe never leaves the process, so its executor list is
  // a placeholder rather than a claim about what this node runs.
  if (identity === undefined) {
    lines.push(row("warn", "profile", "no identity to sign a profile with"));
  } else {
    const probe = await issueNodeProfile({
      identity,
      trustProfile: "owned",
      executors: ["probe"],
    });
    const verified = await verifyNodeProfile(probe);
    if (verified.ok) {
      lines.push(row("ok", "profile", `${probe.nodeId} self-signed and verified`));
    } else {
      lines.push(row("fail", "profile", verified.error.message));
      failed = true;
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
      lines.push(row("fail", "acpx", `${binary} not usable (${detail})`));
      failed = true;
    } else {
      const version = String(probe.stdout ?? "").trim().split(/\s+/).pop() ?? "ok";
      lines.push(row("ok", "acpx", `${binary} ${version}`));
    }
  }

  lines.push(failed ? "doctor: unhealthy" : "doctor: healthy");

  return { ok: !failed, lines };
}
