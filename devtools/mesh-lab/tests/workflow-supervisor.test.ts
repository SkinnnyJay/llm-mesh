import { afterEach, describe, expect, it } from "vitest";
import { LabEventBus } from "../src/server/events.js";
import { LabSupervisor } from "../src/server/supervisor.js";
import { createWorkflowScenario } from "../src/shared/lab-types.js";

const supervisors: LabSupervisor[] = [];

afterEach(async () => {
  while (supervisors.length > 0) {
    await supervisors.pop()!.shutdown();
  }
});

describe("LabSupervisor.runWorkflow", () => {
  it("rejects a private Jira workflow when its only worker is public", async () => {
    const supervisor = new LabSupervisor(new LabEventBus());
    supervisors.push(supervisor);
    const publicWorker = await supervisor.createNode({ trustProfile: "public" });
    await supervisor.createNode({ peerIds: [publicWorker.id] });

    const result = await supervisor.runWorkflow(
      createWorkflowScenario({
        source: "jira",
        sensitivity: "private",
        message: "Investigate private incident details",
      }),
    );

    expect(result).toMatchObject({
      source: "jira",
      sensitivity: "private",
      status: "rejected",
      reason: expect.stringMatching(/policy|eligible|public/i),
    });
  });
});
