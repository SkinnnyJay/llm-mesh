import { describe, expect, it } from "vitest";
import { selectPeers, type PeerRef } from "../src/index.js";

const normal = { localOnly: false, sensitivity: "normal" as const };

const known = (baseUrl: string, executors: string[]): PeerRef => ({ baseUrl, executors });
const unknown = (baseUrl: string): PeerRef => ({ baseUrl });

describe("placement with a requested executor", () => {
  it("keeps every peer when the request names none", () => {
    const peers = [known("a", ["fake"]), known("b", ["ollama"]), unknown("c")];

    expect(selectPeers({ peers, policy: normal }).map((p) => p.baseUrl)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("puts peers known to run the kind first", () => {
    const peers = [known("a", ["fake"]), known("b", ["ollama"]), known("c", ["ollama"])];

    expect(
      selectPeers({ peers, policy: normal, executor: "ollama" }).map((p) => p.baseUrl),
    ).toEqual(["b", "c"]);
  });

  it("keeps peers whose executors are unknown, after the known matches", () => {
    const peers = [unknown("a"), known("b", ["ollama"]), unknown("c")];

    expect(
      selectPeers({ peers, policy: normal, executor: "ollama" }).map((p) => p.baseUrl),
    ).toEqual(["b", "a", "c"]);
  });

  it("excludes a peer that says it does not run the kind", () => {
    const peers = [known("a", ["fake"]), known("b", ["ollama"])];

    expect(
      selectPeers({ peers, policy: normal, executor: "cli-agent" }).map((p) => p.baseUrl),
    ).toEqual([]);
  });

  it("still refuses a public peer private work, whatever it runs", () => {
    const peers: PeerRef[] = [
      { baseUrl: "public", trustProfile: "public", executors: ["ollama"] },
      { baseUrl: "owned", trustProfile: "owned", executors: ["ollama"] },
    ];

    expect(
      selectPeers({
        peers,
        policy: { localOnly: false, sensitivity: "private" },
        executor: "ollama",
      }).map((p) => p.baseUrl),
    ).toEqual(["owned"]);
  });

  it("preserves the caller's order within each group", () => {
    const peers = [known("a", ["ollama"]), known("b", ["ollama"]), unknown("c")];

    expect(
      selectPeers({ peers, policy: normal, executor: "ollama" }).map((p) => p.baseUrl),
    ).toEqual(["a", "b", "c"]);
  });
});
