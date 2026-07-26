import { asRequestId } from "@mesh/domain";
import type { ExecutionEvent } from "@mesh/node-core";
import { describe, expect, it } from "vitest";
import { createOllamaExecutor } from "../src/index.js";

const baseUrl = process.env.MESH_OLLAMA_URL ?? "http://127.0.0.1:11434";

async function probeInstalledModel(): Promise<string | null> {
  try {
    const response = await fetch(`${baseUrl}/api/tags`, {
      signal: AbortSignal.timeout(500),
    });
    if (!response.ok) {
      return null;
    }
    const body = (await response.json()) as { models?: ReadonlyArray<{ name?: unknown }> };
    const name = body.models?.[0]?.name;
    return typeof name === "string" ? name : null;
  } catch {
    return null;
  }
}

const probedModel = await probeInstalledModel();
const live = process.env.MESH_OLLAMA_LIVE === "1" || probedModel !== null;
const model = process.env.MESH_OLLAMA_MODEL ?? probedModel ?? "llama3.2";

describe.skipIf(!live)("createOllamaExecutor against a live daemon", () => {
  it(
    "streams a real model reply",
    async () => {
      const executor = createOllamaExecutor({ baseUrl, model });
      const requestId = asRequestId("request_live");
      const events: ExecutionEvent[] = [];

      for await (const event of executor.execute({
        requestId,
        prompt: "Reply with the single word: hi",
      })) {
        events.push(event);
      }

      expect(events.at(0)).toMatchObject({ type: "accepted" });
      expect(events.at(-1)).toMatchObject({ type: "completed" });
    },
    60_000,
  );
});
