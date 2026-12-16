import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { describeReplayMemoryContract } from "@mesh/testing/replay-contract";
import { createSqliteMeshStore } from "../src/index.js";

let store: ReturnType<typeof createSqliteMeshStore> | null = null;

describeReplayMemoryContract(
  "sqlite",
  () => {
    store = createSqliteMeshStore(
      path.join(os.tmpdir(), `mesh-replay-contract-${randomBytes(8).toString("hex")}.db`),
    );
    return store.replayMemory;
  },
  {
    cleanup: () => {
      store?.close();
      store = null;
    },
  },
);
