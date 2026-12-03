import { useState, type FormEvent } from "react";
import { api, usd, type PricedCoverage, type Project } from "../api";
import { MoneyFigure, moneyText } from "../components/MoneyFigure";
import { buildCsv, download } from "../csv";
import { useAction } from "./settings/shared";
import { usePoll } from "../hooks";
import { away } from "../server-watch";
import { Loader } from "../components/Loader";
import { LoadError } from "../components/LoadError";
import { ProjectMonthlyTrend, type ProjectMonth } from "../components/ProjectMonthlyTrend";
import { budgetForecast } from "../budget-forecast";

function BudgetForecastLine({ monthMicros, monthStart, capMicros }: { monthMicros: number; monthStart: string; capMicros: number | null }) {
  const f = budgetForecast(monthMicros, monthStart, capMicros, new Date());
  if (f.kind === "too-early") return <p className="muted" style={{ fontSize: 13, margin: "8px 0 0" }}>Too early in the month for a forecast.</p>;
  return (
    <p style={{ fontSize: 14, margin: "8px 0 0" }}>
      At this pace: about <strong>{usd(f.projectedMicros)}</strong> by the end of the month.
      {f.capMicros !== null && <> <span className="muted">(limit {usd(f.capMicros)})</span> {f.status === "over" ? <strong>Already over the limit.</strong> : f.status === "under" ? "Stays under the limit." : `Reaches the limit around ${f.reachDate!.toLocaleDateString(undefined, { day: "numeric", month: "short" })}.`}</>}
    </p>
  );
}

type Tokens = { input: number; output: number; cacheRead?: number; cacheWrite?: number };
type FlaggedRun = { id: string; agent: string | null; ticket: string | null; model: string | null; recordedMicros: number; endedAt: string | null };
type Spend = { months?: ProjectMonth[]; costCheck?: { outOfBand: number; checked: number; skipped: { model: string; reason: string; runs: number }[] }; flaggedRuns?: FlaggedRun[]; tokens?: { month: Tokens; total: Tokens }; monthMicros: number; totalMicros: number; /** BOS-3381: how much of the run money has a price, so the totals never read as complete; missing from an older server. */ pricedCoverage?: PricedCoverage; monthPricedCoverage?: PricedCoverage; ticketCostCapMicros: number | null; monthlyCapMicros: number | null; monthStart: string; plan?: { provider: string; monthRuns: number; totalRuns: number; monthMicros: number; totalMicros: number; coverage?: PricedCoverage }[]; topTickets: { id: string; title: string; micros: number; planMicros: number }[] };
const PROVIDER_NAMES: Record<string, string> = { anthropic: "Claude", openai: "Codex", synthetic: "Synthetic" };

const n = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });

/** The flagged runs behind the "cost does not match tokens" count, under a fold (BOS-3208): so the owner can see which they are. */
export function FlaggedRunsList({ runs, total }: { runs: FlaggedRun[]; total?: number }) {
  const shown = runs.length;
  const more = total != null && total > shown;
  return (
    <details style={{ margin: "4px 0 8px" }} data-flagged-runs open>
      <summary className="muted" style={{ fontSize: 13, cursor: "pointer" }}>Which runs they are ({more ? `newest ${shown} of ${total}` : shown})</summary>
      <ul className="muted" style={{ fontSize: 13, margin: "6px 0", paddingLeft: 18 }}>
        {runs.map((r) => (
          <li key={r.id}>
            {r.agent ?? "No agent"} · {r.ticket ?? "no ticket"} · {r.model ?? "unknown model"} · ${(r.recordedMicros / 1e6).toFixed(2)} recorded{r.endedAt ? ` · ${r.endedAt.slice(0, 10)}` : ""}
          </li>
        ))}
      </ul>
    </details>
  );
}

type TopTicket = { id: string; title: string; micros: number; planMicros: number };

/** The "Costliest tasks" list as CSV (BOS-2543), one row per task in the page's order, dollars like the page. */
export function costliestTasksCsv(rows: TopTicket[]): string {
  return buildCsv(
    ["rank", "task", "ticket_id", "pay_as_you_go_usd", "subscriptions_at_list_usd", "both_together_usd"],
    rows.map((t, i) => [i + 1, t.title, t.id, (t.micros / 1e6).toFixed(2), (t.planMicros / 1e6).toFixed(2), ((t.micros + t.planMicros) / 1e6).toFixed(2)]),
  );
}

export const costliestTasksCsvName = (project: string, now: Date = new Date()) => `${project.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase() || "project"}-costliest-tasks-${new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(now)}.csv`;

