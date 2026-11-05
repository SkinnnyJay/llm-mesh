import { agentAction, createAgent, navigate } from "../lib/actions";
import { compact, ms, percent, usd } from "../lib/format";
import { useAppState } from "../lib/store";
import { Button, Card, Empty, Field, inputClass, StatusBadge, Table } from "../components/ui";

export function AgentsPage() {
  const { overview, sessionInfo } = useAppState();
  const allowed = sessionInfo?.allowedExecutors ?? [];
  return (
    <div className="flex flex-col gap-4">
      <Card title="Agents">
        {overview === null ? (
          <Empty>Loading…</Empty>
        ) : overview.agents.length === 0 ? (
          <Empty>No agents yet</Empty>
        ) : (
          <Table head={["Name", "Status", "Where", "Executor", "Requests", "Tokens", "Cost", "p95", "Errors", ""]}>
            {overview.agents.map((agent) => (
              <tr key={agent.id} className="border-b border-[var(--grid)]">
                <td className="px-2 py-2">
                  <button
                    type="button"
                    className="cursor-pointer border-0 bg-transparent p-0 text-left text-[var(--ink)] hover:underline"
                    onClick={() => navigate({ page: "agent", id: agent.id, tab: "metrics" })}
                  >
                    {agent.name}
                  </button>
                  {agent.baseUrl === undefined ? null : (
                    <div className="mono text-xs text-[var(--muted)]">{agent.baseUrl}</div>
                  )}
                </td>
                <td className="px-2 py-2">
                  <StatusBadge status={agent.status} label={agent.error === undefined ? agent.status : `${agent.status}: ${agent.error}`} />
                </td>
                <td className="px-2 py-2 text-[var(--ink-2)]">{agent.location}</td>
                <td className="px-2 py-2 text-[var(--ink-2)]">
                  {agent.executors.join(", ")}
                  {agent.model === undefined ? null : <span className="text-[var(--muted)]"> · {agent.model}</span>}
                </td>
                <td className="mono px-2 py-2">
                  {compact(agent.totals.requests)}
                  {agent.forwardedToWatched === 0 ? null : (
                    <div className="text-xs text-[var(--muted)]" title="Counted under the peer that ran them">
                      +{compact(agent.forwardedToWatched)} forwarded
                    </div>
                  )}
                </td>
                <td className="mono px-2 py-2">{compact(agent.totals.tokens)}</td>
                <td className="mono px-2 py-2">{usd(agent.totals.costReportedUsd + agent.totals.costEstimatedUsd)}</td>
                <td className="mono px-2 py-2">{ms(agent.totals.durationP95Ms)}</td>
                <td className="mono px-2 py-2">{percent(agent.totals.errorRate)}</td>
                <td className="px-2 py-2">
                  {agent.managed ? (
                    <div className="flex gap-1">
                      {agent.status === "running" ? (
                        <Button onClick={() => void agentAction(agent.id, "stop")}>Stop</Button>
                      ) : (
                        <Button onClick={() => void agentAction(agent.id, "start")}>Start</Button>
                      )}
                      <Button onClick={() => void agentAction(agent.id, "restart")}>Restart</Button>
                    </div>
                  ) : null}
                </td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
      {allowed.length === 0 ? null : (
        <Card title="Create an agent">
          <p className="m-0 mb-3 text-sm text-[var(--ink-2)]">
            Each agent is a node of its own, with its own identity and port. Point a desktop app or{" "}
            <span className="mono">mesh-client</span> at its address once it is running.
          </p>
          <form
            className="grid gap-3 md:grid-cols-3"
            onSubmit={(event) => {
              event.preventDefault();
              const form = event.currentTarget;
              const data = new FormData(form);
              const text = (key: string) => String(data.get(key) ?? "").trim();
              const peers = text("peers")
                .split(/[\s,]+/)
                .filter(Boolean);
              void createAgent({
                name: text("name"),
                executor: text("executor"),
                ...(text("model") === "" ? {} : { model: text("model") }),
                ...(text("ollamaUrl") === "" ? {} : { ollamaUrl: text("ollamaUrl") }),
                trustProfile: text("trustProfile"),
                peers,
                autostart: data.get("autostart") === "on",
              }).then((ok) => {
                if (ok) form.reset();
              });
            }}
          >
            <Field label="Name">
              <input name="name" required maxLength={64} className={inputClass} placeholder="research-bot" />
            </Field>
            <Field label="Executor">
              <select name="executor" className={inputClass} defaultValue={allowed[0]}>
                {allowed.map((kind) => (
                  <option key={kind} value={kind}>
                    {kind}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Model" hint="For ollama; the node's default when blank">
              <input name="model" className={inputClass} placeholder="llama3.2" />
            </Field>
            <Field label="Ollama URL" hint="Blank uses the host's">
              <input name="ollamaUrl" type="url" className={inputClass} placeholder="http://127.0.0.1:11434" />
            </Field>
            <Field label="Peers" hint="Comma-separated URLs it may forward to">
              <input name="peers" className={inputClass} />
            </Field>
            <Field label="Peer trust">
              <select name="trustProfile" className={inputClass} defaultValue="owned">
                <option value="owned">owned</option>
                <option value="public">public</option>
              </select>
            </Field>
            <label className="flex items-center gap-2 text-sm text-[var(--ink-2)]">
              <input name="autostart" type="checkbox" defaultChecked /> Start now and on every boot
            </label>
            <div className="md:col-span-3">
              <Button type="submit" kind="primary">
                Create agent
              </Button>
            </div>
          </form>
        </Card>
      )}
    </div>
  );
}
