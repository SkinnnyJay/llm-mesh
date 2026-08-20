import { createMemoryReplayMemory } from "@mesh/node-core";
import { describeReplayMemoryContract } from "../src/replay-contract.js";

describeReplayMemoryContract("in-memory", () => createMemoryReplayMemory());
