// The per-project spend block as it renders, split from its data loading (ProjectBudget.tsx) so a render test can mount it
// with seeded figures in a headless browser and measure it (BOS-3744). Layout and words only; the spend is read by the caller.
import { useState, type FormEvent, type ReactNode } from "react";
import { api, usd, type PricedCoverage, type Project } from "../api";
import { Fold, budgetFoldKey } from "../components/Fold";
import { MoneyFigure } from "../components/MoneyFigure";
import { buildCsv, download } from "../csv";
import { useAction } from "./settings/shared";
import { ProjectMonthlyTrend, ProjectMonthTable, type ProjectMonth } from "../components/ProjectMonthlyTrend";
import { budgetForecast } from "../budget-forecast";
import { tokenBreakdown, tokenTotal } from "../tokens";

type TopTicket = { id: string; title: string; micros: number; planMicros: number };

/** The "Costliest tasks" list as CSV (BOS-2543), one row per task in the page's order, dollars like the page. */
export function costliestTasksCsv(rows: TopTicket[]): string {
  return buildCsv(
    ["rank", "task", "ticket_id", "pay_as_you_go_usd", "subscriptions_at_list_usd", "both_together_usd"],
    rows.map((t, i) => [i + 1, t.title, t.id, (t.micros / 1e6).toFixed(2), (t.planMicros / 1e6).toFixed(2), ((t.micros + t.planMicros) / 1e6).toFixed(2)]),
  );
}

export const costliestTasksCsvName = (project: string, now: Date = new Date()) => `${project.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase() || "project"}-costliest-tasks-${new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(now)}.csv`;

/** Add a monthly cap for one project (the only screen that calls POST /api/budget-policies, BOS-1564). It then shows under Settings → Funding → Caps. */
export function ProjectLimitForm({ project }: { project: Project }) {
  const [usdLimit, setUsdLimit] = useState("");
  const [onLimit, setOnLimit] = useState("ask");
  const act = useAction();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void act.run(async () => {
      await api("/api/budget-policies", { method: "POST", body: { scopeKind: "project", scopeId: project.id, windowKind: "calendar_month", limitUsd: Number(usdLimit), onLimit } });
      setUsdLimit("");
      return "Limit added. It is listed under Settings → Funding → Caps.";
    });
  };
  return (
    <form onSubmit={submit} style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "flex-end", marginTop: 12 }}>
      <div className="field">
        <label htmlFor={`limit-usd-${project.id}`}>Cap per month (USD)</label>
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

export type Tokens = { input: number; output: number; cacheRead?: number; cacheWrite?: number };
export type FlaggedRun = { id: string; agent: string | null; ticket: string | null; model: string | null; recordedMicros: number; endedAt: string | null };
export type Spend = { months?: ProjectMonth[]; costCheck?: { outOfBand: number; checked: number; skipped: { model: string; reason: string; runs: number }[] }; flaggedRuns?: FlaggedRun[]; tokens?: { month: Tokens; total: Tokens }; monthMicros: number; totalMicros: number; /** BOS-3381: how much of the run money has a price, so the totals never read as complete; missing from an older server. */ pricedCoverage?: PricedCoverage; monthPricedCoverage?: PricedCoverage; ticketCostCapMicros: number | null; monthlyCapMicros: number | null; monthStart: string; plan?: { provider: string; monthRuns: number; totalRuns: number; monthMicros: number; totalMicros: number; coverage?: PricedCoverage }[]; topTickets: { id: string; title: string; micros: number; planMicros: number }[] };
export const PROVIDER_NAMES: Record<string, string> = { anthropic: "Claude", openai: "Codex", synthetic: "Synthetic" };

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

/**
 * The flagged runs behind the "cost does not match tokens" count, under a fold (BOS-3208): so the owner can see which
 * they are. BOS-4144 (design BOS-4131 4.5): the fold is closed by default and remembered per project, and the closed
 * line says how many the alert above counted ("Which runs they are · newest 20 of 34").
 */
