// Review holds (BOS-808): a reviewer passes the work but asks that it not merge yet. The review slot stays
// approved (so nothing re-asks for a review); the hold is a separate fact that every path into a merge checks,
// that the sweeps and the watchdog skip, and that the board shows as "Held". It ends by release (the normal
// approve path runs next) or cancel (the reviewer's pass is withdrawn and the work is reviewed again).
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { deploysNothing, ticketRef, touchesRunnerCode } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, checkJobs, checkResults, companies, decisions, projects, reviewHolds, reviewHoldWaits, reviewRequests, ticketDependencies, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { PREFLIGHT_DEFERRED_KIND, PREFLIGHT_KIND, PREFLIGHT_NA_KIND, PREFLIGHT_STARTED_KIND } from "./ci-preflight.js";
import { CI_TIMING } from "./ci-publish.js";
import { goLiveWaitOf } from "./go-live-wait.js";
import { inQueueOrder, STANDING_GATE_FAULT, standingProjectGateFault } from "./gate-fault-hold.js";
import { mainCiFailures } from "./main-ci.js";
import { releaseWindowHold } from "./release-window.js";
import { openSignoffCard } from "./signoff.js";
import { reviewHoldKey, type DetectedFault } from "./stuck-ledger-detectors.js";
import { openHoldingCard, ticketBlockerFinished } from "./ticket-links.js";
import { checkTimedOutForSlot } from "./check-slot-wait.js";

export type ReviewHold = typeof reviewHolds.$inferSelect;
export const HOLD_WAKE_REASON = "review hold ready";

/** What a hold waits on, as the caller names it: a ticket or a decision by id. */
export type HoldWaitInput = { ticketId: string } | { decisionId: string };

export type HoldWaitView = { kind: "ticket" | "decision"; id: string; label: string; closed: boolean };
export type HoldView = {
  id: string;
  ticketId: string;
  reason: string;
  reviewerAgentId: string | null;
  reviewer: string | null;
  releaseAt: string | null;
  createdAt: string;
  waits: HoldWaitView[];
  /** Every wait has closed, or the date has come: the reviewer has been (or is about to be) asked to re-check. */
  ready: boolean;
  /** BOS-2870: when Boss Man first asked the holder to release it (the wait was seen done then); null until then. */
  readySince: string | null;
  /** One line for a badge: "waits on BOS-12 / until 19 Nov". */
  label: string;
  /** Boss Man placed it (BOS-1173): no reviewer re-checks it; it releases itself once what it waits on is merged and live. */
  system: boolean;
};

/** The ticket's open hold, if any. */
export async function openHold(db: Db, ticketId: string): Promise<ReviewHold | null> {
  const [h] = await db.select().from(reviewHolds).where(and(eq(reviewHolds.ticketId, ticketId), eq(reviewHolds.status, "open")));
  return h ?? null;
}

/** Which of these tickets have an open hold. */
export async function heldTicketIds(db: Db, ticketIds?: string[]): Promise<Set<string>> {
  if (ticketIds && !ticketIds.length) return new Set();
  const rows = await db.select({ ticketId: reviewHolds.ticketId }).from(reviewHolds).where(and(eq(reviewHolds.status, "open"), ticketIds ? inArray(reviewHolds.ticketId, ticketIds) : undefined));
  return new Set(rows.map((r) => r.ticketId));
}

const shortDate = (d: Date) => `${d.getUTCDate()} ${d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })}`;

/** Creates the hold for a ticket. One open hold per ticket: a second is refused by the caller and the unique index. */
export async function createHold(
  db: Db,
  input: { ticketId: string; reviewRequestId: string | null; reviewerAgentId: string | null; reason: string; releaseAt: Date | null; waits: HoldWaitInput[] },
): Promise<ReviewHold> {
  const [h] = await db
    .insert(reviewHolds)
    .values({ ticketId: input.ticketId, reviewRequestId: input.reviewRequestId, reviewerAgentId: input.reviewerAgentId, reason: input.reason, releaseAt: input.releaseAt })
    .returning();
  if (input.waits.length) {
    await db.insert(reviewHoldWaits).values(input.waits.map((w) => ({ holdId: h!.id, blockerTicketId: "ticketId" in w ? w.ticketId : null, blockerDecisionId: "decisionId" in w ? w.decisionId : null })));
  }
  return h!;
}

/** Closes any open hold without touching the review rows: the round it belonged to is over. */
export async function endHolds(db: Db, ticketId: string, by: string): Promise<void> {
  await db.update(reviewHolds).set({ status: "cancelled", closedBy: by, closedAt: new Date() }).where(and(eq(reviewHolds.ticketId, ticketId), eq(reviewHolds.status, "open")));
}

/** Ends the hold. `released` keeps the review's pass; `cancelled` puts the reviewer's slot back to pending. */
export async function closeHold(db: Db, hold: ReviewHold, how: "released" | "cancelled", by: string): Promise<boolean> {
  const closed = await db.update(reviewHolds).set({ status: how, closedBy: by, closedAt: new Date() }).where(and(eq(reviewHolds.id, hold.id), eq(reviewHolds.status, "open"))).returning({ id: reviewHolds.id });
  if (!closed.length) return false;
  if (how === "cancelled" && hold.reviewRequestId) {
    await db.update(reviewRequests).set({ status: "pending", decidedAt: null, createdAt: new Date() }).where(and(eq(reviewRequests.id, hold.reviewRequestId), eq(reviewRequests.status, "approved")));
  }
  return true;
}

type WaitRow = { kind: "ticket" | "decision"; id: string; label: string; closed: boolean };

