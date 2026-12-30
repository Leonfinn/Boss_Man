// A read-only export of the merge queue's timeline rows (BOS-1210), so an analyst can measure jams (BOS-801)
// from a run. Reads only activity rows of kind "merge_line" in the caller's own company and returns six
// fields of each row's detail; nothing else of the row (summary, agent, other detail keys) leaves the server.
//
// what: "check_jobs" (BOS-1309) exports the whole check line instead: every check_jobs row (agents' request_check
// jobs and the gate's merge checks, which share the slots) plus one row per request_check answered by an existing
// job (activity kind check_reused, since such a request makes no job). Same since/until/limit/format; eight named
// fields per row, never the command, log, commit or requester.
//
// what: "cards" (BOS-2763) exports the merge and check cards (cardRow below), never their question or output.
//
// what: "token_fallbacks" (BOS-4598) exports the rows kept when the owner's token was used after GitHub did not take the second
// account's (tokenFallbackRow below). GitHub's words are outside text, so they are marked untrusted.
import { untrusted, UNTRUSTED_NOTE } from "@boss-man/shared";
import { and, asc, eq, gte, lt, sql } from "drizzle-orm";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Db } from "./db/client.js";
import { activity, agents, checkJobs, checkWorkers, decisions, expectations, githubCallCounts } from "./db/schema.js";
import { MERGE_LINE_KIND } from "./services/merge-line.js";
import { CHECK_REUSED_KIND } from "./services/check-request.js";
import { CI_TOKEN_FALLBACK_KIND } from "./services/ci-token-pause.js";
import { PUSH_HELD_KIND } from "./services/push-coverage.js";
import { fail, text, type Scope } from "./mcp-common.js";

export const MERGE_LINE_EXPORT_DEFAULT = 5000;
export const MERGE_LINE_EXPORT_MAX = 20_000;
/** with and files (BOS-1515): a train_clash row's clashing tickets (ids, space-separated) and files (comma-separated, capped). */
export const MERGE_LINE_COLUMNS = ["ticket_id", "at", "event", "hold", "why", "heldMs", "check", "passed", "by", "commit", "with", "files", "note", "action", "rebuilds", "reason"] as const;
// BOS-1823: note = a hold_started's note (for hold "turn", names the ticket that has the landing turn); action = a landing_turn's
// (taken, queued, ended, expired) or a train_clash's; rebuilds = a rebuilt's or landing_turn's count; reason = why a merge was
// rebuilt (rebuilt rows) or failed (attempt_failed rows), or how a GitHub CI wait ended (ci_wait_ended rows, BOS-1871). An
// attempt_failed row with reason "restart" also carries its note (BOS-2089). Other events' notes and reasons stay private.
/** ran_on (BOS-1435): "company runner" or the check worker's name, for a job that started; null otherwise. */
/**
 * BOS-1923: busy_at_start = slots busy on its machine when it started (itself not counted); ran = "quick" or "quick+full"
 * (whether the full check ran after the quick one, read from the output); steps = "name=seconds" pairs separated by spaces,
 * in order (kept 14 days, then empty). All empty for a job from before or a reused row.
 */
// BOS-3710: reason = why a cancelled or stuck job ended (empty otherwise; never a command's output), and repeats = how many
// earlier pre-review passes of the same ticket this job came after (0 for the first). Both are read here, not stored per job.
// BOS-3750: tree = the git tree hash the job checked, so a repeat on the exact same code can be counted (empty for a reused
// request, which makes no job row of its own). Grouped next to scope: a pass is reused only for the same tree, scope and command.
// BOS-4026: squeeze = "file=result" pairs separated by spaces (pass, failed, no_answer or error), in order (kept 14 days,
// then empty; empty when no file was squeezed or on a reused row), so the squeeze report can be counted (BOS-2506).
export const CHECK_JOB_COLUMNS = ["ticket_id", "kind", "scope", "tree", "queued", "started", "finished", "outcome", "reused", "ran_on", "busy_at_start", "ran", "steps", "squeeze", "repeats", "reason"] as const;
/**
 * BOS-2763: what "cards" exports, one row per merge or check card (decisions with context.type "check_stuck", raised by
 * raiseMergeStuck and raiseCheckStuck), so a card-routing check (BOS-1875) can be repeated from the export. Read from the
 * cards themselves rather than recorded as new events: the card already keeps its ladder hops, answer and settler, and
 * reading them covers cards raised before this change too. Never the question or the check output.
 */
