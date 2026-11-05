import { navigate } from "../lib/actions";
import { compact, measureValue, ms, percent, usd, clock, shortId } from "../lib/format";
import { useAppState } from "../lib/store";
import { LineChart } from "../components/LineChart";
import { BarList, Card, Empty, Stat, StatusBadge } from "../components/ui";

export function OverviewPage() {
  const { overview, live } = useAppState();
  if (overview === null) return <Empty>Loading…</Empty>;
  const { totals } = overview;
  const latest = live.length > 0 ? live : overview.recent;
  const names = overview.agents.map((agent) => agent.name);
  const cost = totals.costReportedUsd + totals.costEstimatedUsd;
  const agentName = (id: string) => overview.agents.find((agent) => agent.id === id)?.name ?? shortId(id);

  return (
    <div className="grid gap-4 xl:grid-cols-[1fr_320px]">
      <div className="flex min-w-0 flex-col gap-4">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <Stat label="Requests" value={compact(totals.requests)} hint={`${compact(totals.errors)} failed (${percent(totals.errorRate)})`} />
          <Stat
            label="Tokens"
            value={compact(totals.tokens)}
            hint={`${compact(totals.inputTokens)} in · ${compact(totals.outputTokens)} out${
              totals.reasoningTokens > 0 ? ` · ${compact(totals.reasoningTokens)} thinking` : ""
            }`}
          />
          <Stat
            label="Cost"
            value={usd(cost)}
            hint={totals.costEstimatedUsd > 0 ? `${usd(totals.costEstimatedUsd)} estimated from prices` : "as reported by models"}
          />
          <Stat
            label="p95 latency"
            value={ms(totals.durationP95Ms)}
            hint={`first token p95 ${ms(totals.ttftP95Ms)} · ${measureValue("tokensPerSecond", totals.tokensPerSecond)}`}
          />
        </div>
        <LineChart title="Requests per agent" measure="requests" series={overview.series.requests} colorKeys={names} />
        <div className="grid gap-4 lg:grid-cols-2">
          <LineChart title="Tokens per agent" measure="tokens" series={overview.series.tokens} colorKeys={names} height={200} width={400} />
          <LineChart title="Failed requests per agent" measure="errors" series={overview.series.errors} colorKeys={names} height={200} width={400} />
          <LineChart title="Cost per agent" measure="costUsd" series={overview.series.costUsd} colorKeys={names} height={200} width={400} />
          <LineChart title="p95 latency, all agents" measure="durationP95Ms" series={overview.series.durationP95Ms} height={200} width={400} />
        </div>
      </div>
      <aside className="flex flex-col gap-4">
        <Card title="Agents">
          <dl className="m-0 grid grid-cols-2 gap-2 text-sm">
            <dt className="text-[var(--muted)]">Active (5 min)</dt>
            <dd className="mono m-0 text-right">
              {overview.activeAgents} / {overview.agents.length}
            </dd>
            <dt className="text-[var(--muted)]">Senders</dt>
            <dd className="mono m-0 text-right">{totals.activeSenders}</dd>
            <dt className="text-[var(--muted)]">Models</dt>
            <dd className="m-0 truncate text-right">{totals.models.join(", ") || "–"}</dd>
            <dt className="text-[var(--muted)]">Usage reported</dt>
            <dd className="mono m-0 text-right">{percent(totals.usageReportedShare)}</dd>
            <dt className="text-[var(--muted)]">Thinking share</dt>
            <dd className="mono m-0 text-right">{percent(totals.reasoningShare)}</dd>
            <dt className="text-[var(--muted)]">Refused</dt>
            <dd className="mono m-0 text-right">{compact(totals.byMode["refused"] ?? 0)}</dd>
          </dl>
          <ul className="m-0 mt-3 flex list-none flex-col gap-1 p-0">
            {overview.agents.map((agent) => (
              <li key={agent.id} className="flex items-center justify-between gap-2 text-sm">
                <button
                  type="button"
                  className="cursor-pointer truncate border-0 bg-transparent p-0 text-left text-[var(--ink)] hover:underline"
                  onClick={() => navigate({ page: "agent", id: agent.id, tab: "metrics" })}
                >
                  {agent.name}
                </button>
                <StatusBadge status={agent.status} label={agent.active ? "active" : agent.status} />
              </li>
            ))}
          </ul>
        </Card>
        <Card title="Top token usage">
          {overview.topTokens.length === 0 ? (
            <Empty>No agents</Empty>
          ) : (
            <BarList
              format={compact}
              rows={overview.topTokens.map((entry) => ({
                key: entry.id,
                label: (
                  <span>
                    {entry.name}
                    {entry.model === null ? null : <span className="text-[var(--muted)]"> · {entry.model}</span>}
                  </span>
                ),
                value: entry.tokens,
              }))}
            />
          )}
        </Card>
        <Card title="Live">
          {latest.length === 0 ? (
            <Empty>Waiting for requests…</Empty>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {latest.slice(0, 12).map(({ agentId, record }) => (
                <li key={`${agentId}-${record.requestId}`}>
                  <button
                    type="button"
                    className="flex w-full cursor-pointer items-center gap-2 border-0 bg-transparent p-0 text-left text-xs text-[var(--ink-2)] hover:text-[var(--ink)]"
                    onClick={() => navigate({ page: "interaction", agentId, requestId: record.requestId })}
                  >
                    <span className="mono text-[var(--muted)]">{clock(record.finishedAtMs)}</span>
                    <StatusBadge status={record.outcome} label={record.refusal ?? record.errorCode ?? "ok"} />
                    <span className="truncate">{agentName(agentId)}</span>
                    <span className="mono ml-auto">{ms(record.finishedAtMs - record.receivedAtMs)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </aside>
    </div>
  );
}
