import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { describeSessionStoreContract } from "@mesh/testing/session-store-contract";
import { createSqliteMeshStore } from "../src/index.js";

let store: ReturnType<typeof createSqliteMeshStore> | null = null;

describeSessionStoreContract(
  "sqlite",
  () => {
    store = createSqliteMeshStore(
      path.join(os.tmpdir(), `mesh-session-contract-${randomBytes(8).toString("hex")}.db`),
    );
    return store.sessionStore;
  },
  {
    cleanup: () => {
      store?.close();
      store = null;
    },
  },
);
