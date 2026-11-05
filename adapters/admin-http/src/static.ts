import { readFile, stat } from "node:fs/promises";
import path from "node:path";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

export interface StaticFile {
  body: Buffer;
  contentType: string;
  /** Hashed asset names never change, so they can be cached for good. */
  immutable: boolean;
}

/**
 * Serves the console's built files. A path that resolves outside the
 * directory, or to something that is not a regular file, is not found. Any
 * other unknown path gets `index.html`, because the console routes on the
 * client.
 */
export async function readStatic(root: string, urlPath: string): Promise<StaticFile | null> {
  const base = path.resolve(root);
  let relative: string;
  try {
    relative = decodeURIComponent(urlPath.split("?")[0] ?? "/");
  } catch {
    return null;
  }
  if (relative.includes("\0")) return null;
  const candidate = path.resolve(base, `.${relative}`);
  if (candidate !== base && !candidate.startsWith(`${base}${path.sep}`)) return null;

  const file = await regularFile(candidate);
  const target = file ?? (path.extname(candidate) === "" ? path.join(base, "index.html") : null);
  if (target === null) return null;
  if (file === null && (await regularFile(target)) === null) return null;
  return {
    body: await readFile(target),
    contentType: CONTENT_TYPES[path.extname(target)] ?? "application/octet-stream",
    immutable: target.includes(`${path.sep}assets${path.sep}`),
  };
}

async function regularFile(candidate: string): Promise<string | null> {
  try {
    return (await stat(candidate)).isFile() ? candidate : null;
  } catch {
    return null;
  }
}