async function waitsOf(db: Db, holdId: string): Promise<WaitRow[]> {
  const rows = await db.select().from(reviewHoldWaits).where(eq(reviewHoldWaits.holdId, holdId));
  const out: WaitRow[] = [];
  for (const r of rows) {
    if (r.blockerTicketId) {
      const [t] = await db.select({ number: tickets.number, title: tickets.title, prefix: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(eq(tickets.id, r.blockerTicketId));
      // The same test the release uses (releaseReadyHolds), so the view and the release can't disagree.
      out.push({ kind: "ticket", id: r.blockerTicketId, label: (t && ticketRef(t.prefix, t.number)) || t?.title || r.blockerTicketId, closed: await ticketInForce(db, r.blockerTicketId) });
    } else if (r.blockerDecisionId) {
      const [d] = await db.select({ status: decisions.status, question: decisions.question, standing: sql<boolean>`coalesce(${STANDING_GATE_FAULT}, false)` }).from(decisions).where(eq(decisions.id, r.blockerDecisionId));
      out.push({ kind: "decision", id: r.blockerDecisionId, label: d ? `decision "${d.question.slice(0, 40)}"` : "a decision", closed: !d || (d.status !== "open" && !d.standing) });
    }
  }
  return out;
}

/** Whether the hold's condition is met: every wait closed (when there are any), or the date has come. */
export function holdReady(hold: Pick<ReviewHold, "releaseAt">, waits: Array<{ closed: boolean }>, now: Date): boolean {
  const waitsDone = waits.length > 0 && waits.every((w) => w.closed);
  const dateCame = !!hold.releaseAt && hold.releaseAt.getTime() <= now.getTime();
  return waitsDone || dateCame;
}

/** The hold as the board, the ticket page and the review tool show it. */
export async function holdView(db: Db, ticketId: string, now: Date = new Date()): Promise<HoldView | null> {
  const h = await openHold(db, ticketId);
  if (!h) return null;
  const waits = await waitsOf(db, h.id);
  const [reviewer] = h.reviewerAgentId ? await db.select({ name: agents.name }).from(agents).where(eq(agents.id, h.reviewerAgentId)) : [];
  const open = waits.filter((w) => !w.closed).map((w) => w.label);
  const system = !h.reviewerAgentId && !h.reviewRequestId;
  const checking = system ? await pendingOwnCheck(db, ticketId) : null;
  const window = system ? await releaseWindowHold(db, ticketId, now) : null;
  const parts = [checking ? (checking.github ? GITHUB_WAIT_LABEL : CHECK_WAIT_LABEL) : "", window?.label ?? "", open.length ? `waits on ${open.join(", ")}` : "", h.releaseAt ? `until ${shortDate(h.releaseAt)}` : ""].filter(Boolean);
  return {
    id: h.id,
    ticketId,
    reason: h.reason,
    reviewerAgentId: h.reviewerAgentId,
    reviewer: reviewer?.name ?? null,
    releaseAt: h.releaseAt?.toISOString() ?? null,
    createdAt: h.createdAt.toISOString(),
    waits,
    ready: holdReady(h, waits, now),
    readySince: h.wokenAt?.toISOString() ?? null,
    label: parts.join(" / ") || "ready to re-check",
    system,
  };
}

/**
 * Whether a merge waiting on this ticket may go on (BOS-1173). A ticket marked as fixing the merge check must be in
 * force: closed without merging, or merged and running (on the server, and on the runners for runner code: a fix
 * the gate's runner doesn't run yet fixes nothing). A fix whose merge changed only tests, docs or CI (deploysNothing,
 * BOS-1609) is in force once it is on main: the gate reads those from the tree it checks, and no deploy ever carries
 * them, so waiting for one held every merge on it until the owner's next update. An unknown file list still waits.
 * Any other ticket is a plain ordering link: finished as the link says (merged, or done; ticketBlockerFinished,
 * BOS-989), with no wait for a deploy.
 */
export async function ticketInForce(db: Db, ticketId: string, until: "merged" | "done" = "merged"): Promise<boolean> {
  const [b] = await db.select({ companyId: tickets.companyId, state: tickets.systemState, mergeCommit: tickets.mergeCommit, touchesRunner: tickets.touchesRunner, liveMarkedAt: tickets.liveMarkedAt, fixesMergeCheck: tickets.fixesMergeCheck, deploysNothing: tickets.deploysNothing, diffFiles: tickets.diffFiles }).from(tickets).where(eq(tickets.id, ticketId));
  if (!b) return true;
  if (!b.fixesMergeCheck) return ticketBlockerFinished({ ticketState: b.state, mergeCommit: b.mergeCommit, until });
  if (!b.mergeCommit) return b.state === "done";
  // The flags as today's rules read the merge's files (BOS-1694): a fix merged before BOS-1693 kept touchesRunner true
  // for runner tests, so whatever waited on it waited for a runner rebuild that changes nothing. land() stores the
  // files just before it merges; an empty list (none kept) or one cut at 2000 is unknown, and the stored flags stand.
  const files = b.diffFiles.length && b.diffFiles.length < 2000 ? b.diffFiles : null;
  if (files ? deploysNothing(files) : b.deploysNothing === true) return true;
  return (await goLiveWaitOf(db, files ? { ...b, touchesRunner: touchesRunnerCode(files) } : b)) === null;
}

/** A change every red covers (R40): CI config, or a file at the repo root (lockfile, package.json, tsconfig). */
const touchesEveryRed = (p: string) => p.startsWith(".github/") || !p.includes("/");

/** Whether a ticket's files touch a red's scope (R40). Null files (none kept, or cut at 2000) count as touching it. */
export function touchesScope(files: string[] | null, scope: string[]): boolean {
  if (!files) return true;
  return files.some((p) => touchesEveryRed(p) || scope.some((s) => (s.endsWith("/") ? p.startsWith(s) : p === s)));
}

/** A ticket's stored diff files (set at approve and at land), or null when unknown. */
export async function knownDiffFiles(db: Db, ticketId: string): Promise<string[] | null> {
  const [r] = await db.select({ files: tickets.diffFiles }).from(tickets).where(eq(tickets.id, ticketId));
  return r && r.files.length && r.files.length < 2000 ? r.files : null;
}

/**
 * The scope of a GitHub-only red this fix ticket is for (R40, BOS-1685): the union of the scopes of the project's open
 * main-CI failures filed on it. Null (holds every merge, as before R40) when the ticket isn't a main-CI watcher ticket,
 * any of its failures has an unknown scope, or the gate's own check of main is red too: then it isn't GitHub-only.
 */
export async function githubOnlyScope(db: Db, projectId: string, fixId: string): Promise<string[] | null> {
  const [p] = await db.select({ s: projects.mainState }).from(projects).where(eq(projects.id, projectId));
  if (!p || p.s === "red") return null;
  const reds = (await mainCiFailures(db, projectId)).filter((o) => o.ticketId === fixId);
  if (!reds.length || reds.some((r) => !r.scope?.length)) return null;
  return [...new Set(reds.flatMap((r) => r.scope!))].sort();
}

/** Whether ticket `t` waits on merge-check fix `fixId` (R40): always, unless the fix is for a GitHub-only red `t` doesn't touch. */
export async function waitsOnFix(db: Db, t: { id: string; projectId: string }, fixId: string): Promise<boolean> {
  const scope = await githubOnlyScope(db, t.projectId, fixId);
  return !scope || touchesScope(await knownDiffFiles(db, t.id), scope);
}

/**
 * What an approved ticket's merge waits on before any check runs (BOS-1173, DR-053): its own waits-on links to
 * tickets not yet in force, and any other open ticket in the project marked as fixing the merge check. A ticket
 * marked that way never waits on another such ticket: it is the fix, and its own check must run. A fix for a
 * GitHub-only red holds only the tickets that touch the red (R40, waitsOnFix); a waits-on link always holds.
 */
export async function mergeWaits(db: Db, t: { id: string; projectId: string; fixesMergeCheck: boolean }): Promise<string[]> {
  const linked = await db
    .select({ id: ticketDependencies.blockerTicketId, until: ticketDependencies.until })
    .from(ticketDependencies)
    .where(and(eq(ticketDependencies.blockedTicketId, t.id), isNotNull(ticketDependencies.blockerTicketId)));
  // BOS-4565: a ticket's own after-merge check (checksTicketId = t.id) can't finish before t merges, so never hold t's merge on it.
  const ownChecks = linked.length
    ? (
        await db
          .select({ id: tickets.id })
          .from(tickets)
          .where(and(inArray(tickets.id, linked.map((l) => l.id!)), eq(tickets.checksTicketId, t.id)))
      ).map((r) => r.id)
    : [];
  const holding = await holdingFixes(db, t);
  const waits = [...linked.filter((l) => !ownChecks.includes(l.id!)).map((l) => ({ id: l.id!, until: l.until === "done" ? ("done" as const) : ("merged" as const) })), ...holding.map((id) => ({ id, until: "merged" as const }))].filter((w) => w.id !== t.id);
  const out: string[] = [];
  for (const w of waits) if (!out.includes(w.id) && !(await ticketInForce(db, w.id, w.until))) out.push(w.id);
  return out;
}

/** The other open tickets of the project marked as fixing the merge check that `t` waits on (R40 scope applied). A fix never waits on another. */
async function holdingFixes(db: Db, t: { id: string; projectId: string; fixesMergeCheck: boolean }): Promise<string[]> {
  if (t.fixesMergeCheck) return [];
  const gate = await db
    .select({ id: tickets.id })
    .from(tickets)
    .where(and(eq(tickets.projectId, t.projectId), eq(tickets.fixesMergeCheck, true), ne(tickets.id, t.id), ne(tickets.systemState, "done")));
  const holding: string[] = [];
  for (const g of gate) if (await waitsOnFix(db, t, g.id)) holding.push(g.id);
  return holding;
}

/**
 * BOS-4231: the open merge-check fixes (fixesMergeCheck, not yet merged and live) the ticket waits on, as "BOS-n" references.
 * GitHub's CI before review pushes through the same account as the merge gate, so while the gate is known broken it is held
 * on these too (ci-preflight). Only these fixes: the ticket's own waits-on links order its merge, not its CI. Empty: nothing holds it.
 */
export async function openMergeFixRefs(db: Db, ticketId: string): Promise<string[]> {
  const [t] = await db.select({ id: tickets.id, projectId: tickets.projectId, fixesMergeCheck: tickets.fixesMergeCheck }).from(tickets).where(eq(tickets.id, ticketId));
  if (!t) return [];
  const open: string[] = [];
  for (const id of await holdingFixes(db, t)) if (!(await ticketInForce(db, id))) open.push(id);
  if (!open.length) return [];
  const rows = await db.select({ id: tickets.id, number: tickets.number, prefix: companies.ticketPrefix, title: tickets.title }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(inArray(tickets.id, open));
  return rows.map((r) => ticketRef(r.prefix, r.number) ?? r.title).sort();
}

/** The wording a hold on the ticket's own quick check shows (BOS-2303). */
export const CHECK_WAIT_LABEL = "waits for its quick check";

/**
 * BOS-2303 (BOS-2283 P6): the ticket's newest quick check (pre_review) while it is queued or running and no quick check of
 * that commit has passed yet. An approval that comes now waits for it, so no merge copy goes to GitHub with code
 * nobody has checked once. BOS-2285 merged 54 s into its first check, whose failure GitHub then found first.
 * A re-run of a commit that already passed holds nothing. Null: nothing to wait for.
 */
export async function pendingQuickCheck(db: Db, ticketId: string): Promise<{ id: string; commit: string; state: string } | null> {
  const [last] = await db.select({ id: checkJobs.id, commit: checkJobs.commit, state: checkJobs.state }).from(checkJobs).where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "pre_review"))).orderBy(desc(checkJobs.queuedAt)).limit(1);
  if (!last || (last.state !== "queued" && last.state !== "running")) return null;
  const [passed] = await db.select({ id: checkJobs.id }).from(checkJobs).where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "pre_review"), eq(checkJobs.commit, last.commit), eq(checkJobs.state, "passed"))).limit(1);
  return passed ? null : last;
}

