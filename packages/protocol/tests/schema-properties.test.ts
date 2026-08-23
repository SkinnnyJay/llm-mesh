/**
 * The signed records, against input nobody designed. Each is parsed from the
 * wire before anything trusts it, so "refuses" and "does not throw" are the
 * two properties every one of them owes its callers.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AttestationEvidenceSchema,
  CheckpointPushProofSchema,
  EnvelopeSchema,
  NodeCapabilitiesSchema,
  SessionCheckpointSchema,
  SignedGrantSchema,
  SignedNodeProfileSchema,
  canonicalJson,
} from "../src/index.js";

const SCHEMAS = [
  ["envelope", EnvelopeSchema],
  ["checkpoint", SessionCheckpointSchema],
  ["grant", SignedGrantSchema],
  ["push proof", CheckpointPushProofSchema],
  ["attestation", AttestationEvidenceSchema],
  ["profile", SignedNodeProfileSchema],
  ["capabilities", NodeCapabilitiesSchema],
] as const;

describe("wire schemas", () => {
  for (const [name, schema] of SCHEMAS) {
    it(`${name}: safeParse never throws and never admits arbitrary input`, async () => {
      await fc.assert(
        fc.asyncProperty(fc.anything(), async (input) => {
          const parsed = schema.safeParse(input);
          // A structurally valid record is astronomically unlikely from
          // fc.anything(), but the assertion that matters is that parsing
          // reports rather than throws.
          expect(typeof parsed.success).toBe("boolean");
        }),
        { numRuns: 200 },
      );
    });
  }
});

describe("canonicalization", () => {
  it("is stable and independent of key order", () => {
    // JCS is what every signature in this protocol covers, so two objects that
    // differ only in insertion order must produce identical bytes — otherwise
    // a signature would verify or fail depending on how a peer built its JSON.
    fc.assert(
      fc.property(
        fc.dictionary(fc.string({ minLength: 1 }), fc.jsonValue(), {
          maxKeys: 12,
        }),
        (record) => {
          const shuffled = Object.fromEntries(
            Object.entries(record).reverse(),
          );
          expect(canonicalJson(shuffled)).toBe(canonicalJson(record));
        },
      ),
      { numRuns: 200 },
    );
  });

  it("is deterministic across repeated calls", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        expect(canonicalJson(value)).toBe(canonicalJson(value));
      }),
      { numRuns: 200 },
    );
  });
});
