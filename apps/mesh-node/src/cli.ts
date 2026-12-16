#!/usr/bin/env node
import { Command } from "commander";
import { registerDoctorCommand } from "./cli-doctor.js";
import { registerGrantCommands } from "./cli-grant.js";
import { registerDiscoverCommand, registerInspectionCommands } from "./cli-network.js";
import { registerStartCommand } from "./cli-start.js";
import { NODE_NAME } from "./defaults.js";
import { loadMeshEnv } from "./env.js";
import { bootstrapOtel } from "./otel.js";

loadMeshEnv();
bootstrapOtel();

const program = new Command();

program.name(NODE_NAME).description("Run a local mesh node");

registerStartCommand(program);
registerDiscoverCommand(program);
registerDoctorCommand(program);
registerGrantCommands(program);
registerInspectionCommands(program);

try {
  await program.parseAsync(process.argv);
} catch (error) {
  process.stderr.write(`mesh-node: ${(error as Error).message}\n`);
  process.exitCode = 1;
}
