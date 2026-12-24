# scripts

Every script assumes the repository root and a completed `npm ci && npm run build`.

## Gates

Run before committing. `pre-commit.sh` runs lint and typecheck, the unit tests,
and the three `check-*` doc gates; `npm run verify` runs everything plus a clean
install and an attestation smoke test.

| Script | Checks |
|---|---|
| `pre-commit.sh` | The fast gate — lint, typecheck, unit tests, doc gates. Enable with `git config core.hooksPath .githooks` |
| `typecheck.sh` | Every workspace and the test tree |
| `check-magic-strings.mjs` | No string literal is spelled out three times in a package |
| `check-shell-size.mjs` | Shell scripts stay within 300 lines a file and 60 a function |
| `check-doc-links.mjs` | Every relative link in Markdown resolves |
| `check-test-count.mjs` | The test count the docs advertise matches reality |
| `check-test-coverage.mjs` | Every test file is type-checked by exactly one project |
| `verify-fresh.sh` | `npm run verify` — clean, install from the lockfile, build, typecheck, test, attest |
| `attest-roundtrip.sh` | Sign a manifest with a throwaway key and verify it; CI and `npm run verify` both call it |

## Demos and proofs

Runnable evidence. The first three need only Node, `prove-multihost.sh` needs
Docker, and `prove-nat.sh` needs two hosts behind separate routers.

| Script | Proves |
|---|---|
| `demo-local-mesh.sh` | The north-star demo: two nodes, a kill, a continued session |
| `demo-libp2p-mesh.sh` | The same path over libp2p instead of HTTP |
| `chaos-local-mesh.sh` | Timed kill and revive, seven scenarios, writes a report |
| `prove-multihost.sh` | Routing across Docker networks that cannot see each other |
| `prove-nat.sh` | NAT traversal, manual — see `../docs/PROVE-NAT.md` |

Two suites carry their own opt-in flags rather than a script:
`MESH_OLLAMA_LIVE=1` runs continuity against a real model, and
`MESH_PRESSURE_LIVE=1` kills real nodes mid-answer.

## Build and release

| Script | Purpose |
|---|---|
| `build.sh`, `build-topo.mjs` | Workspace build in dependency order |
| `clean.sh` | Remove `dist/` and build info |
| `verify-release-manifest.mjs`, `cosign-verify-blob.sh` | Verify a signed release manifest |
| `nostr-relay-mock.mjs` | In-memory relay for the discovery tests |
| `healthcheck.mjs` | Container health probe: `node scripts/healthcheck.mjs <url>` exits 0 on a 2xx answer |

## Shared

`lib/local-mesh.sh` is sourced by the demo and chaos scripts, never run directly.
`working-tree-files.mjs` is imported by the doc-link and test-coverage gates.
