// The home screen (R74): what the company's agents are doing, the headline numbers, the last
// 14 days at a glance, and what happened recently.
import { useEffect, useState } from "react";
import { GO_LIVE_EXPLAINED, WATCHING_EXPLAINED, WATCH_WORDS, dashboardTokensBreakdown, isActHold, ownerTerm, providerLabel, startHoldUsage, stateWords, ticketStage } from "@boss-man/shared";
import { LeftoverLine } from "../components/Breakdown";
import { setCompanyPause } from "./settings/Team";
import { api, type Company, type Decision, type DecisionTally, type PricedCoverage, type RunRow } from "../api";
import { MoneyFigure, moneyText } from "../components/MoneyFigure";
import { NoCompany } from "../components/NoCompany";
import { raisedAgo } from "../age";
import { dayWords } from "../dates";
import { useHasCode, usePoll } from "../hooks";
import { away } from "../server-watch";
import { Avatar } from "../components/Avatar";
import { Loader } from "../components/Loader";
import { LoadError } from "../components/LoadError";
import { WorkStands } from "../components/WorkStands";
import { NeedsYou, RightNow, healthLines, type HealthData } from "../components/DashboardPanels";
import { MergesStuckBanner, brakeOffSummary, pausedSummary, slowSummary, stuckSummary, type MergeHealthView } from "../components/MergesStuckBanner";
import { RunLabelLink } from "./Runs";
import { StartBlockBar, firstStartHoldBar, useStartBlock } from "../components/StartBlock";
import { ImportChecklist } from "../components/ImportChecklist";
import { tokenBreakdown } from "../tokens";

type Result = "running" | "succeeded" | "failed" | "other";
type AgentCard = {
  id: string;
  name: string;
  role: "ceo" | "manager" | "worker";
  paused: boolean;
  duty: string | null;
  /** BOS-3652: the agent's current model setup; all missing from an older server, and model is null when none is set. */
  model?: string | null;
  agentKind?: string | null;
  provider?: string | null;
  funding?: string | null;
  run: (RunRow & { result: Result }) | null;
};

/** BOS-3652: the model line's full name for hover/long-press: the model, then its provider and paid-from account. */
export function agentModelTitle(a: { model?: string | null; provider?: string | null; funding?: string | null }): string {
  return [a.model, a.provider ? providerLabel(a.provider) : "", a.funding ? `paid from ${a.funding}` : ""].filter(Boolean).join(" · ");
}
type Day = { day: string } & Record<string, number | string>;
type DashboardData = {
  agents: AgentCard[];
  stats: { agents: number; running: number; paused: number; inProgress: number; inReview: number; /** inReview split (BOS-667); missing from an older server. */ awaitingReview?: number; approvedToMerge?: number; /** BOS-1909: in progress without the work that can't move, and the groups that move by themselves; missing from an older server. */ inProgressCounted?: number; nextUp?: number; beingChecked?: number; watching?: number; /** BOS-2934: merged, waiting for the update; apart from watching. Missing from an older server. */ waitingGoLive?: number; open: number; blocked: number; /** Merged work in Blocked that only waits for its live check, not counted in blocked (BOS-1636); missing from an older server. */ waitingLiveCheck?: number; /** BOS-3106: recurring jobs parked until a date, not in blocked; missing when none or from an older server. */ parkedUntil?: number; /** BOS-2467: the longest real block; missing from an older server. */ oldestBlocked?: { at: string; ticketId: string; ref: string | null } | null; decisionsWaiting: number; monthCostMicros: number; /** BOS-3381: how much of the month's API money has a price; missing from an older server. */ monthCostCoverage?: PricedCoverage; monthSubscriptionTokens: { input: number; output: number; /** cache read/written run tokens, counted in the headline total (BOS-3428); missing from an older server. */ cacheRead?: number; cacheWrite?: number }; monthSubscriptionRuns: number; monthSubscriptionUnrecorded: number };
  runsByDay: Day[];
  ticketsByDay: Day[];
  recentTickets: Array<{ id: string; title: string; state: string; outcome: string | null; assignee: string | null; lastActivityAt: string; /** BOS-3162: the date a repeating job is parked until (so it is not tagged Blocked); missing otherwise and from an older server. */ parkedUntil?: string | null; /** BOS-3711: the review sub-stage and owner-wait the stage words read; missing from an older server. */ reviewStage?: "awaiting_review" | "checking" | "merging" | "held" | "held_before_review" | null; waitingOnOwner?: boolean }>;
  /** The "Right now" lines the server reads (BOS-1507); absent on an older server, so those lines say "not known". */
  health?: HealthData;
};

