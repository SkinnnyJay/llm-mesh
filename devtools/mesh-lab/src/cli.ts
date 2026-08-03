#!/usr/bin/env node
/**
 * mesh-lab — local insecure debug visualizer + supervisor.
 * Requires MESH_LAB=1. Binds loopback by default.
 */
import { Command } from "commander";
import {
  assertLabEnv,
  resolveLabBind,
  startLabServer,
} from "./server/index.js";

const program = new Command();
program
  .name("mesh-lab")
  .description(
    "Interactive Mesh Lab (requires MESH_LAB=1). Local supervisor + ring UI.",
  );

program
  .command("start")
  .description("Start the lab supervisor API and serve the ring UI")
  .option("--no-seed", "do not auto-spawn demo gateway/worker/client")
  .action(async (options: { seed: boolean }) => {
    try {
      assertLabEnv();
      const { host, port } = resolveLabBind();
      const server = await startLabServer({
        host,
        port,
        seedDemo: options.seed,
      });
      process.stdout.write(
        `mesh-lab listening http://${server.host}:${server.port} (MESH_LAB=1)\n`,
      );
      process.stdout.write(
        "WARNING: insecure local debug — message previews may appear in the UI.\n",
      );

      let shuttingDown = false;
      const shutdown = async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        try {
          await server.stop();
          process.exit(0);
        } catch (error) {
          process.stderr.write(
            `mesh-lab shutdown: ${error instanceof Error ? error.message : String(error)}\n`,
          );
          process.exit(1);
        }
      };
      process.once("SIGINT", () => void shutdown());
      process.once("SIGTERM", () => void shutdown());
    } catch (error) {
      process.stderr.write(
        `${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exit(1);
    }
  });

await program.parseAsync(process.argv);
