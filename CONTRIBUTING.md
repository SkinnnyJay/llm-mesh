# Contributing

This is a research project with a narrow scope and a set of invariants it will
not trade away. Reading them first will save you a rewrite.

## Read first

1. [`AGENTS.md`](AGENTS.md) — invariants, architecture and forbidden shortcuts.
   It applies to every contributor and to any automated tool you point at the
   repository. `CLAUDE.md` only points at it.
2. [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md) — what this is not, what is unproven, and what is refused.
3. [`docs/LIBRARIES.md`](docs/LIBRARIES.md) — what the project depends on. A new
   dependency needs an ADR.

To add an executor or another adapter, see [`docs/EXTENDING.md`](docs/EXTENDING.md).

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

The `test` workflow runs on every pull request and on pushes to `main`. Say in
the PR whether you also ran `npm run verify`.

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
like marketplaces, tokens, or global reputation.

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

Coverage is a way to find untested paths, not a target, so the provider is not a
dependency. Install it for the run:

```bash
npm install --no-save @vitest/coverage-v8
npx vitest run --project default --coverage.enabled --coverage.provider=v8 \
  --coverage.reporter=text
```

The two suites that spawn real nodes (`apps/mesh-client/tests/cli.test.ts`,
`apps/mesh-node/tests/cli-config.test.ts`) can time out under instrumentation;
exclude them rather than raising their timeouts.

## Commits and PRs

Commit subjects follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/):
`type(scope): imperative summary`, under 72 characters. Use `feat`, `fix`,
`docs`, `test`, `refactor`, `perf`, `build`, `ci` or `chore`, and a scope that
names the package or area, such as `fix(node-core): reject expired envelopes`.
Mark a breaking change with `!` after the scope.

One concern per commit, with a body that says *why* rather than restating the
diff. The code should explain what it does; the commit explains what forced it.
Don't leave changelog narration in comments, since git already has it.

A PR should say what invariant or defect it addresses, how you verified it, and
what you deliberately did not do. User-visible changes also get a line under
`Unreleased` in [`CHANGELOG.md`](CHANGELOG.md).

Before you push:

```bash
npm run lint      # typecheck, Biome, magic-string and shell-size checks
npm run format    # apply Biome formatting and safe fixes
npm test          # the whole suite
npm run verify    # the full gate
```

## Releasing

Maintainers cut a release with `npm run release -- <patch|minor|major>`. It bumps every manifest at the current version, moves the `Unreleased` notes under the new version, and opens a `release/vX.Y.Z` pull request. Squash-merge it, then run `npm run release -- --publish` to tag the commit and create the GitHub release. Add `--dry-run` to either step to print what it would do.

## Style

`npm run lint` must pass. `npm run format` applies
Biome's formatting and safe fixes. `biome.json` holds the rules: the recommended
set as errors, no explicit `any`, no magic numbers, at most 300 lines a file, 60
a function, and a cognitive complexity of 15. Tests are exempt from the size and
magic-number rules only. Two scripts cover what Biome cannot:
`check-magic-strings.mjs` fails when a string literal appears three times in a
package, and `check-shell-size.mjs` applies the size limits to shell scripts.
Don't silence a rule with an ignore comment.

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
