import { useState } from "react";
import { agentAction, navigate, removeAgent, saveSettings } from "../lib/actions";
import { bytes, clock, compact, duration, measureValue, ms, percent, shortId, usd } from "../lib/format";
import { AGENT_TABS, type AgentTab, useAppState } from "../lib/store";
import type { AgentDetail, InteractionRecord, LiveSettings } from "../lib/types";
import { LineChart } from "../components/LineChart";
import { Button, Card, Empty, Field, inputClass, Stat, StatusBadge, Table } from "../components/ui";

export function AgentPage({ id, tab }: { id: string; tab: AgentTab }) {
  const { agents, overview } = useAppState();
  const detail: AgentDetail = agents[id] ?? {};
  const agent = overview?.agents.find((candidate) => candidate.id === id);
  return (
    <div className="flex flex-col gap-4">
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="m-0 text-xl font-semibold">{agent?.name ?? shortId(id)}</h1>
        {agent === undefined ? null : <StatusBadge status={agent.status} />}
        {agent?.baseUrl === undefined ? null : <span className="mono text-xs text-[var(--muted)]">{agent.baseUrl}</span>}
        {agent?.managed === true ? (
          <div className="ml-auto flex gap-2">
            <Button onClick={() => void agentAction(id, agent.status === "running" ? "stop" : "start")}>
              {agent.status === "running" ? "Stop" : "Start"}
            </Button>
            <Button onClick={() => void agentAction(id, "restart")}>Restart</Button>
            <Button kind="danger" onClick={() => void removeAgent(id)}>
              Remove
            </Button>
          </div>
        ) : null}
      </header>
      <nav className="flex gap-1 border-b border-[var(--axis)]" aria-label="Agent views">
        {AGENT_TABS.map((name) => (
          <button
            key={name}
            type="button"
            aria-current={name === tab ? "page" : undefined}
            className={`cursor-pointer border-0 border-b-2 bg-transparent px-3 py-2 text-sm capitalize ${
              name === tab ? "border-[var(--s1)] text-[var(--ink)]" : "border-transparent text-[var(--muted)] hover:text-[var(--ink)]"
            }`}
            onClick={() => navigate({ page: "agent", id, tab: name })}
          >
            {name}
          </button>
        ))}
      </nav>
      {tab === "metrics" ? <MetricsTab id={id} detail={detail} /> : null}
      {tab === "interactions" ? <InteractionsTab id={id} records={detail.interactions} /> : null}
      {tab === "health" ? <HealthTab detail={detail} /> : null}
      {tab === "settings" ? <SettingsTab id={id} detail={detail} /> : null}
      {tab === "config" ? <ConfigTab detail={detail} /> : null}
      {tab === "logs" ? <LogsTab detail={detail} /> : null}
    </div>
  );
}

function MetricsTab({ id, detail }: { id: string; detail: AgentDetail }) {
  const { summary, series } = detail;
  if (summary === undefined) return <Empty>Loading…</Empty>;
  return (
    <>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Stat label="Requests" value={compact(summary.requests)} hint={`${percent(summary.errorRate)} failed`} />
        <Stat
          label="Tokens"
          value={compact(summary.tokens)}
          hint={`${compact(summary.reasoningTokens)} thinking (${percent(summary.reasoningShare)}) · ${measureValue("tokensPerSecond", summary.tokensPerSecond)}`}
        />
        <Stat label="Cost" value={usd(summary.costReportedUsd + summary.costEstimatedUsd)} hint={summary.costEstimatedUsd > 0 ? "includes estimates" : "reported"} />
        <Stat label="p95 latency" value={ms(summary.durationP95Ms)} hint={`TTFT p95 ${ms(summary.ttftP95Ms)} · queue ${ms(summary.queueAvgMs)}`} />
        <Stat
          label="Placement"
          value={`${percent(summary.requests === 0 ? 0 : (summary.byMode["local"] ?? 0) / summary.requests)} local`}
          hint={`${summary.byMode["forwarded"] ?? 0} forwarded · ${summary.byMode["resumed"] ?? 0} resumed · ${summary.activeSenders} senders`}
        />
      </div>
      {series === undefined ? null : (
        <div className="grid gap-4 lg:grid-cols-2">
          <LineChart title="Requests by outcome" measure="requests" series={series.requests} height={200} width={400} />
          <LineChart title="Tokens by model" measure="tokens" series={series.byModel} height={200} width={400} />
          <LineChart title="Tokens per second, by model" measure="tokensPerSecond" series={series.tokensPerSecond} height={200} width={400} />
          <LineChart title="p95 latency" measure="durationP95Ms" series={series.latency} height={200} width={400} />
        </div>
      )}
      <InteractionsTab id={id} records={detail.interactions?.slice(0, 10)} title="Latest requests" />
    </>
  );
}

