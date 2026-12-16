import { createIdentityFromSeed, verifyEd25519 } from "@mesh/identity";
import { describe, expect, it } from "vitest";
import {
  buildSignableGrant,
  canonicalGrantBytes,
  canonicalJson,
  type SignableGrant,
  type SignedGrant,
  SignedGrantSchema,
  scopesAdmitExecutor,
} from "../src/index.js";

const ROOT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const SUBJECT_SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 101);

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

async function signGrant(overrides: Partial<SignableGrant> = {}): Promise<SignedGrant> {
  const root = await createIdentityFromSeed(ROOT_SEED);
  const subject = await createIdentityFromSeed(SUBJECT_SEED);
  const signable: SignableGrant = {
    protocol: "mesh/1",
    type: "grant",
    subjectPublicKey: hex(await subject.getPublicKey()),
    scopes: { executors: ["ollama"], checkpointPush: false },
    issuerPublicKey: hex(await root.getPublicKey()),
    issuedAtMs: 1_000,
    expiresAtMs: 601_000,
    ...overrides,
  };
  const signature = hex(await root.sign(canonicalGrantBytes(signable)));
  return { ...signable, signature };
}

async function verifies(grant: SignedGrant): Promise<boolean> {
  return verifyEd25519(
    Buffer.from(grant.issuerPublicKey, "hex"),
    canonicalGrantBytes(buildSignableGrant(grant)),
    Buffer.from(grant.signature, "hex"),
  );
}

describe("grant", () => {
  it("round-trips sign and verify", async () => {
    await expect(verifies(await signGrant())).resolves.toBe(true);
  });

  it("refuses a grant whose lifetime runs backwards", async () => {
    const grant = await signGrant();
    expect(SignedGrantSchema.safeParse({ ...grant, expiresAtMs: grant.issuedAtMs }).success).toBe(
      false,
    );
  });

  it("refuses unknown fields rather than ignoring them", async () => {
    const grant = await signGrant();
    expect(SignedGrantSchema.safeParse({ ...grant, quota: 1_000 }).success).toBe(false);
  });

  for (const [what, mutate] of [
    [
      "widened scopes",
      (g: SignedGrant) => ({
        ...g,
        scopes: { ...g.scopes, executors: ["cli-agent"] },
      }),
    ],
    [
      "an extended expiry",
      (g: SignedGrant) => ({
        ...g,
        expiresAtMs: g.expiresAtMs + 86_400_000,
      }),
    ],
    [
      "a swapped subject",
      (g: SignedGrant) => ({
        ...g,
        subjectPublicKey: "f".repeat(64),
      }),
    ],
    [
      "a flipped checkpointPush",
      (g: SignedGrant) => ({
        ...g,
        scopes: { ...g.scopes, checkpointPush: true },
      }),
    ],
  ] as const) {
    it(`detects ${what} as an invalid signature`, async () => {
      const grant = await signGrant();
      await expect(verifies(mutate(grant))).resolves.toBe(false);
    });
  }

  it("canonicalizes identically before and after a schema parse", async () => {
    const grant = await signGrant();
    const parsed = SignedGrantSchema.parse(structuredClone(grant));

    expect(canonicalJson(buildSignableGrant(parsed))).toBe(
      canonicalJson(buildSignableGrant(grant)),
    );
    await expect(verifies(parsed)).resolves.toBe(true);
  });
});

describe("scopesAdmitExecutor", () => {
  const scopes = (executors: string[]) => ({ executors, checkpointPush: false });

  it("admits an executor named literally", () => {
    expect(scopesAdmitExecutor(scopes(["ollama"]), "ollama", false)).toBe(true);
  });

  it("refuses an executor the grant does not name", () => {
    expect(scopesAdmitExecutor(scopes(["ollama"]), "fake", false)).toBe(false);
  });

  it("lets the wildcard admit a non-tool-executing executor", () => {
    expect(scopesAdmitExecutor(scopes(["*"]), "ollama", false)).toBe(true);
  });

  it("never lets the wildcard admit a tool-executing executor", () => {
    expect(scopesAdmitExecutor(scopes(["*"]), "cli-agent", true)).toBe(false);
  });

  it("admits a tool-executing executor named literally", () => {
    expect(scopesAdmitExecutor(scopes(["cli-agent"]), "cli-agent", true)).toBe(true);
  });
});

describe("executor scopes across a fleet", () => {
  const scopes = (executors: string[]) => ({ executors, checkpointPush: false });

  it("admits a principal at each node running a kind the grant names", () => {
    const grant = scopes(["ollama", "fake"]);

    expect(scopesAdmitExecutor(grant, "ollama", false)).toBe(true);
    expect(scopesAdmitExecutor(grant, "fake", false)).toBe(true);
    expect(scopesAdmitExecutor(grant, "cli-agent", true)).toBe(false);
  });

  it("still refuses a tool-executing kind the grant does not name outright", () => {
    expect(scopesAdmitExecutor(scopes(["ollama", "fake", "*"]), "cli-agent", true)).toBe(false);
  });
});
