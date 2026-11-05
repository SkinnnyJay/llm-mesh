import { navigate } from "../lib/actions";
import { ms, usd } from "../lib/format";
import { useAppState } from "../lib/store";
import { Card, Empty, StatusBadge, Table } from "../components/ui";

/** One request, step by step: when each phase happened and where the work went. */
export function InteractionPage({ agentId, requestId }: { agentId: string; requestId: string }) {
  const { interaction, sessionInfo } = useAppState();
  if (interaction === null || interaction.record.requestId !== requestId) return <Empty>Loading…</Empty>;
  const { record, timeline } = interaction;
  const total = Math.max(1, record.finishedAtMs - record.receivedAtMs);
  const traceUrl = sessionInfo?.traceUrlTemplate?.replace("{requestId}", encodeURIComponent(requestId));
  const cost = record.costUsd ?? record.estimatedCostUsd;
  return (
    <div className="flex flex-col gap-4">
      <header className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          className="cursor-pointer border-0 bg-transparent p-0 text-sm text-[var(--ink-2)] hover:underline"
          onClick={() => navigate({ page: "agent", id: agentId, tab: "interactions" })}
        >
          ← Interactions
        </button>
        <h1 className="mono m-0 text-base font-semibold">{requestId}</h1>
        <StatusBadge status={record.outcome} label={record.refusal ?? record.errorCode ?? record.outcome} />
        {traceUrl === undefined ? null : (
          <a className="ml-auto text-sm text-[var(--s1)]" href={traceUrl} target="_blank" rel="noreferrer">
            Open trace
          </a>
        )}
      </header>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Timeline">
          <ol className="m-0 flex list-none flex-col gap-2 p-0">
            {timeline.map((step) => (
              <li key={step.step} className="grid grid-cols-[120px_1fr_64px] items-center gap-2 text-sm">
                <span className="text-[var(--ink-2)]">{step.step}</span>
                <span className="h-1.5 rounded bg-[var(--grid)]">
                  <span className="block h-1.5 w-1 rounded bg-[var(--s1)]" style={{ marginLeft: `${(step.offsetMs / total) * 100}%` }} />
                </span>
                <span className="mono text-right text-xs">+{step.offsetMs}ms</span>
              </li>
            ))}
          </ol>
        </Card>
        <Card title="Usage">
          <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-[var(--muted)]">Model</dt>
            <dd className="m-0">{record.model ?? "–"}</dd>
            <dt className="text-[var(--muted)]">Executor</dt>
            <dd className="m-0">{record.executor ?? "–"}</dd>
            <dt className="text-[var(--muted)]">Tokens in / out / thinking</dt>
            <dd className="mono m-0">
              {record.inputTokens ?? "–"} / {record.outputTokens ?? "–"} / {record.reasoningTokens ?? "–"}
            </dd>
            <dt className="text-[var(--muted)]">Cost</dt>
            <dd className="mono m-0">
              {cost === undefined ? "–" : usd(cost)}
              {record.costUsd === undefined && record.estimatedCostUsd !== undefined ? " (estimated)" : ""}
            </dd>
            <dt className="text-[var(--muted)]">Reported by</dt>
            <dd className="m-0">
              {record.usageSource === "peer" ? "the peer that ran it (its claim)" : record.usageSource === "executor" ? "this node's executor" : "nobody"}
            </dd>
            <dt className="text-[var(--muted)]">Load / prompt / generate</dt>
            <dd className="mono m-0">
              {ms(record.loadMs ?? 0)} / {ms(record.promptMs ?? 0)} / {ms(record.generateMs ?? 0)}
            </dd>
            <dt className="text-[var(--muted)]">Token events</dt>
            <dd className="mono m-0">{record.outputEvents}</dd>
            <dt className="text-[var(--muted)]">Sender</dt>
            <dd className="mono m-0 break-all">
              {record.sender} {record.senderVerified ? "" : "(unverified)"}
            </dd>
            {record.sessionId === undefined ? null : (
              <>
                <dt className="text-[var(--muted)]">Session</dt>
                <dd className="mono m-0 break-all">{record.sessionId}</dd>
              </>
            )}
          </dl>
        </Card>
      </div>
      <Card title={`Placement: ${record.placement.mode}${record.placement.peer === undefined ? "" : ` → ${record.placement.peer}`}`}>
        {(record.placement.candidates ?? []).length === 0 && (record.placement.attempts ?? []).length === 0 ? (
          <Empty>{record.placement.mode === "local" ? "Ran on this node; no peer was considered." : "No peers were considered."}</Empty>
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            <div>
              <h3 className="m-0 mb-2 text-xs font-medium text-[var(--muted)]">Candidates</h3>
              <Table head={["Peer", "Decision", "Why"]}>
                {(record.placement.candidates ?? []).map((candidate) => (
                  <tr key={candidate.peer} className="border-b border-[var(--grid)]">
                    <td className="mono px-2 py-1 text-xs">{candidate.peer}</td>
                    <td className="px-2 py-1 text-xs">{candidate.decision}</td>
                    <td className="px-2 py-1 text-xs text-[var(--ink-2)]">{candidate.reason ?? ""}</td>
                  </tr>
                ))}
              </Table>
            </div>
            <div>
              <h3 className="m-0 mb-2 text-xs font-medium text-[var(--muted)]">Attempts, in order</h3>
              <Table head={["Peer", "Outcome", "Why"]}>
                {(record.placement.attempts ?? []).map((attempt, index) => (
                  <tr key={`${index}-${attempt.peer}`} className="border-b border-[var(--grid)]">
                    <td className="mono px-2 py-1 text-xs">{attempt.peer}</td>
                    <td className="px-2 py-1 text-xs">
                      <StatusBadge status={attempt.outcome === "served" ? "ok" : "warning"} label={attempt.outcome} />
                    </td>
                    <td className="px-2 py-1 text-xs text-[var(--ink-2)]">{attempt.reason ?? ""}</td>
                  </tr>
                ))}
              </Table>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
