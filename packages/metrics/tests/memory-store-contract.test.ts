import { describeMetricsStoreContract } from "@mesh/testing/metrics-store-contract";
import { createMemoryMetricsStore } from "../src/index.js";

describeMetricsStoreContract("createMemoryMetricsStore", () => createMemoryMetricsStore());
