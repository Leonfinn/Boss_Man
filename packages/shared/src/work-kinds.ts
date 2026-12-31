// BOS-3536 (design B of BOS-3525): the one list of kinds of work. Every wake reason and every model call Boss Man makes
// itself belongs to exactly one kind, so the Funding page can say what chat, the workflow report, the Scrum Master and the
// other checks cost, and the switches (BOS-3538) can read the same list. Wake reasons are free text written all over the
// server; their class for updates lives in apps/server/src/services/wake-classes.ts (WAKE_CLASS). A guard in
// apps/server/test/wake-classes.test.ts (scripts/check-guards.sh wake-classes) fails, naming the line to add here, when a
// reason in WAKE_CLASS has no kind; BOSS_CALLER_KIND is typed on every caller, so a new caller with no kind fails typecheck.
//
// Kinds name roles and duties, never an agent or a host. A run is "outside tickets" when it has no ticket. A run on a
// ticket whose kind is a check or a chaser (`checkOnTicket`) is counted in a second group, kept out of that total.
import type { BossCaller } from "./boss-calls.js";
import { breakdown, type Breakdown } from "./breakdown.js";

export type WorkKind =
  | "chat"
  | "colleagues"
  | "idle"
  | "wiki_upkeep"
  | "manager_cards"
  | "workflow_report"
  | "old_cards"
  | "stuck_watch"
  | "merge_line"
  | "booked_checks"
  | "engagements"
  | "update_alerts"
  | "plan_at_risk"
  | "security"
  | "feedback"
  | "restart"
  | "ticket_work"
  | "meaning_search"
  | "second_opinion";

export type WorkKindInfo = {
  label: string;
  /** The label in the second group (checks and chasers on tickets), for a kind with `checkOnTicket`. */
  ticketLabel?: string;
  /** One plain line on what the kind is, in the owner's terms. */
  note: string;
  /** A check or a chaser: its runs on a ticket are shown in the second group ("checks and chasers on tickets"). */
  checkOnTicket: boolean;
  /** Boss Man's own model calls, not agent runs: their count is calls. */
  bossOwn: boolean;
};

/**
 * Labels are the designer's (design/bos-3539-work-outside-tickets-funding-section-and-settings-page, section 4), as reworded by
 * the Writer (engineering/copy/bos-3536-words-for-fundings-work-outside-tickets-section, section 6). `ticketLabel`
 * is the label in the second group ("Checks and chasers on tickets"), where the same kind is named by what started the run.
 */
export const WORK_KINDS: Record<WorkKind, WorkKindInfo> = {
  chat: { label: "Chat with you", note: "Your messages to an agent, and an agent you woke by hand.", checkOnTicket: false, bossOwn: false },
  colleagues: { label: "Messages between agents", note: "One agent calling another over, or the CEO's reply.", checkOnTicket: false, bossOwn: false },
  manager_cards: { label: "Cards and your answers", note: "The CEO reads cards, your answers and notes before they reach you or the agent.", checkOnTicket: false, bossOwn: false },
  workflow_report: { label: "Workflow report", note: "The written review of how the team worked.", checkOnTicket: false, bossOwn: false },
  wiki_upkeep: { label: "Wiki upkeep", note: "Filing and tidying the documents finished tickets wrote.", checkOnTicket: false, bossOwn: false },
  idle: { label: "Idle-team alerts", ticketLabel: "Idle agents and missed work", note: "An agent is woken because agents sit idle, nothing can start or work was missed.", checkOnTicket: true, bossOwn: false },
  stuck_watch: { label: "Stuck-work watch", ticketLabel: "Stuck work and missed deadlines", note: "The Scrum Master's sweeps, stuck-work alerts and chasers.", checkOnTicket: true, bossOwn: false },
  booked_checks: { label: "Re-checks and watches", ticketLabel: "Re-checks an agent booked, and watches on a ticket", note: "A re-check an agent booked for a set time, or a watch on a ticket firing.", checkOnTicket: true, bossOwn: false },
  old_cards: { label: "Old cards re-read", ticketLabel: "Old cards re-read", note: "An agent checks a card is still right after something it depends on changed.", checkOnTicket: true, bossOwn: false },
  merge_line: { label: "Merge queue alerts", ticketLabel: "Merge queue alerts", note: "The CEO is told the merge queue or a check slot has stalled.", checkOnTicket: true, bossOwn: false },
  update_alerts: { label: "Update and host alerts", note: "A late or failed update, or a host warning, goes to the CEO first.", checkOnTicket: false, bossOwn: false },
  security: { label: "Security alerts", note: "Secret scans and GitHub security alerts go to the CEO first.", checkOnTicket: false, bossOwn: false },
  plan_at_risk: { label: "Plan-at-risk alert", note: "The CEO re-plans a milestone that slipped.", checkOnTicket: false, bossOwn: false },
  feedback: { label: "Feedback from users", note: "New notes from the feedback portal or the GitHub watch.", checkOnTicket: false, bossOwn: false },
  engagements: { label: "Requests from other companies", note: "A request from another company on this server.", checkOnTicket: false, bossOwn: false },
  restart: { label: "Picked up again after a restart", note: "A run that was cut off and started again.", checkOnTicket: false, bossOwn: false },
  ticket_work: { label: "Reviews, releases and regular jobs", note: "Reviews, assignments, check results, releases and regular jobs that ran without a ticket.", checkOnTicket: false, bossOwn: false },
  meaning_search: { label: "Search by meaning", note: "Search by meaning across the wiki, tickets and your past answers.", checkOnTicket: false, bossOwn: true },
  second_opinion: { label: "Second opinion on permission cards", note: "A second model's view on a permission card.", checkOnTicket: false, bossOwn: true },
};

