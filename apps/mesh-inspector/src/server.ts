import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fetchWithTimeout, readResponseBytesWithLimit } from "@mesh/transport-http";

export const LOOPBACK_HOST = "127.0.0.1";

const HTTP_OK = 200;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATIC = path.join(ROOT, "static");

/** The only node surfaces the inspector will fetch on a browser's behalf. */
const PROXY_ALLOWLIST: ReadonlySet<string> = new Set([
  "/health",
  "/v1/stats",
  "/v1/profile",
  "/v1/attestation",
  "/v1/capabilities",
]);

const CONTENT_TYPES: ReadonlyArray<readonly [extension: string, type: string]> = [
  [".js", "text/javascript"],
  [".css", "text/css"],
];

/** The page is one file with inline script and style, and fetches only from itself. */
const PAGE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'";
const DATA_CSP = "default-src 'none'";
const NOT_FOUND_BODY = "not found";

const BASE_HEADERS = { "x-content-type-options": "nosniff", "cache-control": "no-store" } as const;

function notFound(res: ServerResponse): void {
  res.writeHead(HTTP_NOT_FOUND, { ...BASE_HEADERS, "content-type": "text/plain" });
  res.end(NOT_FOUND_BODY);
}

async function proxy(res: ServerResponse, nodeUrl: string, targetPath: string): Promise<void> {
  const upstream = await fetchWithTimeout(`${nodeUrl}${targetPath}`);
  const body = Buffer.from(await readResponseBytesWithLimit(upstream));
  // Whatever the node says it sent, the browser is told it is JSON: a page the
  // upstream could be made to return must never run as script.
  res.writeHead(upstream.status, {
    ...BASE_HEADERS,
    "content-type": "application/json",
    "content-security-policy": DATA_CSP,
  });
  res.end(body);
}

async function serveStatic(res: ServerResponse, pathname: string): Promise<void> {
  const file = pathname === "/" || pathname === "" ? "index.html" : pathname.replace(/^\//, "");
  if (file.includes("..")) return notFound(res);
  const content = await readFile(path.join(STATIC, file));
  const type = CONTENT_TYPES.find(([extension]) => file.endsWith(extension))?.[1] ?? "text/html";
  res.writeHead(HTTP_OK, {
    ...BASE_HEADERS,
    "content-type": type,
    "content-security-policy": PAGE_CSP,
  });
  res.end(content);
}

/**
 * Only the exact address the inspector was bound to is a valid Host. A page on
 * another origin that rebinds its DNS name to this address still sends its own
 * name as Host, so it cannot read what the inspector proxies. `localhost` is
 * accepted for the loopback default, since it can only resolve to loopback.
 */
function allowedHosts(host: string, port: number | undefined): ReadonlySet<string> {
  const name = host.includes(":") ? `[${host}]` : host;
  const allowed = new Set([`${name}:${port}`]);
  if (host === LOOPBACK_HOST) allowed.add(`localhost:${port}`);
  return allowed;
}

export interface InspectorOptions {
  nodeUrl: string;
  host: string;
}

export function createInspectorServer(options: InspectorOptions): Server {
  const { nodeUrl, host } = options;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // The port the connection arrived on is the bound one, so nothing about it
    // is taken from the request.
    const hosts = allowedHosts(host, req.socket.localPort);
    if (!hosts.has((req.headers.host ?? "").toLowerCase())) {
      res.writeHead(HTTP_FORBIDDEN, { ...BASE_HEADERS, "content-type": "text/plain" });
      res.end("forbidden");
      return;
    }
    const url = new URL(req.url ?? "/", "http://inspector.invalid");
    if (url.pathname.startsWith("/proxy/")) {
      const target = url.pathname.slice("/proxy".length);
      if (!PROXY_ALLOWLIST.has(target)) return notFound(res);
      await proxy(res, nodeUrl, target);
    } else {
      await serveStatic(res, url.pathname);
    }
  };

  return createServer((req, res) => {
    // A constant body: an error message could carry a path or an upstream detail.
    handle(req, res).catch(() => notFound(res));
  });
}
