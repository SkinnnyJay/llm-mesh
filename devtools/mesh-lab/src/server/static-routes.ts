import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HttpStatus } from "@mesh/domain";
import type { FastifyInstance, FastifyReply } from "fastify";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const WEB_DIST = path.join(ROOT, "dist/web");

const CONTENT_TYPES: ReadonlyArray<readonly [extension: string, type: string]> = [
  [".js", "text/javascript"],
  [".css", "text/css"],
  [".svg", "image/svg+xml"],
  [".html", "text/html"],
];

function contentType(file: string): string {
  const match = CONTENT_TYPES.find(([extension]) => file.endsWith(extension));
  return match?.[1] ?? "application/octet-stream";
}

/** The requested file, else the app shell, else a hint that the UI is not built. */
async function sendWebFile(reply: FastifyReply, relative: string) {
  try {
    const content = await readFile(path.join(WEB_DIST, relative));
    reply.type(contentType(relative));
    return content;
  } catch {
    try {
      const fallback = await readFile(path.join(WEB_DIST, "index.html"));
      reply.type("text/html");
      return fallback;
    } catch {
      reply.code(HttpStatus.ServiceUnavailable);
      return "mesh-lab web UI not built — run: npm run lab:build";
    }
  }
}

/** Serves the built web UI for anything that is not an API route. */
export function registerWebRoutes(app: FastifyInstance): void {
  app.setNotFoundHandler(async (request, reply) => {
    if (request.url.startsWith("/api/")) {
      reply.code(HttpStatus.NotFound);
      return { error: "not_found" };
    }
    const urlPath = request.url.split("?")[0] ?? "/";
    const relative = urlPath === "/" || urlPath === "" ? "index.html" : urlPath.replace(/^\//, "");
    if (relative.includes("..")) {
      reply.code(HttpStatus.BadRequest);
      return "bad path";
    }
    return sendWebFile(reply, relative);
  });
}
