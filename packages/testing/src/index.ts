// ./executor-contract.js imports vitest; it stays off this barrel so runtime
// consumers (mesh-node) never load the test runner. Import it via
// "@mesh/testing/executor-contract".
export { createFakeExecutor } from "./fake-executor.js";
export { createInProcessTransport } from "./in-process-transport.js";
export { MeshTestHarness } from "./mesh-test-harness.js";
