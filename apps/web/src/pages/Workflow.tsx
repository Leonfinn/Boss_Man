import { useState } from "react";
import { stateWords, ticketStage, type WorkInHandReport } from "@boss-man/shared";
import { AddToShortcuts } from "../pinned-pages";
import { api, type Company, type PricedCoverage } from "../api";
import { MoneyFigure } from "../components/MoneyFigure";
import { WorkInHandBar } from "../components/WorkInHandBar";
import { usePoll } from "../hooks";
import { away } from "../server-watch";
import { Loader } from "../components/Loader";
import { findings, type Part } from "../workflow-findings";
import { buildCsv, download } from "../csv";

const PERIODS = [7, 14, 30, 90];

function Words({ parts }: { parts: Part[] }) {
  return (
    <>
      {parts.map((p, i) =>
        typeof p === "string" ? (
          <span key={i}>{p}</span>
        ) : (
          <a key={i} href={p.href} title={p.title}>
            {p.text}
          </a>
        ),
      )}
    </>
  );
}

/** Move focus to a section's heading, so the next Tab carries on from there. */
function jump(e: React.MouseEvent, id: string) {
  const h = document.getElementById(id)?.querySelector("h2");
  if (!h) return;
  e.preventDefault();
  h.focus();
  h.scrollIntoView?.({ block: "start" });
}