/** The wording a hold on the ticket's own GitHub CI before review shows (BOS-3118). */
export const GITHUB_WAIT_LABEL = "waits for its GitHub CI before review";

/**
 * A started pre-review run with no result after this long was lost (a restart whose recovery found no runner): it no longer
 * holds a merge. The run's own wait gives up at CI_TIMING.ceilingMs; the rest covers the prepare, the push and the queue.
 */
export const PREFLIGHT_HOLD_MAX_MS = CI_TIMING.ceilingMs + 30 * 60_000;

/**
 * BOS-3118: the ticket's GitHub CI before review (ci-preflight) has started and not yet ended. Both it and the merge's CI
 * push to the one bossman-ci/<ticket> branch, and ci.yml cancels the older run on a branch when a newer one starts: a merge
 * started now would cancel this run (read as a failure, which sent the ticket back and dropped its approval on BOS-3113),
 * and this run's clean-up would then delete the merge's branch. An approval that comes now waits for the run to end.
 * BOS-3118 option (c), DR-081: holding the merge (as for the quick check, BOS-2303) keeps one writer on the branch with
 * server code only. Not (a) "superseded by our own push isn't a failure": the clean-up would still delete the merge's
 * branch. Not (b) separate branch names: that is the runner's ciBranchFor, so an un-rebuilt runner keeps the clash.
 */