/** Add a monthly spending limit for one project (the only screen that calls POST /api/budget-policies, BOS-1564). It then shows under Settings → Funding → Spending limits. */
export function ProjectLimitForm({ project }: { project: Project }) {
  const [usdLimit, setUsdLimit] = useState("");
  const [onLimit, setOnLimit] = useState("ask");
  const act = useAction();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void act.run(async () => {
      await api("/api/budget-policies", { method: "POST", body: { scopeKind: "project", scopeId: project.id, windowKind: "calendar_month", limitUsd: Number(usdLimit), onLimit } });
      setUsdLimit("");
      return "Limit added. It is listed under Settings → Funding → Spending limits.";
    });
  };
  return (
    <form onSubmit={submit} style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end", marginTop: 12 }}>
      <div className="field">
        <label htmlFor={`limit-usd-${project.id}`}>Spending limit per month (USD)</label>
        <input id={`limit-usd-${project.id}`} type="number" min="0" step="0.01" required value={usdLimit} onChange={(e) => setUsdLimit(e.target.value)} />
      </div>
      <div className="field">
        <label htmlFor={`limit-at-${project.id}`}>At the limit</label>
        <select id={`limit-at-${project.id}`} value={onLimit} onChange={(e) => setOnLimit(e.target.value)}>
          <option value="ask">Ask me</option>
          <option value="pause">Pause</option>
        </select>
      </div>
      <button type="submit" disabled={act.busy || usdLimit === ""}>Add limit</button>
      {act.view}
    </form>
  );
}