/** "just now", "5 min ago", "3h ago", "2d ago": age.ts's words, so every page agrees. */
/** The "Tasks in progress" small line: what moves by itself. BOS-2965: the words come from WATCH_WORDS, as on the Board. BOS-3168: say what "not counted" means, or say nothing when the list is empty. */
export function uncountedLine(s: { nextUp?: number; beingChecked?: number; waitingGoLive?: number; watching?: number }): string {
  const line = [s.nextUp ? `${s.nextUp} next up` : "", s.beingChecked ? `${s.beingChecked} being checked` : "", s.waitingGoLive ? `${s.waitingGoLive} ${WATCH_WORDS.goLive}` : "", s.watching ? `${s.watching} ${WATCH_WORDS.watching}` : ""].filter(Boolean).join(" · ");
  return line ? `${line} (not counted as in progress)` : "Nothing else is waiting";
}

export function ago(iso: string, now = Date.now()) {
  return raisedAgo(iso, now);
}

/** BOS-4169: an answer carries the dashboard only when it holds a stats object. A page's index.html parsed as an answer, or a half-built reply, has none, so it is treated as not loaded yet rather than read as figures. */
export function hasStats(d: DashboardData | null | undefined): d is DashboardData {
  return !!d && typeof d.stats === "object" && d.stats !== null && typeof d.stats.monthSubscriptionTokens === "object" && d.stats.monthSubscriptionTokens !== null;
}

/** BOS-2467: how long the longest real block has lasted, linking to that ticket. A sibling of the card's own link (links can't nest). Nothing when none is blocked. */
export function OldestBlocked({ oldest, now = Date.now() }: { oldest?: { at: string; ticketId: string; ref: string | null } | null; now?: number }) {
  if (!oldest) return null;
  return (
    <small className="stat-oldest muted">
      <a href={`#/tickets/${oldest.ticketId}`}>Oldest block: {oldest.ref ? <><span className="nowrap">{oldest.ref}</span>, </> : ""}<span className="nowrap">{ago(oldest.at, now)}</span></a>
    </small>
  );
}

const compact = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const RESULT: Record<Result, { icon: string; label: string; tone: string }> = {
  running: { icon: "●", label: "Running", tone: "blue" },
  succeeded: { icon: "✓", label: "Finished", tone: "green" },
  failed: { icon: "⊖", label: "Failed", tone: "red" },
  other: { icon: "◻", label: "Stopped", tone: "" },
};
const STATE_TONE: Record<string, string> = { backlog: "grey", ready: "amber", in_progress: "blue", blocked: "red", review: "purple", done: "green" };

/** The recent-task tag (BOS-3711): its stage in the one shared words ("In review", never "Review"; "Waiting for you" for the owner's turn), or a repeating job's park date. */
export function RecentTaskTag({ t }: { t: { state: string; outcome: string | null; parkedUntil?: string | null; reviewStage?: "awaiting_review" | "checking" | "merging" | "held" | "held_before_review" | null; waitingOnOwner?: boolean } }) {
  const stage = ticketStage({ systemState: t.state, outcome: t.outcome, reviewStage: t.reviewStage ?? null, waitingOnOwner: t.waitingOnOwner });
  return <span className={`tag ${t.parkedUntil ? "" : stage.stage === "waiting_for_you" ? "amber" : (STATE_TONE[t.state] ?? "")}`}>{t.parkedUntil ? `Parked until ${dayWords(t.parkedUntil)}` : stage.words}</span>;
}

