import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chat } from "@mesh/sdk";
import { type RunningNode, startNode } from "mesh-node";
import { afterEach, describe, expect, it } from "vitest";
import { defined } from "../../../tests/support/defined.js";

const running: RunningNode[] = [];
const dataDirs: string[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await defined(running.pop())
      .stop()
      .catch(() => {});
  }
  while (dataDirs.length > 0) {
    await rm(defined(dataDirs.pop()), { recursive: true, force: true });
  }
});

describe("@mesh/sdk", () => {
  it("chat reaches a fake node through the published entry", async () => {
    const dataDir = await mkdtemp(
      path.join(os.tmpdir(), `mesh-sdk-${randomBytes(4).toString("hex")}-`),
    );
    dataDirs.push(dataDir);
    const node = await startNode({ port: 0, dataDir, peers: [] });
    running.push(node);

    const answer = await chat({ url: node.baseUrl, message: "hello sdk" });

    expect(answer).toContain("hello");
    expect(answer).toContain("sdk");
  });
});
