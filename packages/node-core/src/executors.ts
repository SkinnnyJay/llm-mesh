/** Resolving which executor a request reaches, on a node that offers several. */
import type { NodeExecutor } from "./types.js";

export interface ResolvedExecutors {
  /** Every kind this node offers, for capabilities and for refusals. */
  readonly kinds: readonly string[];
  /** What an unqualified request gets. Never a tool-executing kind. */
  readonly defaultKind: string;
  byKind(kind: string): NodeExecutor | undefined;
}

/**
 * Normalises the two shapes a node may be built with — one `executor`, or a
 * list of them — into the one the request path uses.
 *
 * A node whose only executors are tool-executing has no default, and that is a
 * construction error rather than a node that refuses every unqualified request
 * at runtime: the operator finds out at startup, not from a user.
 */
export function resolveExecutors(options: {
  executor?: { execute: unknown };
  executors?: readonly NodeExecutor[];
  executorKind?: string;
  toolExecutingExecutor?: boolean;
}): ResolvedExecutors {
  const list: NodeExecutor[] =
    options.executors !== undefined && options.executors.length > 0
      ? [...options.executors]
      : options.executor === undefined
        ? []
        : [
            {
              kind: options.executorKind ?? "default",
              executor: options.executor as NodeExecutor["executor"],
              ...(options.toolExecutingExecutor === true ? { toolExecuting: true } : {}),
            },
          ];

  if (list.length === 0) {
    throw new TypeError("mesh node: no executor configured");
  }

  const duplicate = list.find(
    (entry, index) => list.findIndex((other) => other.kind === entry.kind) !== index,
  );
  if (duplicate !== undefined) {
    throw new TypeError(`mesh node: executor kind "${duplicate.kind}" listed twice`);
  }

  // On a node offering one executor, configuring it *is* naming it: an
  // operator who starts a node with only the CLI agent has made the deliberate
  // choice the rule below exists to require. The rule guards a mixed node,
  // where an unqualified prompt could otherwise land on shell access by
  // accident rather than by request.
  const fallback =
    list.length === 1 ? list[0]! : list.find((entry) => entry.toolExecuting !== true);
  if (fallback === undefined) {
    throw new TypeError(
      "mesh node: no default executor — on a node offering several, a tool-executing executor is never the one an unqualified request reaches, so at least one other kind is needed",
    );
  }

  const byKind = new Map(list.map((entry) => [entry.kind, entry] as const));
  return {
    kinds: list.map((entry) => entry.kind),
    defaultKind: fallback.kind,
    byKind: (kind) => byKind.get(kind),
  };
}
