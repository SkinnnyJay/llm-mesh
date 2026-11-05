import { navigate } from "../lib/actions";
import { compact, shortId } from "../lib/format";
import { useAppState } from "../lib/store";
import { LineChart } from "../components/LineChart";
import { BarList, Card, Empty, StatusBadge, Table } from "../components/ui";

/** Who was turned away and why, the caps that did it, and each node's credentials. */
export function SecurityPage() {
  const { security } = useAppState();
  if (security === null) return <Empty>Loading…</Empty>;
  const codes = Object.entries(security.refusals).sort((a, b) => b[1] - a[1]);
  const now = security.atMs;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
        <LineChart title="Refusals by reason" measure="requests" series={security.series} height={200} width={520} />
        <Card title="Refusals by reason">
          {codes.length === 0 ? (
            <Empty>Nothing refused in this window</Empty>
          ) : (
            <BarList format={compact} rows={codes.map(([code, count]) => ({ key: code, label: <span className="mono">{code}</span>, value: count }))} />
          )}
        </Card>
      </div>
      <Card title="Most refused senders">
        {security.topRefusedSenders.length === 0 ? (
          <Empty>No refused senders</Empty>
        ) : (
          <BarList
            format={compact}
            rows={security.topRefusedSenders.map((entry) => ({
              key: entry.key,
              label: <span className="mono">{entry.key === "(unverified)" ? "unverified senders" : shortId(entry.key)}</span>,
              value: entry.value,
            }))}
          />
        )}
      </Card>
      <Card title="Per agent">
        <Table head={["Agent", "Refused", "Sender limits", "Connections", "Refused at the per-client cap", "Denied senders", "Grant", "Attestation"]}>
          {security.agents.map((agent) => {
            const refused = Object.values(agent.refusals).reduce((sum, count) => sum + count, 0);
            return (
              <tr key={agent.id} className="border-b border-[var(--grid)]">
                <td className="px-2 py-2">
                  <button
                    type="button"
                    className="cursor-pointer border-0 bg-transparent p-0 text-left text-[var(--ink)] hover:underline"
                    onClick={() => navigate({ page: "agent", id: agent.id, tab: "settings" })}
                  >
                    {agent.name}
                  </button>
                </td>
                <td className="mono px-2 py-2 text-xs">{refused}</td>
                <td className="mono px-2 py-2 text-xs">
                  {agent.limits === null
                    ? "–"
                    : `${agent.limits.maxConcurrentPerSender || "∞"} at once · ${agent.limits.maxRequestsPerMinutePerSender || "∞"}/min`}
                </td>
                <td className="mono px-2 py-2 text-xs">
                  {agent.connections === null
                    ? "–"
                    : `${agent.connections.open} / ${agent.connections.maxConnections === 0 ? "∞" : agent.connections.maxConnections}`}
                </td>
                <td className="mono px-2 py-2 text-xs">{agent.connections?.refusedPerClient ?? "–"}</td>
                <td className="mono px-2 py-2 text-xs">{agent.deniedSenders.length}</td>
                <td className="px-2 py-2 text-xs">
                  {agent.grant === null ? (
                    <span className="text-[var(--muted)]">none</span>
                  ) : (
                    <StatusBadge
                      status={agent.grant.expiresAtMs - now < 24 * 3_600_000 ? "warning" : "ok"}
                      label={`expires ${new Date(agent.grant.expiresAtMs).toISOString().slice(0, 16).replace("T", " ")} UTC`}
                    />
                  )}
                </td>
                <td className="px-2 py-2 text-xs">
                  {agent.attestation === null ? (
                    <span className="text-[var(--muted)]">–</span>
                  ) : (
                    <StatusBadge status={agent.attestation.ok ? "ok" : "error"} label={agent.attestation.ok ? "signed claim" : "failed"} />
                  )}
                </td>
              </tr>
            );
          })}
        </Table>
      </Card>
    </div>
  );
}