export async function pendingPreflight(db: Db, ticketId: string, now: Date = new Date()): Promise<{ id: string; commit: string; at: Date } | null> {
  const [started] = await db.select({ id: checkResults.id, sha: checkResults.sha, at: checkResults.at }).from(checkResults).where(and(eq(checkResults.ticketId, ticketId), eq(checkResults.kind, PREFLIGHT_STARTED_KIND))).orderBy(desc(checkResults.at)).limit(1);
  if (!started?.sha || now.getTime() - started.at.getTime() > PREFLIGHT_HOLD_MAX_MS) return null;
  const [ended] = await db
    .select({ at: checkResults.at })
    .from(checkResults)
    .where(
      and(
        eq(checkResults.ticketId, ticketId),
        or(
          and(eq(checkResults.kind, PREFLIGHT_KIND), eq(checkResults.sha, started.sha)),
          inArray(checkResults.kind, [PREFLIGHT_NA_KIND, PREFLIGHT_DEFERRED_KIND]),
        ),
      ),
    )
    .orderBy(desc(checkResults.at))
    .limit(1);
  // BOS-4243: a result row ends the wait, and so does the "not applicable" row a change of the project's GitHub CI setting writes.
  // BOS-4231: a deferral newer than the start ended it too (no run is going while it is held; a retry writes a newer start).
  // BOS-4423: not-applicable and deferral rows on a newer commit also cancel the older queued push without writing a row on started.sha (matching recover()).
  if (ended && ended.at >= started.at) return null;
  return { id: started.id, commit: started.sha, at: started.at };
}

/** The ticket's own check an approval waits for (BOS-2303, BOS-3118): its quick check first, then its GitHub CI before review. */
export async function pendingOwnCheck(db: Db, ticketId: string): Promise<{ id: string; commit: string; github: boolean } | null> {
  const quick = await pendingQuickCheck(db, ticketId);
  if (quick) return { id: quick.id, commit: quick.commit, github: false };
  const gh = await pendingPreflight(db, ticketId);
  return gh ? { ...gh, github: true } : null;
}

/**
 * BOS-2303: the ticket's newest quick check of `head` failed, and no quick check of that commit passed. The merge sends
 * the ticket back instead of building a merge copy. Only for the branch head: a failure on code the author has since
 * replaced says nothing about what would merge (the gate's own check covers that).
 */
export async function failedQuickCheck(db: Db, ticketId: string, head: string): Promise<{ id: string; commit: string; reason: string | null; logTail: string | null } | null> {
  const jobs = await db.select({ id: checkJobs.id, state: checkJobs.state, reason: checkJobs.reason, logTail: checkJobs.logTail, commit: checkJobs.commit, exitCode: checkJobs.exitCode }).from(checkJobs).where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "pre_review"), eq(checkJobs.commit, head))).orderBy(desc(checkJobs.queuedAt));
  if (!jobs.length || jobs[0]!.state !== "failed" || jobs.some((j) => j.state === "passed")) return null;
  const last = jobs[0]!;
  // BOS-4902: a check that only gave up waiting for a slot never ran, so nothing in the code failed and there is nothing to send back.
  if (checkTimedOutForSlot({ exitCode: last.exitCode, output: last.logTail ?? "" })) return null;
  return last;
}

/** One thing that holds an approved ticket's merge (DR-061 Q2b). */
export type MergeHold =
  | { kind: "signoff"; id: string }
  | { kind: "hold"; id: string }
  | { kind: "card"; id: string }
  /** `github` (BOS-3118): the check still going is the GitHub CI before review, not the quick check. */
  | { kind: "check"; id: string; commit: string; github?: boolean }
  | { kind: "waits"; ids: string[] }
  /** BOS-4262: a project-wide gate fault (e.g. refused push) holds the merge queue under one shared-fault card. */
  | { kind: "gate_fault"; id: string }
  /** BOS-3211 / BOS-4157: the project's release window is open and the ticket changes workflow files or the docs-check line in CHANGELOG.md. */
  | { kind: "release_window"; label: string; closesBy: string; because: "workflows" | "docs_record" };

/**
 * Everything that holds this ticket's merge, in the order the merge paths refuse it (DR-061 Q2b): the owner's open
 * sign-off card, a reviewer's or Boss Man's open hold, an open card that holds the merge (holdsMergeSql), the ticket's own
 * quick check still queued or running (pendingQuickCheck, BOS-2303), waits on tickets not yet in force (mergeWaits),
 * a project-wide shared gate fault (BOS-4262), and a release window. Empty: nothing holds it. A read only: it records nothing and raises nothing.
 * The one answer startLanding, land, approvedAndWaiting, the unmerged-approvals sweep and the Merge queue use.
 */