/** The Agents section's cards (BOS-3652): each shows the model the agent is set to run on now, under its name. */
export function DashAgents({ agents, company }: { agents: AgentCard[]; company: Company }) {
  return (
    <ul className="dash-agents">
      {agents.map((a) => {
        const r = a.run;
        const res = a.paused ? null : r ? RESULT[r.result] : null;
        return (
          <li key={a.id} className={`card dash-agent${r?.result === "running" ? " live" : ""}`}>
            <p className="who">
              <Avatar agent={company.agents.find((x) => x.id === a.id) ?? a} className={a.role} />
              <a href={`#/chat/${company.id}/${a.id}`}>{a.name}</a>
            </p>
            {a.model ? (
              <p className="agent-model muted mono" title={agentModelTitle(a)} data-testid={`agent-model-${a.id}`}>
                {a.model}
              </p>
            ) : null}
            <p className="what">
              {a.paused ? (
                <span className="muted">Paused{a.duty === "wiki" ? ": start it in Settings to keep the wiki tidy" : ""}</span>
              ) : r ? (
                <>
                  <span className={`rstate ${res!.tone}`} aria-label={res!.label}>
                    {res!.icon}
                  </span>
                  {r.ticketId ? <a href={`#/tickets/${r.ticketId}`}>{r.ticket}</a> : <RunLabelLink run={r} />}
                </>
              ) : (
                <span className="muted">Hasn't run yet</span>
              )}
            </p>
            {r && !a.paused && <p className="muted when">{r.endedAt ? `Finished ${ago(r.endedAt)}` : `Started ${ago(r.startedAt)}`}</p>}
          </li>
        );
      })}
    </ul>
  );
}

/** Words in the middle of a chart with nothing to draw, so it isn't just bare axes (BOS-1125). */
function NoData({ children }: { children: string }) {
  return <span className="chart-empty muted">{children}</span>;
}

export function Chart({ title, days, series, emptyText, failedLink }: { title: string; days: Day[]; series: Array<{ key: string; label: string; tone: string }>; emptyText: string; failedLink?: string }) {
  const totals = days.map((d) => series.reduce((n, s) => n + Number(d[s.key] ?? 0), 0));
  const max = Math.max(1, ...totals);
  const label = (d: string) => `${Number(d.slice(8, 10))}/${Number(d.slice(5, 7))}`;
  return (
    <figure className="card chart">
      <figcaption>
        <strong>{title}</strong>
        <small className="muted">Last 14 days</small>
      </figcaption>
      <div className="dbars" role="img" aria-label={`${title}: ${totals.reduce((a, b) => a + b, 0)} in the last 14 days`}>
        {days.map((d, i) => (
          <div key={d.day} className="dbar" title={`${label(String(d.day))}: ${series.map((s) => `${s.label} ${d[s.key] ?? 0}`).join(", ")}`}>
            {series.map((s) => {
              const v = Number(d[s.key] ?? 0);
              return v ? <span key={s.key} className={`seg ${s.tone}`} style={{ height: `${(v / max) * 100}%` }} /> : null;
            })}
            {totals[i] === 0 && <span className="seg empty" />}
          </div>
        ))}
        {totals.every((n) => n === 0) && <NoData>{emptyText}</NoData>}
      </div>
      <div className="axis">
        <span>{label(String(days[0]?.day ?? ""))}</span>
        <span>{label(String(days[Math.floor(days.length / 2)]?.day ?? ""))}</span>
        <span>{label(String(days.at(-1)?.day ?? ""))}</span>
      </div>
      <ul className="legend">
        {series.map((s) => {
          const failed = s.key === "failed" && failedLink ? days.reduce((n, d) => n + Number(d.failed ?? 0), 0) : 0;
          return (
            <li key={s.key}>
              <span className={`swatch ${s.tone}`} aria-hidden="true" />{" "}
              {failed > 0 ? <a href={failedLink}>{failed} failed in 14 days</a> : s.label}
            </li>
          );
        })}
      </ul>
    </figure>
  );
}

function SuccessChart({ days }: { days: Day[] }) {
  const rates = days.map((d) => {
    const all = Number(d.succeeded ?? 0) + Number(d.failed ?? 0) + Number(d.other ?? 0);
    return { day: d.day, rate: all ? Number(d.succeeded ?? 0) / all : null };
  });
  const label = (d: string) => `${Number(d.slice(8, 10))}/${Number(d.slice(5, 7))}`;
  return (
    <figure className="card chart">
      <figcaption>
        <strong>Success rate</strong>
        <small className="muted">Runs that finished their turn, last 14 days</small>
      </figcaption>
      <div className="dbars" role="img" aria-label="Success rate by day">
        {rates.map((r) => (
          <div key={String(r.day)} className="dbar" title={`${label(String(r.day))}: ${r.rate === null ? "no runs" : `${Math.round(r.rate * 100)}%`}`}>
            {r.rate === null ? <span className="seg empty" /> : <span className={`seg ${r.rate >= 0.8 ? "green" : r.rate >= 0.5 ? "amber" : "red"}`} style={{ height: `${Math.max(4, r.rate * 100)}%` }} />}
          </div>
        ))}
        {rates.every((r) => r.rate === null) && <NoData>No runs in the last 14 days</NoData>}
      </div>
      <div className="axis">
        <span>{label(String(rates[0]?.day ?? ""))}</span>
        <span>{label(String(rates[Math.floor(rates.length / 2)]?.day ?? ""))}</span>
        <span>{label(String(rates.at(-1)?.day ?? ""))}</span>
      </div>
    </figure>
  );
}

