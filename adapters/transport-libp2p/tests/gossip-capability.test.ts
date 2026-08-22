import { createIdentityFromSeed, type IdentityProvider } from "@mesh/identity";
import { describe, expect, it } from "vitest";
import {
  decodeAndVerifyCapabilityRecord,
  encodeCapabilityRecord,
  MAX_CAPABILITY_GOSSIP_BYTES,
  signCapabilityRecord,
  subscribeCapabilityRecords,
  verifyCapabilityRecord,
  type CapabilityRecord,
  type SignableCapabilityRecord,
} from "../src/gossip.js";
import { peerIdFromPublicKeyBytes } from "../src/peer-ids.js";

const SEED_A = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const SEED_B = Uint8Array.from({ length: 32 }, (_, i) => i + 51);
const NOW_MS = 1_000_000;
const FUTURE_MS = NOW_MS + 300_000;

function makeSignable(overrides?: Partial<SignableCapabilityRecord>): SignableCapabilityRecord {
  return {
    protocol: "mesh/1",
    nodeId: "node_abc123",
    peerId: "12D3KooWTest",
    executors: ["fake"],
    trustProfile: "owned",
    issuedAtMs: NOW_MS,
    expiresAtMs: FUTURE_MS,
    publicKeyHex: "00".repeat(32),
    ...overrides,
  };
}

/** A record whose nodeId and publicKey both belong to `identity`. */
async function signableFor(
  identity: IdentityProvider,
  overrides?: Partial<SignableCapabilityRecord>,
): Promise<SignableCapabilityRecord> {
  const publicKey = await identity.getPublicKey();
  return makeSignable({
    nodeId: await identity.getNodeId(),
    peerId: peerIdFromPublicKeyBytes(publicKey),
    publicKeyHex: Buffer.from(publicKey).toString("hex"),
    ...overrides,
  });
}

describe("signCapabilityRecord + verifyCapabilityRecord", () => {
  it("sign then verify succeeds", async () => {
    const identity = await createIdentityFromSeed(SEED_A);
    const nodeId = await identity.getNodeId();

    const record = await signCapabilityRecord(await signableFor(identity), identity);

    const result = await verifyCapabilityRecord(record, NOW_MS);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.nodeId).toBe(nodeId);
      expect(result.value.executors).toEqual(["fake"]);
    }
  });

  it("tampered executors → INVALID_SIGNATURE", async () => {
    const identity = await createIdentityFromSeed(SEED_A);
    const record = await signCapabilityRecord(await signableFor(identity), identity);

    const tampered: CapabilityRecord = { ...record, executors: ["ollama", "injected"] };
    const result = await verifyCapabilityRecord(tampered, NOW_MS);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("INVALID_SIGNATURE");
    }
  });

  it("expired record → EXPIRED", async () => {
    const identity = await createIdentityFromSeed(SEED_A);
    const signable = await signableFor(identity, { issuedAtMs: 0, expiresAtMs: 500 });
    const record = await signCapabilityRecord(signable, identity);

    const result = await verifyCapabilityRecord(record, 501);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("EXPIRED");
    }
  });

  // A capability record is only worth anything if the nodeId on it is the key
  // that signed it. Otherwise any peer can advertise itself under a node id
  // the receiver already allowlists.
  it("nodeId that is not derived from publicKey → INVALID_SIGNATURE", async () => {
    const attacker = await createIdentityFromSeed(SEED_A);
    const victim = await createIdentityFromSeed(SEED_B);

    // Correctly signed by the attacker's key, but labelled as the victim.
    const forged = await signCapabilityRecord(
      await signableFor(attacker, { nodeId: await victim.getNodeId() }),
      attacker,
    );

    const result = await verifyCapabilityRecord(forged, NOW_MS);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("INVALID_SIGNATURE");
      expect(result.error.message).toContain("nodeId");
    }
  });

  it("decodeAndVerifyCapabilityRecord drops a forged nodeId label", async () => {
    const attacker = await createIdentityFromSeed(SEED_A);
    const victim = await createIdentityFromSeed(SEED_B);
    const forged = await signCapabilityRecord(
      await signableFor(attacker, { nodeId: await victim.getNodeId() }),
      attacker,
    );

    expect(
      await decodeAndVerifyCapabilityRecord(encodeCapabilityRecord(forged), NOW_MS),
    ).toBeNull();
  });

  it("decodeAndVerifyCapabilityRecord round-trips through bytes", async () => {
    const identity = await createIdentityFromSeed(SEED_A);

    const record = await signCapabilityRecord(await signableFor(identity), identity);
    const bytes = encodeCapabilityRecord(record);
    const decoded = await decodeAndVerifyCapabilityRecord(bytes, NOW_MS);

    expect(decoded).not.toBeNull();
    expect(decoded?.nodeId).toBe(record.nodeId);
  });

  it("decodeAndVerifyCapabilityRecord drops tampered bytes", async () => {
    const identity = await createIdentityFromSeed(SEED_A);

    const record = await signCapabilityRecord(await signableFor(identity), identity);
    // Tamper a field that is still schema-valid, so this proves the signature
    // check rather than the schema. ("attested" is no longer a legal
    // trustProfile, which would make the record fail before verification.)
    const tampered: CapabilityRecord = { ...record, peerId: `${record.peerId}-x` };
    const bytes = encodeCapabilityRecord(tampered);

    const decoded = await decodeAndVerifyCapabilityRecord(bytes, NOW_MS);
    expect(decoded).toBeNull();
  });
});

