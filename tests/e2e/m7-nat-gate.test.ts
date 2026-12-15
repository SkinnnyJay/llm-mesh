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