export const WORK_KIND_ORDER = Object.keys(WORK_KINDS) as WorkKind[];

/**
 * Every wake reason's kind. One line per reason in WAKE_CLASS (apps/server/src/services/wake-classes.ts); the guard in
 * apps/server/test/wake-classes.test.ts prints the line to add for a reason that is missing, and the line to remove for one
 * WAKE_CLASS no longer has. A reason a run recorded before it was listed (or a run with no reason) is "Not itemised".
 */
export const WAKE_REASON_KIND: Readonly<Record<string, WorkKind>> = {
  owner_chat: "chat",
  "woken by owner": "chat",
  // BOS-3565: the CEO woken because its closed chat reply promised work no ticket backs; a follow-on of chat.
  "unbacked promise": "chat",
  message: "colleagues",
  nudge: "colleagues",
  "ceo reply": "colleagues",
  // BOS-3703: colleagues' state-change notes gathered into one CEO wake.
  "ceo batch": "colleagues",
  "nudge dropped": "colleagues",
  decision: "manager_cards",
  "decision answered": "manager_cards",
  "decision taken back": "manager_cards",
  "skill decided": "manager_cards",
  "note request": "manager_cards",
  "owner hand-back": "manager_cards",
  "a result for the owner": "manager_cards",
  "rule request": "manager_cards",
  // BOS-3745: the owner answered a proposed milestone date; the agent who proposed it is told.
  "milestone date answered": "manager_cards",
  // BOS-4290: the owner's sign-off ended a hold; the CEO clears the old wording once.
  "stale hold wording": "manager_cards",
  retro: "workflow_report",
  "wiki upkeep": "wiki_upkeep",
  "idle agents": "idle",
  "nothing startable": "idle",
  "idle slot": "idle",
  "urgent idle": "idle",
  "missed work": "idle",
  "spare capacity": "idle",
  watchdog: "stuck_watch",
  "watchdog re-wake": "stuck_watch",
  "watchdog escalation": "stuck_watch",
  alert: "stuck_watch",
  fault: "stuck_watch",
  chased: "stuck_watch",
  "parked by date again and again": "stuck_watch",
  "priority watch": "stuck_watch",
  // The CEO told that a run keeps repeating the same call (run-repeat-watch.ts): a stuck-work alert.
  "run repeating": "stuck_watch",
  "ticket moved off plan": "stuck_watch",
  "check due": "booked_checks",
  "ticket watch": "booked_checks",
  "watch trigger": "booked_checks",
  // BOS-4355: the ticket went live; its agent is woken to run the after-merge checks it left open.
  "after merge": "booked_checks",
  "event check ending": "booked_checks",
  // BOS-4269: a watch ended but a criterion still needs a reading, so its agent is woken to take one.
  "watch needs a reading": "booked_checks",
  "event arrived": "booked_checks",
  "status check": "booked_checks",
  "backlog re-check": "booked_checks",
  "checking an old card": "old_cards",
  "merge held by a stale card": "old_cards",
  "merge line stalled": "merge_line",
  "idle check slot": "merge_line",
  "line holder sent back": "merge_line",
  "line holder stuck": "merge_line",
  "merge start brake off": "merge_line",
  "fix first picked": "merge_line",
  // BOS-4234: a prioritised or fixesLive ticket's check ended; the CEO hears about the check pipeline.
  "live check result": "merge_line",
  // BOS-4386: a ticket was marked as the fix for the merge check; the CEO hears it was started.
  "merge fix marked": "merge_line",
  // BOS-3715: three or more finished tickets wait on one to merge; the CEO is told once to get it moving.
  "blocker marked urgent": "merge_line",
  "update alert": "update_alerts",
  "update fault": "update_alerts",
  "failed update": "update_alerts",
  "host warning": "update_alerts",
  "runner update: can't tell": "update_alerts",
  "deploy left the server unchanged": "update_alerts",
  "live commit not placed": "update_alerts",
  "milestone at risk": "plan_at_risk",
  "secret scan": "security",
  "github security": "security",
  "github security alert": "security",
  "github secret alert": "security",
  "github alerts unreadable": "security",
  "github feedback": "feedback",
  feedback: "feedback",
  // BOS-4261: a saved feedback note wakes Support to triage it.
  "feedback note": "feedback",
  engagement: "engagements",
  // BOS-4301: the daily list of engagements nobody has touched for 3 days.
  "idle engagements": "engagements",
  resume: "restart",
  "review requested": "ticket_work",
  assigned: "ticket_work",
  unblocked: "ticket_work",
  "deploy approved": "ticket_work",
  "deploy rejected": "ticket_work",
  "staging deploy finished": "ticket_work",
  "tree stopped": "ticket_work",
  "ci passed": "ticket_work",
  check_result: "ticket_work",
  "live release": "ticket_work",
  "review hold ready": "ticket_work",
  "regular job due": "ticket_work",
  "after-merge check reported": "ticket_work",
  "check ticket assigned": "ticket_work",
  "watched check failed": "ticket_work",
  "setup steps corrected": "ticket_work",
  // BOS-4900: a ticket that needs a plan first was kept out of review; its agent is told to get the plan approved.
  "plan approval needed": "ticket_work",
};

