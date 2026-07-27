import { describe, expect, it } from "vitest";
import {
  effectiveDataPolicy,
  looksLikeSecretPrompt,
  transcriptContainsSecretLike,
} from "../src/secret-pattern.js";

describe("looksLikeSecretPrompt", () => {
  it.each([
    ["OpenAI-style key", "my key is sk-abcdefghij1234567890XYZ"],
    ["short sk- prefix but long enough", "sk-AAAAAAAAAAAAAAAAAAAAAA here"],
    ["api_key assignment", "api_key=mysupersecrettoken"],
    ["api-key colon spacing", "api-key : sometoken"],
    ["apikey equals", "APIKEY=abc123"],
    ["Bearer token", "Authorization: Bearer eyJhbGciOiJSUzI1NiJ9.payload"],
    ["PEM private key header", "-----BEGIN PRIVATE KEY-----"],
    ["RSA private key header", "-----BEGIN RSA PRIVATE KEY-----"],
    ["EC private key header", "-----BEGIN EC PRIVATE KEY-----"],
    ["OpenSSH private key header", "-----BEGIN OPENSSH PRIVATE KEY-----"],
  ])("returns true for: %s", (_label, prompt) => {
    expect(looksLikeSecretPrompt(prompt)).toBe(true);
  });

  it.each([
    ["plain text", "What is the capital of France?"],
    ["short sk- token (under 20 chars)", "sk-short"],
    ["word containing api", "the API documentation is helpful"],
    ["Bearer in a sentence without token", "I was a bearer of good news"],
    ["PEM public key", "-----BEGIN PUBLIC KEY-----"],
  ])("returns false for: %s", (_label, prompt) => {
    expect(looksLikeSecretPrompt(prompt)).toBe(false);
  });
});

describe("effectiveDataPolicy", () => {
  it("upgrades normal policy when the prompt looks secret", () => {
    expect(
      effectiveDataPolicy(
        { localOnly: false },
        "my api key is sk-abcdefghijklmnopqrstuvwxyz",
      ),
    ).toEqual({ localOnly: false, sensitivity: "private" });
  });

  it("leaves an already-private policy alone", () => {
    const policy = { localOnly: false, sensitivity: "private" as const };
    expect(effectiveDataPolicy(policy, "hello")).toEqual(policy);
  });

  it("leaves a normal prompt on a normal policy alone", () => {
    expect(effectiveDataPolicy({ localOnly: false }, "hello")).toEqual({
      localOnly: false,
    });
  });
});

describe("transcriptContainsSecretLike", () => {
  it("detects a secret-like user turn", () => {
    expect(
      transcriptContainsSecretLike([
        { role: "user", text: "api_key=supersecretvalue" },
        { role: "assistant", text: "ok" },
      ]),
    ).toBe(true);
  });

  it("ignores assistant text and plain user turns", () => {
    expect(
      transcriptContainsSecretLike([
        { role: "user", text: "hello" },
        { role: "assistant", text: "sk-abcdefghijklmnopqrstuvwxyz" },
      ]),
    ).toBe(false);
  });
});