export async function mergeHolds(db: Db, ticketId: string, opts?: { bypassFaultCardId?: string }): Promise<MergeHold[]> {
  const out: MergeHold[] = [];
  const signoff = await openSignoffCard(db, ticketId);
  if (signoff) out.push({ kind: "signoff", id: signoff });
  const hold = await openHold(db, ticketId);
  const [t] = await db.select({ id: tickets.id, companyId: tickets.companyId, projectId: tickets.projectId, fixesMergeCheck: tickets.fixesMergeCheck }).from(tickets).where(eq(tickets.id, ticketId));
  if (hold) {
    let bypass = false;
    if (t && opts?.bypassFaultCardId && !hold.reviewerAgentId && !hold.reviewRequestId && !hold.releaseAt) bypass = await onlyHeldOnFault(db, hold.id, t, opts.bypassFaultCardId);
    if (!bypass) out.push({ kind: "hold", id: hold.id });
  }
  const card = await openHoldingCard(db, ticketId);
  if (card) out.push({ kind: "card", id: card });
  const check = await pendingOwnCheck(db, ticketId);
  if (check) out.push({ kind: "check", id: check.id, commit: check.commit, ...(check.github ? { github: true } : {}) });
  if (t) {
    const ids = await mergeWaits(db, t);
    if (ids.length) out.push({ kind: "waits", ids });
    const fault = await standingProjectGateFault(db, t.companyId, t.projectId);
    if (fault && fault.id !== opts?.bypassFaultCardId) out.push({ kind: "gate_fault", id: fault.id });
  }
  const window = await releaseWindowHold(db, ticketId);
  if (window) out.push({ kind: "release_window", label: window.label, closesBy: window.closesBy, because: window.because });
  return out;
}

/**
 * BOS-4262: whether this gate-fault card is all that still holds Boss Man's own hold, so its probe may merge the ticket. A
 * closed card and a finished ticket wait no longer hold, but stay listed because the release skips a hold the card keeps.
 */
async function onlyHeldOnFault(db: Db, holdId: string, t: { id: string; projectId: string; fixesMergeCheck: boolean }, cardId: string): Promise<boolean> {
  const waits = await db.select({ ticket: reviewHoldWaits.blockerTicketId, decision: reviewHoldWaits.blockerDecisionId }).from(reviewHoldWaits).where(eq(reviewHoldWaits.holdId, holdId));
  const cards = waits.flatMap((w) => (w.decision ? [w.decision] : []));
  if (!cards.includes(cardId)) return false;
  const others = cards.filter((id) => id !== cardId);
  if (others.length && (await db.select({ id: decisions.id }).from(decisions).where(and(inArray(decisions.id, others), or(eq(decisions.status, "open"), STANDING_GATE_FAULT)))).length) return false;
  return (await systemHoldWaits(db, t, waits.flatMap((w) => (w.ticket ? [w.ticket] : [])))).length === 0;
}

/**
 * Puts an approved ticket in "Passed, held" on these tickets (BOS-1173): Boss Man's own hold, with no reviewer and
 * no review row, so no one is asked to re-check. An open system hold gains any wait it lacks; a reviewer's hold is
 * left alone (it already holds every merge path). Returns the hold, and whether anything was new.
 */
export async function ensureSystemHold(db: Db, ticketId: string, blockerIds: string[], reason: string): Promise<{ hold: ReviewHold; added: boolean }> {
  const open = await openHold(db, ticketId);
  if (open) {
    if (open.reviewerAgentId || open.reviewRequestId) return { hold: open, added: false };
    return { hold: open, added: await setSystemWaits(db, open.id, blockerIds, false) };
  }
  return { hold: await createHold(db, { ticketId, reviewRequestId: null, reviewerAgentId: null, reason, releaseAt: null, waits: blockerIds.map((id) => ({ ticketId: id })) }), added: true };
}

/**
 * BOS-4238: puts an approved ticket in "Passed, held" until `until`, while GitHub CI is paused (the second account's token was
 * refused as suspended, blocked or revoked; ci-token-pause.ts). Boss Man's own hold, with no reviewer, no review row and no
 * waits: releaseReadyHolds starts the merge again once the date has come (or earlier, when a new token ends the pause and
 * moves the date to now). A reviewer's open hold already holds every merge path and is left alone. Returns whether it was new.
 */
export async function ensurePauseHold(db: Db, ticketId: string, until: Date, reason: string): Promise<{ hold: ReviewHold; added: boolean }> {
  const open = await openHold(db, ticketId);
  if (!open) return { hold: await createHold(db, { ticketId, reviewRequestId: null, reviewerAgentId: null, reason, releaseAt: until, waits: [] }), added: true };
  if (open.reviewerAgentId || open.reviewRequestId) return { hold: open, added: false };
  // Boss Man's own hold for something else (a wait on a ticket, its quick check): it also keeps the date, so the merge isn't started early.
  if (open.releaseAt && open.releaseAt.getTime() >= until.getTime()) return { hold: open, added: false };
  const [h] = await db.update(reviewHolds).set({ releaseAt: until }).where(eq(reviewHolds.id, open.id)).returning();
  return { hold: h ?? open, added: false };
}

/**
 * BOS-4238: ends the date ensurePauseHold gave Boss Man's own open holds (those with no reviewer and no review row), for one
 * company or, with no id, every company: the pause is over, or the project's GitHub CI setting moved away from "Every merge". Only the date goes: a hold
 * that also waits on a ticket keeps that wait, and one with nothing else left is released by releaseReadyHolds. No other
 * system hold sets a date, so every dated one is a pause's (even one that began as a hold for something else). Returns the count.
 */
export async function clearPauseDates(db: Db, companyId?: string, projectId?: string): Promise<number> {
  // BOS-4243: with a project id only that project's tickets lose the date (its GitHub CI setting moved off "every merge").
  const mine = projectId ? db.select({ id: tickets.id }).from(tickets).where(eq(tickets.projectId, projectId)) : companyId ? db.select({ id: tickets.id }).from(tickets).where(eq(tickets.companyId, companyId)) : null;
  const rows = await db
    .update(reviewHolds)
    .set({ releaseAt: null })
    .where(and(eq(reviewHolds.status, "open"), isNull(reviewHolds.reviewerAgentId), isNull(reviewHolds.reviewRequestId), isNotNull(reviewHolds.releaseAt), mine ? inArray(reviewHolds.ticketId, mine) : undefined))
    .returning({ id: reviewHolds.id });
  return rows.length;
}

