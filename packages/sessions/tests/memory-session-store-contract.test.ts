import { describeSessionStoreContract } from "@mesh/testing/session-store-contract";
import { createMemorySessionStore } from "../src/index.js";

describeSessionStoreContract("memory", () => createMemorySessionStore());
