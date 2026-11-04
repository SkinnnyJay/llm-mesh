# CLAUDE.md

Claude Code reads this file; the guide itself lives in [`AGENTS.md`](AGENTS.md),
which is the cross-tool convention and the single place these conventions are
maintained. Read that.

Everything that matters is there: the non-negotiable invariants, the milestone
order, what is deliberately not built, and the forbidden shortcuts. Human
contributors want [`CONTRIBUTING.md`](CONTRIBUTING.md).

One rule is repeated here because it is easy to break without noticing:
**never use `useEffect`**, in any form. Derive during render, act in the event
handler, or subscribe from a module outside React. Biome fails `npm run lint`
on it; do not silence that rule. See
[ADR 0023](docs/adr/0023-biome-bans-useeffect.md).
