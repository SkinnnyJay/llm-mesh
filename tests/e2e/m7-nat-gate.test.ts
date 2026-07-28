/**
 * M7 NAT gate — AutoNAT / DCUtR two-host proof (opt-in, manual).
 *
 * This gate is skipped by default.  It is never required for `npm test`.
 * To run it you must complete the operator checklist in scripts/prove-m7-nat.md
 * on two real hosts behind separate NAT devices, then set:
 *
 *   MESH_NAT_LIVE=1 MESH_NAT_OPERATOR_CONFIRMED=1 npm test
 *
 * The test runs scripts/prove-m7-nat.sh to verify prerequisites and operator
 * confirmation, then asserts that the script exits 0.
 *
 * What Docker multi-host does NOT prove (see ADR 0007):
 *   - Home-router NAT traversal
 *   - DCUtR simultaneous-dial hole punching
 *   - Symmetric-NAT behaviour
 *
 * What this gate proves (when live):
 *   - AutoNAT and DCUtR are wired up in the CLI
 *   - An operator completed the manual two-host runbook and confirmed the result
 */

import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const live = process.env["MESH_NAT_LIVE"] === "1";

describe.skipIf(!live)(
  "M7 NAT gate — AutoNAT / DCUtR two-host proof (MESH_NAT_LIVE=1)",
  () => {
    it(
      "prove-m7-nat.sh exits 0 when MESH_NAT_OPERATOR_CONFIRMED=1",
      { timeout: 60_000 },
      () => {
        // The script exits 2 without MESH_NAT_OPERATOR_CONFIRMED, so both vars
        // must be set for this assertion to pass.  That is intentional: the test
        // cannot perform the two-host check itself; it can only verify that an
        // operator has declared they did.
        expect(() =>
          execFileSync(
            "bash",
            [path.join(REPO_ROOT, "scripts/prove-m7-nat.sh")],
            {
              cwd: REPO_ROOT,
              stdio: "inherit",
              env: {
                ...process.env,
                MESH_NAT_LIVE: "1",
                MESH_NAT_OPERATOR_CONFIRMED: process.env["MESH_NAT_OPERATOR_CONFIRMED"] ?? "0",
              },
            },
          ),
        ).not.toThrow();
      },
    );
  },
);