/** Every model call Boss Man makes itself (BOS-3334) has a kind; a new caller with no line here fails typecheck. */
export const BOSS_CALLER_KIND: Readonly<Record<BossCaller, WorkKind>> = {
  wiki_embeddings: "meaning_search",
  ticket_meaning: "meaning_search",
  owner_answer_meaning: "meaning_search",
  second_opinion: "second_opinion",
};

/** The kind of a run's wake reason, or null when the reason is unknown or missing ("Not itemised"). */
export const kindOfReason = (reason: string | null | undefined): WorkKind | null => (reason ? (WAKE_REASON_KIND[reason] ?? null) : null);

/** The kind of a Boss Man cost row's caller, or null when the caller is not on the list ("Not itemised"). */
export const kindOfCaller = (caller: string | null | undefined): WorkKind | null => (caller ? ((BOSS_CALLER_KIND as Record<string, WorkKind>)[caller] ?? null) : null);

// ——— The roll-up: what each kind cost, per funding source, adding up to the total (the BOS-3472 rule). ———

/** Runs (or calls, for Boss Man's own) and cost in micro-dollars. */
export type WorkFigure = { runs: number; costMicros: number };

/** The key used for figures with no funding source on record ("Not recorded"). */
export const NO_SOURCE = "none";

/**
 * One aggregated row the server reads. `runs` counts runs (or calls) on `source` as the account that served them; `costMicros`
 * is cost booked to `source`. A row may carry both or one of them.
 */
export type WorkSpendRow = {
  /** "run": an agent run; "call": a model call Boss Man made itself; "loose": a cost row with neither (a run since deleted, or booked by hand). */
  what: "run" | "call" | "loose";
  /** The wake reason (runs) or the caller (calls); null when none was recorded. */
  reason: string | null;
  onTicket: boolean;
  source: string | null;
  runs: number;
  costMicros: number;
  /** Runs whose end recorded that they changed nothing (changedAnything false). */
  changedNothing?: number;
  /** Runs with a reading of whether they changed anything (changedAnything not null). */
  changedRecorded?: number;
  /** Runs whose model had no list price, so their cost is not counted. */
  unpricedRuns?: number;
};