function InteractionsTab({ id, records, title = "Interactions" }: { id: string; records: InteractionRecord[] | undefined; title?: string }) {
  const [query, setQuery] = useState("");
  if (records === undefined) return <Empty>Loading…</Empty>;
  const needle = query.trim().toLowerCase();
  const shown =
    needle === ""
      ? records
      : records.filter((record) =>
          [record.requestId, record.sender, record.model ?? "", record.errorCode ?? "", record.refusal ?? "", record.placement.mode]
            .join(" ")
            .toLowerCase()
            .includes(needle),
        );
  return (
    <Card
      title={title}
      actions={
        <input
          aria-label="Filter interactions"
          className={`${inputClass} w-56`}
          placeholder="Filter: sender, model, code…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      }
    >
      {shown.length === 0 ? (
        <Empty>No interactions</Empty>
      ) : (
        <Table head={["Finished", "Outcome", "Placement", "Model", "Sender", "Tokens in/out", "Duration", "TTFT"]}>
          {shown.map((record) => (
            <tr
              key={record.requestId}
              className="cursor-pointer border-b border-[var(--grid)] hover:bg-[var(--grid)]"
              onClick={() => navigate({ page: "interaction", agentId: id, requestId: record.requestId })}
            >
              <td className="mono px-2 py-1.5 text-xs">{clock(record.finishedAtMs)}</td>
              <td className="px-2 py-1.5">
                <StatusBadge status={record.outcome} label={record.refusal ?? record.errorCode ?? "ok"} />
              </td>
              <td className="px-2 py-1.5 text-xs text-[var(--ink-2)]">{record.placement.mode}</td>
              <td className="px-2 py-1.5 text-xs text-[var(--ink-2)]">{record.model ?? "–"}</td>
              <td className="mono px-2 py-1.5 text-xs text-[var(--ink-2)]">{shortId(record.sender)}</td>
              <td className="mono px-2 py-1.5 text-xs">
                {record.inputTokens ?? "–"} / {record.outputTokens ?? "–"}
              </td>
              <td className="mono px-2 py-1.5 text-xs">{ms(record.finishedAtMs - record.receivedAtMs)}</td>
              <td className="mono px-2 py-1.5 text-xs">
                {record.firstTokenAtMs === undefined ? "–" : ms(record.firstTokenAtMs - record.receivedAtMs)}
              </td>
            </tr>
          ))}
        </Table>
      )}
    </Card>
  );
}

function HealthTab({ detail }: { detail: AgentDetail }) {
  const { health, healthError } = detail;
  if (health === undefined) return <Empty>{healthError ?? "Loading…"}</Empty>;
  const { memory } = health;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card title="Node">
        <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-[var(--muted)]">Node id</dt>
          <dd className="mono m-0 break-all">{health.nodeId}</dd>
          <dt className="text-[var(--muted)]">Version</dt>
          <dd className="m-0">{health.version}</dd>
          <dt className="text-[var(--muted)]">Uptime</dt>
          <dd className="m-0">{duration(health.uptimeMs)}</dd>
          <dt className="text-[var(--muted)]">Transport</dt>
          <dd className="m-0">{health.transport}</dd>
          <dt className="text-[var(--muted)]">Attestation</dt>
          <dd className="m-0">
            <StatusBadge status={health.attestation.ok ? "ok" : "error"} label={health.attestation.detail ?? (health.attestation.ok ? "ok" : "failed")} />
          </dd>
          {health.grant === undefined ? null : (
            <>
              <dt className="text-[var(--muted)]">Grant expires</dt>
              <dd className="m-0">{new Date(health.grant.expiresAtMs).toISOString()}</dd>
            </>
          )}
        </dl>
      </Card>
      <Card title="Memory">
        <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-[var(--muted)]">Resident</dt>
          <dd className="mono m-0">{bytes(memory.rssBytes)}</dd>
          <dt className="text-[var(--muted)]">Heap</dt>
          <dd className="mono m-0">
            {bytes(memory.heapUsedBytes)} / {bytes(memory.heapTotalBytes)}
          </dd>
          <dt className="text-[var(--muted)]">Event loop p99</dt>
          <dd className="mono m-0">{memory.eventLoopDelayP99Ms.toFixed(1)}ms</dd>
          <dt className="text-[var(--muted)]">Sessions cached</dt>
          <dd className="mono m-0">{memory.cachedSessions}</dd>
          <dt className="text-[var(--muted)]">Requests cached</dt>
          <dd className="mono m-0">{memory.cachedRequests}</dd>
          <dt className="text-[var(--muted)]">In flight</dt>
          <dd className="mono m-0">{memory.inFlight}</dd>
          {memory.replayEntries === undefined ? null : (
            <>
              <dt className="text-[var(--muted)]">Replay entries</dt>
              <dd className="mono m-0">{memory.replayEntries}</dd>
            </>
          )}
          {memory.storeBytes === undefined ? null : (
            <>
              <dt className="text-[var(--muted)]">Store on disk</dt>
              <dd className="mono m-0">{bytes(memory.storeBytes)}</dd>
            </>
          )}
          {memory.openFds === undefined ? null : (
            <>
              <dt className="text-[var(--muted)]">Open files</dt>
              <dd className="mono m-0">{memory.openFds}</dd>
            </>
          )}
        </dl>
      </Card>
      <Card title="Executors">
        <ul className="m-0 flex list-none flex-col gap-2 p-0 text-sm">
          {health.executors.map((executor) => (
            <li key={executor.kind}>
              <StatusBadge
                status={executor.reachable === false ? "error" : "ok"}
                label={`${executor.kind}${executor.reachable === undefined ? "" : executor.reachable ? " reachable" : " unreachable"}`}
              />
              {executor.models === undefined ? null : (
                <div className="text-xs text-[var(--ink-2)]">
                  Installed: {executor.models.join(", ") || "none"} · Loaded: {executor.loaded?.join(", ") || "none"}
                </div>
              )}
              {executor.detail === undefined ? null : <div className="text-xs text-[var(--muted)]">{executor.detail}</div>}
            </li>
          ))}
        </ul>
      </Card>
      <Card title="Connections">
        {health.connections === undefined ? (
          <Empty>No http listener</Empty>
        ) : (
          <>
            <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
              <dt className="text-[var(--muted)]">Open</dt>
              <dd className="mono m-0">
                {health.connections.open} / {health.connections.maxConnections === 0 ? "∞" : health.connections.maxConnections}
              </dd>
              <dt className="text-[var(--muted)]">Executions</dt>
              <dd className="mono m-0">
                {health.executions?.active ?? 0} / {health.executions?.max ?? "–"}
              </dd>
              <dt className="text-[var(--muted)]">Refused, per-client cap</dt>
              <dd className="mono m-0">{health.connections.refusedPerClient}</dd>
            </dl>
            {health.connections.topClients.length === 0 ? null : (
              <ul className="m-0 mt-2 list-none p-0 text-xs text-[var(--ink-2)]">
                {health.connections.topClients.map((client) => (
                  <li key={client.client} className="mono">
                    {client.client}: {client.sockets}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </Card>
      <Card title="Peers">
        {health.peers.length === 0 ? (
          <Empty>No peers configured</Empty>
        ) : (
          <ul className="m-0 list-none p-0 text-sm">
            {health.peers.map((peer) => (
              <li key={peer.baseUrl} className="mono text-xs">
                {peer.baseUrl} <span className="text-[var(--muted)]">({peer.trustProfile})</span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

const NUMBER_SETTINGS: { key: keyof LiveSettings; label: string; hint: string }[] = [
  { key: "maxConcurrentPerSender", label: "Concurrent requests per sender", hint: "0 turns the cap off" },
  { key: "maxRequestsPerMinutePerSender", label: "Requests per minute per sender", hint: "0 turns the bound off" },
  { key: "maxConnectionsPerAddress", label: "Sockets per address", hint: "0 turns the cap off" },
  { key: "maxConnections", label: "Sockets in total", hint: "0 turns the cap off" },
];

function SettingsTab({ id, detail }: { id: string; detail: AgentDetail }) {
  const { settings, restartOnly } = detail;
  if (settings === undefined) return <Empty>Loading…</Empty>;
  return (
    <div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
      <Card title="Live limits">
        <form
          key={JSON.stringify(settings)}
          className="grid gap-3 md:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const list = (key: string) =>
              String(data.get(key) ?? "")
                .split(/[\s,]+/)
                .filter(Boolean);
            const patch: Record<string, unknown> = {
              deniedSenders: list("deniedSenders"),
              trustedProxies: list("trustedProxies"),
            };
            for (const { key } of NUMBER_SETTINGS) patch[key] = Number(data.get(key));
            void saveSettings(id, patch);
          }}
        >
          {NUMBER_SETTINGS.map(({ key, label, hint }) => (
            <Field key={key} label={label} hint={hint}>
              <input name={key} type="number" min={0} step={1} defaultValue={String(settings[key])} className={inputClass} />
            </Field>
          ))}
          <Field label="Denied senders" hint="Node ids, one per line; refused before any credential">
            <textarea name="deniedSenders" rows={3} defaultValue={settings.deniedSenders.join("\n")} className={`${inputClass} mono`} />
          </Field>
          <Field label="Trusted proxies" hint="Addresses or CIDR ranges exempt from the per-address cap">
            <textarea name="trustedProxies" rows={3} defaultValue={settings.trustedProxies.join("\n")} className={`${inputClass} mono`} />
          </Field>
          <div className="md:col-span-2">
            <Button type="submit" kind="primary">
              Apply now
            </Button>
          </div>
        </form>
      </Card>
      <Card title="Needs a restart">
        <p className="m-0 mb-2 text-sm text-[var(--ink-2)]">These apply at startup only. Change the flag and restart the node.</p>
        <ul className="m-0 list-none p-0 text-sm">
          {Object.entries(restartOnly ?? {}).map(([key, flag]) => (
            <li key={key} className="flex justify-between gap-2 py-0.5">
              <span>{key}</span>
              <span className="mono text-xs text-[var(--muted)]">{flag}</span>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

function ConfigTab({ detail }: { detail: AgentDetail }) {
  if (detail.config === undefined) return <Empty>Loading…</Empty>;
  return (
    <Card title="Effective configuration">
      <Table head={["Setting", "Value", "From"]}>
        {detail.config.map((entry) => (
          <tr key={entry.key} className="border-b border-[var(--grid)]">
            <td className="px-2 py-1.5">{entry.key}</td>
            <td className="mono px-2 py-1.5 text-xs break-all">
              {entry.secret === true ? <em className="text-[var(--muted)]">{String(entry.value)} (secret)</em> : JSON.stringify(entry.value)}
            </td>
            <td className="px-2 py-1.5 text-xs text-[var(--ink-2)]">{entry.source}</td>
          </tr>
        ))}
      </Table>
    </Card>
  );
}

function LogsTab({ detail }: { detail: AgentDetail }) {
  if (detail.logs === undefined) return <Empty>Loading…</Empty>;
  return (
    <Card title="Recent log lines">
      {detail.logs.length === 0 ? (
        <Empty>Nothing logged yet</Empty>
      ) : (
        <ol className="mono m-0 flex max-h-[60vh] list-none flex-col gap-0.5 overflow-auto p-0 text-xs">
          {detail.logs.map((line, index) => (
            <li key={`${index}-${line.event}`} className="flex gap-2">
              <span className={line.level === "error" || line.level === "warn" ? "text-[var(--warning)]" : "text-[var(--muted)]"}>
                {line.level}
              </span>
              <span className="text-[var(--ink)]">{line.event}</span>
              <span className="truncate text-[var(--ink-2)]">
                {Object.entries(line.meta)
                  .filter(([key]) => key !== "event" && key !== "level" && key !== "time")
                  .map(([key, value]) => `${key}=${String(value)}`)
                  .join(" ")}
              </span>
            </li>
          ))}
        </ol>
      )}
    </Card>
  );
}