export const CARD_COLUMNS = ["card_id", "ticket_id", "card", "raised", "first_rung", "rung", "to_owner", "outcome", "answer", "answered_by", "closed", "minutes"] as const;

/**
 * BOS-3957: what "supply_cards" exports, one row per "Ready work running low" card (expectations kind ready-supply-low), by the
 * time the gap was first seen (raised). closed is when the gap was over (metAt) if it happened, and card_closed is when the
 * product manager answered or Boss Man withdrew the card, if either did. builders is "name = idleSince (their own N in Review)"
 * joined by "; ", so an analyst can read each idle builder's real wait start (their last run end) and whether their own finished
 * work was waiting in Review (BOS-3898's two missing figures).
 */
export const SUPPLY_CARD_COLUMNS = ["card_id", "company_id", "raised", "closed", "card_closed", "outcome", "demand_count", "supply", "in_review", "builders"] as const;

/**
 * BOS-4245: what "github_calls" exports: one row per UTC hour, project, token secret name (never the value), kind
 * (push, branch_delete, rerun, cancel, read) and result (ok, refused, rate_limited), kept for 90 days.
 */
export const GITHUB_CALL_COLUMNS = ["hour", "project_id", "token_name", "kind", "result", "count"] as const;

/** BOS-4598: what "token_fallbacks" exports; status is empty when GitHub gave none, words are GitHub's own (cut to 200). */
export const TOKEN_FALLBACK_COLUMNS = ["at", "call", "status", "words"] as const;

/** BOS-4266: what "held_pushes" exports: each ntfy push held because an open owner card or known-cause hold already covered its subject. */
export const HELD_PUSH_COLUMNS = ["at", "source", "covering_kind", "covering_card_id", "reason", "ticket_id", "title"] as const;

type Cell = string | number | boolean | null;
type Row = Record<(typeof MERGE_LINE_COLUMNS)[number], Cell>;
type JobRow = Record<(typeof CHECK_JOB_COLUMNS)[number], string | number | null>;
/** BOS-3710: how many earlier pre-review passes of the same ticket a pre-review job comes after (its repeats), keyed by job id. */
export type RepeatCounts = Map<string, number>;
/** Earlier passed pre-review jobs of one ticket, oldest first: `count(jobId)` is how many came before it (0 for the first). */
export function repeatsFor(jobs: Array<{ id: string; ticketId: string; kind: string; state: string; queuedAt: Date }>): RepeatCounts {
  // shortcut: these Maps live only for this one call, so they are never shared between requests.
  const seen = new Map<string, number>();
  const out: RepeatCounts = new Map();
  const ordered = jobs.filter((j) => j.kind === "pre_review").sort((a, b) => a.queuedAt.getTime() - b.queuedAt.getTime());
  for (const j of ordered) {
    out.set(j.id, seen.get(j.ticketId) ?? 0);
    if (j.state === "passed") seen.set(j.ticketId, (seen.get(j.ticketId) ?? 0) + 1);
  }
  return out;
}
type CardRow = Record<(typeof CARD_COLUMNS)[number], string | number | null>;