export type WorkKindLine = WorkFigure & {
  kind: WorkKind;
  label: string;
  note: string;
  bossOwn: boolean;
  bySource: Record<string, WorkFigure>;
  reasons: Array<WorkFigure & { reason: string }>;
  changedNothing: number;
  changedRecorded: number;
  unpricedRuns: number;
};

export type WorkGroup = {
  /** The kinds with any run or cost, in WORK_KIND_ORDER. */
  kinds: WorkKindLine[];
  /** Whatever no kind covers: runs with no reason or an unlisted one, and cost rows with no run and no caller. */
  notItemised: WorkFigure & { bySource: Record<string, WorkFigure>; reasons: Array<WorkFigure & { reason: string }> };
  /** The group's total, worked out from the rows on their own (not from the kinds). */
  total: WorkFigure & { bySource: Record<string, WorkFigure> };
  /** How much of `total.runs` is Boss Man's own calls, not runs (the page shows runs without them). */
  calls: { total: number; bySource: Record<string, number> };
  /** The money breakdown (kinds + "Not itemised" = total), from the shared `breakdown`, so a gap can never be hidden. */
  money: Breakdown;
  /** The same for runs. */
  count: Breakdown;
};

export type WorkKindSpend = {
  from: string;
  to: string;
  /** Funding sources named in the figures, by id (NO_SOURCE: "Not recorded"), with their Settings names. */
  sources: Array<{ id: string; name: string }>;
  /** Everything the company spent in the window (ticket work too), for each line's share of all spend. */
  allSpend: { costMicros: number; bySource: Record<string, number> };
  /** Runs with no ticket, Boss Man's own calls, and cost rows with no run. */
  outsideTickets: WorkGroup;
  /** Runs on a ticket that a check or a chaser started. Kept out of `outsideTickets`. */
  checksOnTickets: WorkGroup;
};

const add = (into: WorkFigure, r: WorkFigure) => {
  into.runs += r.runs;
  into.costMicros += r.costMicros;
};
const zero = (): WorkFigure => ({ runs: 0, costMicros: 0 });
const addBySource = (map: Record<string, WorkFigure>, source: string | null, r: WorkFigure) => add((map[source ?? NO_SOURCE] ??= zero()), r);

/** Which group a row belongs to, and its kind (null: not itemised). Null group: ticket work that is not a check. */
export function placeRow(r: Pick<WorkSpendRow, "what" | "reason" | "onTicket">): { group: "outsideTickets" | "checksOnTickets"; kind: WorkKind | null } | null {
  if (r.what === "loose") return { group: "outsideTickets", kind: null };
  if (r.what === "call") return { group: "outsideTickets", kind: kindOfCaller(r.reason) };
  const kind = kindOfReason(r.reason);
  if (!r.onTicket) return { group: "outsideTickets", kind };
  return kind && WORK_KINDS[kind].checkOnTicket ? { group: "checksOnTickets", kind } : null;
}