/**
 * BOS-3247: puts an approved ticket in "Passed, held" on a stuck-work fault's card instead of sending it back. Boss Man's own
 * hold, with no reviewer: it ends when the card is no longer open (closed by its cause going, answered, or "Not a fault"; a
 * standing gate-fault card ends it only when a push clears it), and releaseReadyHolds then starts the merge again on the unchanged head. A reviewer's open hold already holds every merge path and
 * is left alone. Returns whether the wait was new.
 */
export async function ensureFaultHold(db: Db, ticketId: string, decisionId: string, reason: string): Promise<{ hold: ReviewHold; added: boolean }> {
  let open = await openHold(db, ticketId);
  if (!open) {
    try {
      // One transaction, so a caller that loses to the one-open-hold index then finds the winner's wait too.
      return { hold: await db.transaction((tx) => createHold(tx as unknown as Db, { ticketId, reviewRequestId: null, reviewerAgentId: null, reason, releaseAt: null, waits: [{ decisionId }] })), added: true };
    } catch (err) {
      open = await openHold(db, ticketId);
      if (!open) throw err;
    }
  }
  if (open.reviewerAgentId || open.reviewRequestId) return { hold: open, added: false };
  const [have] = await db.select({ id: reviewHoldWaits.id }).from(reviewHoldWaits).where(and(eq(reviewHoldWaits.holdId, open.id), eq(reviewHoldWaits.blockerDecisionId, decisionId))).limit(1);
  if (have) return { hold: open, added: false };
  await db.insert(reviewHoldWaits).values({ holdId: open.id, blockerDecisionId: decisionId });
  return { hold: open, added: true };
}

/**
 * Adds the waits a system hold lacks; with `prune`, also drops the stored ones not named (BOS-1694), so the board's
 * "waits on" names only what the merge still waits for. Only the release prunes: it alone works out the full list
 * (systemHoldWaits). Returns whether a wait was added.
 */
async function setSystemWaits(db: Db, holdId: string, blockerIds: string[], prune: boolean): Promise<boolean> {
  const have = (await db.select({ id: reviewHoldWaits.blockerTicketId }).from(reviewHoldWaits).where(and(eq(reviewHoldWaits.holdId, holdId), isNotNull(reviewHoldWaits.blockerTicketId)))).map((w) => w.id!);
  const gone = prune ? have.filter((id) => !blockerIds.includes(id)) : [];
  if (gone.length) await db.delete(reviewHoldWaits).where(and(eq(reviewHoldWaits.holdId, holdId), inArray(reviewHoldWaits.blockerTicketId, gone)));
  const missing = blockerIds.filter((id) => !have.includes(id));
  if (missing.length) await db.insert(reviewHoldWaits).values(missing.map((id) => ({ holdId, blockerTicketId: id })));
  return missing.length > 0;
}

/**
 * What Boss Man's own hold still waits on (BOS-1694): the ticket's merge waits as they are now (its waits-on links
 * and open merge-check fixes), plus any stored wait still marked as fixing the merge check and not yet in force.
 * That second part keeps a fix that went to done at merge holding until it is live (mergeWaits only looks at open
 * fixes). A stored wait whose link was removed and whose mark was cleared counts for nothing, which the list copied
 * when the hold opened never knew: BOS-1628 stayed held after its link went, and 13 tickets after a mark was cleared.
 */
async function systemHoldWaits(db: Db, t: { id: string; projectId: string; fixesMergeCheck: boolean }, stored: string[]): Promise<string[]> {
  const out = await mergeWaits(db, t);
  const marked = stored.length ? await db.select({ id: tickets.id }).from(tickets).where(and(inArray(tickets.id, stored), eq(tickets.fixesMergeCheck, true))) : [];
  // R40: the same scope test as mergeWaits, or a ticket held before go-live on a GitHub-only red it doesn't touch stays held.
  for (const { id } of marked) if (id !== t.id && !out.includes(id) && !(await ticketInForce(db, id)) && (await waitsOnFix(db, t, id))) out.push(id);
  return out;
}

/**
 * Whether Boss Man ends this hold by itself rather than waking a reviewer (BOS-1173): its own hold, or a reviewer's
 * hold that waits only on tickets fixing the merge check. The code didn't change and the fault was the gate's, so
 * a re-check by hand would be wasted review work.
 */
async function autoReleases(db: Db, h: ReviewHold): Promise<{ auto: boolean; ticketWaits: string[]; decisionWaits: string[] }> {
  const rows = await db.select().from(reviewHoldWaits).where(eq(reviewHoldWaits.holdId, h.id));
  const ticketWaits = rows.flatMap((r) => (r.blockerTicketId ? [r.blockerTicketId] : []));
  const decisionWaits = rows.flatMap((r) => (r.blockerDecisionId ? [r.blockerDecisionId] : []));
  if (!h.reviewerAgentId && !h.reviewRequestId) return { auto: true, ticketWaits, decisionWaits };
  if (!ticketWaits.length || decisionWaits.length) return { auto: false, ticketWaits, decisionWaits };
  const marked = await db.select({ id: tickets.id }).from(tickets).where(and(inArray(tickets.id, ticketWaits), eq(tickets.fixesMergeCheck, true)));
  return { auto: marked.length === ticketWaits.length, ticketWaits, decisionWaits };
}

/**
 * Ends every hold Boss Man releases by itself whose waits are all in force (BOS-1173), and starts each ticket's merge
 * again through `start` (the whole gate, check included, runs on the unchanged head). The approvals and the owner's
 * sign-off stand. Claimed with a conditional close, so two passes never start two merges. Returns the tickets started.
 */
