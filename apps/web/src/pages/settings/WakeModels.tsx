// BOS-3726: Settings → Team and CEO → "A cheaper model for look-only wakes". For each wake kind, choose a model a wake
// of that kind runs on instead of the agent's own model. Off (default) leaves every kind on the agent's own model, so
// nothing changes until something is set. The look-only share and cost come from the last 7 days' runs (BOS-3705's
// record), so the owner can see which kinds are worth stepping down. Models come from model_options (the same choices
// the Agents page shows), so a pick is always payable by a funding source the company has.
import { useEffect, useMemo, useState } from "react";
import { fitsFundingSources, harnessProviderProblem, ownerTerm } from "@boss-man/shared";
import { api, usd, type Company } from "../../api";
import { LoadError } from "../../components/LoadError";
import { usePoll } from "../../hooks";
import { Section } from "./shared";

type Choice = { model: string; provider: string; fundingSourceId: string };
type KindRow = {
  reason: string;
  choice: Choice | null;
  runs: number;
  lookOnly: number;
  lookOnlyShare: number | null;
  costMicros: number;
  looksLikeLookOnly: boolean;
};
type ModelChoice = { value: string };
type FundingRow = { id: string; name: string; kind: string; provider: string; providerLabel: string };
export type WakeModelsView = {
  harnessesInUse: string[];
  kinds: KindRow[];
  fundingSources: FundingRow[];
  models: { runner: Record<string, ModelChoice[]>; byFundingSource: { fundingSourceId: string; models: ModelChoice[] }[] };
};

/** Plain words for the busiest wake reasons (the rest fall back to their own name). */
const KIND_LABEL: Record<string, string> = {
  "review requested": "A review was asked for",
  message: "A message from the owner",
  decision: "A decision card",
  alert: "An alert",
  nudge: "A nudge from another agent",
  assigned: "A ticket was assigned",
  "check due": "A scheduled re-check",
  "ticket watch": "A ticket watch",
  "watch trigger": "A watch's event happened",
  "event arrived": "An asked-for event happened",
  "ceo reply": "A reply to the CEO",
  check_result: "A check result",
  feedback: "Feedback arrived",
  "wiki upkeep": "Wiki upkeep",
  chased: "A chased ticket",
  unblocked: "A ticket was unblocked",
  retro: "A workflow retro",
  "idle agents": "Idle agents",
  "idle slot": "An idle check slot",
  "spare capacity": "Spare capacity",
  resume: "A resumed run",
  watchdog: "The watchdog",
  "missed work": "Missed work",
  "regular job due": "A regular job's time",
  "backlog re-check": "A backlog re-check",
  owner_chat: "The owner's chat",
  "github feedback": "New GitHub feedback",
};
const kindLabel = (reason: string) => KIND_LABEL[reason] ?? reason;

/** Every (source, model) pair a wake of any of this company's harnesses could run: the same choices model_options gives. */
export function payableModels(view: Pick<WakeModelsView, "harnessesInUse" | "fundingSources" | "models">): Array<{ choice: Choice; label: string }> {
  const harnesses = view.harnessesInUse.length ? view.harnessesInUse : ["opencode"];
  const out: Array<{ choice: Choice; label: string }> = [];
  const seen = new Set<string>();
  for (const source of view.fundingSources) {
    // A source whose key lists its models is judged by that list (as model_options and the save do); one without a list
    // is judged by its provider. A model fits when at least one of the company's harnesses can run it on this source.
    const listed = view.models.byFundingSource.find((a) => a.fundingSourceId === source.id)?.models.map((m) => m.value) ?? [];
    const runner = [...new Set(harnesses.flatMap((h) => (view.models.runner[h] ?? []).map((m) => m.value).filter((v) => v !== "default")))];
    const models = listed.length ? listed : runner;
    const fit = { id: source.id, name: source.name, kind: source.kind, provider: source.provider, ...(source.kind === "subscription" ? { accountsForModels: true } : {}), ...(listed.length ? { models: listed } : {}) };
    for (const model of models) {
      if (!harnesses.some((h) => harnessProviderProblem(h, source.provider) === null && fitsFundingSources(h, model, [fit], source.id).length > 0)) continue;
      const slug = `${source.id}|${model}`;
      if (seen.has(slug)) continue;
      seen.add(slug);
      out.push({ choice: { model, provider: source.provider, fundingSourceId: source.id }, label: `${model} — paid from ${source.name} (${source.providerLabel})` });
    }
  }
  return out;
}