const str = (v: unknown) => (typeof v === "string" ? v : null);
const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** One export row: only the named keys of the detail, each read as the right type or null. */
export function exportRow(r: { ticketId: string | null; at: Date; detail: Record<string, unknown> | null }): Row {
  const d = r.detail ?? {};
  return {
    ticket_id: r.ticketId,
    at: r.at.toISOString(),
    event: str(d.event),
    hold: str(d.hold),
    why: d.event === "hold_started" ? [str(d.why), str(d.whyText)].filter(Boolean).join(": ") || null : null,
    heldMs: typeof d.heldMs === "number" ? d.heldMs : null,
    check: str(d.check),
    passed: typeof d.passed === "boolean" ? d.passed : null,
    by: str(d.by),
    commit: str(d.commit),
    with: Array.isArray(d.with) ? d.with.map((w) => str((w as { ticketId?: unknown } | null)?.ticketId)).filter((x): x is string => !!x).join(" ") || null : null,
    files: Array.isArray(d.files) ? d.files.filter((f): f is string => typeof f === "string").join(",") || null : null,
    // BOS-2089: a "restart" failure's note is the runner's own reason (lock time-out, no answer), so a run of them can be told apart.
    // BOS-4157: a "hold_overridden" row's note is the CEO's reason for letting a ticket past a release-window hold.
    note: d.event === "hold_started" || d.event === "hold_overridden" || (d.event === "attempt_failed" && d.reason === "restart") ? str(d.note) : null,
    action: str(d.action),
    rebuilds: typeof d.rebuilds === "number" ? d.rebuilds : null,
    reason: d.event === "rebuilt" ? str(d.why) : d.event === "attempt_failed" ? str(d.reason) : d.event === "ci_wait_ended" ? str(d.outcome) : null,
  };
}

/** A check job: queued/started/finished are its own times; outcome is its state (queued, running, passed, failed, stuck, cancelled). */
export function jobRow(j: { ticketId: string; kind: string; scope: string; tree?: string | null; state: string; queuedAt: Date; startedAt: Date | null; endedAt: Date | null; worker?: string | null; workerId?: string | null; busyAtStart?: number | null; stages?: string | null; squeeze?: string | null; ranFull?: boolean | null; reason?: string | null }, repeats = 0): JobRow {
  const ranOn = !j.startedAt ? null : j.workerId ? (j.worker ?? "a check worker") : "company runner";
  let steps: string | null = null;
  try {
    const list = j.stages ? (JSON.parse(j.stages) as Array<{ name?: unknown; seconds?: unknown; files?: unknown; skipped?: unknown }>) : [];
    // BOS-4296: a test step also says how many test files it ran ("/files=14"), and a skipped related-test step ends "/skipped".
    steps = list.filter((s) => typeof s.name === "string" && typeof s.seconds === "number").map((s) => `${String(s.name).replace(/\s+/g, "_")}=${s.seconds}${typeof s.files === "number" ? `/files=${s.files}` : ""}${s.skipped === true ? "/skipped" : ""}`).join(" ") || null;
  } catch {
    steps = null;
  }
  let squeeze: string | null = null;
  try {
    const list = j.squeeze ? (JSON.parse(j.squeeze) as Array<{ file?: unknown; result?: unknown }>) : [];
    squeeze =
      list
        .filter((s) => typeof s.file === "string" && s.file.trim() && typeof s.result === "string" && s.result.trim())
        .map((s) => `${String(s.file).trim().replace(/\s+/g, "_")}=${String(s.result).trim()}`)
        .join(" ") || null;
  } catch {
    squeeze = null;
  }
  // BOS-3710: only a cancelled or stuck job carries a reason; a passed or failed one leaves it empty (its first failing line is the log's job).
  const why = j.state === "cancelled" || j.state === "stuck" ? (j.reason?.trim() || null) : null;
  return { ticket_id: j.ticketId, kind: j.kind, scope: j.scope, tree: j.tree ?? null, queued: iso(j.queuedAt), started: iso(j.startedAt), finished: iso(j.endedAt), outcome: j.state, reused: null, ran_on: ranOn, busy_at_start: j.busyAtStart ?? null, ran: j.ranFull == null ? null : j.ranFull ? "quick+full" : "quick", steps, squeeze, repeats, reason: why };
}

