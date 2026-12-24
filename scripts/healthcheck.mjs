#!/usr/bin/env node
// Container health probe: exits 0 when the URL answers with a 2xx status, 1 otherwise.
//
//   node scripts/healthcheck.mjs <url>
//
// Without an argument it reads HEALTHCHECK_URL. HEALTHCHECK_TIMEOUT_MS bounds the
// request (default 4000).

import { get } from "node:http";

const DEFAULT_TIMEOUT_MS = 4000;
const HTTP_OK_MIN = 200;
const HTTP_OK_MAX = 299;

const url = process.argv[2] ?? process.env.HEALTHCHECK_URL;
if (!url) {
  process.stderr.write("usage: healthcheck.mjs <url> (or set HEALTHCHECK_URL)\n");
  process.exit(2);
}
const timeout = Number(process.env.HEALTHCHECK_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS);

get(url, { timeout }, (response) => {
  response.resume();
  const healthy = response.statusCode >= HTTP_OK_MIN && response.statusCode <= HTTP_OK_MAX;
  process.exit(healthy ? 0 : 1);
})
  .on("timeout", () => process.exit(1))
  .on("error", () => process.exit(1));