type WeekView = { week: "this" | "last"; merged: Array<{ title: string; feature: string | null; id?: string }>; spentMicros: number; beforeMicros: number; spentCoverage?: PricedCoverage; beforeCoverage?: PricedCoverage; released: string[]; waiting: number; oldestWaitingMs: number | null; text: string };

/** One fold of the weekly summary (BOS-2390): loads its week when first opened; the same facts the Monday email carries. */
export function WeekFold({ companyId, week, title }: { companyId: string; week: "this" | "last"; title: string }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<WeekView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const hasCode = useHasCode();
  const load = () => {
    setError(null);
    api<WeekView>(`/api/companies/${companyId}/weekly-summary/view?week=${week}`).then(setView, (e: Error) => setError(e.message));
  };
  useEffect(() => {
    if (open && !view) load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const hours = view?.oldestWaitingMs != null ? Math.max(1, Math.round(view.oldestWaitingMs / 3_600_000)) : 0;
  return (
    <details className="card fold" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{title}</summary>
      <div style={{ padding: "0 18px 14px" }}>
        {error ? <LoadError what="this summary" message={error} onRetry={load} /> : !view ? <p className="muted">{open ? "Loading…" : ""}</p> : (
          <>
            {hasCode && <p>Merged: {view.merged.length === 0 ? "nothing" : `${view.merged.length} ticket${view.merged.length === 1 ? "" : "s"}`}</p>}
            {hasCode && view.merged.length > 0 && (
              <ul>
                {view.merged.slice(0, 10).map((m, i) => (
                  <li key={m.id ?? i}>{m.id ? <a href={`#/tickets/${m.id}`}>{m.title}</a> : m.title}{m.feature ? <span className="muted"> · {m.feature}</span> : null}</li>
                ))}
                {view.merged.length > 10 && <li className="muted">and {view.merged.length - 10} more</li>}
              </ul>
            )}
            <p>Spent: <MoneyFigure micros={view.spentMicros} coverage={view.spentCoverage} /> <span className="muted">(the week before: <MoneyFigure micros={view.beforeMicros} coverage={view.beforeCoverage} />)</span></p>
            {view.released.length > 0 && <p>Features released: {view.released.join(", ")}</p>}
            <p>{view.waiting ? `Waiting for you now: ${view.waiting} card${view.waiting === 1 ? "" : "s"}, oldest ${hours} hour${hours === 1 ? "" : "s"}` : "Nothing is waiting for you."}</p>
          </>
        )}
      </div>
    </details>
  );
}

export function Dashboard({ company, decisions = null, tally = null, onChanged }: { company: Company | undefined; /** Reloads the company list after a Resume. */ onChanged?: () => void; /** The owner's open items for this company (null until loaded). */ decisions?: Decision[] | null; tally?: DecisionTally | null }) {
  const data = usePoll((signal) => (company ? api<DashboardData>(`/api/companies/${company.id}/dashboard`, { signal }) : Promise.resolve(null)), 10_000, company?.id ?? "none");
  // The Merges line and the banner share one read of the Merge queue; a failed read leaves the line "couldn't check".
  const merges = usePoll((signal) => (company ? api<MergeHealthView>(`/api/companies/${company.id}/merge-queue`, { signal }).catch(() => null) : Promise.resolve(null)), 20_000, `dash-merges-${company?.id ?? "none"}`);
  const startBlock = useStartBlock(company?.id);
  // BOS-5074: the bar and the calm lines read the same holds as the wizard (fence choice, pauses, update hold).
  const actHolds = (startBlock?.holds ?? []).filter((h) => isActHold(h));
  const anyHolds = !!startBlock && (startBlock.items.length > 0 || (startBlock.holds ?? []).length > 0);
  // all work stopped and a paused company already have their own banner on the Dashboard (Soo's D).
  const gateHolds = actHolds.filter((h) => h.code !== "company_paused" && h.code !== "all_paused");
  // A paused agent is a per-agent hold (no company-wide bar), so it never counts as "no agent can start" without one.
  const companyWideHolds = gateHolds.filter((h) => !h.agentId);
  const startBlocked = !!startBlock && (startBlock.items.length > 0 || gateHolds.length > 0);
  const cantStart = !!startBlock && startBlock.someCanStart === false && (startBlock.items.length > 0 || companyWideHolds.length > 0);
  const firstBar = firstStartHoldBar(startBlock, "dashboard");
  const legacyFixAgents = !!startBlock && (startBlock.blockedNames ?? []).length > 0 && startBlock.ceoBlocked === false && startBlock.items.every((i) => i.id === "claude");
  const cantStartUsage = startBlock && startBlock.items.length > 0
    ? { state: "No agent can start yet", text: "The red message at the top of this page says what is missing.", pill: "Can't start yet", href: legacyFixAgents ? "#/agents" : "#/setup", linkText: legacyFixAgents ? "Agents" : "setup" }
    : firstBar
      ? startHoldUsage(firstBar.hold, company?.id ?? "") ?? undefined
      : undefined;
  const hasCode = useHasCode();
  if (!company) return <NoCompany />;
  if (data.error && !away(data.error)) return <LoadError what="the dashboard" message={data.error.message} onRetry={data.reload} />;
  const d = data.data;
  if (!hasStats(d)) return <Loader label="Loading the dashboard" />;
  const s = d.stats;
  const t = s.monthSubscriptionTokens;
  // BOS-3472: the card's TOTALS_CARDS builder; the total is the four kinds, so its leftover line only shows if that ever changes.
  const tokenCard = dashboardTokensBreakdown(t);
  const tokens = tokenCard.total;
  // While the company is paused nothing moves, so a stuck-merges banner would only be noise.
  const stuck = merges.data && !company.paused ? stuckSummary(merges.data) : null;
  const slow = merges.data && !company.paused ? slowSummary(merges.data) : null;
  const paused = merges.data && !company.paused ? pausedSummary(merges.data) : null;
  const lines = healthLines({ health: d.health ?? {}, merges: merges.data, stuck, slow, running: s.running, companyId: company.id, hasCode, cantStart, startBlocked, cantStartUsage, anyHolds });
  return (
    <>
      <header className="page-head">
        <div>
          <p className="label">{company.name}</p>
          <h1>Dashboard</h1>
        </div>
      </header>

      <StartBlockBar block={startBlock} page="dashboard" onDone={onChanged} />

      <ImportChecklist companyId={company.id} />

      {hasCode && <MergesStuckBanner stuck={stuck} slow={slow} paused={paused} brakeOff={merges.data && !company.paused ? brakeOffSummary(merges.data) : null} companyId={company.id} />}


      {s.inProgressCounted != null && <WorkStands counts={{ inProgress: s.inProgressCounted, nextUp: s.nextUp ?? 0, beingChecked: s.beingChecked ?? 0, waitingGoLive: s.waitingGoLive ?? 0, watching: s.watching ?? 0, blocked: s.blocked, parkedUntil: s.parkedUntil ?? 0 }} hrefFor="#/board" working={s.running} />}

      <div className="dash-lead">
        <RightNow lines={lines} paused={company.paused} companyId={company.id} companyName={company.name} onResume={onChanged ? async () => { await setCompanyPause(company.id, false); onChanged(); } : undefined} />
        <NeedsYou decisions={decisions} tally={tally} cantStart={cantStart} />
      </div>

      <section aria-labelledby="dash-agents">
        <h2 id="dash-agents" className="section-label">
          Agents
        </h2>
        <DashAgents agents={d.agents} company={company} />
        <p style={{ textAlign: "right" }}>
          <a href="#/runs">View all runs</a>
        </p>
      </section>

      <section className="dash-stats" aria-label="Headline numbers">
        <a className="card stat" href="#/settings">
          <strong>{s.agents}</strong>
          <span>Agents</span>
          <small className="muted">
            {s.running} running, {s.paused} paused
          </small>
        </a>
        <div className="stat-cell">
        <a className="card stat" href="#/board">
          <strong>{s.inProgressCounted ?? s.inProgress}</strong>
          <span>Tasks in progress</span>
          {s.inProgressCounted != null && (
            <small className="muted" data-testid="dash-uncounted" title={[s.waitingGoLive ? `Waiting for go-live: ${GO_LIVE_EXPLAINED}` : "", s.watching ? `Watching: ${WATCHING_EXPLAINED}` : ""].filter(Boolean).join(" ") || undefined}>
              {uncountedLine(s)}
            </small>
          )}
          <small className="muted">
            {s.awaitingReview != null && s.approvedToMerge != null ? `${s.awaitingReview} awaiting review, ${s.approvedToMerge} approved${hasCode ? ", waiting to merge" : ""}` : `${s.inReview} in review`}, {s.open} open, {s.blocked} blocked{s.waitingLiveCheck ? `, ${s.waitingLiveCheck} merged, waiting for the after-merge check` : ""}{s.parkedUntil ? `, ${s.parkedUntil} parked until a date` : ""}
          </small>
        </a>
        {s.blocked > 0 && <OldestBlocked oldest={s.oldestBlocked} />}
        </div>
        {/* The API-money card opens the Spend page (BOS-2194); the subscription-tokens card still opens Funding. */}
        <a className="card stat" href={s.monthSubscriptionRuns > 0 ? "#/funding" : `#/spend/${company.id}`}>
          {/* Subscription use is tokens, not money (R67); money is only what API use cost. */}
          {s.monthSubscriptionRuns > 0 ? (
            <>
              <strong>{tokens > 0 ? compact(tokens) : "–"}</strong>
              <span>Subscription tokens this month</span>
              <small className="muted">
                {[
                  tokens > 0 ? tokenBreakdown(t) : null,
                  s.monthSubscriptionUnrecorded > 0 ? `${s.monthSubscriptionUnrecorded} earlier run${s.monthSubscriptionUnrecorded === 1 ? "" : "s"} not counted` : null,
                  s.monthCostMicros > 0 ? `plus ${moneyText(s.monthCostMicros, s.monthCostCoverage)} on API` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
                <LeftoverLine id="dashboard-tokens" breakdown={tokenCard} format={compact} />
              </small>
              {tokens > 0 && (t.cacheRead || t.cacheWrite) ? (
                <small className="muted">{ownerTerm("cached-read")?.meaning} {ownerTerm("cached-write")?.meaning}</small>
              ) : null}
            </>
          ) : (
            <>
              <strong><MoneyFigure micros={s.monthCostMicros} coverage={s.monthCostCoverage} /></strong>
              <span>API spend this month</span>
              <small className="muted">API credit and pay-as-you-go · where it went</small>
            </>
          )}
        </a>
      </section>

      <section className="dash-charts" aria-label="Last 14 days">
        <Chart
          title="Run activity"
          emptyText="No runs in the last 14 days"
          failedLink="#/runs?result=failed"
          days={d.runsByDay}
          series={[
            { key: "succeeded", label: "Finished", tone: "green" },
            { key: "failed", label: "Failed", tone: "red" },
            { key: "other", label: "Stopped", tone: "grey" },
          ]}
        />
        <Chart
          title="New tasks by status"
          emptyText="No new tasks in the last 14 days"
          days={d.ticketsByDay}
          series={[
            { key: "backlog", label: stateWords("backlog"), tone: "grey" },
            { key: "ready", label: stateWords("ready"), tone: "amber" },
            { key: "in_progress", label: stateWords("in_progress"), tone: "blue" },
            { key: "review", label: stateWords("review"), tone: "purple" },
            { key: "blocked", label: stateWords("blocked"), tone: "red" },
            { key: "done", label: stateWords("done"), tone: "green" },
          ]}
        />
        <SuccessChart days={d.runsByDay} />
      </section>

      <div className="dash-lists">
        <section aria-labelledby="dash-tickets">
          <h2 id="dash-tickets" className="section-label">
            Recent tasks
          </h2>
          <ul className="card dash-list">
            {d.recentTickets.length === 0 && <li className="muted">No tasks yet.</li>}
            {d.recentTickets.map((t) => (
              <li key={t.id}>
                <RecentTaskTag t={t} />
                <a href={`#/tickets/${t.id}`}>{t.title}</a>
                <span className="muted">{t.assignee ?? "Unassigned"}</span>
                <time className="muted">{ago(t.lastActivityAt)}</time>
              </li>
            ))}
          </ul>
          <p className="muted">What happened recently is in <a href="#/notifications">Notifications</a>.</p>
        </section>
      </div>

      <section aria-labelledby="dash-weekly">
        <h2 id="dash-weekly" className="section-label">
          Weekly summary
        </h2>
        <WeekFold companyId={company.id} week="this" title="This week so far" />
        <WeekFold companyId={company.id} week="last" title="Last week" />
      </section>
    </>
  );
}