export async function releaseReadyHolds(db: Db, start: (ticketId: string) => Promise<unknown>, ticketId?: string): Promise<string[]> {
  const byAge = await db.select().from(reviewHolds).where(and(eq(reviewHolds.status, "open"), ticketId ? eq(reviewHolds.ticketId, ticketId) : undefined)).orderBy(asc(reviewHolds.createdAt), asc(reviewHolds.id));
  const open = await inQueueOrder(db, byAge);
  const started: string[] = [];
  for (const h of open) {
    const a = await autoReleases(db, h);
    if (!a.auto) continue;
    if (a.decisionWaits.length) {
      // BOS-4262: a gate-fault card holds until a push clears it, whether or not someone answered it.
      const openCards = await db.select({ id: decisions.id }).from(decisions).where(and(inArray(decisions.id, a.decisionWaits), or(eq(decisions.status, "open"), STANDING_GATE_FAULT)));
      if (openCards.length) continue;
    }
    // Boss Man's own hold is ready when what it waits on now is (systemHoldWaits, BOS-1694). A reviewer's hold waits
    // on exactly what the reviewer named, so its stored list decides.
    const system = !h.reviewerAgentId && !h.reviewRequestId;
    // BOS-4238: Boss Man's hold while GitHub CI is paused keeps its date: the merge starts again when it comes. No other system hold sets a date.
    if (system && h.releaseAt && h.releaseAt.getTime() > Date.now()) continue;
    // BOS-2303: Boss Man's hold for the ticket's own quick check stays until that check has ended; its end starts this again.
    // BOS-3118: the same for its GitHub CI before review (ci-preflight starts this again when the run ends).
    if (system && (await pendingOwnCheck(db, h.ticketId))) continue;
    // BOS-3211: Boss Man's hold for the release window stays while the window is open; the window's close runs this again.
    if (system && (await releaseWindowHold(db, h.ticketId))) continue;
    let ready = true;
    if (!system) for (const id of a.ticketWaits) if (!(await ticketInForce(db, id))) ready = false;
    if (!ready) continue;
    const [t] = await db.select({ id: tickets.id, companyId: tickets.companyId, state: tickets.systemState, projectId: tickets.projectId, fixesMergeCheck: tickets.fixesMergeCheck }).from(tickets).where(eq(tickets.id, h.ticketId));
    if (!t || t.state !== "review") continue;
    // Still something to wait on (or something new: another fix marked since): keep it held on exactly that.
    const still = system ? await systemHoldWaits(db, t, a.ticketWaits) : await mergeWaits(db, t);
    if (still.length) {
      if (system) await setSystemWaits(db, h.id, still, true);
      else await ensureSystemHold(db, t.id, still, h.reason);
      continue;
    }
    if (!(await closeHold(db, h, "released", "Boss Man"))) continue;
    await record(db, { companyId: t.companyId, ticketId: t.id, kind: "review_hold_released", summary: "What this merge waited on is merged and live, so Boss Man released the hold and started the merge again. The reviews and any sign-off stand; nothing to do." });
    await start(t.id).catch(() => undefined);
    started.push(t.id);
  }
  return started;
}

/**
 * Wakes the holding reviewer once, when the hold's condition is met (BOS-808). The `wokenAt` stamp is claimed first with a
 * conditional update, so two sweeps (or a sweep and a hook) never wake twice. It starts no merge: the reviewer re-checks
 * against current main and releases, and that goes through the normal approve path.
 */
