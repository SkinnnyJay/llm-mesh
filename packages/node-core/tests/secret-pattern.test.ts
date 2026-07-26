import { describe, expect, it } from "vitest";
import { looksLikeSecretPrompt } from "../src/secret-pattern.js";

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
