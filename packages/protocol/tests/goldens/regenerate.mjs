#!/usr/bin/env node
/**
 * Regenerates the signed values in wire-v1.json from the locked seed.
 *
 * The goldens are the cross-language wire contract (invariant 10), so their
 * signatures must never be hand-edited: run this instead. It only rewrites the
 * derived fields — canonical strings, digests and signatures — from the record
 * bodies already in the file, so a deliberate change to a record body is made
 * there and re-signed here.
 *
 *   node packages/protocol/tests/goldens/regenerate.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createIdentityFromSeed } from "@mesh/identity";
import {
  buildSignableAttestationEvidence,
  buildSignableCheckpoint,
  buildSignableEnvelope,
  canonicalAttestationEvidenceBytes,
  canonicalCheckpointBytes,
  canonicalBytes,
  canonicalJson,
  computePolicyDigest,
  buildSignableGrant,
  canonicalGrantBytes,
} from "@mesh/protocol";

const here = path.dirname(fileURLToPath(import.meta.url));
const file = path.join(here, "wire-v1.json");
const fixture = JSON.parse(readFileSync(file, "utf8"));

const identity = await createIdentityFromSeed(Buffer.from(fixture.seedHex, "hex"));
const publicKey = Buffer.from(await identity.getPublicKey()).toString("hex");
const nodeId = await identity.getNodeId();
const hex = (bytes) => Buffer.from(bytes).toString("hex");

fixture.nodeId = nodeId;
fixture.publicKey = publicKey;

// --- envelope -------------------------------------------------------------
// policyDigest covers the policy exactly as it travels on the wire, before any
// schema defaults are applied.
fixture.policyDigest = await computePolicyDigest(fixture.envelope.payload.policy);
fixture.envelope.sender = nodeId;
fixture.envelope.senderPublicKey = publicKey;
fixture.envelope.policyDigest = fixture.policyDigest;
const signableEnvelope = buildSignableEnvelope(fixture.envelope);
fixture.envelopeCanonical = canonicalJson(signableEnvelope);
fixture.envelope.signature = hex(await identity.sign(canonicalBytes(signableEnvelope)));

// --- checkpoint -----------------------------------------------------------
fixture.checkpoint.issuerNodeId = nodeId;
fixture.checkpoint.issuerPublicKey = publicKey;
fixture.checkpoint.policyDigest = fixture.policyDigest;
const signableCheckpoint = buildSignableCheckpoint(fixture.checkpoint);
fixture.checkpointCanonical = canonicalJson(signableCheckpoint);
fixture.checkpoint.signature = hex(
  await identity.sign(canonicalCheckpointBytes(signableCheckpoint)),
);

// --- attestation ----------------------------------------------------------
fixture.attestation.nodeId = nodeId;
fixture.attestation.publicKey = publicKey;
const signableAttestation = buildSignableAttestationEvidence(fixture.attestation);
fixture.attestationCanonical = canonicalJson(signableAttestation);
fixture.attestation.signature = hex(
  await identity.sign(canonicalAttestationEvidenceBytes(signableAttestation)),
);

// --- grant ----------------------------------------------------------------
// The subject is the same locked identity every other record uses; the issuer
// is a second locked seed, because a grant is only meaningful when the signer
// is somebody other than the subject.
const rootIdentity = await createIdentityFromSeed(
  Buffer.from(fixture.grantRootSeedHex, "hex"),
);
fixture.grant.subjectPublicKey = publicKey;
fixture.grant.issuerPublicKey = hex(await rootIdentity.getPublicKey());
const signableGrant = buildSignableGrant(fixture.grant);
fixture.grantCanonical = canonicalJson(signableGrant);
fixture.grant.signature = hex(
  await rootIdentity.sign(canonicalGrantBytes(signableGrant)),
);

writeFileSync(file, `${JSON.stringify(fixture, null, 2)}\n`);
console.log(`regenerated ${path.relative(process.cwd(), file)}`);
