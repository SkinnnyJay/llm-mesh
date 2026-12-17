# ADR 0023 — Biome bans `useEffect`

**Status:** Accepted  
**Date:** 2026-11-04  
**Deciders:** repository owner

Biome has since become the formatter and the full linter (see `biome.json`), so
point 2 below describes the original, narrower setup.

## Context

The only React code in the repository is the mesh lab
(`devtools/mesh-lab/src/web`). It had three `useEffect` calls:

- `App.tsx` fetched the topology and opened the supervisor's event stream.
- `RingCanvas.tsx` ran a 500ms timer that aged packets off the ring.
- `ActorPanel.tsx` refreshed an actor when it was selected and cleared the
  last reply.

Each one was work that belonged somewhere else. The first two subscribe to
things outside React. The third responds to a user selecting an actor, which
is an event with a handler. Effects that synchronise state after the fact are
the usual source of double fetches under StrictMode, stale closures, and
state that briefly disagrees with itself. The owner decided the project does
not use them at all.

A rule only an agent remembers is a rule the next agent breaks, so it needs a
gate. Nothing in the repository linted TypeScript: `npm run lint` was the
typecheck.

## Decision

1. **`useEffect` is banned in every form.** The fix is one of three moves:
   derive the value during render, do the work in the event handler that
   caused it, or subscribe to the outside system from a module outside React.
   The lab's subscriptions now live in `lib/feed.ts`, connected once from
   `main.tsx`, and selecting an actor refreshes it inside the store's
   `select` action.

2. **Biome enforces it, with one rule and nothing else.** `biome.json` sets
   the preset to `none`, turns the formatter off, and enables
   `noRestrictedImports` for `useEffect` from `react`, which also catches an
   aliased import. A GritQL plugin (`biome/no-use-effect.grit`) bans the name
   itself: any identifier, property, or string key spelled `useEffect`. That
   catches `React.useEffect(...)`, destructuring it out of a namespace,
   `React["useEffect"]`, and aliasing the member before calling it, none of
   which an import rule can see. It also flags a method of that name on an
   object that has nothing to do with React. That is deliberate: a rule that
   tried to tell the two apart would be the rule people find a way around.
   Biome reads `.gitignore`, so worktrees and scratch directories are not
   linted.

3. **It runs where the other gates run.** `npm run lint` is now the typecheck
   followed by `biome lint`, so the pre-commit hook runs it, and
   `npm run verify` runs it as its own step.

## Consequences

Biome is a new devDependency, pinned exactly. It is a single native binary
with no runtime role, and nothing ships with it.

Adopting Biome for one rule is a lot of tool for one check. A grep in a
script would have done most of it. Biome was chosen because the owner asked
for it, because it understands imports and aliases where a grep does not, and
because more rules can be turned on later without a second tool.

`useLayoutEffect` and `useInsertionEffect` are not banned. They exist for the
rare cases where layout must be measured before paint. Using one to get
around this rule is called out as forbidden in `AGENTS.md`.