/** A reused request: queued is when it was asked; it never waits or runs; reused is "passed" or "live"; outcome is the answering job's state then. */
export function reusedRow(r: { ticketId: string | null; at: Date; detail: Record<string, unknown> | null }, repeats = 1): JobRow {
  const d = r.detail ?? {};
  // A reused request is itself a repeat: it was answered by a pass an earlier job ran, so its reason says which.
  const why = str(d.reused) === "passed" ? "Answered by an earlier pass on the same code, so it never ran." : str(d.reused) === "live" ? "Answered by a check of the same code already in line, so it never ran." : null;
  return { ticket_id: r.ticketId, kind: "pre_review", scope: str(d.scope), tree: null, queued: r.at.toISOString(), started: null, finished: null, outcome: str(d.outcome), reused: str(d.reused), ran_on: null, busy_at_start: null, ran: null, steps: null, squeeze: null, repeats, reason: why };
}

/**
 * A merge or check card (BOS-2763). card: "merge" for a merge that didn't finish (raiseMergeStuck, no command), "check" for a
 * check that couldn't finish. first_rung / rung: where the alert ladder put it first and where it is now; a card with no ladder
 * went straight to the owner's queue (owner-first by design, or raised before BOS-1873), so both are "owner" and to_owner is
 * its raise time. to_owner: when it reached the owner's queue, empty if it never did. answered_by: "owner", the name of the
 * agent that settled it (the CEO's, usually), or "withdrawn" (replaced or cleared by Boss Man). minutes: raised to closed.
 */
export function cardRow(r: { id: string; createdAt: Date; status: string; answer: string | null; answeredAt: Date | null; context: unknown }): CardRow {
  const c = (r.context && typeof r.context === "object" ? r.context : {}) as {
    ticketId?: unknown;
    command?: unknown;
    settled?: { name?: unknown } | null;
    ladder?: { rung?: unknown; hops?: Array<{ to?: unknown; at?: unknown } | null> } | null;
  };
  const raised = r.createdAt.toISOString();
  const rawHops = c.ladder?.hops;
  const hops = Array.isArray(rawHops) ? rawHops : [];
  const ladder = !!c.ladder && typeof c.ladder === "object";
  const firstRung = ladder ? (str(hops[0]?.to) ?? str(c.ladder?.rung)) : "owner";
  const toOwner = ladder ? str(hops.find((h) => h?.to === "owner")?.at) : raised;
  const settledBy = str(c.settled?.name);
  const answeredBy = r.status === "withdrawn" ? "withdrawn" : r.status === "answered" ? (settledBy ?? "owner") : null;
  const minutes = r.answeredAt ? Math.round((r.answeredAt.getTime() - r.createdAt.getTime()) / 6000) / 10 : null;
  return {
    card_id: r.id,
    ticket_id: str(c.ticketId),
    card: c.command === "" ? "merge" : "check",
    raised,
    first_rung: firstRung,
    rung: ladder ? str(c.ladder?.rung) : "owner",
    to_owner: toOwner,
    outcome: r.status,
    answer: r.status === "answered" ? r.answer : null,
    answered_by: answeredBy,
    closed: iso(r.answeredAt),
    minutes,
  };
}

type SupplyCardRow = Record<(typeof SUPPLY_CARD_COLUMNS)[number], string | number | null>;
type GithubCallRow = Record<(typeof GITHUB_CALL_COLUMNS)[number], string | number | null>;

/** BOS-4245: one hourly GitHub call count row. Never includes any token value; project_id is null for company-wide calls. */
export function githubCallRow(r: { hour: Date; projectId: string; tokenName: string; kind: string; result: string; count: number }): GithubCallRow {
  return {
    hour: r.hour.toISOString(),
    project_id: r.projectId || null,
    token_name: r.tokenName,
    kind: r.kind,
    result: r.result,
    count: r.count,
  };
}

/**
 * BOS-3957: one "Ready work running low" card's row. raised = when the gap was first seen; closed = when the gap was over;
 * card_closed = when the card itself was answered or withdrawn. builders lists each idle builder as "name = idleSince
 * (own N in Review)", so idle time and own-work-in-Review are readable per builder, not only in total.
 */