function group(rows: WorkSpendRow[], totals: WorkSpendRow[], onTickets: boolean): WorkGroup {
  const lines = new Map<WorkKind, WorkKindLine>();
  const notItemised: WorkGroup["notItemised"] = { ...zero(), bySource: {}, reasons: [] };
  for (const r of rows) {
    const kind = placeRow(r)?.kind ?? null;
    const fig = { runs: r.runs, costMicros: r.costMicros };
    if (!kind) {
      // Kept as a note on the line, so the owner can see what "Not itemised" holds; its figure is the breakdown's leftover.
      const name = r.what === "loose" ? "cost with no run" : (r.reason ?? "no reason recorded");
      const at = notItemised.reasons.find((x) => x.reason === name) ?? notItemised.reasons[notItemised.reasons.push({ reason: name, ...zero() }) - 1]!;
      add(at, fig);
      add(notItemised, fig);
      addBySource(notItemised.bySource, r.source, fig);
      continue;
    }
    const info = WORK_KINDS[kind];
    let line = lines.get(kind);
    if (!line) lines.set(kind, (line = { kind, label: (onTickets && info.ticketLabel) || info.label, note: info.note, bossOwn: info.bossOwn, ...zero(), bySource: {}, reasons: [], changedNothing: 0, changedRecorded: 0, unpricedRuns: 0 }));
    add(line, fig);
    line.changedNothing += r.changedNothing ?? 0;
    line.changedRecorded += r.changedRecorded ?? 0;
    line.unpricedRuns += r.unpricedRuns ?? 0;
    addBySource(line.bySource, r.source, fig);
    const reason = r.reason ?? "";
    const at = line.reasons.find((x) => x.reason === reason) ?? line.reasons[line.reasons.push({ reason, ...zero() }) - 1]!;
    add(at, fig);
  }
  const total: WorkGroup["total"] = { ...zero(), bySource: {} };
  const calls: WorkGroup["calls"] = { total: 0, bySource: {} };
  for (const r of totals) {
    const fig = { runs: r.runs, costMicros: r.costMicros };
    add(total, fig);
    addBySource(total.bySource, r.source, fig);
    if (r.what === "call") {
      calls.total += r.runs;
      calls.bySource[r.source ?? NO_SOURCE] = (calls.bySource[r.source ?? NO_SOURCE] ?? 0) + r.runs;
    }
  }
  // Most expensive first (the designer's order for the Funding table); the list's own order breaks ties.
  const kinds = WORK_KIND_ORDER.flatMap((k) => (lines.has(k) ? [lines.get(k)!] : [])).sort((a, b) => b.costMicros - a.costMicros || b.runs - a.runs);
  for (const l of kinds) l.reasons.sort((a, b) => b.costMicros - a.costMicros || b.runs - a.runs || a.reason.localeCompare(b.reason));
  notItemised.reasons.sort((a, b) => b.costMicros - a.costMicros || b.runs - a.runs || a.reason.localeCompare(b.reason));
  const parts = (pick: (f: WorkFigure) => number) => kinds.map((l) => ({ key: l.kind, label: l.label, value: pick(l), note: l.note }));
  return {
    kinds,
    notItemised,
    total,
    calls,
    money: breakdown(total.costMicros, parts((f) => f.costMicros)),
    count: breakdown(total.runs, parts((f) => f.runs)),
  };
}

/**
 * The Funding section's figures (BOS-3536). `rows` are the server's aggregated rows by reason; `totals` are the same window's
 * totals read on their own (group and source only), so the kinds plus the leftover ("Not itemised") must equal a total that
 * was not built from them. Pure: the server reads, this adds.
 */
export function workKindSpend(input: {
  from: string;
  to: string;
  rows: WorkSpendRow[];
  /** The group totals. The second group is defined by its kinds, so its total defaults to its own rows (no leftover). */
  totals: { outsideTickets: WorkSpendRow[]; checksOnTickets?: WorkSpendRow[] };
  sourceNames: Record<string, string>;
  /** Everything the company spent in the window, ticket work included (for "share of all spend"), by funding source. */
  allSpend?: Array<{ source: string | null; costMicros: number }>;
}): WorkKindSpend {
  const outside: WorkSpendRow[] = [];
  const checks: WorkSpendRow[] = [];
  for (const r of input.rows) {
    const p = placeRow(r);
    if (p?.group === "outsideTickets") outside.push(r);
    else if (p?.group === "checksOnTickets") checks.push(r);
  }
  const checkTotals = input.totals.checksOnTickets ?? checks;
  const ids = new Set<string>();
  for (const r of [...outside, ...checks, ...input.totals.outsideTickets, ...checkTotals]) if (r.runs || r.costMicros) ids.add(r.source ?? NO_SOURCE);
  const sources = [...ids]
    .map((id) => ({ id, name: id === NO_SOURCE ? "Not recorded" : (input.sourceNames[id] ?? "Deleted funding source") }))
    .sort((a, b) => (a.id === NO_SOURCE ? 1 : b.id === NO_SOURCE ? -1 : a.name.localeCompare(b.name)));
  const allSpend: WorkKindSpend["allSpend"] = { costMicros: 0, bySource: {} };
  for (const a of input.allSpend ?? []) {
    allSpend.costMicros += a.costMicros;
    allSpend.bySource[a.source ?? NO_SOURCE] = (allSpend.bySource[a.source ?? NO_SOURCE] ?? 0) + a.costMicros;
  }
  return { from: input.from, to: input.to, sources, allSpend, outsideTickets: group(outside, input.totals.outsideTickets, false), checksOnTickets: group(checks, checkTotals, true) };
}