describe("subscribeCapabilityRecords", () => {
  it("bounds concurrent verification and ignores oversized gossip payloads", () => {
    let listener: ((event: CustomEvent<{ topic: string; data: Uint8Array }>) => void) | undefined;
    let started = 0;
    const pubsub = {
      publish: async () => undefined,
      subscribe: () => {},
      unsubscribe: () => {},
      addEventListener: (_event: string, next: (event: CustomEvent) => void) => {
        listener = next as (event: CustomEvent<{ topic: string; data: Uint8Array }>) => void;
      },
      removeEventListener: () => {},
    };
    const stop = subscribeCapabilityRecords(
      pubsub,
      () => {},
      () => {
        started += 1;
        return new Promise(() => {
          // Keep verification pending so the concurrent admission limit is observable.
        });
      },
    );

    listener?.({
      detail: {
        topic: "mesh/1/capabilities",
        data: new Uint8Array(MAX_CAPABILITY_GOSSIP_BYTES + 1),
      },
    } as CustomEvent<{ topic: string; data: Uint8Array }>);
    expect(started).toBe(0);

    for (let index = 0; index < 64; index += 1) {
      listener?.({
        detail: { topic: "mesh/1/capabilities", data: Uint8Array.of(index) },
      } as CustomEvent<{ topic: string; data: Uint8Array }>);
    }

    expect(started).toBeLessThanOrEqual(16);
    stop();
  });
});

describe("CapabilityRecordSchema bounds", () => {
  it.each([
    ["an unknown trustProfile", { trustProfile: "attested" }],
    ["a short public key", { publicKeyHex: "aabb" }],
    ["an odd-nibble signature", { signatureHex: `${"a".repeat(128)}f` }],
    ["an unknown top-level key", { injected: "junk" }],
    ["an empty executor list", { executors: [] }],
  ])("rejects %s", async (_name, patch) => {
    const identity = await createIdentityFromSeed(SEED_A);
    const record = await signCapabilityRecord(await signableFor(identity), identity);

    const bytes = encodeCapabilityRecord({
      ...record,
      ...patch,
    } as unknown as CapabilityRecord);

    await expect(decodeAndVerifyCapabilityRecord(bytes, NOW_MS)).resolves.toBeNull();
  });

  it("rejects a record that expires before it was issued", async () => {
    const identity = await createIdentityFromSeed(SEED_A);
    const signable = await signableFor(identity);
    const record = await signCapabilityRecord(
      { ...signable, expiresAtMs: signable.issuedAtMs },
      identity,
    );

    const bytes = encodeCapabilityRecord(record);

    await expect(decodeAndVerifyCapabilityRecord(bytes, NOW_MS)).resolves.toBeNull();
  });
});

/**
 * A capability record carries two names for the same node: the mesh `nodeId`
 * and the libp2p `peerId` a reader would dial. Only the first was bound to the
 * signing key, so a record could bind its own nodeId honestly and point the
 * peerId at somebody else — a signed instruction to send that node's work
 * elsewhere. ADR 0002 makes both deterministic functions of the same key, so
 * the second binding costs nothing to check.
 */
describe("capability record peerId binding", () => {
  it("refuses a record whose peerId belongs to another key", async () => {
    const identity = await createIdentityFromSeed(SEED_A);
    const other = await createIdentityFromSeed(SEED_B);
    const signable = await signableFor(identity, {
      peerId: peerIdFromPublicKeyBytes(await other.getPublicKey()),
    });

    const record = await signCapabilityRecord(signable, identity);

    const result = await verifyCapabilityRecord(record, NOW_MS);
    expect(result.ok).toBe(false);
  });

  it("refuses a peerId that is not a peer id at all", async () => {
    const identity = await createIdentityFromSeed(SEED_A);
    const signable = await signableFor(identity, { peerId: "not-a-peer-id" });

    const record = await signCapabilityRecord(signable, identity);

    expect((await verifyCapabilityRecord(record, NOW_MS)).ok).toBe(false);
  });

  it("accepts the peerId that derives from the signing key", async () => {
    const identity = await createIdentityFromSeed(SEED_A);

    const record = await signCapabilityRecord(await signableFor(identity), identity);

    expect((await verifyCapabilityRecord(record, NOW_MS)).ok).toBe(true);
  });
});