export function supplyCardRow(r: {
  id: string;
  companyId: string;
  startedAt: Date;
  metAt: Date | null;
  subjectRef: unknown;
  cardStatus: string | null;
  cardAnsweredAt: Date | null;
}): SupplyCardRow {
  const ref = (r.subjectRef && typeof r.subjectRef === "object" ? r.subjectRef : {}) as {
    demand?: unknown;
    supply?: unknown;
    inReview?: unknown;
    builders?: Array<{ name?: unknown; idleSince?: unknown; ownInReview?: unknown } | null>;
  };
  const demand = Array.isArray(ref.demand) ? ref.demand.filter((n): n is string => typeof n === "string") : [];
  const builders = (Array.isArray(ref.builders) ? ref.builders : [])
    .filter((b): b is { name: unknown; idleSince?: unknown; ownInReview?: unknown } => !!b && typeof b === "object")
    .map((b) => {
      const name = str(b.name) ?? "?";
      const since = str(b.idleSince);
      const own = typeof b.ownInReview === "number" ? b.ownInReview : null;
      return `${name} = ${since ?? ""} (own ${own ?? 0} in Review)`;
    })
    .join("; ");
  const outcome = r.cardStatus === "answered" ? "answered" : r.cardStatus === "withdrawn" ? "withdrawn" : r.metAt ? "closed" : "open";
  return {
    card_id: r.id,
    company_id: r.companyId,
    raised: r.startedAt.toISOString(),
    closed: iso(r.metAt),
    card_closed: iso(r.cardAnsweredAt),
    outcome,
    demand_count: demand.length,
    supply: typeof ref.supply === "number" ? ref.supply : null,
    in_review: typeof ref.inReview === "number" ? ref.inReview : null,
    builders: builders || null,
  };
}

/** One fall back row. The summary is left out: it repeats GitHub's words without the untrusted mark. */
export function tokenFallbackRow(r: { at: Date; detail: Record<string, unknown> | null }): Record<(typeof TOKEN_FALLBACK_COLUMNS)[number], string | number | null> {
  const d = r.detail ?? {};
  const said = str(d.said);
  return { at: r.at.toISOString(), call: str(d.what), status: typeof d.status === "number" && d.status > 0 ? d.status : null, words: said ? untrusted("GitHub", said) : null };
}

/** BOS-4266: one held ntfy push row. Owner-chat titles are kept for the CEO only so private chat lines don't leak to other agents. */
export function heldPushRow(
  r: { ticketId: string | null; at: Date; detail: Record<string, unknown> | null },
  opts: { includeChatTitle?: boolean } = {},
): Record<(typeof HELD_PUSH_COLUMNS)[number], string | null> {
  const d = r.detail ?? {};
  const source = str(d.source);
  const title = source === "chat_push" && !opts.includeChatTitle ? null : str(d.title);
  return {
    at: r.at.toISOString(),
    source,
    covering_kind: str(d.coveringKind),
    covering_card_id: str(d.coveringCardId),
    reason: str(d.reason),
    ticket_id: r.ticketId,
    title,
  };
}

