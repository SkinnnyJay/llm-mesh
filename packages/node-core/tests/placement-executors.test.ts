/**
 * Choosing a peer when the request names an executor.
 *
 * A peer's advertised executors are a claim, not a fact (invariant 2), so this
 * is a preference and a cheap exclusion — never a guarantee. The worker still
 * refuses what it cannot serve, and a gateway routes around a refusal.
 */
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
    // Not having probed a peer is not evidence it cannot serve the request.
    // Dropping it would make an unprobed mesh unusable the moment a client
    // names an executor.
    const peers = [unknown("a"), known("b", ["ollama"]), unknown("c")];

    expect(
      selectPeers({ peers, policy: normal, executor: "ollama" }).map((p) => p.baseUrl),
    ).toEqual(["b", "a", "c"]);
  });

  it("excludes a peer that says it does not run the kind", () => {
    // Cheap and safe: the worst case is skipping a peer that would have worked
    // had it been lying, and a peer lying the other way is refused on arrival.
    const peers = [known("a", ["fake"]), known("b", ["ollama"])];

    expect(
      selectPeers({ peers, policy: normal, executor: "cli-agent" }).map((p) => p.baseUrl),
    ).toEqual([]);
  });

  it("still refuses a public peer private work, whatever it runs", () => {
    // Trust outranks capability: a peer that runs exactly the right executor
    // is still the wrong place for private work.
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
    // Placement ranks by capability; the caller's preferred-peer ordering
    // survives inside a rank, so a sticky session stays sticky.
    const peers = [known("a", ["ollama"]), known("b", ["ollama"]), unknown("c")];

    expect(
      selectPeers({ peers, policy: normal, executor: "ollama" }).map((p) => p.baseUrl),
    ).toEqual(["a", "b", "c"]);
  });
});
