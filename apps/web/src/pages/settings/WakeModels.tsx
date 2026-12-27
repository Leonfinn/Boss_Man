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
  choiceProblem?: string | null;
  choicePaused?: string | null;
};
type ModelChoice = { value: string };
type FundingRow = { id: string; name: string; kind: string; provider: string; providerLabel: string };
export type WakeModelsView = {
  harnessesInUse: string[];
  kinds: KindRow[];
  fundingSources: FundingRow[];
  models: { runner: Record<string, ModelChoice[]>; byFundingSource: { fundingSourceId: string; models: ModelChoice[] }[] };
};

/** Plain words for every wake reason; a reason not listed falls back to its stored name. */
const KIND_LABEL: Record<string, string> = {
  decision: "A decision card",
  alert: "An alert",
  "review requested": "A review was asked for",
  owner_chat: "The owner's chat",
  "woken by owner": "Run now from the owner",
  message: "A message from the owner",
  "rule request": "A request for a permission rule",
  "decision answered": "A decision was answered",
  "decision taken back": "A decision was taken back",
  "deploy approved": "A deploy was approved",
  "deploy rejected": "A deploy was rejected",
  "staging deploy finished": "A staging deploy finished",
  "ceo reply": "A reply to the CEO",
  "ceo batch": "A batch of notes for the CEO",
  "update alert": "An update is late",
  "failed update": "An update failed",
  "priority watch": "An urgent ticket has no next step",
  "merge queue stalled": "Merging stalled",
  "run repeating": "A run is repeating itself",
  "milestone at risk": "A milestone is at risk",
  "idle check slot": "An idle check slot",
  "line holder sent back": "A ticket holding the merge queue failed",
  "line holder stuck": "A ticket holding the merge queue is stuck",
  "fix first picked": "A fix for main was picked first",
  "live check result": "An after-merge check finished",
  "merge start brake off": "The merge start brake is off",
  "nothing startable": "Nothing can start",
  "ticket moved off plan": "A ticket moved off its plan",
  "parked by date again and again": "A ticket parked by date repeatedly",
  "after-merge check reported": "An after-merge check was reported",
  "owner hand-back": "A note from the owner was handed back",
  "a result for the owner": "A result for the owner",
  "watch trigger": "A watch's event happened",
  "event check ending": "An event check is ending",
  "check ticket assigned": "A check ticket was assigned",
  "watched check failed": "A watched check failed",
  "watch needs a reading": "A watch needs a reading",
  fault: "A stuck-work fault card",
  "update fault": "An update fault card",
  "host warning": "A warning on this host",
  "unbacked promise": "A reply promised later work",
  "ticket watch": "A ticket watch",
  "tree stopped": "A ticket tree stopped",
  "check due": "A scheduled re-check",
  "event arrived": "An asked-for event happened",
  "missed work": "Missed work",
  "urgent idle": "An urgent ticket is idle",
  "idle slot": "An idle run slot",
  "idle agents": "Idle agents",
  "idle engagements": "Idle engagements",
  "backlog re-check": "A backlog re-check",
  "regular job due": "A regular job's time",
  "spare capacity": "Spare capacity",
  "status check": "A requested status check",
  resume: "A resumed run",
  watchdog: "The watchdog",
  "watchdog re-wake": "The watchdog re-woke a ticket",
  "watchdog escalation": "The watchdog escalated",
  retro: "A workflow retro",
  "ci passed": "A GitHub check passed",
  check_result: "A check result",
  "checking an old card": "Checking an old card",
  "live release": "A release went live",
  "review hold ready": "A review hold is ready",
  "merge held by a stale card": "A merge held by a stale card",
  "github feedback": "New GitHub feedback",
  "github security": "A security report on GitHub",
  "github security alert": "A GitHub security alert",
  "github secret alert": "A GitHub secret alert",
  "github alerts unreadable": "GitHub alerts couldn't be read",
  "runner update: can't tell": "A runner update status is unknown",
  "live commit not placed": "A live commit couldn't be placed",
  "deploy left the server unchanged": "An update left the server unchanged",
  "secret scan": "A secrets scan",
  "nudge dropped": "A nudge was dropped",
  nudge: "A nudge from another agent",
  chased: "A chased ticket",
  "after merge": "An after-merge check",
  feedback: "Feedback arrived",
  "skill decided": "A skill decision",
  "wiki upkeep": "Wiki upkeep",
  unblocked: "A ticket was unblocked",
  assigned: "A ticket was assigned",
  engagement: "An engagement update",
  "note request": "A note request",
  "setup steps corrected": "Setup steps were corrected",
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
  const savedMissing = !!current && !pairs.some((p) => `${p.choice.fundingSourceId}|${p.choice.model}` === current);
  const problem = row.choice ? (row.choiceProblem ?? (savedMissing ? "not offered by a funding source here" : null)) : null;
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
      <td data-label="Wake kind" className="wake-kind-cell">
        <div style={{ fontWeight: 500 }}>{kindLabel(row.reason)}</div>
        <div className="muted" style={{ fontSize: 13 }}>{row.looksLikeLookOnly ? `${share} — a good one to step down.` : share}</div>
      </td>
      <td data-label="Runs (7 days)" className="mono wake-num">{row.runs}</td>
      <td data-label="Cost (7 days)" className="mono wake-num">{usd(row.costMicros)}</td>
      <td data-label="Model" className="wake-model-cell">
        <select aria-label={`Model for ${kindLabel(row.reason)}`} value={pick} onChange={(e) => void save(e.target.value)} disabled={busy || pairs.length === 0} style={{ width: "100%", maxWidth: "100%", minWidth: 0 }}>
          <option value="">{pairs.length ? "The agent's own model (default)" : "No cheaper model can be paid for"}</option>
          {savedMissing && row.choice && (
            <option value={current} disabled>
              {row.choice.model} — saved, not in use{problem ? `: ${problem}` : ""}
            </option>
          )}
          {pairs.map((p) => (
            <option key={`${p.choice.fundingSourceId}|${p.choice.model}`} value={`${p.choice.fundingSourceId}|${p.choice.model}`}>
              {p.label}
            </option>
          ))}
        </select>
        {problem && <p className="muted" style={{ fontSize: 13, margin: "4px 0 0" }}>Saved, not in use: {problem}.</p>}
        {!problem && row.choicePaused && (
          <p className="muted" style={{ fontSize: 13, margin: "4px 0 0" }}>{row.choicePaused.charAt(0).toUpperCase() + row.choicePaused.slice(1)}.</p>
        )}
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
        {ownerTerm("look-only-wake")?.meaning} Off by default: every wake runs on the agent's own model. Pick a cheaper model for a kind of wake that mostly only looks. If a cheaper run on a ticket does real work, the next run on that ticket goes back to the agent's own model. A CEO's chapter runs always stay on the CEO's own model so its chapter session stays together. The share and cost are the last 7 days' runs. Only models a funding source you have can pay for are offered.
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
      <table data-testid="wake-models-table" className="table stack-table wake-models-table" style={{ width: "100%" }}>
      <thead>
        <tr className="muted" style={{ textAlign: "left" }}>
          <th style={{ fontWeight: 500, padding: "4px 6px" }}>Wake kind</th>
          <th className="wake-num" style={{ fontWeight: 500, padding: "4px 6px" }}>Runs (7 days)</th>
          <th className="wake-num" style={{ fontWeight: 500, padding: "4px 6px" }}>Cost (7 days)</th>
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
