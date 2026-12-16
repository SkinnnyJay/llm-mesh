import { HttpStatus } from "@mesh/domain";
import type { FastifyInstance } from "fastify";
import { createWorkflowScenario } from "../shared/lab-types.js";
import { errorText, WorkflowBody } from "./request-schemas.js";
import type { LabSupervisor } from "./supervisor.js";

export function registerWorkflowRoutes(app: FastifyInstance, supervisor: LabSupervisor): void {
  app.post("/api/workflows/run", async (request, reply) => {
    const parsed = WorkflowBody.safeParse(request.body ?? {});
    if (!parsed.success) {
      reply.code(HttpStatus.BadRequest);
      return { error: "invalid_workflow_request" };
    }
    try {
      const result = await supervisor.runWorkflow(createWorkflowScenario(parsed.data));
      return { ...result, topology: supervisor.topology() };
    } catch (error) {
      reply.code(HttpStatus.BadRequest);
      return { error: errorText(error) };
    }
  });
}
