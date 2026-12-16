#!/usr/bin/env node
import { Command } from "commander";
import { registerChatCommand } from "./cli-chat.js";
import { registerCheckpointCommands } from "./cli-checkpoint.js";
import { loadCliContext } from "./cli-context.js";
import { registerFailoverCommand } from "./cli-failover.js";
import { registerInspectionCommands, registerPingCommand } from "./cli-inspect.js";
import { CLIENT_NAME } from "./client-name.js";
import { loadMeshEnv } from "./env.js";
import { bootstrapOtel } from "./otel.js";

loadMeshEnv();
bootstrapOtel();

const context = await loadCliContext();

const program = new Command();

program
  .name(CLIENT_NAME)
  .description("Talk to a mesh node")
  .option("--config <path>", "YAML config file (default: ./mesh-client.yaml or .yml if present)")
  .hook("preAction", () => {
    if (context.configPath !== undefined) {
      process.stderr.write(`using config ${context.configPath}\n`);
    }
  });

registerPingCommand(program, context);
registerChatCommand(program, context);
registerInspectionCommands(program, context);
registerCheckpointCommands(program, context);
registerFailoverCommand(program, context);

try {
  await program.parseAsync(process.argv);
} catch (error) {
  process.stderr.write(`mesh-client: ${(error as Error).message}\n`);
  process.exitCode = 1;
}
