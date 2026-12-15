#!/usr/bin/env node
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

fixture.policyDigest = await computePolicyDigest(fixture.envelope.payload.policy);
fixture.envelope.sender = nodeId;
fixture.envelope.senderPublicKey = publicKey;
fixture.envelope.policyDigest = fixture.policyDigest;
const signableEnvelope = buildSignableEnvelope(fixture.envelope);
fixture.envelopeCanonical = canonicalJson(signableEnvelope);
fixture.envelope.signature = hex(await identity.sign(canonicalBytes(signableEnvelope)));

fixture.checkpoint.issuerNodeId = nodeId;
fixture.checkpoint.issuerPublicKey = publicKey;
fixture.checkpoint.policyDigest = fixture.policyDigest;
const signableCheckpoint = buildSignableCheckpoint(fixture.checkpoint);
fixture.checkpointCanonical = canonicalJson(signableCheckpoint);
fixture.checkpoint.signature = hex(
  await identity.sign(canonicalCheckpointBytes(signableCheckpoint)),
);

fixture.attestation.nodeId = nodeId;
fixture.attestation.publicKey = publicKey;
const signableAttestation = buildSignableAttestationEvidence(fixture.attestation);
fixture.attestationCanonical = canonicalJson(signableAttestation);
fixture.attestation.signature = hex(
  await identity.sign(canonicalAttestationEvidenceBytes(signableAttestation)),
);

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