/** "What this shows": up to three plain sentences above the tables. */
function Findings({ d, companyId, setDays }: { d: Scorecard; companyId: string; setDays: (n: number) => void }) {
  const f = findings(d, companyId);
  if (!f) return null;
  return (
    <section className="card findings" aria-labelledby="findings-h">
      <h2 id="findings-h">What this shows</h2>
      <p className="muted scope">{f.scope}</p>
      {f.sparse ? (
        <>
          <p>{f.sparse.text}</p>
          {f.sparse.nextDays !== null && PERIODS.includes(f.sparse.nextDays) && (
            <button type="button" className="btn" onClick={() => setDays(f.sparse!.nextDays as number)}>
              Show the last {f.sparse.nextDays} days
            </button>
          )}
        </>
      ) : (
        <ul>
          {f.items.map((it, i) => (
            <li key={i}>
              <strong>
                <Words parts={it.lead} />
              </strong>{" "}
              <Words parts={it.detail} />{" "}
              <a className="see" href={`#${it.target}`} onClick={(e) => jump(e, it.target)}>
                {it.seeLabel}
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

type Stats = { done: number; firstPassRate: number | null; meanRework: number | null; medianCycleMs: number | null; costPerDoneMicros: number | null; ownCostPerDoneMicros: number | null; watchdogFlags: number; overrideShare: number | null; answered: number };
type Role = Stats & { role: string; agents: number };
type AgentRow = Stats & { agentId: string; name: string; title: string | null; role: string };
type Handoff = { from: string; to: string; kind: "assign" | "review"; count: number; medianWaitMs: number | null; bounceRate: number | null };
type Task = { id: string; ref: string | null; title: string; state: string; assignee: string | null; ageMs: number };
type Feature = {
  id: string;
  title: string;
  status: string;
  tasksDone: number;
  tasksTotal: number;
  tail: Task[];
  tailFlag: boolean;
  tailLagMs: number | null;
  criticalPath: { chain: { id: string; ref: string | null; title: string; state: string }[]; p50Ms: number | null; p85Ms: number | null; ageing: { id: string; ref: string | null; title: string; reasons: string[] }[] } | null;
};
type Finding = { failure: string; failureLabel: string; handoff?: { from: string; to: string }; tickets: string[]; count: number; note: string };
type RetroInfo = { retro: { id: string; startedAt: string; since: string; until: string; doneCount: number; savedAt: string | null; agentName: string | null; findings: Finding[] } | null; changes: ChangeRow[] };
type ChangeRow = { id: string; lever: string; summary: string; approver: "ceo" | "owner"; status: "proposed" | "applied" | "skipped" | "kept" | "reverted"; metricLabel: string; baselineText: string; afterText: string | null; target: string | null; appliedAt: string | null; evidence: string[]; reason: string | null; reasonLink: string | null; decidedBy: "ceo" | "owner" | null };
type SizeRow = { role: string; size: number; done: number; p50CycleMs: number | null; p85CycleMs: number | null; meanCostMicros: number | null; meanRework: number | null };
type SizeNote = { role: string; size: number; likeSize: number };
type TrendWeek = { weekStart: string; partial: boolean; done: number; firstPassRate: number | null; meanRework: number | null; medianCycleMs: number | null; costPerDoneMicros: number | null };
type WaitState = "in_progress" | "checking" | "in_review" | "blocked" | "merging";
type StateWaits = {
  rows: { state: WaitState; tickets: number; p50Ms: number | null; p90Ms: number | null; share: number | null }[];
  slowest: { id: string; ref: string | null; title: string; totalMs: number; longest: WaitState; longestMs: number }[];
  timed: number;
  leftOut: number;
};
// The "Where tickets wait" table's phases. "in progress", "blocked" and "in review" are the stored states, so they read
// the one shared word (BOS-3711); "being checked" and "merging" are this table's own time buckets (when a ticket is being
// checked, or approved and merging), which the stage function also names, so they are taken from it where they overlap.
const WAIT_LABEL: Record<WaitState, string> = {
  in_progress: stateWords("in_progress"),
  checking: ticketStage({ systemState: "review", reviewStage: "checking" }).words,
  in_review: stateWords("review"),
  blocked: stateWords("blocked"),
  merging: "Merging",
};
type Scorecard = { days: number; stateWaits?: StateWaits; trend?: TrendWeek[]; overall?: Stats; previous?: { overall: Stats; handoffs: Handoff[] } | null; costBasis: "estimate" | "billed" | "mixed" | null; byRole: Role[]; byAgent: AgentRow[]; handoffs: Handoff[]; features: Feature[]; sizes: SizeRow[]; sizeNotes: SizeNote[]; /** BOS-3381: how much of the cost behind these figures has a price; missing from an older server. */ pricedCoverage?: PricedCoverage; /** BOS-4468: live work-in-hand count, limit, 7-day merge rate and daily record. */ workInHand?: WorkInHandReport };

/** "45m", "3.5h", "2d"; a dash for no number. */
export function span(ms: number | null) {
  if (ms === null) return "–";
  const m = ms / 60_000;
  if (m < 60) return `${Math.max(1, Math.round(m))}m`;
  const h = m / 60;
  if (h < 48) return `${h.toFixed(h < 10 ? 1 : 0)}h`;
  return `${Math.round(h / 24)}d`;
}
const pct = (n: number | null) => (n === null ? "–" : `${Math.round(n * 100)}%`);
const LEVER: Record<string, string> = { playbook: "Playbook", lesson: "Brief lesson", instructions: "Instructions", review_policy: "Review policy", watchdog: "Watchdog", model: "Model", thinking: "Thinking level" };
const STATUS: Record<ChangeRow["status"], string> = { proposed: "Waiting for an answer", applied: "Applied", skipped: "Skipped", kept: "Kept", reverted: "Reverted" };
const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });
/** Weeks start at Monday 00:00 UTC, so name the day in UTC whatever the viewer's zone. */
const weekDay = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const decided =(c: ChangeRow) => c.status !== "proposed";
const label = (s: string) => s.replace(/[-_]/g, " ").replace(/^./, (c) => c.toUpperCase());

function Ticket({ t }: { t: { id: string; ref: string | null; title: string } }) {
  return (
    <a href={`#/tickets/${t.id}`} title={t.title}>
      {t.ref ?? t.title}
    </a>
  );
}

/** BOS-2425: where finished tickets spent their time, by state, and the 5 slowest. */
function StateWaitsSection({ w }: { w: StateWaits }) {
  const leftOut = w.leftOut ? ` ${w.leftOut} finished ${w.leftOut === 1 ? "ticket is" : "tickets are"} left out: ${w.leftOut === 1 ? "its" : "their"} history began before state changes were recorded.` : "";
  return (
    <section id="state-waits">
      <h2 tabIndex={-1}>Where tickets wait</h2>
      <p className="muted" style={{ fontSize: 14 }}>
        Tickets finished in this period ({w.timed}), from first starting to done.{leftOut}
      </p>
      <details>
        <summary>What the rows mean</summary>
        <p className="muted" style={{ fontSize: 14 }}>
          <strong>Being checked</strong> is time in Review before its reviews opened (waiting for or running the quick check, or a check that failed). <strong>In review</strong> runs until the last reviewer approved. <strong>Merging</strong> is from then until the ticket was done (the merge queue and its checks). <strong>Middle</strong> and <strong>slow (1 in 10)</strong> times count only the tickets that spent time in that state. <strong>Share</strong> is that state's part of all the time. Time parked in Ready or Backlog after the start is not counted.
        </p>
      </details>
      {w.timed ? (
        <>
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Where tickets wait, table, scrolls sideways">
            <table>
              <thead>
                <tr>
                  <th>State</th>
                  <th>Tickets</th>
                  <th>Middle time</th>
                  <th>Slow (1 in 10)</th>
                  <th>Share of time</th>
                </tr>
              </thead>
              <tbody>
                {w.rows.map((r) => (
                  <tr key={r.state}>
                    <td>{WAIT_LABEL[r.state]}</td>
                    <td>{r.tickets}</td>
                    <td>{span(r.p50Ms)}</td>
                    <td>{span(r.p90Ms)}</td>
                    <td>{pct(r.share)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <strong style={{ fontSize: 14 }}>Slowest {w.slowest.length}</strong>
          <ul>
            {w.slowest.map((s) => (
              <li key={s.id}>
                <Ticket t={s} /> {s.title}{" "}
                <small className="muted">
                  {span(s.totalMs)} in all · longest {WAIT_LABEL[s.longest].toLowerCase()} ({span(s.longestMs)})
                </small>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="muted">No finished ticket with a full history in this period.</p>
      )}
    </section>
  );
}

function StatsCells({ s, coverage }: { s: Stats; coverage?: PricedCoverage }) {
  return (
    <>
      <td>{s.done}</td>
      <td>{pct(s.firstPassRate)}</td>
      <td>{s.meanRework === null ? "–" : s.meanRework.toFixed(1)}</td>
      <td>{span(s.medianCycleMs)}</td>
      <td>{s.ownCostPerDoneMicros === null ? "–" : <MoneyFigure micros={s.ownCostPerDoneMicros} coverage={coverage} />}</td>
      <td>{s.costPerDoneMicros === null ? "–" : <MoneyFigure micros={s.costPerDoneMicros} coverage={coverage} />}</td>
      <td>{s.watchdogFlags}</td>
      <td>{pct(s.overrideShare)}</td>
    </>
  );
}

/** CSV figures are plain numbers (minutes, dollars, percent) so a spreadsheet can chart them; no number is an empty cell. */
const mins = (ms: number | null) => (ms === null ? "" : Math.round(ms / 6_000) / 10);
const usd = (micros: number | null) => (micros === null ? "" : Math.round(micros / 10_000) / 100);
const pc = (n: number | null) => (n === null ? "" : Math.round(n * 1000) / 10);
const one = (n: number | null) => (n === null ? "" : Math.round(n * 10) / 10);

const STATS_HEAD = ["Done", "Right first time (%)", "Rework rounds", "Time to finish (min)", "Own cost ($)", "Ticket cost ($)", "Watchdog flags", "Answers changed (%)"];
const statsCsvRow = (s: Stats) => [s.done, pc(s.firstPassRate), one(s.meanRework), mins(s.medianCycleMs), usd(s.ownCostPerDoneMicros), usd(s.costPerDoneMicros), s.watchdogFlags, pc(s.overrideShare)];

export function rolesCsv(d: Scorecard, showAgents: boolean): string {
  return showAgents
    ? buildCsv(["Agent", "Role", ...STATS_HEAD], d.byAgent.map((a) => [a.name, label(a.role), ...statsCsvRow(a)]))
    : buildCsv(["Role", "Agents", ...STATS_HEAD], d.byRole.map((r) => [label(r.role), r.agents, ...statsCsvRow(r)]));
}

export function handoffsCsv(d: Scorecard): string {
  return buildCsv(
    ["From", "To", "Kind", "Count", "Wait (min)", "Sent back (%)"],
    d.handoffs.map((h) => [label(h.from), label(h.to), h.kind === "assign" ? "Assigned" : "Reviewed", h.count, mins(h.medianWaitMs), pc(h.bounceRate)]),
  );
}

export function featuresCsv(d: Scorecard): string {
  return buildCsv(
    ["Feature", "Status", "Tasks done", "Tasks total", "Tail is slow", "Tail lag (min)", "Tail tickets", "Critical path", "Likely time (min)", "Slow time (min)"],
    d.features.map((f) => [
      f.title,
      label(f.status),
      f.tasksDone,
      f.tasksTotal,
      f.tailFlag ? "Yes" : "No",
      f.status === "released" ? mins(f.tailLagMs) : "",
      f.tail.map((t) => t.ref ?? t.title).join(" "),
      f.criticalPath ? f.criticalPath.chain.map((c) => c.ref ?? c.title).join(" > ") : "",
      f.criticalPath ? mins(f.criticalPath.p50Ms) : "",
      f.criticalPath ? mins(f.criticalPath.p85Ms) : "",
    ]),
  );
}

export function sizesCsv(d: Scorecard): string {
  return buildCsv(
    ["Role", "Size", "Done", "Typical time (min)", "Slow time (min)", "Cost ($)", "Sent back"],
    d.sizes.map((r) => [label(r.role), r.size, r.done, mins(r.p50CycleMs), mins(r.p85CycleMs), usd(r.meanCostMicros), one(r.meanRework)]),
  );
}

/** "workflow-roles-last-14-days-2026-11-22.csv": the table, the period and the day it was saved. */
export const csvName = (table: string, days: number) => `workflow-${table}-last-${days}-days-${new Date().toISOString().slice(0, 10)}.csv`;

function DownloadCsv({ table, days, build }: { table: string; days: number; build: () => string }) {
  return (
    <button type="button" className="btn" onClick={() => download(csvName(table, days), build())}>
      Download CSV
    </button>
  );
}

const HEAD = ["Done", "Right first time", "Rework rounds", "Time to finish", "Own cost", "Ticket cost", "Watchdog flags", "Answers changed"];

/** The latest retro's findings, ranked, and every change it led to. */
function Retro({ companyId }: { companyId: string }) {
  const { data, error } = usePoll((signal) => api<RetroInfo>(`/api/companies/${companyId}/retros/latest`, { signal }), 60_000, `retro-${companyId}`);
  if (error || !data) return null;
  const r = data.retro;
  return (
    <>
      <section>
        <h2>Latest retro</h2>
        {!r ? (
          <p className="muted">No retro has run yet. One runs every 20 finished tickets, or after 7 days if anything was finished. You can run one from Settings.</p>
        ) : (
          <>
            <p className="muted" style={{ fontSize: 14 }}>
              {day(r.since)} to {day(r.until)}, over {r.doneCount} finished tickets{r.agentName ? `, run by ${r.agentName}` : ""}. Most frequent first.
            </p>
            {!r.savedAt ? (
              <p className="muted">Waiting for the findings.</p>
            ) : r.findings.length ? (
              <ol>
                {r.findings.map((f, i) => (
                  <li key={i}>
                    <strong>{f.failureLabel}</strong> <small className="muted">{f.count} {f.count === 1 ? "ticket" : "tickets"}{f.handoff ? ` · ${label(f.handoff.from)} to ${label(f.handoff.to)}` : ""} · {f.tickets.join(", ")}</small>
                    <br />
                    {f.note}
                  </li>
                ))}
              </ol>
            ) : (
              <p className="muted">It found nothing to report.</p>
            )}
          </>
        )}
      </section>
      <section>
        <h2>Changes</h2>
        <p className="muted" style={{ fontSize: 14 }}>
          Changes a retro suggested. Nothing changes until it is approved: the CEO approves playbooks and lessons, and you approve the rest. Once a change has had time to work, you or the CEO get a Keep or Revert question. "Was" is where the measure stood when it was suggested; "now" is what the check found.
        </p>
        {data.changes.length ? (
          <div className="table-wrap" tabIndex={0} role="region" aria-label="Changes, table, scrolls sideways">
            <table>
              <thead>
                <tr>
                  <th>Change</th>
                  <th>Kind</th>
                  <th>Approves</th>
                  <th>Status</th>
                  <th>Measure</th>
                </tr>
              </thead>
              <tbody>
                {data.changes.map((c) => (
                  <tr key={c.id}>
                    <td title={c.evidence.join(", ")}>{c.summary}</td>
                    <td>{LEVER[c.lever] ?? label(c.lever)}</td>
                    <td>{c.approver === "ceo" ? "CEO" : "You"}</td>
                    <td>
                      {STATUS[c.status]}{c.appliedAt ? ` ${day(c.appliedAt)}` : ""}
                      {decided(c) && (
                        <>
                          <br />
                          <small className="muted">
                            {c.reason ? `${STATUS[c.status]} by ${c.decidedBy === "owner" ? "you" : "CEO"}: ${c.reason}` : "No reason recorded"}
                          </small>
                          {c.reasonLink && (
                            <>
                              {" "}
                              <a href={`#/wiki/${companyId}/${c.reasonLink}`}>Why →</a>
                            </>
                          )}
                        </>
                      )}
                    </td>
                    <td>
                      {c.metricLabel} <small className="muted">was {c.baselineText}{c.afterText !== null ? `, now ${c.afterText}` : ""}</small>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">None yet.</p>
        )}
      </section>
    </>
  );
}

/** How work moves between roles, and which features wait on their last tasks. */
export function Workflow({ company }: { company: Company | undefined }) {
  const [days, setDays] = useState(14);
  const [showAgents, setShowAgents] = useState(false);
  const data = usePoll((signal) => (company ? api<Scorecard>(`/api/companies/${company.id}/workflow?days=${days}`, { signal }) : Promise.resolve(null)), 60_000, `workflow-${company?.id}-${days}`);
  if (!company) return <p className="muted">Pick a company first.</p>;
  const d = data.data;
  return (
    <>
      <header className="page-head">
        <div>
          <p className="label">{company.name}</p>
          <h1>Workflow report</h1>
          <AddToShortcuts page="workflow" />
          <p className="sub">How work moves through the team, and where it waits. Times only count tickets that moved after this page was released.</p>
        </div>
        <select aria-label="Period" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          {PERIODS.map((n) => (
            <option key={n} value={n}>
              Last {n} days
            </option>
          ))}
        </select>
      </header>
      {data.error && !away(data.error) ? (
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <p role="alert" className="error" style={{ margin: 0 }}>
            Couldn't load the workflow report: {data.error.message}
          </p>
          <button type="button" className="btn" onClick={data.reload}>
            Retry
          </button>
        </div>
      ) : !d ? (
        <Loader label="Loading the workflow" />
      ) : (
        <>
          <Findings d={d} companyId={company.id} setDays={setDays} />
          {d.workInHand && (
            <section id="work-in-hand" className="card" data-testid="workflow-work-in-hand">
              <h2 tabIndex={-1}>Work in hand</h2>
              <p className="muted" style={{ fontSize: 14, margin: "4px 0 10px" }}>
                Tickets started but not yet merged, done or cancelled across the whole company, next to the limit and how many merge each day.
              </p>
              <WorkInHandBar summary={d.workInHand} />
              {d.workInHand.daily?.length ? (
                <div className="table-wrap" tabIndex={0} role="region" aria-label="Work in hand, last 7 days, table, scrolls sideways" style={{ marginTop: 12 }}>
                  <table>
                    <thead>
                      <tr>
                        <th>Day (UTC)</th>
                        <th>Merged</th>
                        <th>Cancelled</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d.workInHand.daily.map((r) => (
                        <tr key={r.date}>
                          <td>{weekDay(`${r.date}T00:00:00Z`)}</td>
                          <td>{r.merged}</td>
                          <td>{r.cancelled}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
            </section>
          )}
          {d.trend?.length ? (
            <section id="trend">
              <h2 tabIndex={-1}>Week by week</h2>
              <p className="muted" style={{ fontSize: 14 }}>
                The last 8 whole weeks (Monday to Monday, UTC), oldest first, whatever period is picked above. A week with nothing finished shows 0 and a dash.
              </p>
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Week by week, table, scrolls sideways">
                <table>
                  <thead>
                    <tr>
                      <th>Week of</th>
                      <th>Done</th>
                      <th>First pass</th>
                      <th>Send-backs</th>
                      <th>Median cycle</th>
                      <th>Cost per done</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.trend.map((w) => (
                      <tr key={w.weekStart} className={w.partial ? "muted" : undefined}>
                        <td>{w.partial ? `${weekDay(w.weekStart)} (this week so far)` : weekDay(w.weekStart)}</td>
                        <td>{w.done}</td>
                        <td>{pct(w.firstPassRate)}</td>
                        <td>{w.meanRework === null ? "–" : w.meanRework.toFixed(1)}</td>
                        <td>{span(w.medianCycleMs)}</td>
                        <td>{w.costPerDoneMicros === null ? "–" : <MoneyFigure micros={w.costPerDoneMicros} coverage={d.pricedCoverage} />}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ) : null}
          {d.stateWaits && <StateWaitsSection w={d.stateWaits} />}
          <section id="roles">
            <h2 tabIndex={-1}>Roles</h2>
            <details>
            <summary>What the columns mean</summary>
            <p className="muted" style={{ fontSize: 14 }}>
              <strong>Done</strong> is tickets finished in this period. <strong>Right first time</strong> is the share of reviewed tickets that were never sent back. <strong>Rework rounds</strong> is how many times a ticket was sent back, on average. <strong>Time to finish</strong> is the middle time from first starting a ticket to finishing it. <strong>Own cost</strong> is what this role's own runs on those tickets cost, per ticket. <strong>Ticket cost</strong> is every run on them, per ticket: reviews, the CEO and rework included, so a ticket sent back often costs more. {d.costBasis === "billed" ? "Costs are what the provider billed." : "Costs are estimates at list price from the tokens used, not what a subscription actually charges you."} <strong>Watchdog flags</strong> counts tickets the watchdog raised. <strong>Answers changed</strong> is how often the answer to a decision this role raised was not the one it recommended.
            </p>
            </details>
            {d.byRole.length ? (
              <>
                <label className="muted" style={{ fontSize: 14 }}>
                  <input type="checkbox" checked={showAgents} onChange={(e) => setShowAgents(e.target.checked)} /> Show each agent
                </label>
                <div className="table-wrap" tabIndex={0} role="region" aria-label="Roles, table, scrolls sideways">
                  <table>
                    <thead>
                      <tr>
                        <th>{showAgents ? "Agent" : "Role"}</th>
                        {HEAD.map((h) => (
                          <th key={h}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {showAgents
                        ? d.byAgent.map((a) => (
                            <tr key={a.agentId}>
                              <td>
                                {a.name} <small className="muted">{a.title ?? label(a.role)}</small>
                              </td>
                              <StatsCells s={a} coverage={d.pricedCoverage} />
                            </tr>
                          ))
                        : d.byRole.map((r) => (
                            <tr key={r.role}>
                              <td>
                                {label(r.role)} <small className="muted">{r.agents} {r.agents === 1 ? "agent" : "agents"}</small>
                              </td>
                              <StatsCells s={r} coverage={d.pricedCoverage} />
                            </tr>
                          ))}
                    </tbody>
                  </table>
                </div>
                <DownloadCsv table={showAgents ? "agents" : "roles"} days={days} build={() => rolesCsv(d, showAgents)} />
              </>
            ) : (
              <p className="muted">Not enough finished tickets yet.</p>
            )}
          </section>

          <section id="handoffs">
            <h2 tabIndex={-1}>Handoffs</h2>
            <p className="muted" style={{ fontSize: 14 }}>
              Where work passes from one role to another. <strong>Wait</strong> is the middle time before the next role picked it up (an assignment) or gave its verdict (a review). <strong>Sent back</strong> is the share of reviews that asked for changes. Assignments by the owner or Boss Man show as "owner".
            </p>
            {d.handoffs.length ? (
              <>
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Handoffs, table, scrolls sideways">
                <table>
                  <thead>
                    <tr>
                      <th>From</th>
                      <th>To</th>
                      <th>Kind</th>
                      <th>Count</th>
                      <th>Wait</th>
                      <th>Sent back</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.handoffs.map((h) => (
                      <tr key={`${h.kind}|${h.from}|${h.to}`}>
                        <td>{label(h.from)}</td>
                        <td>{label(h.to)}</td>
                        <td>{h.kind === "assign" ? "Assigned" : "Reviewed"}</td>
                        <td>{h.count}</td>
                        <td>{span(h.medianWaitMs)}</td>
                        <td>{pct(h.bounceRate)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <DownloadCsv table="handoffs" days={days} build={() => handoffsCsv(d)} />
              </>
            ) : (
              <p className="muted">No handoffs in this period.</p>
            )}
          </section>

          <section id="features">
            <h2 tabIndex={-1}>Features</h2>
            <p className="muted" style={{ fontSize: 14 }}>
              The <strong>tail</strong> is the tasks still open once three quarters of a feature is done. It is flagged when one has been open for more than twice the usual time to finish. The <strong>critical path</strong> is the longest chain of tasks that wait on each other, with a likely time range (typical to slow) from past tickets. A task on it is flagged when nobody has it, it is blocked, or it is older than a slow ticket for its role. After release, <strong>tail lag</strong> is how long the last quarter of tasks took.
            </p>
            {d.features.length ? (
              <>
              {d.features.map((f) => (
                <article key={f.id} className="card" style={{ marginBottom: 12 }}>
                  <h3 style={{ margin: 0 }}>
                    <a href={`#/features/${company.id}/${f.id}`}>{f.title}</a> <span className="tag">{label(f.status)}</span> {f.tailFlag && <span className="tag amber">Tail is slow</span>}
                  </h3>
                  <p className="muted" style={{ fontSize: 14, margin: "4px 0" }}>
                    {f.tasksDone} of {f.tasksTotal} tasks done{f.tailLagMs !== null && f.status === "released" ? `. Tail lag ${span(f.tailLagMs)}.` : ""}
                  </p>
                  {f.tail.length > 0 && (
                    <>
                      <strong style={{ fontSize: 14 }}>Tail</strong>
                      <ul>
                        {f.tail.map((t) => (
                          <li key={t.id}>
                            <Ticket t={t} /> {t.title} <small className="muted">{label(t.state)} · {t.assignee ?? "nobody"} · open {span(t.ageMs)}</small>
                          </li>
                        ))}
                      </ul>
                    </>
                  )}
                  {f.criticalPath && (
                    <>
                      <strong style={{ fontSize: 14 }}>Critical path</strong>
                      <p style={{ margin: "4px 0" }}>
                        {f.criticalPath.chain.map((c, i) => (
                          <span key={c.id}>
                            {i > 0 && " → "}
                            <Ticket t={c} />
                          </span>
                        ))}{" "}
                        <small className="muted">{f.criticalPath.p50Ms === null ? "Not enough finished tickets yet for a time range." : `Likely ${span(f.criticalPath.p50Ms)} to ${span(f.criticalPath.p85Ms)}.`}</small>
                      </p>
                      {f.criticalPath.ageing.length > 0 && (
                        <ul>
                          {f.criticalPath.ageing.map((a) => (
                            <li key={a.id}>
                              <Ticket t={a} /> <span className="tag amber">{a.reasons.join(", ")}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </>
                  )}
                </article>
              ))}
              <DownloadCsv table="features" days={days} build={() => featuresCsv(d)} />
              </>
            ) : (
              <p className="muted">No features in progress.</p>
            )}
          </section>

          <section id="sizes">
            <h2 tabIndex={-1}>Sizes</h2>
            <p className="muted" style={{ fontSize: 14 }}>
              Each task has a size (1, 2, 3, 5 or 8) set by whoever made it. This shows what finished tasks of each size really took over the last 90 days, whatever period is chosen above. The critical path uses these times once a role and size has 10 finished tasks.
            </p>
            {d.sizeNotes.map((n) => (
              <p key={`${n.role}|${n.size}`} style={{ fontSize: 14, margin: "4px 0" }}>
                <span className="tag amber">{label(n.role)}</span> Size {n.size} tasks take about as long as size {n.likeSize}. They may be sized too low.
              </p>
            ))}
            {d.sizes.length ? (
              <>
              <div className="table-wrap" tabIndex={0} role="region" aria-label="Sizes, table, scrolls sideways">
                <table>
                  <thead>
                    <tr>
                      <th>Role</th>
                      <th>Size</th>
                      <th>Done</th>
                      <th>Typical time</th>
                      <th>Slow time</th>
                      <th>Cost</th>
                      <th>Sent back</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.sizes.map((r) => (
                      <tr key={`${r.role}|${r.size}`}>
                        <td>{label(r.role)}</td>
                        <td>{r.size}</td>
                        <td>{r.done}</td>
                        <td>{span(r.p50CycleMs)}</td>
                        <td>{span(r.p85CycleMs)}</td>
                        <td>{r.meanCostMicros === null ? "–" : <MoneyFigure micros={r.meanCostMicros} coverage={d.pricedCoverage} />}</td>
                        <td>{r.meanRework === null ? "–" : r.meanRework.toFixed(1)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <DownloadCsv table="sizes" days={90} build={() => sizesCsv(d)} />
              </>
            ) : (
              <p className="muted">No finished task has a size yet.</p>
            )}
          </section>

          <Retro companyId={company.id} />
        </>
      )}
    </>
  );
}
