#!/usr/bin/env node
import { Command } from "commander";
import { chat } from "./chat.js";
import { PONG_RESPONSE, ping } from "./ping.js";

const program = new Command();

program.name("mesh-client").description("Talk to a mesh node");

program
  .command("ping")
  .description("Send a signed PING! and expect PONG!")
  .requiredOption("--url <url>", "base url of the node, e.g. http://127.0.0.1:8787")
  .action(async (options: { url: string }) => {
    const text = await ping(options.url);
    if (text !== PONG_RESPONSE) {
      throw new Error(`expected ${PONG_RESPONSE} but received ${JSON.stringify(text)}`);
    }
    process.stdout.write(`${PONG_RESPONSE}\n`);
  });

program
  .command("chat")
  .description("Send a signed prompt and print the streamed answer")
  .requiredOption("--url <url>", "base url of the node, e.g. http://127.0.0.1:8787")
  .requiredOption("--message <text>", "prompt to send")
  .option("--private", "mark the prompt private so it never reaches a public peer")
  .action(async (options: { url: string; message: string; private?: boolean }) => {
    const answer = await chat({
      url: options.url,
      message: options.message,
      private: options.private ?? false,
    });
    process.stdout.write(`${answer}\n`);
  });

try {
  await program.parseAsync(process.argv);
} catch (error) {
  process.stderr.write(`mesh-client: ${(error as Error).message}\n`);
  process.exitCode = 1;
}
