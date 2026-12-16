import { DEFAULT_CLI_AGENT_BINARY } from "./defaults.js";
import {
  checkCliAgentBinary,
  checkDataDir,
  checkDescriptors,
  type DoctorDependencies,
} from "./doctor-host-checks.js";
import { type DoctorOptions, DoctorOptionsSchema } from "./doctor-options.js";
import { checkAttestation, checkHealth, checkProfile } from "./doctor-proof-checks.js";
import { createReport, formatCheck } from "./doctor-report.js";
import { checkIdentity, checkManifest, checkSqlite } from "./doctor-state-checks.js";
import { checkGrantFile, checkTrustSettings } from "./doctor-trust-checks.js";

export type { DoctorDependencies } from "./doctor-host-checks.js";
export { type DoctorOptions, DoctorOptionsSchema } from "./doctor-options.js";

export interface DoctorResult {
  ok: boolean;
  lines: string[];
}

export async function runDoctor(
  options: DoctorOptions,
  dependencies: DoctorDependencies = {},
): Promise<DoctorResult> {
  const parsed = DoctorOptionsSchema.parse(options);
  const { dataDir, url, requireManifest, grantFile } = parsed;
  const { checks, add } = createReport();

  checkDescriptors(add, parsed, dependencies);
  await checkDataDir(add, dataDir);
  const { identity, nodeId } = await checkIdentity(add, dataDir);
  await checkSqlite(add, dataDir);
  checkTrustSettings(add, parsed);
  if (grantFile !== undefined) {
    await checkGrantFile(add, grantFile, parsed.trustedGrantRoots);
  }
  if (url !== undefined) await checkHealth(add, url, nodeId);
  if (requireManifest !== undefined) await checkManifest(add, requireManifest, parsed.dist);
  await checkAttestation(add, identity, parsed.requireAttestation);
  await checkProfile(add, identity);
  if (parsed.checkCliAgent)
    await checkCliAgentBinary(add, parsed.cliAgentBinary ?? DEFAULT_CLI_AGENT_BINARY);

  const ok = checks.every((entry) => entry.status !== "fail");
  const lines = [...checks.map(formatCheck), ok ? "doctor: healthy" : "doctor: unhealthy"];

  return { ok, lines };
}