export function FlaggedRunsList({ runs, total, stateKey, extra }: { runs: FlaggedRun[]; total?: number; stateKey: string; extra?: ReactNode }) {
  const shown = runs.length;
  const more = total != null && total > shown;
  return (
    <Fold stateKey={stateKey} label="Which runs they are" meta={more ? `newest ${shown} of ${total}` : String(shown)}>
      <ul className="muted" style={{ fontSize: 13, margin: "0", paddingLeft: 18 }}>
        {runs.map((r) => (
          <li key={r.id}>
            {r.agent ?? "No agent"} · {r.ticket ?? "no ticket"} · {r.model ?? "unknown model"} · ${(r.recordedMicros / 1e6).toFixed(2)} recorded{r.endedAt ? ` · ${r.endedAt.slice(0, 10)}` : ""}
          </li>
        ))}
      </ul>
      {extra}
    </Fold>
  );
}

/**
 * What a project has cost on API and credit runs (subscription runs aren't in the dollar figures), the month being the UTC calendar month.
 * `heading` is the project's name, shown as this block's top heading on screens that list several projects (BOS-3744); the
 * project page leaves it out, since its page header already shows the name.
 */
export function ProjectBudgetBlock({ project, s, heading }: { project: Project; s: Spend; heading?: string }) {
  const plan = s.plan ?? [];
  const key = (fold: string) => budgetFoldKey(project.id, fold);
  const flagged = s.costCheck && s.costCheck.outOfBand > 0 && s.flaggedRuns && s.flaggedRuns.length > 0;
  const skipped = s.costCheck && s.costCheck.skipped.length > 0;
  const skippedLine = skipped ? (
    <p className="muted" style={{ fontSize: 13, margin: "4px 0" }}>
      Not cross-checked against list prices: {s.costCheck!.skipped.map((k) => `${k.runs} run${k.runs === 1 ? "" : "s"} on ${k.model} (${k.reason})`).join("; ")}.
    </p>
  ) : null;
  return (
    <>
      {heading && <h3 className="project-spend-name">{heading}</h3>}
      <div style={{ display: "flex", gap: 32, flexWrap: "wrap" }}>
        <section aria-label="Pay-as-you-go spend" style={{ flex: "1 1 280px" }}>
          <h4 style={{ fontSize: 16, margin: "0 0 8px" }}>Pay-as-you-go spend</h4>
          <dl style={{ display: "flex", gap: 32, flexWrap: "wrap", margin: 0 }}>
            <div><dt className="muted">This month</dt><dd style={{ fontSize: 24, margin: 0 }}><MoneyFigure micros={s.monthMicros} coverage={s.monthPricedCoverage} /></dd></div>
            <div><dt className="muted">All time</dt><dd style={{ fontSize: 24, margin: 0 }}><MoneyFigure micros={s.totalMicros} coverage={s.pricedCoverage} /></dd></div>
          </dl>
          <BudgetForecastLine monthMicros={s.monthMicros} monthStart={s.monthStart} capMicros={s.monthlyCapMicros} />
        </section>
        <section aria-label="On your subscriptions" style={{ flex: "1 1 280px" }}>
          <h4 style={{ fontSize: 16, margin: "0 0 8px" }}>On your subscriptions</h4>
          {plan.length ? (
            <dl style={{ margin: 0 }}>
              {plan.map((p) => (
                <div key={p.provider} style={{ marginBottom: 6 }}>
                  <dt className="muted">{PROVIDER_NAMES[p.provider] ?? p.provider}, this month</dt>
                  <dd style={{ margin: 0 }}>
                    {p.monthRuns} {p.monthRuns === 1 ? "run" : "runs"}
                    {p.coverage && p.coverage.unpricedRuns > 0 ? (
                      <> · <MoneyFigure micros={p.monthMicros} coverage={p.coverage} mono /> <span className="muted">at list prices</span></>
                    ) : p.totalMicros > 0 ? <> · <span className="muted">about </span><MoneyFigure micros={p.monthMicros} coverage={p.coverage} mono /> <span className="muted">at list prices</span></> : p.totalRuns > 0 ? <span className="muted"> · no price reported by this agent tool, so no estimate</span> : null}
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="muted" style={{ margin: 0 }}>No runs on a subscription yet.</p>
          )}
        </section>
      </div>
      {/* BOS-4144 (design BOS-4131 4.5): the two explanation paragraphs fold, but the "See spend" link stays in view. */}
      <Fold stateKey={key("counted")} label="How these figures are counted">
        <p className="muted" style={{ fontSize: 13, margin: 0 }}>Estimates at list prices, from the accounts you pay per use (such as OpenRouter or Ollama credit).</p>
        <p className="muted" style={{ fontSize: 13, margin: 0 }}>Plan fees aren't shown. The estimate is what the runs would have cost at list prices, not a bill. See each plan's allowance on the <a href={`#/settings/${project.companyId}/funding`}>Funding cards</a>.</p>
        <p className="muted" style={{ fontSize: 13 }}>The dollar figures are list-price estimates for API and credit runs, not a bill and not total spend. Runs paid from a subscription (such as Claude Max) are left out, and the monthly cap does not stop them. The cap per task does count subscription runs, at list prices. Extra usage or top-up bought on a subscription is not seen here. The month is the calendar month (UTC). Set the caps on the Config tab.</p>
        {/* "Not cross-checked" folds into "Which runs they are" when that exists, otherwise here (4.5). */}
        {!flagged ? skippedLine : null}
      </Fold>
      <p className="muted" style={{ fontSize: 13, margin: "4px 0 0" }}><a href={`#/spend/${project.companyId}`}>See spend by day, agent and feature</a>.</p>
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
      {(s.months?.length ?? 0) > 0 && (
        <Fold stateKey={key("month-table")} label="Month by month as a table" meta={`${s.months!.length} month${s.months!.length === 1 ? "" : "s"}`}>
          <ProjectMonthTable months={s.months!} />
        </Fold>
      )}
      {s.costCheck && s.costCheck.outOfBand > 0 && (
        <p role="alert" style={{ fontSize: 14, margin: "8px 0" }}>
          Check these figures: {s.costCheck.outOfBand} run{s.costCheck.outOfBand === 1 ? "" : "s"} on this project's tasks recorded a cost that does not match {s.costCheck.outOfBand === 1 ? "its" : "their"} tokens at list price, so the dollar figures here may be wrong. The CEO has been told; you do not need to do anything.
        </p>
      )}
      {flagged && <FlaggedRunsList runs={s.flaggedRuns!} total={s.costCheck!.outOfBand} stateKey={key("flagged-runs")} extra={skippedLine} />}
      {s.tokens && (
        <Fold stateKey={key("tokens")} label="Tokens" meta={`${shortTotal(s.tokens.month)} this month`}>
          <p className="muted" style={{ fontSize: 13, margin: 0 }}>Every run on this project's tasks, subscription runs included, counting all four kinds of token: cached read and cached write are most of a run's tokens.</p>
          <dl style={{ display: "flex", gap: 32, flexWrap: "wrap", margin: 0 }}>
            <div><dt className="muted">This month</dt><dd style={{ fontSize: 20, margin: 0 }}>{tokenBreakdown(s.tokens.month)}</dd></div>
            <div><dt className="muted">All time</dt><dd style={{ fontSize: 20, margin: 0 }}>{tokenBreakdown(s.tokens.total)}</dd></div>
          </dl>
        </Fold>
      )}
      <Fold stateKey={key("costliest")} label="Costliest tasks" meta={costliestMeta(s.topTickets)}>
        {s.topTickets.length > 0 && (
          <div>
            <button type="button" className="btn" onClick={() => download(costliestTasksCsvName(project.name), costliestTasksCsv(s.topTickets))}>
              Download CSV
            </button>
          </div>
        )}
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
          <p style={{ margin: 0 }}>No spend or priced plan runs on this project's tasks yet.</p>
        )}
      </Fold>
      <h4 style={{ fontSize: 16, marginTop: 24 }}>Cap</h4>
      <ProjectLimitForm project={project} />
    </>
  );
}

/** The closed "Tokens" line's value: a short token count ("12.4M this month"). */
const shortTotal = (t: Tokens) => {
  const n = tokenTotal(t);
  const unit: [number, string] | null = n >= 1e9 ? [1e9, "B"] : n >= 1e6 ? [1e6, "M"] : n >= 1e3 ? [1e3, "k"] : null;
  return unit ? `${Number((n / unit[0]).toFixed(1))}${unit[1]}` : String(Math.round(n));
};

/** The "Costliest tasks" closed line's value: "top: DEV-12, $3.40", or "none yet". */
const costliestMeta = (rows: TopTicket[]) => {
  if (!rows.length) return "none yet";
  const t = rows[0]!;
  return `top: ${t.title.length > 40 ? `${t.title.slice(0, 39)}…` : t.title}, ${usd(t.micros + t.planMicros)}`;
};
