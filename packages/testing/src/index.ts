// ./executor-contract.js and ./transport-contract.js import vitest; they stay
// off this barrel so runtime consumers (mesh-node) never load the test runner.
// Import them via "@mesh/testing/executor-contract" and
// "@mesh/testing/transport-contract".
export { createFakeExecutor, type FakeExecutorOptions } from "@mesh/node-core";
export { bytesToHex, collect } from "./helpers.js";
export { createInProcessTransport } from "./in-process-transport.js";
export { MeshTestHarness } from "./mesh-test-harness.js";