export async function wakeReadyHolds(db: Db, now: Date, wake: (input: { agentId: string; reason: string; ticketId: string; note: string; priority: number }) => Promise<unknown>, ticketId?: string): Promise<number> {
  const open = await db.select().from(reviewHolds).where(and(eq(reviewHolds.status, "open"), isNull(reviewHolds.wokenAt), ticketId ? eq(reviewHolds.ticketId, ticketId) : undefined));
  let woken = 0;
  for (const h of open) {
    // Boss Man ends these itself once they're in force (releaseReadyHolds, BOS-1173): nobody is asked to re-check.
    if ((await autoReleases(db, h)).auto) continue;
    const waits = await waitsOf(db, h.id);
    if (!holdReady(h, waits, now)) continue;
    const [t] = await db.select({ id: tickets.id, title: tickets.title, companyId: tickets.companyId, number: tickets.number, prefix: companies.ticketPrefix, state: tickets.systemState }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(eq(tickets.id, h.ticketId));
    if (!t || t.state !== "review") continue;
    const claimed = await db.update(reviewHolds).set({ wokenAt: now }).where(and(eq(reviewHolds.id, h.id), isNull(reviewHolds.wokenAt))).returning({ id: reviewHolds.id });
    if (!claimed.length) continue;
    await record(db, { companyId: t.companyId, ticketId: t.id, agentId: h.reviewerAgentId, kind: "review_hold_ready", summary: `The hold on this ticket has run its course (${h.releaseAt && h.releaseAt <= now ? "the date came" : "everything it waited on has closed"}); the reviewer was asked to re-check and release.` });
    if (!h.reviewerAgentId) continue;
    const ref = ticketRef(t.prefix, t.number) ?? t.id;
    const sent = await wake({
      agentId: h.reviewerAgentId,
      reason: HOLD_WAKE_REASON,
      ticketId: t.id,
      priority: 3,
      note: `- ${t.id} "${t.title}" (${ref}): you passed this review but held the merge ("${h.reason}"). What it waited for is done. Re-check it against current main (git diff origin/main...HEAD with the review tool's diff action), then use the review tool: action release_hold to let it merge, or action cancel_hold to withdraw your pass and have it reviewed again. If you don't, you are asked again in 1 hour, and after 2 hours a card goes up naming the hold.`,
    });
    // BOS-2870: a wake the scheduler dropped reached nobody, so the stamp goes back and the next pass tries again.
    if (wakeDropped(sent)) {
      await db.update(reviewHolds).set({ wokenAt: null }).where(eq(reviewHolds.id, h.id));
      continue;
    }
    woken++;
  }
  return woken;
}

/** Whether the scheduler's answer says the wake reached nobody. */
const wakeDropped = (r: unknown) => !!r && typeof r === "object" && (r as { outcome?: unknown }).outcome === "dropped";

/** BOS-2870: a ready hold still open this long after the holder was woken wakes the holder again, once. */
export const HOLD_REMIND_MS = 60 * 60_000;
/** BOS-2870: and this long after, a card goes up naming it: to the CEO, or to the owner when the CEO holds it. */
export const HOLD_ESCALATE_MS = 2 * 60 * 60_000;

const hhmm = (d: Date) => `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
const hoursSince = (from: Date, now: Date) => {
  const h = (now.getTime() - from.getTime()) / 3_600_000;
  return h < 1 ? `${Math.max(1, Math.round(h * 60))} minutes` : `${Math.floor(h)} hour${Math.floor(h) === 1 ? "" : "s"}`;
};

/** BOS-3345: the card goes through the stuck-work ledger (stuck-ledger.ts raiseDetected), keyed by the hold. */
export type HoldFault = DetectedFault & { kind: "review-hold-unreleased"; ticketId: string; clearWhen: { kind: "holdClosed"; holdId: string } };

/**
 * The safety net under wakeReadyHolds (BOS-2870). BOS-2713 sat held for 22 hours after what it waited on had merged:
 * the holder had one chance (one wake), and nothing looked again. A reviewer's hold that is ready (every wait done, or
 * its date come) and still open HOLD_REMIND_MS after that first wake wakes the holder a second time; at
 * HOLD_ESCALATE_MS a card goes up naming it. The CEO can release any hold, so the card goes to the CEO; when the CEO
 * is the holder (or the holder is gone) it goes to the owner, who can release it from the ticket page. Each step is
 * claimed with a conditional update, so two passes never repeat one, and the card closes itself when the hold closes.
 * Returns what it did. Boss Man's own holds are left out: they end themselves (releaseReadyHolds).
 */
export async function chaseReadyHolds(
  db: Db,
  now: Date,
  deps: { wake: (input: { agentId: string; reason: string; ticketId: string; note: string; priority: number }) => Promise<unknown>; fault: (input: HoldFault) => Promise<unknown> },
): Promise<{ reminded: number; escalated: number }> {
  const open = await db.select().from(reviewHolds).where(and(eq(reviewHolds.status, "open"), isNotNull(reviewHolds.wokenAt), isNull(reviewHolds.escalatedAt)));
  const out = { reminded: 0, escalated: 0 };
  for (const h of open) {
    const since = h.wokenAt!;
    const age = now.getTime() - since.getTime();
    if (age < HOLD_REMIND_MS) continue;
    if ((await autoReleases(db, h)).auto) continue;
    const waits = await waitsOf(db, h.id);
    if (!holdReady(h, waits, now)) continue;
    const [t] = await db.select({ id: tickets.id, title: tickets.title, companyId: tickets.companyId, number: tickets.number, prefix: companies.ticketPrefix, state: tickets.systemState }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(eq(tickets.id, h.ticketId));
    if (!t || t.state !== "review") continue;
    const [holder] = h.reviewerAgentId ? await db.select({ id: agents.id, name: agents.name, role: agents.role, retiredAt: agents.retiredAt }).from(agents).where(eq(agents.id, h.reviewerAgentId)) : [];
    const ref = ticketRef(t.prefix, t.number) ?? `"${t.title}"`;
    const what = waits.length ? waits.map((w) => w.label).join(", ") : "its date";
    const holderName = holder?.name ?? "a reviewer who is no longer on the team";
    if (age >= HOLD_ESCALATE_MS) {
      const claimed = await db.update(reviewHolds).set({ escalatedAt: now }).where(and(eq(reviewHolds.id, h.id), isNull(reviewHolds.escalatedAt))).returning({ id: reviewHolds.id });
      if (!claimed.length) continue;
      const toOwner = !holder || holder.role === "ceo" || !!holder.retiredAt;
      const reminded = h.remindedAt ? ` and again at ${hhmm(h.remindedAt)}` : "";
      const act = toOwner
        ? `Open the task and press Release hold to let it merge, or Cancel hold and review again.`
        : `Release it (review tool, action release_hold) or cancel it (action cancel_hold), or ask ${holderName} why it is still held.`;
      const question = `${ref} "${t.title}" has been held by ${holderName} for ${hoursSince(since, now)} after what it waited on (${what}) was done. ${holderName} was asked to re-check and release it at ${hhmm(since)}${reminded}, and hasn't. Its reviews passed, so nothing else is in the way of its merge. ${act} This card closes by itself once the hold is released or cancelled.`;
      // BOS-3345: one fault key per hold (the hold's own id); the CEO gets the card, or the owner when the CEO holds it.
      await deps.fault({ companyId: t.companyId, kind: "review-hold-unreleased", key: reviewHoldKey(h.id), evidence: question, ticketId: t.id, about: holder ? [holder.id] : [], toOwner, why: toOwner ? "the CEO holds it, so only the owner is above it" : "the CEO can release any hold", clearWhen: { kind: "holdClosed", holdId: h.id } });
      await record(db, { companyId: t.companyId, ticketId: t.id, agentId: h.reviewerAgentId, kind: "review_hold_escalated", summary: `The hold was still not released ${hoursSince(since, now)} after its wait was done, so a card went to ${toOwner ? "the owner" : "the CEO"}.` });
      out.escalated++;
      continue;
    }
    if (h.remindedAt || !holder || holder.retiredAt) continue;
    const claimed = await db.update(reviewHolds).set({ remindedAt: now }).where(and(eq(reviewHolds.id, h.id), isNull(reviewHolds.remindedAt))).returning({ id: reviewHolds.id });
    if (!claimed.length) continue;
    const sent = await deps.wake({
      agentId: holder.id,
      reason: HOLD_WAKE_REASON,
      ticketId: t.id,
      priority: 3,
      note: `- ${t.id} "${t.title}" (${ref}): second reminder. You held this merge ("${h.reason}") and what it waited for (${what}) has been done since ${hhmm(since)}, but the hold is still open, so the ticket can't merge. Re-check it against current main (review tool, action diff), then action release_hold, or action cancel_hold to have it reviewed again. In 1 hour a card goes to ${holder.role === "ceo" ? "the owner" : "the CEO"} naming this hold.`,
    });
    if (wakeDropped(sent)) {
      await db.update(reviewHolds).set({ remindedAt: null }).where(eq(reviewHolds.id, h.id));
      continue;
    }
    await record(db, { companyId: t.companyId, ticketId: t.id, agentId: holder.id, kind: "review_hold_reminded", summary: `The hold is still open an hour after its wait was done; ${holder.name} was asked again to re-check and release it.` });
    out.reminded++;
  }
  return out;
}
