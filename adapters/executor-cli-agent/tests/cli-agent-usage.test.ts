/**
 * An agent CLI reports its own usage, in one of two shapes: the mesh's simple
 * `{"type":"usage"}` line, or ACP's `result.usage` on the final response. Both
 * become one `usage` event, carrying only what the agent said (ADR 0026).
 */
import { describe, expect, it } from "vitest";
import { parseCliAgentLine } from "../src/index.js";

const parse = (line: object) => parseCliAgentLine(JSON.stringify(line), "req_cli", 4);

describe("cli-agent usage", () => {
  it("reads the mesh's simple usage line", () => {
    expect(
      parse({
        type: "usage",
        inputTokens: 120,
        outputTokens: 30,
        reasoningTokens: 12,
        model: "claude-sonnet-5-5",
        costUsd: 0.0031,
      }),
    ).toEqual([
      {
        requestId: "req_cli",
        sequence: 4,
        type: "usage",
        inputTokens: 120,
        outputTokens: 30,
        reasoningTokens: 12,
        model: "claude-sonnet-5-5",
        costUsd: 0.0031,
      },
    ]);
  });

  it("reads ACP's result.usage, in snake case, ahead of the completion", () => {
    expect(
      parse({
        jsonrpc: "2.0",
        id: 2,
        result: {
          stopReason: "end_turn",
          usage: { input_tokens: 900, output_tokens: 75, thought_tokens: 40, total_cost_usd: 0.012 },
        },
      }),
    ).toEqual([
      {
        requestId: "req_cli",
        sequence: 4,
        type: "usage",
        inputTokens: 900,
        outputTokens: 75,
        reasoningTokens: 40,
        costUsd: 0.012,
      },
      { requestId: "req_cli", sequence: 5, type: "completed" },
    ]);
  });

  it("completes without usage when the final result carries none", () => {
    expect(parse({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } })).toEqual([
      { requestId: "req_cli", sequence: 4, type: "completed" },
    ]);
  });

  it("drops a usage line with no token counts rather than reporting zeros", () => {
    expect(parse({ type: "usage", model: "x", costUsd: 1 })).toEqual([]);
  });

  it("ignores figures it cannot trust", () => {
    expect(
      parse({ type: "usage", inputTokens: 3, outputTokens: -1, costUsd: -5, model: "" }),
    ).toEqual([
      { requestId: "req_cli", sequence: 4, type: "usage", inputTokens: 3, outputTokens: 0 },
    ]);
  });
});