/** A CSV cell, quoted when needed; a leading = + - @ is prefixed so a spreadsheet never reads it as a formula. */
const cell = (v: Cell) => {
  if (v === null) return "";
  let s = String(v);
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const csv = <C extends string>(cols: readonly C[], rows: Array<Record<C, Cell>>, note: string) =>
  [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n") + `\n# ${note}`;

export function registerMergeLineExport(server: Pick<McpServer, "registerTool">, db: Db, scope: Scope) {
  server.registerTool(
    "merge_line_records",
    {
      description:
        `Read-only export of your company's merge queue timeline (the rows BOS-769 records: approved, check queued/started/ended, hold started/ended, merged, and each server takeover: event "takeover" with the cause in by and the live commit in commit), oldest first. Returns ticket_id, at, event, hold, why, heldMs, check, passed, by, commit, with, files, note, action, rebuilds and reason for each row, and nothing else (why: a hold_started row's reason when hold is "train": slots_full, check_slots_full, update_hold, interrupted, queue_off, held_alone, behind_held_alone, or "other: text"; with and files: a train_clash row's clashing ticket ids and files, for a ticket held to land alone or sent back for a clash with main; note: a hold_started row's note, which for hold "turn" names the ticket that HAS the landing turn: the row's own ticket is only waiting behind it; action: a landing_turn row's taken, queued, ended or expired; rebuilds and reason: why a merge was rebuilt after main moved, or why an attempt failed; ci_wait_started and ci_wait_ended: a landing's wait for GitHub CI on its merge copy, with commit, and reason on the end row saying how it ended; ci_covered: a ticket in the merge queue that landed on the GitHub pass of the ticket in by, behind it, on that ticket's commit). since is an ISO date or time (e.g. 2026-11-08T21:22:00Z); optional until (exclusive), format json (default) or csv, and limit (default ${MERGE_LINE_EXPORT_DEFAULT}, at most ${MERGE_LINE_EXPORT_MAX}). If the answer was cut at the limit it says so; ask again with since set to the last row's at to carry on (rows at that exact moment repeat, so drop them). ` +
        `what: "check_jobs" exports the whole check line instead, by queue time: every check job (kind pre_review for agents' request_check, merge for the gate) with ticket_id, kind, scope, tree (the git tree hash it checked, BOS-3750), queued, started, finished, outcome, reused and ran_on ("company runner" or a check worker's name). A pass is reused only for the same tree, scope and command, so two jobs on one tree were the same code. Queue wait = started - queued; a job never started has started empty. A request_check answered by an earlier pass or by the ticket's job already in line is its own row with reused "passed" or "live" and no start or finish (its tree is empty). Since BOS-1923 a job that ran also has busy_at_start (slots busy on its machine when it started, itself not counted), ran ("quick" or "quick+full": whether the full check ran after the quick one), steps ("name=seconds" pairs in order, kept 14 days; a test step of a check run since BOS-4296 adds "/files=N", the test files it ran, and a related-test step skipped as too broad is "related_tests_(apps/server)=0/files=0/skipped") and squeeze ("file=result" pairs in order: pass, failed, no_answer or error, kept 14 days; BOS-4026), for passed and failed jobs alike. Carry on from the last row's queued. ` +
        `what: "cards" exports the merge and check cards instead, by raise time: card_id, ticket_id, card ("merge" or "check"), raised, first_rung and rung (the alert ladder's first and current rung: scrum_master, ceo or owner; a card that went straight to the owner, by design or from before the CEO-first routing, says owner for both), to_owner (when it reached the owner's queue, empty if never), outcome (open, answered, withdrawn), answer, answered_by ("owner", the settling agent's name, or "withdrawn"), closed and minutes (raised to closed). Carry on from the last row's raised. ` +
        `what: "supply_cards" (BOS-3957) exports the "Ready work running low" cards instead, by when the gap was first seen: card_id, company_id, raised, closed (when the gap was over), card_closed (when the card was answered or withdrawn, if either), outcome, demand_count, supply, in_review (tickets in Review at the time) and builders: each idle builder as "name = idleSince (own N in Review)", idleSince being their real wait start (their last run end), so idle time and own-work-in-Review are readable per builder. Carry on from the last row's raised. ` +
        `what: "github_calls" (BOS-4245) exports the server's hourly GitHub call counts (kept 90 days), oldest hour first: hour, project_id, token_name (secret name only, never a value), kind (push, branch_delete, rerun, cancel, read), result (ok, refused, rate_limited) and count. Carry on from the last row's hour. ` +
        `what: "token_fallbacks" (BOS-4598) exports each time the second account's token (GIT_CI_TOKEN) failed and Boss Man tried GIT_TOKEN instead, without reading it as a suspension (one row per distinct wording in 6 hours): at, call, status (empty when GitHub gave none) and words (GitHub's own, up to 200 characters, marked untrusted). Carry on from the last row's at. ` +
        `what: "held_pushes" (BOS-4266) exports each ntfy push held because an open owner card on the same ticket or an active known-cause hold (GitHub CI pause or shared gate-fault card) already covered its subject: at, source (notify_owner or chat_push), covering_kind (open_card, ci_pause or shared_gate_fault), covering_card_id, reason, ticket_id and title. Carry on from the last row's at.`,
      inputSchema: {
        since: z.string().min(8).max(40),
        until: z.string().min(8).max(40).optional(),
        format: z.enum(["json", "csv"]).optional(),
        limit: z.number().int().min(1).max(MERGE_LINE_EXPORT_MAX).optional(),
        what: z.enum(["merge_line", "check_jobs", "cards", "supply_cards", "github_calls", "token_fallbacks", "held_pushes"]).optional(),
      },
    },
    async ({ since, until, format, limit, what }) => {
      const from = new Date(since);
      const to = until ? new Date(until) : null;
      if (Number.isNaN(from.getTime())) return fail("since is not a date. Use ISO form, e.g. 2026-11-08T21:22:00Z.");
      if (to && Number.isNaN(to.getTime())) return fail("until is not a date. Use ISO form, e.g. 2026-11-12T00:00:00Z.");
      const max = limit ?? MERGE_LINE_EXPORT_DEFAULT;
      const activityRows = (kind: string) =>
        db
          .select({ ticketId: activity.ticketId, at: activity.at, detail: activity.detail })
          .from(activity)
          .where(and(eq(activity.companyId, scope.companyId), eq(activity.kind, kind), gte(activity.at, from), to ? lt(activity.at, to) : undefined))
          .orderBy(asc(activity.at), asc(activity.id))
          .limit(max + 1);
      if (what === "token_fallbacks") {
        const found = await activityRows(CI_TOKEN_FALLBACK_KIND);
        const cut = found.length > max;
        const rows = found.slice(0, max).map(tokenFallbackRow);
        const note = `${cut ? `Cut at ${max} rows; carry on with since=${rows[rows.length - 1]?.at}.` : `${rows.length} rows.`} ${UNTRUSTED_NOTE}`;
        if (format === "csv") return text(csv(TOKEN_FALLBACK_COLUMNS, rows, note));
        return text(JSON.stringify({ note, rows }));
      }
      if (what === "held_pushes") {
        const [me] = scope.agentId ? await db.select({ role: agents.role }).from(agents).where(eq(agents.id, scope.agentId)) : [];
        const includeChatTitle = me?.role === "ceo";
        const found = await activityRows(PUSH_HELD_KIND);
        const cut = found.length > max;
        const rows = found.slice(0, max).map((r) => heldPushRow(r, { includeChatTitle }));
        const note = cut ? `Cut at ${max} rows; carry on with since=${rows[rows.length - 1]?.at}.` : `${rows.length} rows.`;
        if (format === "csv") return text(csv(HELD_PUSH_COLUMNS, rows, note));
        return text(JSON.stringify({ note, rows }));
      }
      if (what === "cards") {
        const found = await db
          .select({ id: decisions.id, createdAt: decisions.createdAt, status: decisions.status, answer: decisions.answer, answeredAt: decisions.answeredAt, context: decisions.context })
          .from(decisions)
          .where(and(eq(decisions.companyId, scope.companyId), sql`${decisions.context}->>'type' = 'check_stuck'`, gte(decisions.createdAt, from), to ? lt(decisions.createdAt, to) : undefined))
          .orderBy(asc(decisions.createdAt), asc(decisions.id))
          .limit(max + 1);
        const cut = found.length > max;
        const rows = found.slice(0, max).map(cardRow);
        const note = cut ? `Cut at ${max} rows; carry on with since=${rows[rows.length - 1]?.raised}.` : `${rows.length} rows.`;
        if (format === "csv") return text(csv(CARD_COLUMNS, rows, note));
        return text(JSON.stringify({ note, rows }));
      }
      if (what === "github_calls") {
        const found = await db
          .select({
            hour: githubCallCounts.hour,
            projectId: githubCallCounts.projectId,
            tokenName: githubCallCounts.tokenName,
            kind: githubCallCounts.kind,
            result: githubCallCounts.result,
            count: githubCallCounts.count,
          })
          .from(githubCallCounts)
          .where(and(eq(githubCallCounts.companyId, scope.companyId), gte(githubCallCounts.hour, from), to ? lt(githubCallCounts.hour, to) : undefined))
          .orderBy(asc(githubCallCounts.hour), asc(githubCallCounts.projectId), asc(githubCallCounts.tokenName), asc(githubCallCounts.kind), asc(githubCallCounts.result))
          .limit(max + 1);
        const cut = found.length > max;
        const rows = found.slice(0, max).map(githubCallRow);
        const note = cut ? `Cut at ${max} rows; carry on with since=${rows[rows.length - 1]?.hour}.` : `${rows.length} rows.`;
        if (format === "csv") return text(csv(GITHUB_CALL_COLUMNS, rows, note));
        return text(JSON.stringify({ note, rows }));
      }
      if (what === "supply_cards") {
        const found = await db
          .select({
            id: expectations.id,
            companyId: expectations.companyId,
            startedAt: expectations.startedAt,
            metAt: expectations.metAt,
            subjectRef: expectations.subjectRef,
            cardStatus: decisions.status,
            cardAnsweredAt: decisions.answeredAt,
          })
          .from(expectations)
          .leftJoin(decisions, eq(decisions.id, expectations.faultId))
          .where(and(eq(expectations.companyId, scope.companyId), eq(expectations.kind, "ready-supply-low"), gte(expectations.startedAt, from), to ? lt(expectations.startedAt, to) : undefined))
          .orderBy(asc(expectations.startedAt), asc(expectations.id))
          .limit(max + 1);
        const cut = found.length > max;
        const rows = found.slice(0, max).map(supplyCardRow);
        const note = cut ? `Cut at ${max} rows; carry on with since=${rows[rows.length - 1]?.raised}.` : `${rows.length} rows.`;
        if (format === "csv") return text(csv(SUPPLY_CARD_COLUMNS, rows, note));
        return text(JSON.stringify({ note, rows }));
      }
      if (what === "check_jobs") {
        const jobs = await db
          .select({ id: checkJobs.id, ticketId: checkJobs.ticketId, kind: checkJobs.kind, scope: checkJobs.scope, tree: checkJobs.tree, state: checkJobs.state, queuedAt: checkJobs.queuedAt, startedAt: checkJobs.startedAt, endedAt: checkJobs.endedAt, workerId: checkJobs.workerId, worker: checkWorkers.name, busyAtStart: checkJobs.busyAtStart, stages: checkJobs.stages, squeeze: checkJobs.squeeze, ranFull: checkJobs.ranFull, reason: checkJobs.reason })
          .from(checkJobs)
          .leftJoin(checkWorkers, eq(checkWorkers.id, checkJobs.workerId))
          .where(and(eq(checkJobs.companyId, scope.companyId), gte(checkJobs.queuedAt, from), to ? lt(checkJobs.queuedAt, to) : undefined))
          .orderBy(asc(checkJobs.queuedAt), asc(checkJobs.id))
          .limit(max + 1);
        // Each source is fetched up to max + 1, so the first max of the merged, time-sorted list are exact. ISO strings sort as times.
        const reused = await activityRows(CHECK_REUSED_KIND);
        // BOS-3710: repeats per ticket, from the same rows (earlier passed pre-review jobs of that ticket).
        const repeats = repeatsFor(jobs);
        const found = [
          ...jobs.map((j) => jobRow(j, repeats.get(j.id) ?? 0)),
          ...reused.map((r) => reusedRow(r, 1)),
        ].sort((a, b) => (a.queued! < b.queued! ? -1 : a.queued! > b.queued! ? 1 : 0));
        const cut = found.length > max;
        const rows = found.slice(0, max);
        const note = cut ? `Cut at ${max} rows; carry on with since=${rows[rows.length - 1]?.queued}.` : `${rows.length} rows.`;
        if (format === "csv") return text(csv(CHECK_JOB_COLUMNS, rows, note));
        return text(JSON.stringify({ note, rows }));
      }
      const found = await activityRows(MERGE_LINE_KIND);
      const cut = found.length > max;
      const rows = found.slice(0, max).map(exportRow);
      const note = cut ? `Cut at ${max} rows; carry on with since=${rows[rows.length - 1]?.at}.` : `${rows.length} rows.`;
      if (format === "csv") return text(csv(MERGE_LINE_COLUMNS, rows, note));
      return text(JSON.stringify({ note, rows }));
    },
  );
}
