# ADR 0016 — Nodes keep no shared ledger of connections, relays, or peer behaviour

**Status:** Accepted  
**Date:** 2026-08-22  
**Deciders:** project design  

## Context

A recurring and reasonable-sounding proposal: have nodes record who they connected to, which relays they used, and how peers behaved — then share it, so the mesh can collectively route around bad actors and prefer good ones.

It is worth writing down why the answer is no, because the idea will be proposed again, and because each time it arrives it looks like a different feature: a peer scoreboard, a relay health list, a "nodes I have seen" gossip topic, a reputation score, a shared denylist.

They are the same thing. A record of third-party behaviour that travels between nodes is a **global reputation system**, and [the agent guide](../../AGENTS.md) forbids one before the M4 demo. More importantly it is forbidden for reasons that do not expire when M4 lands.

## Decision

**No node transmits observations about a third party, and no node lets another node's claim about a third party change local policy.**

Local, content-free observation stays: peer state in memory, structured logs under the field allowlist, `mesh node doctor`. None of it leaves the node, and none of it is a wire format.

## Consequences

Three reasons this holds independently of milestone:

1. **It is the attack, not the defence.** Sybil, eclipse, and reputation poisoning are listed threat classes. A protocol that accepts "peer C is bad, signed B" is the mechanism by which an attacker with cheap identities evicts an honest node, or by which an eclipsing set agrees about a victim. Invariant 3 — trust is local — exists precisely so there is no such lever. A ledger would build the lever and then ask policy to defend against it.
2. **It is the metadata that ADR 0015 would add Tor to hide.** A record of who-connected-to-whom is the exact graph a network observer wants. Publishing it ourselves while considering onion routing to conceal it is self-defeating.
3. **It breaks content-free observability in spirit.** Invariant 9 keeps prompts, outputs, and checkpoints out of logs. A transmitted connection graph carries no prompt text and still discloses who is working with whom, and when — which for a private-work mesh is much of what the prompt would have told you.

What is legitimate, and already exists, is the **claims ladder** rather than a ledger:

- A node makes **first-party, signed claims about itself** — `@mesh/attest` node profiles and challenge-response attestation. Self-report and crypto proof stay distinguishable, per invariant 2.
- An operator grants **scoped, expiring authority** to a named subject — capability grants (ADR 0014), verified offline against a root the operator chose.
- Everything else is **local policy**: allow/deny lists, trust profiles, placement.

That combination gives accountability without anyone maintaining shared state, and it is decentralised in the way a ledger only claims to be — there is nothing to agree on, so there is nothing to poison, fork, or capture.

## Rejected alternatives

- **Gossip a peer scoreboard over the existing capability topic.** The topic already exists and the plumbing is cheap, which is what makes it tempting. It would turn a self-describing capability record — signed by, and only about, its author — into third-party testimony, which is a different and much harder security object.
- **A signed, append-only local log that nodes exchange on request ("just the facts, no scores").** Raw observations are not neutral. "B failed 40 of my requests" is a score with extra steps, and it is unfalsifiable: the receiving node cannot tell a real failure from an invented one, which is the whole problem.
- **Relay health lists.** The narrowest version, and the most defensible, since a relay is infrastructure rather than a participant. Still refused for now: it needs a wire format, an expiry story, and a poisoning answer, and it buys little that a local retry does not. Revisit if operating a mesh over relays produces evidence it is needed — with data, not in the abstract.