/** One kind's row: what it runs on now, its look-only share and cost over 7 days, and a picker to change it. */
function KindRowView({ company, row, pairs, onSaved }: { company: Company; row: KindRow; pairs: Array<{ choice: Choice; label: string }>; onSaved: () => void }) {
  const current = row.choice ? `${row.choice.fundingSourceId}|${row.choice.model}` : "";
  const [pick, setPick] = useState(current);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => setPick(current), [current]);
  const save = async (value: string) => {
    setPick(value);
    setBusy(true);
    setMsg(null);
    const choice = value ? (pairs.find((p) => `${p.choice.fundingSourceId}|${p.choice.model}` === value)?.choice ?? null) : null;
    try {
      await api(`/api/companies/${company.id}/wake-models`, { method: "PUT", body: { kind: row.reason, choice } });
      setMsg({ ok: true, text: choice ? "Saved." : "Back to the agent's own model." });
      onSaved();
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
      setPick(current);
    } finally {
      setBusy(false);
    }
  };
  const share = row.lookOnlyShare === null ? "no runs in 7 days" : `${Math.round(row.lookOnlyShare * 100)}% only looked`;
  return (
    <tr>
      <td style={{ padding: "6px" }}>
        <div style={{ fontWeight: 500 }}>{kindLabel(row.reason)}</div>
        <div className="muted" style={{ fontSize: 13 }}>{row.looksLikeLookOnly ? `${share} — a good one to step down.` : share}</div>
      </td>
      <td className="mono" style={{ textAlign: "right", padding: "6px" }}>{row.runs}</td>
      <td className="mono" style={{ textAlign: "right", padding: "6px" }}>{usd(row.costMicros)}</td>
      <td style={{ padding: "6px" }}>
        <select aria-label={`Model for ${kindLabel(row.reason)}`} value={pick} onChange={(e) => void save(e.target.value)} disabled={busy || pairs.length === 0} style={{ width: "100%", maxWidth: "100%", minWidth: 0 }}>
          <option value="">{pairs.length ? "The agent's own model (default)" : "No cheaper model can be paid for"}</option>
          {pairs.map((p) => (
            <option key={`${p.choice.fundingSourceId}|${p.choice.model}`} value={`${p.choice.fundingSourceId}|${p.choice.model}`}>
              {p.label}
            </option>
          ))}
        </select>
        {msg && <p role={msg.ok ? "status" : "alert"} className={msg.ok ? "muted" : "error"} style={{ fontSize: 13, margin: "4px 0 0" }}>{msg.text}</p>}
      </td>
    </tr>
  );
}

export function WakeModels({ company }: { company: Company }) {
  const cur = usePoll((signal) => api<WakeModelsView>(`/api/companies/${company.id}/wake-models`, { signal }), 60_000, `wake-models-${company.id}`);
  // Only a real view paints the table: an unexpected shape (an empty or old answer) must not throw and take the page down.
  const view = cur.data && Array.isArray(cur.data.kinds) ? cur.data : null;
  return (
    <Section id="wake-models-h" title="A cheaper model for look-only wakes">
      <p className="muted" style={{ fontSize: 14 }}>
        {ownerTerm("look-only-wake")?.meaning} Off by default: every wake runs on the agent's own model. Here you can pick a cheaper model for a kind of wake that mostly only looks and routes (reads state, replies, nudges, moves a ticket). If that cheaper run turns out to do real work on a ticket, the next run on that ticket goes back to the agent's own model. The share and cost are the last 7 days' runs. Only models a funding source you have can pay for are offered.
      </p>
      {view ? (
        <WakeModelsTable company={company} view={view} onSaved={cur.reload} />
      ) : cur.error ? (
        <LoadError what="the cheaper model setting" message={cur.error.message} onRetry={cur.reload} />
      ) : (
        <p className="muted" style={{ fontSize: 14 }}>Loading…</p>
      )}
    </Section>
  );
}

/** The table alone (no data loading), so a render test can measure it at the owner's widths. */
export function WakeModelsTable({ company, view, onSaved = () => undefined }: { company: Company; view: WakeModelsView; onSaved?: () => void }) {
  const pairs = useMemo(() => payableModels(view), [view]);
  return (
    <div data-testid="wake-models-scroll" style={{ width: "100%", overflowX: "auto" }}>
      <table data-testid="wake-models-table" style={{ width: "100%", minWidth: 360, borderCollapse: "collapse", fontSize: 14, tableLayout: "fixed" }}>
      <thead>
        <tr className="muted" style={{ textAlign: "left" }}>
          <th style={{ fontWeight: 500, padding: "4px 6px" }}>Wake kind</th>
          <th style={{ fontWeight: 500, padding: "4px 6px", textAlign: "right", width: 80 }}>Runs (7 days)</th>
          <th style={{ fontWeight: 500, padding: "4px 6px", textAlign: "right", width: 90 }}>Cost (7 days)</th>
          <th style={{ fontWeight: 500, padding: "4px 6px" }}>Model</th>
        </tr>
      </thead>
      <tbody>
        {view.kinds.map((row) => (
          <KindRowView key={row.reason} company={company} row={row} pairs={pairs} onSaved={onSaved} />
        ))}
      </tbody>
      </table>
    </div>
  );
}
