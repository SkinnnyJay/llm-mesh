import { describe, expect, it } from "vitest";
import { createWorkflowScenario } from "../src/shared/lab-types.js";

describe("createWorkflowScenario", () => {
  it("creates a private Jira workflow with a bounded local preview", () => {
    const scenario = createWorkflowScenario({
      source: "jira",
      sensitivity: "private",
      message: "Investigate a deployment failure",
    });

    expect(scenario).toMatchObject({
      source: "jira",
      sensitivity: "private",
      message: "Investigate a deployment failure",
      preview: "Investigate a deployment failure",
    });
    expect(scenario.id).toMatch(/^workflow_/);
  });
});