/** What a project has cost on API and credit runs (subscription runs aren't in the dollar figures), the month being the UTC calendar month. */
export function ProjectBudget({ project }: { project: Project }) {
  const spend = usePoll((signal) => api<Spend>(`/api/projects/${project.id}/spend?tz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`, { signal }), 30_000, `spend-${project.id}`);
  const s = spend.data;
  const plan = s?.plan ?? [];
  if (spend.error && !away(spend.error)) return <LoadError what="the budget" message={spend.error.message} onRetry={spend.reload} />;
  if (!s) return <Loader label="Loading the budget" />;
  return (
    <>
      <div style={{ display: "flex", gap: 32, flexWrap: "wrap" }}>
        <section aria-label="Pay-as-you-go spend" style={{ flex: "1 1 280px" }}>
          <h2 style={{ fontSize: 16, margin: "0 0 8px" }}>Pay-as-you-go spend</h2>
          <dl style={{ display: "flex", gap: 32, flexWrap: "wrap", margin: 0 }}>
            <div><dt className="muted">This month</dt><dd style={{ fontSize: 24, margin: 0 }}><MoneyFigure micros={s.monthMicros} coverage={s.monthPricedCoverage} /></dd></div>
            <div><dt className="muted">All time</dt><dd style={{ fontSize: 24, margin: 0 }}><MoneyFigure micros={s.totalMicros} coverage={s.pricedCoverage} /></dd></div>
          </dl>
          <BudgetForecastLine monthMicros={s.monthMicros} monthStart={s.monthStart} capMicros={s.monthlyCapMicros} />
          <p className="muted" style={{ fontSize: 13, margin: "4px 0 0" }}>Estimates at list prices, from the accounts you pay per use (such as OpenRouter or Ollama credit). <a href={`#/spend/${project.companyId}`}>See spend by day, agent and feature</a>.</p>
        </section>
        <section aria-label="On your subscriptions" style={{ flex: "1 1 280px" }}>
          <h2 style={{ fontSize: 16, margin: "0 0 8px" }}>On your subscriptions</h2>
          {plan.length ? (
            <dl style={{ margin: 0 }}>
              {plan.map((p) => (
                <div key={p.provider} style={{ marginBottom: 6 }}>
                  <dt className="muted">{PROVIDER_NAMES[p.provider] ?? p.provider}, this month</dt>
                  <dd style={{ margin: 0 }}>
                    {p.monthRuns} {p.monthRuns === 1 ? "run" : "runs"}
                    {p.coverage && p.coverage.unpricedRuns > 0 ? (
                      <> · <MoneyFigure micros={p.monthMicros} coverage={p.coverage} mono /> <span className="muted">at list prices</span></>
                    ) : p.totalMicros > 0 ? <> · <span className="muted">about </span><span className="mono">{usd(p.monthMicros)}</span> <span className="muted">at list prices</span></> : p.totalRuns > 0 ? <span className="muted"> · no price reported by this agent tool, so no estimate</span> : null}
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="muted" style={{ margin: 0 }}>No runs on a subscription yet.</p>
          )}
          <p className="muted" style={{ fontSize: 13, margin: "4px 0 0" }}>Plan fees aren't shown. The estimate is what the runs would have cost at list prices, not a bill. See each plan's allowance on the <a href={`#/settings/${project.companyId}/funding`}>Funding cards</a>.</p>
        </section>
      </div>
      <p style={{ margin: "8px 0 0" }}><span className="muted">Cap per task (pay-as-you-go and subscription runs together): </span><strong>{s.ticketCostCapMicros ? usd(s.ticketCostCapMicros) : "None"}</strong></p>
      {s.monthlyCapMicros ? (
        <div>
          <label htmlFor="month-cap"><MoneyFigure micros={s.monthMicros} coverage={s.monthPricedCoverage} /> of the {usd(s.monthlyCapMicros)} monthly cap (API and credit runs only)</label>
          <progress id="month-cap" style={{ display: "block", width: "100%" }} max={s.monthlyCapMicros} value={Math.min(s.monthMicros, s.monthlyCapMicros)} />
          {s.monthMicros >= s.monthlyCapMicros && <small role="status">Cap reached: no new runs start for this project until next month or you raise it.</small>}
        </div>
      ) : (
        <p className="muted">No monthly cap. Set one on the Config tab.</p>
      )}
      <ProjectMonthlyTrend months={s.months ?? []} capMicros={s.monthlyCapMicros} />
      {s.costCheck && s.costCheck.outOfBand > 0 && (
        <p role="alert" style={{ fontSize: 14, margin: "8px 0" }}>
          Check these figures: {s.costCheck.outOfBand} run{s.costCheck.outOfBand === 1 ? "" : "s"} on this project's tasks recorded a cost that does not match {s.costCheck.outOfBand === 1 ? "its" : "their"} tokens at list price, so the dollar figures here may be wrong. The CEO has been told; you do not need to do anything.
        </p>
      )}
      {s.costCheck && s.costCheck.outOfBand > 0 && s.flaggedRuns && s.flaggedRuns.length > 0 && <FlaggedRunsList runs={s.flaggedRuns} total={s.costCheck.outOfBand} />}
      {s.costCheck && s.costCheck.skipped.length > 0 && (
        <p className="muted" style={{ fontSize: 13, margin: "4px 0" }}>
          Not cross-checked against list prices: {s.costCheck.skipped.map((k) => `${k.runs} run${k.runs === 1 ? "" : "s"} on ${k.model} (${k.reason})`).join("; ")}.
        </p>
      )}
      <p className="muted" style={{ fontSize: 13 }}>The dollar figures are list-price estimates for API and credit runs, not a bill and not total spend. Runs paid from a subscription (such as Claude Max) are left out, and the monthly cap does not stop them. The cap per task does count subscription runs, at list prices. Extra usage or top-up bought on a subscription is not seen here. The month is the calendar month (UTC). Set the caps on the Config tab.</p>
      {s.tokens && (
        <>
          <h2 style={{ fontSize: 16, marginTop: 24 }}>Tokens</h2>
          <p className="muted" style={{ fontSize: 13, margin: 0 }}>Every run on this project's tasks, subscription runs included. "In" is new input only; cached tokens (re-read and written prompt text) are counted on their own line, and the dollar figures include them.</p>
          <dl style={{ display: "flex", gap: 32, flexWrap: "wrap", margin: 0 }}>
            <div><dt className="muted">This month in / out</dt><dd style={{ fontSize: 20, margin: 0 }}>{n.format(s.tokens.month.input)} / {n.format(s.tokens.month.output)}</dd><dd className="muted" style={{ fontSize: 13, margin: 0 }}>Cache read / written: {n.format(s.tokens.month.cacheRead ?? 0)} / {n.format(s.tokens.month.cacheWrite ?? 0)}</dd></div>
            <div><dt className="muted">All time in / out</dt><dd style={{ fontSize: 20, margin: 0 }}>{n.format(s.tokens.total.input)} / {n.format(s.tokens.total.output)}</dd><dd className="muted" style={{ fontSize: 13, margin: 0 }}>Cache read / written: {n.format(s.tokens.total.cacheRead ?? 0)} / {n.format(s.tokens.total.cacheWrite ?? 0)}</dd></div>
          </dl>
        </>
      )}
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "baseline" }}>
        <h2 style={{ fontSize: 16, marginTop: 24 }}>Costliest tasks</h2>
        {s.topTickets.length > 0 && (
          <button type="button" className="btn" onClick={() => download(costliestTasksCsvName(project.name), costliestTasksCsv(s.topTickets))}>
            Download CSV
          </button>
        )}
      </div>
      <p className="muted" style={{ fontSize: 13, margin: 0 }}>Pay-as-you-go spend, and on subscriptions what the runs would have cost at list prices (about). Ranked by the two together.</p>
      {s.topTickets.length ? (
        <ol>
          {s.topTickets.map((t) => (
            <li key={t.id}>
              <a href={`#/tickets/${t.id}`}>{t.title}</a> <span className="mono">{usd(t.micros)}</span>
              {t.planMicros > 0 && <span className="muted"> + about <span className="mono">{usd(t.planMicros)}</span> on subscriptions</span>}
            </li>
          ))}
        </ol>
      ) : (
        <p>No spend or priced plan runs on this project's tasks yet.</p>
      )}
      <h2 style={{ fontSize: 16, marginTop: 24 }}>Spending limit</h2>
      <ProjectLimitForm project={project} />
    </>
  );
}
