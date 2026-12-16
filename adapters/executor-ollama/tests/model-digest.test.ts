import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { defined } from "../../../tests/support/defined.js";
import { probeOllamaModelDigest } from "../src/model-digest.js";

let stub: ReturnType<typeof createServer> | null = null;

afterEach(async () => {
  if (stub !== null) {
    await new Promise<void>((resolve) => defined(stub).close(() => resolve()));
    stub = null;
  }
});

async function listen(
  handler: (body: unknown) => { status: number; json: unknown },
): Promise<string> {
  stub = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      let body: unknown;
      if (chunks.length > 0) {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      }
      const result = handler(body);
      res.writeHead(result.status, { "content-type": "application/json" });
      res.end(JSON.stringify(result.json));
    });
  });
  const port = await new Promise<number>((resolve) => {
    defined(stub).listen(0, "127.0.0.1", () => {
      const addr = defined(stub).address();
      resolve(typeof addr === "object" && addr !== null ? addr.port : 0);
    });
  });
  return `http://127.0.0.1:${port}`;
}

describe("probeOllamaModelDigest", () => {
  it("returns the digest when /api/show reports one", async () => {
    const baseUrl = await listen((body) => {
      expect(body).toEqual({ model: "llama3.2" });
      return {
        status: 200,
        json: { digest: "sha256:deadbeef" },
      };
    });

    await expect(probeOllamaModelDigest({ baseUrl, model: "llama3.2" })).resolves.toBe(
      "sha256:deadbeef",
    );
  });

  it("returns undefined when Ollama omits digest or is unreachable", async () => {
    const baseUrl = await listen(() => ({ status: 200, json: { details: {} } }));
    await expect(probeOllamaModelDigest({ baseUrl, model: "llama3.2" })).resolves.toBeUndefined();

    await expect(
      probeOllamaModelDigest({
        baseUrl: "http://127.0.0.1:1",
        model: "llama3.2",
        timeoutMs: 50,
      }),
    ).resolves.toBeUndefined();
  });
});
