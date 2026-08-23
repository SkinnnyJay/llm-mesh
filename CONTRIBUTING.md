# Contributing

Thanks for looking. This is a pre-1.0 research project with a narrow scope and
a set of invariants it will not trade away — reading those first will save you
a rewrite.

## Read first

1. [`docs/AGENTS.md`](docs/AGENTS.md) — the operating manual. Non-negotiable invariants,
   milestone order, forbidden shortcuts. It applies to humans and agents alike.
2. [`docs/GOAL.md`](docs/GOAL.md) — the one-sentence goal and success criteria.
3. [`docs/LIBRARIES.md`](docs/LIBRARIES.md) — the dependency adopt matrix. A new
   dependency outside it needs an ADR.

The short version: **no required central service**, **trust is local**,
**claims are not facts**, **policy before plaintext**, **core does not import
adapters**, and **failover must not weaken policy**.

## Getting set up

```bash
npm ci
npm run build
npm test
```

`npm run verify` is the full gate — clean, install from the lockfile, build,
typecheck, test, and an attestation smoke test. Run it before opening a PR.

Working with an AI assistant? [`docs/AGENTS.md`](docs/AGENTS.md) states the
invariants and conventions it needs. Point your assistant at that path — there
is no root `CLAUDE.md`, because a root symlink made the same document resolve
against two different directories and broke half its relative links.

**`npm run verify` is also the only gate.** GitHub Actions is configured but has never run:
every dispatch is refused before starting because the account's Actions billing
is unsettled, so the red ticks on `main` are not code failures and a green one
would not be evidence. Until that changes, a PR is reviewed against a local
`npm run verify`, and saying you ran it is part of the review.

A faster gate runs before each commit once you opt in:

```bash
git config core.hooksPath .githooks
```

That runs typecheck, the unit tests, and the documentation gates — a few
seconds, not the full `verify`. `git commit --no-verify` skips it.
See [`scripts/README.md`](scripts/README.md) for what every script is for.

Two scripts prove the system end to end without Docker:

```bash
./scripts/demo-local-mesh.sh    # the north-star demo, four phases
./scripts/chaos-local-mesh.sh   # timed kill/revive, writes .logs/chaos/report.md
```

## What makes a good change

Small vertical slices that move the failover demo forward. In order of
preference:

- A failing test that reproduces a real defect, then the smallest fix.
- A simplification that deletes more than it adds and changes no behaviour.
- A new adapter behind an existing port, with the contract suite applied.

What tends to get turned down: speculative abstraction, configurability nobody
asked for, a `PolicyEngine`/`TrustEngine` that no ADR defines, and anything
from the "shipped later" list (marketplaces, tokens, global reputation) before
the milestone that needs it.

If a change is foundational, write an ADR under `docs/adr/` **before**
implementing it.

## Tests

Write tests that define behaviour, protect a security or protocol invariant,
prove two adapters are interchangeable, or exercise a failure path. Do not
write tests that mirror TypeScript types, assert private call order, or exist
to move a coverage number.

The loop the repo is built around: smallest failing behavioural test → smallest
implementation → refactor → negatives and boundaries.

**Prove your test bites.** Before you commit, revert the fix and confirm the
test fails. A test that passes against the unfixed code is worse than no test,
because it claims coverage it does not have.

Useful subsets:

```bash
npm run test:unit        # no e2e, no evals
npm run test:contract    # adapter interchangeability gate
npm run test:e2e
npm run test:security
```

Prefer deterministic tests: fake clock, seeded RNG, no fixed ports, cleanup on
failure. Never dump prompt text in a trace.

### Measuring coverage

Coverage is a way to find untested paths, not a target to hit, so the provider
is not a dependency — the repo keeps three devDependencies on purpose. Install
it for the run and drop it again:

```bash
npm install --no-save @vitest/coverage-v8
npx vitest run --project default --coverage.enabled --coverage.provider=v8 \
  --coverage.all=false --coverage.reporter=text
```

Leave `--coverage.all=false` on and do not filter to `src/**`: cross-package
imports resolve to each workspace's `dist/`, so restricting the include stops
source maps remapping and reports whole packages as untested when they are not.

Instrumentation slows every test down. The two suites that spawn real nodes
(`mesh-client/tests/cli.test.ts`, `mesh-node/tests/cli-config.test.ts`) can
exceed their 20s budget under it; exclude them rather than raising the budget,
since they cover the binaries through subprocesses that coverage cannot see
anyway.

## Commits and PRs

One concern per commit, with a message that says *why* rather than restating
the diff. The code should explain what it does; the commit explains what forced
it. Don't leave changelog narration in comments — git already has it.

A PR should say what invariant or defect it addresses, how you verified it, and
what you deliberately did not do.

## Style

Match the file you are in. The repo leans on a few conventions:

- Branded ids (`NodeId`, `SessionId`), string unions over TS enums for wire
  values, and typed `Result` for expected protocol failures.
- Zod at every public factory, manager, and boundary; trust the types inside.
- No junk-drawer `utils` module, and no package extracted before the rules in
  `docs/SETUP.md` are met.
- `exactOptionalPropertyTypes` is on. Every test file is type-checked too, so
  `npm run typecheck` covers your fixtures.

## Security

Do not open a public issue for a suspected vulnerability. See
[`SECURITY.md`](SECURITY.md).

## License

By contributing you agree that your contributions are licensed under the
[Apache License 2.0](LICENSE), the same terms as the project.
