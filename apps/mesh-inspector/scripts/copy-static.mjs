import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
await mkdir(path.join(root, "dist"), { recursive: true });
// static/ stays at package root; CLI resolves it relative to dist/..
await copyFile(path.join(root, "static/index.html"), path.join(root, "dist/index.html")).catch(
  () => undefined,
);
