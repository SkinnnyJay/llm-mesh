import { deleteDocument, saveDocument, savePrices } from "../lib/actions";
import { clock, measureValue } from "../lib/format";
import { useAppState } from "../lib/store";
import { MEASURE_NAMES, type ModelPrice } from "../lib/types";
import { LineChart } from "../components/LineChart";
import { Button, Card, Empty, Field, inputClass, StatusBadge, Table } from "../components/ui";

const DIMENSIONS = ["model", "sender", "executor", "outcome", "refusal", "mode"];

/** "model=llama3, outcome=error" → { model: "llama3", outcome: "error" } */
function parseFilter(text: string): Record<string, string> {
  return Object.fromEntries(
    text
      .split(",")
      .map((part) => part.split("=").map((side) => side.trim()))
      .filter((pair): pair is [string, string] => pair.length === 2 && pair[0] !== "" && pair[1] !== ""),
  );
}

const filterText = (filter: object) =>
  Object.entries(filter)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(", ");

const slug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64) || "metric";

export function SettingsPage() {
  const { prices, customMetrics, customSeries, alerts, alertState, audit } = useAppState();
  if (prices === null || customMetrics === null || alerts === null) return <Empty>Loading…</Empty>;
  return (
    <div className="flex flex-col gap-4">
      <Card title="Custom metrics">
        <div className="grid gap-4 lg:grid-cols-2">
          {customMetrics.length === 0 ? <Empty>None yet. Define one below.</Empty> : null}
          {customMetrics.map((metric) => (
            <div key={metric.id} className="flex flex-col gap-1">
              <LineChart title={metric.name} measure={metric.measure} series={customSeries[metric.id]?.series ?? []} height={200} width={400} />
              <div className="flex items-center justify-between text-xs text-[var(--muted)]">
                <span>
                  {metric.measure}
                  {Object.keys(metric.filter).length === 0 ? "" : ` where ${filterText(metric.filter)}`}
                  {metric.groupBy === undefined ? "" : ` by ${metric.groupBy}`}
                </span>
                <Button kind="danger" onClick={() => void deleteDocument("custom-metrics", metric.id)}>
                  Delete
                </Button>
              </div>
            </div>
          ))}
        </div>
        <form
          className="mt-4 grid gap-3 border-t border-[var(--grid)] pt-4 md:grid-cols-4"
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const data = new FormData(form);
            const name = String(data.get("name") ?? "").trim();
            const groupBy = String(data.get("groupBy") ?? "");
            void saveDocument("custom-metrics", slug(name), {
              name,
              measure: String(data.get("measure")),
              filter: parseFilter(String(data.get("filter") ?? "")),
              ...(groupBy === "" ? {} : { groupBy }),
            }).then((ok) => {
              if (ok) form.reset();
            });
          }}
        >
          <Field label="Name">
            <input name="name" required maxLength={80} className={inputClass} placeholder="Llama thinking tokens" />
          </Field>
          <Field label="Measure">
            <select name="measure" className={inputClass} defaultValue="tokens">
              {MEASURE_NAMES.map((measure) => (
                <option key={measure} value={measure}>
                  {measure}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Filter" hint="key=value, comma separated">
            <input name="filter" className={inputClass} placeholder="model=llama3.2" />
          </Field>
          <Field label="Split by">
            <select name="groupBy" className={inputClass} defaultValue="">
              <option value="">nothing</option>
              {DIMENSIONS.map((dimension) => (
                <option key={dimension} value={dimension}>
                  {dimension}
                </option>
              ))}
            </select>
          </Field>
          <div className="md:col-span-4">
            <Button type="submit" kind="primary">
              Save metric
            </Button>
          </div>
        </form>
      </Card>

      <Card title="Alerts">
        {alerts.length === 0 ? (
          <Empty>No alert rules</Empty>
        ) : (
          <Table head={["Rule", "Condition", "Now", "State", ""]}>
            {alerts.map((rule) => {
              const state = alertState.find((entry) => entry.rule.id === rule.id);
              return (
                <tr key={rule.id} className="border-b border-[var(--grid)]">
                  <td className="px-2 py-1.5">{rule.name}</td>
                  <td className="mono px-2 py-1.5 text-xs text-[var(--ink-2)]">
                    {rule.measure} {rule.comparator} {measureValue(rule.measure, rule.threshold)} over {rule.windowMinutes}m
                    {Object.keys(rule.filter).length === 0 ? "" : ` where ${filterText(rule.filter)}`}
                  </td>
                  <td className="mono px-2 py-1.5 text-xs">{state === undefined ? "–" : measureValue(rule.measure, state.value)}</td>
                  <td className="px-2 py-1.5">
                    <StatusBadge status={state?.firing === true ? "firing" : "ok"} label={state?.firing === true ? "firing" : "quiet"} />
                  </td>
                  <td className="px-2 py-1.5">
                    <Button kind="danger" onClick={() => void deleteDocument("alerts", rule.id)}>
                      Delete
                    </Button>
                  </td>
                </tr>
              );
            })}
          </Table>
        )}
        <form
          className="mt-4 grid gap-3 border-t border-[var(--grid)] pt-4 md:grid-cols-6"
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const data = new FormData(form);
            const name = String(data.get("name") ?? "").trim();
            void saveDocument("alerts", slug(name), {
              name,
              measure: String(data.get("measure")),
              comparator: String(data.get("comparator")),
              threshold: Number(data.get("threshold")),
              windowMinutes: Number(data.get("windowMinutes")),
              filter: parseFilter(String(data.get("filter") ?? "")),
            }).then((ok) => {
              if (ok) form.reset();
            });
          }}
        >
          <Field label="Name">
            <input name="name" required maxLength={80} className={inputClass} placeholder="Error rate" />
          </Field>
          <Field label="Measure">
            <select name="measure" className={inputClass} defaultValue="errorRate">
              {MEASURE_NAMES.map((measure) => (
                <option key={measure} value={measure}>
                  {measure}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Is">
            <select name="comparator" className={inputClass} defaultValue=">">
              <option value=">">above</option>
              <option value="<">below</option>
            </select>
          </Field>
          <Field label="Threshold" hint="Rates are 0–1">
            <input name="threshold" type="number" step="any" required className={inputClass} defaultValue="0.1" />
          </Field>
          <Field label="Over minutes">
            <input name="windowMinutes" type="number" min={1} max={1440} required className={inputClass} defaultValue="5" />
          </Field>
          <Field label="Filter">
            <input name="filter" className={inputClass} placeholder="model=llama3.2" />
          </Field>
          <div className="md:col-span-6">
            <Button type="submit" kind="primary">
              Save alert
            </Button>
          </div>
        </form>
      </Card>

      <Card title="Model prices">
        <p className="m-0 mb-3 text-sm text-[var(--ink-2)]">
          US dollars per million tokens, used only for models that report no cost. Estimates are labelled and kept apart from
          reported cost.
        </p>
        <form
          key={JSON.stringify(prices)}
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            const next: Record<string, ModelPrice> = {};
            for (const index of [...Object.keys(prices), "__new"].keys()) {
              const name = String(data.get(`model-${index}`) ?? "").trim();
              if (name === "" || data.get(`drop-${index}`) === "on") continue;
              const reasoning = String(data.get(`reasoning-${index}`) ?? "");
              next[name] = {
                inputPerMillion: Number(data.get(`input-${index}`) ?? 0),
                outputPerMillion: Number(data.get(`output-${index}`) ?? 0),
                ...(reasoning === "" ? {} : { reasoningPerMillion: Number(reasoning) }),
              };
            }
            void savePrices(next);
          }}
        >
          <Table head={["Model", "Input", "Output", "Thinking", "Remove"]}>
            {[...Object.entries(prices), ["", undefined] as const].map(([model, price], index) => (
              <tr key={model === "" ? "new" : model} className="border-b border-[var(--grid)]">
                <td className="px-2 py-1">
                  <input
                    name={`model-${index}`}
                    defaultValue={model}
                    placeholder={model === "" ? "add a model" : undefined}
                    aria-label="Model"
                    className={`${inputClass} w-full`}
                  />
                </td>
                <td className="px-2 py-1">
                  <input name={`input-${index}`} type="number" step="any" min={0} defaultValue={price?.inputPerMillion ?? ""} aria-label="Input price" className={`${inputClass} w-24`} />
                </td>
                <td className="px-2 py-1">
                  <input name={`output-${index}`} type="number" step="any" min={0} defaultValue={price?.outputPerMillion ?? ""} aria-label="Output price" className={`${inputClass} w-24`} />
                </td>
                <td className="px-2 py-1">
                  <input
                    name={`reasoning-${index}`}
                    type="number"
                    step="any"
                    min={0}
                    defaultValue={price?.reasoningPerMillion ?? ""}
                    placeholder="= output"
                    aria-label="Thinking price"
                    className={`${inputClass} w-24`}
                  />
                </td>
                <td className="px-2 py-1">{model === "" ? null : <input name={`drop-${index}`} type="checkbox" aria-label={`Remove ${model}`} />}</td>
              </tr>
            ))}
          </Table>
          <div className="mt-3">
            <Button type="submit" kind="primary">
              Save prices
            </Button>
          </div>
        </form>
      </Card>

      <Card title="Audit log">
        {audit === null || audit.length === 0 ? (
          <Empty>No changes yet</Empty>
        ) : (
          <Table head={["When", "Action", "Target", "Change"]}>
            {audit.map((entry, index) => (
              <tr key={`${entry.atMs}-${index}`} className="border-b border-[var(--grid)]">
                <td className="mono px-2 py-1.5 text-xs">{clock(entry.atMs)}</td>
                <td className="px-2 py-1.5 text-xs">{entry.action}</td>
                <td className="mono px-2 py-1.5 text-xs">{entry.target}</td>
                <td className="mono px-2 py-1.5 text-xs text-[var(--ink-2)] break-all">
                  {entry.before === undefined ? "" : `${JSON.stringify(entry.before)} → `}
                  {entry.after === undefined ? "" : JSON.stringify(entry.after)}
                </td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
    </div>
  );
}
