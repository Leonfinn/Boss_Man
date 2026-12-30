// The review service's shared state and helpers (BOS-1901, move 1 of the BOS-1886 split): what the reviewService closure
// held before, built once per service by reviewContext. review.ts destructures it, so its method bodies are unchanged; a part
// moved to its own file takes it as `ctx`. The two values reassigned after building (the wake hook and the running
// missed-merge sweep) live on `state`, because a destructured `let` can't be reassigned from another file.
import { and, eq, gte, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { carryFailedOver, DEFAULT_GIT_TEMPLATES, deploysNothing, goLiveWaitWords, MERGE_MISSED_AFTER_MS, parseRepoUrl, plainSetupStep, readCriteria,riskOf, ruleFor, ticketRef, touchesRunnerCode, unreportedAfterMerge, type CarriedTicket, type GitHostKind } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, decisions, deployTargets, projects, runners, runs, settings, tickets, wakes } from "../db/schema.js";
import { isPlanApprovalError, moveTicket, notePlanMoveRefused } from "./ticket-moves.js";
import { addTicketDependency } from "./ticket-links.js";
import type { LineFound } from "./stuck-line-rules.js";
import { noteCheckFailure, type FailureKey, type FailureSource } from "./check-failure-key.js";
import { claimOwnRefusal, forgetOwnRefusals, gateFaultKey, noteGateFaultRefusal, standingProjectGateFault, type PushKind } from "./gate-fault-hold.js";
import { openLongWatchChecks } from "./after-merge-check-tickets.js";
import { RUNNER_WORKSPACE_REQUEST_TIMEOUT_MS, type runnersService } from "./runners.js";
import { GIT_RETRY_CARD_NOTE, GIT_RETRY_NOTE } from "./git-transport-fault.js";
import type { workService } from "./work.js";
import type { loopGuards } from "./loop-guards.js";
import { CI_TIMING, type CiTiming } from "./ci-publish.js";
import type { GithubWriteLimiter } from "./github-write-limiter.js";
import { GitHostError, type GitHostConfig, type gitHostService } from "./git-hosts.js";
import type { GithubCallEvent } from "./github-calls.js";
import type { AlertInput } from "./alert-ladder.js";
import type { GithubRateLimitGate } from "./github-rate-limit.js";
import { effectivePolicy } from "./review-policy.js";
import { evaluate, latestRows, type ReviewRow } from "./review-kinds.js";
import { ceoFirstMergeNote, clearMergeCards, fixesLiveHeading, raiseMergeStuck } from "./decisions.js";
import { derivedSignoff, openSignoffCard } from "./signoff.js";
import { checkGate } from "./check-gate.js";
import { checkQueue } from "./check-queue.js";
import { scanListReader, type ScanListWarning } from "./scan-list.js";
import { record } from "./activity.js";
import { releaseAnsweredKey } from "./card-keys.js";
import { wakeWatchers, type WatchNotify } from "./watch-triggers.js";
import { leftLineSince, lineEvent, type HoldReason } from "./merge-line.js";
import { priorityGroup } from "./priority-group.js";
import { CHECK_WAIT_LABEL, GITHUB_WAIT_LABEL, createHold, ensureFaultHold, ensureSystemHold, mergeHolds, mergeWaits, openHold } from "./review-holds.js";
import { releaseWindowHold } from "./release-window.js";
import { overlapLinkBlockers } from "./overlap-hold.js";
import { clearClashesOf } from "./branch-clashes.js";
import { CARRIED_NOTE_PREFIX, type TurnWait } from "./merge-queue.js";
import type { notificationsService } from "./notifications.js";
import { goLiveWaitOf } from "./go-live-wait.js";
import { mergeFacts, recordTicketMerge } from "./ticket-merges.js";
import { landingTurns } from "./landing-turn.js";
import { cardHeld, highestRisk, MERGE_CARRY_KEY, MERGE_RETARGET_KEY, MERGE_TURN_DEFAULT_MIN, MERGE_TURN_KEY, MERGE_TURN_MAX_MIN, MERGE_WAIT_MS, raiseCheckStuck, ReviewError, ReviewHeldError, SignoffPendingError, type CarriedInfo, type GitTemplates, type HoldInput, type LandingStatus, type MainClash,type NotifyHook } from "./review-common.js";

export type ReviewDeps = {
    runners: ReturnType<typeof runnersService>;
    work: ReturnType<typeof workService>;
    loops: ReturnType<typeof loopGuards>;
    /** Pull requests on the git host (R59), with the company's GIT_TOKEN. */
    gitHosts?: ReturnType<typeof gitHostService>;
    gitToken?: (companyId: string) => Promise<string | undefined>;
    /** BOS-2285: the company's optional GIT_CI_TOKEN (a second account for the gate's bossman-ci pushes); undefined means ask the owner once. */
    gitCiToken?: (companyId: string) => Promise<string | undefined>;
    notes?: Pick<ReturnType<typeof notificationsService>, "notify">;
    /** False on a standby copy (blue/green): a merge cut off by the hand-over is left to the leader's sweep. */
    isLeader?: () => boolean;
    /** The owner's private-details list for the merge-line scan (BOS-979). A read failure is said once (BOS-1093); pass it through scanListWarning. */
    scanList?: () => Promise<string | null>;
    /** Where a set list that can't be read says so: one warning and one owner notification per failure streak (BOS-1093). */
    scanListWarning?: ScanListWarning;
    /** BOS-3211: reads the release window now that a ticket merged, before the ticket moves on and its held tickets are released. */
    releaseWindow?: (ticketId: string) => Promise<unknown>;
    /** The quick one-off steps after a merge (BOS-989): clash clear, until-done wake, cards and features; no releases yet. */
    onMerged?: (ticketId: string) => Promise<unknown>;
    /** BOS-989/BOS-4612: frees the tickets that wait on a merged ticket, each guarded; run last, after every merge is recorded. */
    releaseAfterMerge?: (ticketId: string, causedByRunId?: string | null) => Promise<unknown>;
    /** BOS-1070: shorter CI waits for tests. */
    ciTiming?: Partial<CiTiming>;
    /** Ends a check job with a reason and stops it on the runner if it runs (the check dispatcher's cancel). Used to drop a merge check left over from before a restart. */
    cancelCheck?: (jobId: string, reason: string) => Promise<unknown>;
    /** BOS-1435: checks the company can run at once (runner plus ready check workers); the merge train's seats. Absent: the slots setting. */
    checkCapacity?: (companyId: string) => Promise<number>;
    /**
     * The stuck-work ledger's `found` (BOS-3247): three failed merges with one reason in 30 minutes raise one fault (BOS-1461),
     * a line holder sent back raises one (BOS-1669), and the same failing check on several tickets raises one and holds them.
     */
    fault?: LineFound;
    /** BOS-3247: the open fault card holding a key, so a later ticket with the same failing check is held on it at once. */
    faultOpen?: (companyId: string, key: string) => Promise<{ id: string } | null>;
    /** BOS-3247: whether owner-signed-off work has been held in the merge line over 2 hours (decides whether a fault may reach the owner). */
    ownerHeld?: (companyId: string, projectId: string | null) => Promise<boolean>;
    /** BOS-2686: a ticket went live (the CEO marked its merge live), so the features it delivers are worked out again. */
    onLive?: (ticketId: string) => Promise<unknown>;
    /** BOS-4241: one hourly write limiter shared with gitHosts and ciPreflight for every GitHub write. */
    githubWrites?: GithubWriteLimiter;
    /** BOS-4245: records hourly GitHub call counts for runner-executed pushes and branch deletes. */
    recordGithubCall?: (event: GithubCallEvent) => Promise<void> | void;
    /** BOS-4319: per-repository rate-limit wait gate for GitHub pushes and branch deletes. */
    githubRateLimit?: GithubRateLimitGate;
    /** Where background review work logs a failure that would otherwise be silent (BOS-4242: a CI branch delete pass that could not delete). */
    log?: (message: string) => void;
    /** BOS-4308: raises a CEO alert card when a CI branch sweep sees > 25 live branches or > 5 consecutive delete failures. */
    alert?: (input: AlertInput) => Promise<unknown>;
    /** BOS-4308: true while this process has an active GitHub CI pre-review run for the ticket, so the sweep keeps its branch. */
    preflightActive?: (ticketId: string) => boolean;
    /** Clock override for tests (used by the CI branch sweep and batcher, and gate-fault probes). */
    now?: () => Date;
    /** BOS-4575: opens a review round the move-to-review hook missed (a restart or a failed open in between). */
    openReviewRound?: (ticketId: string) => Promise<unknown>;
};

/**
 * BOS-3050 (N4c): what a message to the assignee did, worded from what its wake booked. A dropped wake wakes nobody, so it
 * never says "will be woken"; queued, deferred and merged wakes all start a run later.
 */
export function deliveredWords(w: { status: string; statusReason?: string | null }): string {
  if (w.status === "steered") return "sent to the running agent";
  if (w.status === "dropped") return `not delivered: the assignee's wake was dropped (${w.statusReason ?? "no reason given"}), so nothing will wake them with it`;
  return "the assignee will be woken with it";
}

export function reviewContext(db: Db, deps: ReviewDeps) {
  const now = deps.now ?? (() => new Date());
  const state: { wake: NotifyHook | null; missedSweep: Promise<void> | null } = {
    wake: null,
    // shortcut: the missed-merge sweep running now (BOS-1645), so passes never overlap; lost on restart, harmless because a fresh process runs none.
    missedSweep: null,
  };
  // shortcut: in memory, so a server restart mid-landing forgets the status (the ticket itself is unaffected); upgrade to a column if owners need it to survive restarts.
  const landings = new Map<string, LandingStatus>();
  // At most N merge checks at once, quick or full (BOS-446); the rest wait in order, urgent tickets first.
  const gate = checkGate(db);
  const queue = checkQueue(db);
  // A set list that can't be read says so; an unset one reads as null, silently.
  const scanListWarning = scanListReader({ read: deps.scanList ?? (async () => null), ...deps.scanListWarning });
  // When each ticket's merge last said it was alive (BOS-362). The merge sweep reads this, not the ticket's
  // activity, which chat and chases also bump: talk must not hold a merge retry back, and a running merge must.
  // shortcut: in memory like `landings`; a restart ends every merge, so forgetting it is correct.
  const landingBeat = new Map<string, number>();
  // Where a running merge is: waiting its turn for a check slot, running the check, or merging (DR-014). In memory like `landings`.
  const phases = new Map<string, "queued" | "checking" | "merging" | "waiting_to_retry" | "retrying_git">();
  // BOS-1070: a merge waiting for the git host's CI, beside its own check (so not a phase): since when, and the jobs still running.
  // shortcut: in memory like `landings`, lost on restart, harmless because a restart ends the wait it describes.
  // BOS-4239: `rides` names (BOS-n) the merge-train member behind whose GitHub run this merge rides on; it pushed nothing itself.
  const ciWaits = new Map<string, { since: number; waiting: string[]; rides?: string }>();
  // BOS-4241: a merge whose GitHub push waits in the hourly write-budget queue: since when, and when its next slot opens.
  // shortcut: in memory like `landings`, lost on restart, harmless because a restart ends the wait it describes.
  const ciBudgetWaits = new Map<string, { since: number; nextSlotAt: number }>();
  // BOS-2119 (R43): a merge waiting for another ticket's landing turn, before it re-prepares ("rebuild") or before it pushes
  // a passed check ("push"). It holds no check slot then, so the Merges tab, mergeState and server_status read this one
  // marker for their words. shortcut: in memory like `landings`; the turns it describes are in memory too (DR-026).
  const turnWaits = new Map<string, TurnWait>();
  // BOS-2479: a merge whose call that can push to main is going (merge-rounds.ts whilePushing): ticket -> when that call
  // began. The one thing a runner swap waits on for a merge (merge-status.ts landingMergeIds); set from the push call
  // until the landing ends (land()'s `finally`), so a merged one is held until its record is written (BOS-1645).
  // shortcut: in memory like `landings`, lost on restart, harmless because a restart ends every merge (DR-014).
  const pushing = new Map<string, number>();
  // BOS-3192: tickets whose landing has used its one retry after a push/fetch failure to the git host (BOS-1860), shared by
  // land() and the merge train's in-place retry (merge-rounds.ts gitOnce), so a landing retries once in all, not once each.
  // land() clears it when the landing ends.
  // shortcut: in memory like `landings`, lost on restart, harmless because a restart ends every merge (DR-014).
  const gitRetried = new Set<string>();
  // BOS-2361: a turn promoted from the line, or released by server_status past its cap, writes its merge-line row here.
  // The ticket is looked up in this server's database; a ticket it doesn't hold (another ctx's) is skipped.
  landingTurns.onEvent = (e) => {
    void db
      .select({ id: tickets.id, companyId: tickets.companyId })
      .from(tickets)
      .where(eq(tickets.id, e.ticketId))
      .then(([t]) => (t ? lineEvent(db, t, { event: "landing_turn", action: e.action, capMin: Math.round(e.capMs / 60_000) }) : undefined))
      .catch(() => undefined);
  };
  // Merged trees the git host's CI passed. A merge rebuilt on a moved main with the same tree keeps the pass, as a
  // check-all pass is kept (P11a), so it isn't pushed and waited for again. shortcut: in memory, so a restart waits again.
  const ciPassedTrees = new Set<string>();
  // Tickets held by another ticket's open CI access or billing card in the same project: started again once CI reads work.
  // shortcut: lost on restart, harmless because the unmerged-approvals sweep starts the held tickets again and they rejoin the open card.
  const ciCardWaiting = new Map<string, Set<string>>();
  // BOS-4308: per-repo consecutive CI branch-delete failure streak; shortcut: in memory, lost on restart, harmless because persistent failures hit the >5 threshold again across the next passes.
  const ciSweepFailures = new Map<string, number>();
  const ciTiming = { ...CI_TIMING, ...deps.ciTiming };
  const beatNow = (ticketId: string) => {
    landingBeat.set(ticketId, Date.now());
    return db.update(tickets).set({ lastActivityAt: new Date() }).where(eq(tickets.id, ticketId));
  };

  async function ticketWithRepo(ticketId: string, companyId?: string) {
    const [row] = await db
      .select({
        t: tickets,
        repoUrl: projects.repoUrl,
        projectName: projects.name,
        defaultBranch: projects.defaultBranch,
        verifyCommand: projects.verifyCommand,
        deepVerifyCommand: projects.deepVerifyCommand,
        landing: projects.landing,
        gitHost: projects.gitHost,
        gitApiBase: projects.gitApiBase,
        githubCi: projects.githubCi,
      })
      .from(tickets)
      .innerJoin(projects, eq(projects.id, tickets.projectId))
      .where(eq(tickets.id, ticketId));
    if (!row || (companyId && row.t.companyId !== companyId)) throw new ReviewError(404, "No such ticket.");
    return row;
  }

  /**
   * A read-only trial merge of the ticket's branch on the default branch (the runner's `workspace.clash`: tryMerge on origin's
   * tip, with the gate's BOS-690 migration renumbering, writing nothing). The clashing files (a real clash with no list is [])
   * and, when a migration couldn't be renumbered, why (BOS-4982); or null when it merges cleanly or can't be told (no runner,
   * an older runner, a timeout, an error). Null must always read as "carry on": branchClash (BOS-426) and the merge train's
   * waiting trial (BOS-1515) both rely on that.
   */
  async function clashOnMain(t: { id: string; companyId: string; projectId: string }, defaultBranch: string): Promise<MainClash | null> {
    try {
      const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, t.companyId));
      if (!runner || !deps.runners.isConnected(runner.id) || !deps.runners.can(runner.id, "clash-check")) return null;
      const r = await deps.runners.request<{ clashes?: boolean; files?: string[]; why?: string }>(runner.id, (requestId) => ({ type: "workspace.clash", requestId, projectId: t.projectId, ticketId: t.id, target: defaultBranch }), RUNNER_WORKSPACE_REQUEST_TIMEOUT_MS);
      if (typeof r?.clashes !== "boolean") return null;
      if (!r.clashes) return null;
      return { files: Array.isArray(r.files) ? r.files : [], ...(typeof r.why === "string" && r.why ? { why: r.why } : {}) };
    } catch {
      return null;
    }
  }

  /** Tickets by id with their refs (BOS-1515: who a train clash was with), in the order given; unknown ids are left out. */
  async function namedTickets(ids: string[]): Promise<Array<{ ticketId: string; ref: string | null; title: string }>> {
    if (!ids.length) return [];
    const rows = await db.select({ id: tickets.id, title: tickets.title, number: tickets.number, prefix: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(inArray(tickets.id, ids));
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.flatMap((id) => {
      const r = byId.get(id);
      return r ? [{ ticketId: id, ref: ticketRef(r.prefix, r.number), title: r.title }] : [];
    });
  }

  /**
   * True when a running landing's ticket has gone quiet for longer than a merge can take. The ticket's
   * last activity is the heartbeat every landing keeps, so this uses the same sign of life as the sweep.
   */
  async function landingStale(ticketId: string): Promise<boolean> {
    const [row] = await db.select({ state: tickets.systemState, lastActivityAt: tickets.lastActivityAt }).from(tickets).where(eq(tickets.id, ticketId));
    if (!row || row.state !== "review") return true;
    // BOS-1769: a landing whose ticket left review after it started is over, even when the ticket is back in review and the
    // old landing still beats the heartbeat: otherwise its marker refuses every retry and the back-in-review restart.
    const marker = landings.get(ticketId);
    if (marker?.state === "running" && (await leftLineSince(db, ticketId, new Date(marker.startedAt)))) return true;
    return Date.now() - row.lastActivityAt.getTime() > MERGE_MISSED_AFTER_MS;
  }

  /** The host and token for a pull request; without either, approval stops with what to set (R59). */
  async function prTarget(companyId: string, repoUrl: string | null, gitHost: string | null, gitApiBase: string | null, projectId?: string | null): Promise<{ cfg: GitHostConfig; token: string }> {
    const a = repoUrl ? parseRepoUrl(repoUrl) : null;
    if (!deps.gitHosts || !a || (gitHost !== "gitea" && gitHost !== "github") || !gitApiBase)
      throw new ReviewError(409, "Boss Man doesn't know this project's git host, so it can't open a pull request. Set the host in the project's settings, or land work by merging.");
    const token = await deps.gitToken?.(companyId);
    if (!token) throw new ReviewError(409, "Grant the company a GIT_TOKEN secret that can push and open pull requests, then approve again.");
    return { cfg: { kind: gitHost as GitHostKind, apiBase: gitApiBase, owner: a.owner, repo: a.repo, companyId, projectId: projectId ?? null, tokenName: "GIT_TOKEN" }, token };
  }

  /** The project's open tickets that have a branch of their own, other than this one: candidates to be carried (BOS-130). */
  async function otherOpenBranches(t: typeof tickets.$inferSelect) {
    return db
      .select({ ticketId: tickets.id, branch: tickets.branch, title: tickets.title, risk: tickets.risk })
      .from(tickets)
      .where(and(eq(tickets.projectId, t.projectId), ne(tickets.id, t.id), ne(tickets.systemState, "done"), isNotNull(tickets.branch)));
  }

  /**
   * The unmerged commits of other open tickets' branches that this branch carries (BOS-130): the
   * runner works it out from git. This is a safety gate, so it refuses rather than merges when it
   * can't answer: the runner failing or timing out is an error, and a runner too old to do the
   * check falls back to the host's own answer, which refuses when it can't give one either.
   */
  async function carriedBetween(runnerId: string, t: typeof tickets.$inferSelect, defaultBranch: string, gitHost: string | null, gitApiBase: string | null): Promise<CarriedInfo[]> {
    const others = (await otherOpenBranches(t)).filter((o): o is typeof o & { branch: string } => !!o.branch && o.branch !== t.branch);
    if (!others.length) return [];
    let ids: string[];
    let contained = new Set<string>();
    if (deps.runners.can(runnerId, "carried-check")) {
      let r: { carried?: CarriedTicket[] };
      try {
        // The same wait as a merge: the check queues behind other git jobs for the same repo lock.
        r = await deps.runners.request<{ carried?: CarriedTicket[] }>(runnerId, (requestId) => ({
          type: "workspace.carried",
          requestId,
          projectId: t.projectId,
          ticketId: t.id,
          target: defaultBranch,
          branches: others.map((o) => ({ ticketId: o.ticketId, branch: o.branch })),
        }), MERGE_WAIT_MS);
      } catch (err) {
        throw new ReviewError(409, `Couldn't check whether this branch carries other tickets' unmerged work, so it wasn't merged: ${(err as Error).message} Try approving it again.`, true);
      }
      if (!Array.isArray(r.carried)) throw new ReviewError(409, "Couldn't check whether this branch carries other tickets' unmerged work, so it wasn't merged. Try approving it again.", true);
      ids = r.carried.map((c) => c.ticketId);
      contained = new Set(r.carried.filter((c) => c.contained).map((c) => c.ticketId));
    } else {
      // An older runner: the host's pull requests are the only other answer, and they must give one.
      ids = await carriedOnHost(t, gitHost, gitApiBase, others);
    }
    return others.filter((o) => ids.includes(o.ticketId)).map((o) => ({ ticketId: o.ticketId, branch: o.branch, title: o.title, risk: o.risk, contained: contained.has(o.ticketId) }));
  }

  /**
   * Whether a carried ticket is already fully approved and only waiting to merge (BOS-372): in review, every
   * review passed, and no owner sign-off open. Its work is then reviewed, so a branch holding all of it may
   * land it too. Anything less (still in review rounds, sent back, awaiting the owner) stays a refusal.
   */
  async function approvedAndWaiting(ticketId: string): Promise<boolean> {
    const [c] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
    if (!c || c.systemState !== "review") return false;
    // Owed the owner's sign-off, card or not: not approved yet (BOS-503, DR-021). A missing card never means "not needed".
    const so = (await derivedSignoff(db, c)).state;
    if (so !== "not_needed" && so !== "signed_off") return false;
    const rows = await latestRows(db, ticketId);
    if (!rows.length || evaluate(rows) !== "passed") return false;
    // The one "held at the merge gate" answer (DR-061 Q2b): the sign-off card, a hold, a card marked as holding the
    // merge (BOS-1078) and waits on tickets not yet in force (BOS-1173).
    return (await mergeHolds(db, ticketId)).length === 0;
  }

  /**
   * The host's own answer, for a runner too old to compare branches (BOS-130): a ticket is carried
   * when the commit its pull request was reviewed at is one of the commits this ticket's pull
   * request is made of, up to the commit that was reviewed. An open pull request carries that too,
   * since its head is the reviewed commit and this branch already has it. Anything the host can't
   * answer is an error, never an empty list, so nothing merges on a guess.
   */
  async function carriedOnHost(t: typeof tickets.$inferSelect, gitHost: string | null, gitApiBase: string | null, others: Array<{ ticketId: string; branch: string; title: string }>): Promise<string[]> {
    if (!deps.gitHosts || !deps.gitToken || (gitHost !== "github" && gitHost !== "gitea") || !gitApiBase)
      throw new ReviewError(409, "Couldn't check whether this branch carries other tickets' unmerged work: Boss Man doesn't know this project's git host or has no git token. Nothing was merged.");
    const { t: fresh, defaultBranch, repoUrl } = await ticketWithRepo(t.id);
    const { cfg, token } = await prTarget(fresh.companyId, repoUrl, gitHost, gitApiBase, fresh.projectId);
    const viaHost = deps.gitHosts;
    // The commit the host reviewed each other open ticket's pull request at.
    const theirs: Array<{ ticketId: string; head: string }> = [];
    for (const o of others) {
      const [row] = await db.select({ number: tickets.pullRequestNumber, head: tickets.pullRequestHead, branch: tickets.branch }).from(tickets).where(eq(tickets.id, o.ticketId));
      if (!row?.branch) continue;
      // No pull request yet: the branch's own head at the host is what is waiting to land.
      const head = row.head ?? (await viaHost.branchHead(cfg, token, row.branch).catch((err) => {
        // A branch the host has never seen carries nothing onto the target, so it can't be
        // carried by this one either (BOS-577). Any other failure still refuses: the gate can't
        // answer for a branch that does exist.
        if (err instanceof GitHostError && err.status === 404) return null;
        throw new ReviewError(409, `Couldn't read the branch of "${o.title}" on the host, so it wasn't merged: ${(err as Error).message}`);
      }));
      if (head) theirs.push({ ticketId: o.ticketId, head });
    }
    if (!theirs.length) return [];
    let mine: string[];
    try {
      if (fresh.pullRequestNumber) mine = (await viaHost.getWithCommits(cfg, token, fresh.pullRequestNumber, fresh.pullRequestHead)).commits;
      // No pull request yet: the commits on the branch since the target, from the host's compare.
      else mine = fresh.branch ? await viaHost.compare(cfg, token, defaultBranch, fresh.branch) : [];
    } catch (err) {
      throw new ReviewError(409, `Couldn't read this branch's commits on the host, so it wasn't merged: ${(err as Error).message}`);
    }
    return theirs.filter((x) => mine.includes(x.head)).map((x) => x.ticketId);
  }

  /**
   * What to do when the check can't say whether the branch carries other open tickets' work
   * (BOS-130): a safety gate refuses when it can't answer. Nothing merges, the ticket stays in
   * review with the reason on it, the owner hears, and the assignee is asked to move it back.
   */
  async function refuseUnchecked(t: typeof tickets.$inferSelect, err: ReviewError) {
    await wait(t, `Not merged: Boss Man couldn't check whether this branch carries other tickets' unmerged work (${err.message}). Nothing was merged.`, "unchecked");
    const text = `The review of "${t.title}" was approved, but Boss Man couldn't check whether its branch carries other tickets' unmerged work (${err.message}), so it didn't merge. Move the ticket back to review to try again.`;
    const delivered = await tellAgent({ ...t, systemState: "in_progress" }, text, "carried check failed").catch(() => null);
    return { outcome: "carried" as const, delivered, detail: { unchecked: err.message } };
  }

  /**
   * What to do when the branch carries other open tickets' work (BOS-130): nothing merges. When one
   * of them would need the owner's sign-off at its risk, they're told, so its review, deeper check
   * and staging aren't skipped by riding on this ticket. There is never a merge to approve here:
   * the carried ticket has to merge first.
   */
  async function refuseCarried(t: typeof tickets.$inferSelect, carried: CarriedInfo[], o: { reviewerAgentId: string | null }) {
    const names = carried.map((c) => `"${c.title}"`).join(", ");
    const theirRisk = riskOf(highestRisk(carried.map((c) => c.risk)));
    const detail = { carried: carried.map((c) => ({ ticketId: c.ticketId, title: c.title, risk: c.risk })) };
    // The ticket stays in review, with the reason on it, until the carried ticket has merged. The sentence
    // is what the owner reads; the carried tickets' titles sit on their own last line as JSON, so a title
    // holding a quote or an apostrophe is never cut out of the prose (BOS-819).
    const note = `${CARRIED_NOTE_PREFIX} unapproved work from ${names} (${theirRisk} risk), which must merge first.\n${JSON.stringify(carried.map((c) => c.title))}`;
    await db.update(tickets).set({ pullRequestNote: note }).where(eq(tickets.id, t.id));
    await lineEvent(db, t, { event: "hold_started", hold: "carried", carried: carried.map((c) => ({ ticketId: c.ticketId, title: c.title })) });
    const policy = await effectivePolicy(db, t);
    if (carried.some((c) => ruleFor(policy, c.risk).ownerSignoff)) {
      const key = `carried:${t.id}:${carried.map((c) => c.ticketId).sort().join(",")}`;
      await releaseAnsweredKey(db, key);
      const [d] = await db
        .insert(decisions)
        .values({
          companyId: t.companyId,
          kind: "question",
          question: `${names} (${theirRisk} risk) must be reviewed and merged before "${t.title}" can land: its branch carries that unmerged work. Merge ${names} first, then approve this ticket again.`,
          options: ["Got it"],
          recommendedOption: "Got it",
          raisedByAgentId: o.reviewerAgentId,
          tier: "owner",
          dedupeKey: key,
          context: { type: "carried", ticketId: t.id, carried: carried.map((c) => c.ticketId), risk: theirRisk },
        })
        .onConflictDoNothing()
        .returning({ id: decisions.id });
      if (d) await addTicketDependency(db, { companyId: t.companyId, blockedTicketId: t.id, blockerDecisionId: d.id, actor: { type: "system" } });
    }
    const text = `The review of "${t.title}" was approved, but its branch also carries unmerged work from ${names}. Nothing was merged: ${names} must merge first. Once ${carried.length > 1 ? "those tickets have" : "it has"}, Boss Man starts this merge again by itself; the ticket stays in review, so don't move it.`;
    const delivered = await tellAgent(t, text, "carried work").catch(() => null);
    return { outcome: "carried" as const, delivered, detail };
  }

  /**
   * The work landed: done, unless a criterion can only be checked now that it is live (DR-024 #5). Then
   * the ticket goes back to its assignee to show those before it can close.
   */
  async function announceMerged(ticketId: string) {
    // The merge has landed; a failure in these quick steps must not undo it. The release sweep catches a missed release.
    await deps.onMerged?.(ticketId).catch(() => undefined);
  }

  /** Frees the tickets that waited on a merged ticket. Never throws: each release is guarded and the sweeps catch a miss. */
  async function releaseMerged(ticketId: string, causedByRunId?: string | null) {
    await deps.releaseAfterMerge?.(ticketId, causedByRunId).catch(() => undefined);
  }

  /** `at`: when the merge landed, for one recorded late (BOS-1645); mergedAt places it in merge order, so it must not be "now". */
  async function finishMerged(t: typeof tickets.$inferSelect, commit: string | null, files?: string[], at?: Date) {
    // A criterion still at fail when the work lands was put off, not failed (BOS-575): it stays on this
    // ticket, with its assignee, as an after-merge check, instead of the ticket closing on it.
    const carry = carryFailedOver(readCriteria(t.acceptanceCriteria), t.stateNote);
    const mergedAt = at ?? new Date();
    await db
      .update(tickets)
      // mergedAt and touchesRunner (BOS-1021) place the merge and say whether the runners need a rebuild for it.
      // BOS-4626: a no-code ticket whose approved work landed has no commit, but still records mergedAt so its watch
      // has a start and an end date.
      .set({ mergeCommit: commit, pullRequestNote: null, mergedAt, ...(commit ? { ...mergeFacts(files) } : {}), ...(carry ? { acceptanceCriteria: carry.criteria, stateNote: carry.note, stateNoteAt: new Date() } : {}) })
      .where(eq(tickets.id, t.id));
    // BOS-2653: kept beside every earlier merge of this ticket, which the line above overwrites on a second merge.
    if (commit) await recordTicketMerge(db, { companyId: t.companyId, ticketId: t.id, commit, at: mergedAt, files });
    if (carry) t = { ...t, acceptanceCriteria: carry.criteria, stateNote: carry.note };
    // BOS-4460: open long-watch and event-watch check tickets when the build merges, not at creation (BOS-3016:
    // also covers criteria carried over as after merge on this merge). The merge has landed, so a failure here
    // must not undo it: the criterion then stays on the ticket as before.
    if (commit) await openLongWatchChecks(db, deps.work, t.id, { byAgentId: null, onMerge: true }).catch(() => undefined);
    // BOS-3211: read main now, before the ticket moves on and its held tickets are released, so a workflow-file merge
    // right behind it is already held. BOS-4470: a merge ends every open clash record it is part of.
    await deps.releaseWindow?.(t.id).catch(() => undefined);
    await clearClashesOf(db, t.id, mergedAt);
    if (commit) await tellCeoLiveFix(t, commit).catch(() => undefined);
    if (commit) await pagePriorityMerge(t).catch(() => undefined);
    const left = afterMergeLeft(t);
    // BOS-4612: record the merge and move the ticket on before releasing dependents. Releasing them can wait on
    // runner work for each held ticket; the merge record and ticket state must not stay "merging" behind that.
    // The row is written last, right before the move, so a server stop rarely falls between the two (lineEvent covers it if it does).
    await lineEvent(db, t, { event: "merged", commit });
    // With a live check still to show, the ticket isn't finished: go straight to the assignee without a
    // brief done state in between, so done hooks (worktree release, notifications) never fire for it.
    // BOS-4612: its waiting tickets are released last, after every ticket in this merge is recorded and closed.
    if (!left) await deps.work.updateTicket(t.id, { state: "done", outcome: "completed", overLimit: true }, { deferDependents: true });
    return { outcome: "merged" as const, delivered: null, detail: { commit, ...(left ? { afterMerge: left } : {}), ...(carry ? { carried: carry.carried } : {}) } };
  }

  /** Checks the merged ticket now has to show: its after-merge criteria still without a pass or fail. */
  function afterMergeLeft(t: typeof tickets.$inferSelect): string[] | null {
    const left = unreportedAfterMerge(t.acceptanceCriteria, t.stateNote);
    return left.length ? left : null;
  }

  /**
   * Ends one ticket's go-live wait (BOS-1021) and wakes its assignee with the after-merge checks. `marked` is the
   * CEO's evidence when the company marked it live itself (BOS-1345), null when Boss Man saw the server run it.
   * True when the assignee was told.
   */
  async function releaseGoLive(t: typeof tickets.$inferSelect, marked: string | null): Promise<boolean> {
    // Claim it first: a second pass (the server update and a runner hello can land together) must not wake twice.
    const [claimed] = await db.update(tickets).set({ goLiveWait: null, goLiveWaitSince: null, liveAt: new Date() }).where(and(eq(tickets.id, t.id), isNotNull(tickets.goLiveWait))).returning({ id: tickets.id });
    if (!claimed) return false;
    // BOS-2686 / BOS-3632: a ticket going live is one of the events the feature's release rule answers to, whether or
    // not the ticket still needs its after-merge checks. A ticket already done when its merge went live (closed before
    // go-live, or auto-done at merge) must re-check its feature too, so this runs before the early return below.
    await deps.onLive?.(t.id).catch(() => undefined);
    const left = unreportedAfterMerge(t.acceptanceCriteria, t.stateNote);
    const quoted = left.map((c) => `"${c}"`).join(", ");
    if (!left.length || t.systemState === "done") return false;
    // A marked ticket says nothing about our runners: its company's code never runs on them.
    const runners = !marked && t.touchesRunner;
    await record(db, { companyId: t.companyId, ticketId: t.id, kind: "go_live", summary: marked ? `The CEO marked the merge live (${marked}): the after-merge checks can be made now.` : `The merge is live${runners ? " and the runners have it" : ""}: the after-merge checks can be made now.` });
    const text = `${t.mergeCommit ? `Merged as ${t.mergeCommit.slice(0, 12)}, and it is live now` : "It is live now"}${marked ? ` (the CEO marked it live: ${marked})` : runners ? ", with the runners rebuilt" : ""}. These checks can only be made now: ${quoted}. Report pass or fail for each and move the ticket to done. If only the owner can check one, put a card in front of them (raise_decision with blocksTicketId): answering it records their answer as that check's pass or fail, so you can close the ticket once they have. If a check fails on the live work, report it as fail and move the ticket to done: Boss Man opens the follow-up ticket for it, assigned to you, so don't make one by hand.`;
    // DR-080: the ticket stays in Watching, where it counts toward no limit: the agent is woken to report what it can now
    // see, and records a watch for a check that needs a later event (BOS-1171 used to move it to In progress).
    const watch = " For a check that needs a later event (a week of real use, a scheduled job), call set_ticket_state with state watching, watching_for (one line: what you wait to see), either watch_trigger (an event Boss Man records that wakes you) or watch_outside (one line on what Boss Man cannot see), and watch_until (an end date; if you give none, 14 days after go-live, or 7 for an event): the ticket stays in Watching and nothing alerts before that date. If you report nothing, Boss Man closes the check at the watch end as not observed, which is not a fail.";
    return !!(await tellAgent({ ...t, systemState: "in_progress" }, text + watch, "after merge").catch(() => null));
  }

  /**
   * BOS-4612: after a real merge, record and close the ticket and run the quick one-off steps (telling its assignee and
   * the CEO, clearing clashes, reading the release window), returning its held tickets' release for the caller to run
   * last. With riders, every ticket's merge record is written before any release starts.
   */
  async function prepareMerged(t: typeof tickets.$inferSelect, commit: string | null, causedByRunId?: string | null, files?: string[], at?: Date) {
    const r = await finishMerged(t, commit, files, at);
    const release = () => releaseMerged(t.id, causedByRunId);
    if (!r.detail.afterMerge) {
      await announceMerged(t.id);
      return { outcome: "merged" as const, delivered: null, detail: r.detail, release };
    }
    const merged = commit ? `Merged as ${commit.slice(0, 12)}. ` : "Merged. ";
    // The branch is merged, so its working copy would be released (and checking on it would need a fresh
    // clone): it's kept for this pass so the agent can show the live result where it was.
    const [repoUrl] = await db
      .select({ repoUrl: projects.repoUrl })
      .from(tickets)
      .innerJoin(projects, eq(projects.id, tickets.projectId))
      .where(eq(tickets.id, t.id));
    // BOS-1021: the merge is not running yet (server not updated, or runner code the runners lack): the checks
    // can't pass, so nobody is woken and no owner card is asked for. Boss Man wakes the assignee at go-live.
    const waitsFor = commit ? await goLiveWaitOf(db, { companyId: t.companyId, mergeCommit: commit, touchesRunner: files ? touchesRunnerCode(files) : true, liveMarkedAt: null, deploysNothing: files ? deploysNothing(files) : null }) : null;
    // DR-080 (BOS-3108): merged with after-merge checks unreported is Watching, live or not (was Blocked while waiting for
    // go-live, In progress once live). It holds no slot; the end sweep closes it or hands a failed check back.
    if (repoUrl?.repoUrl) await deps.work.updateTicket(t.id, { state: "watching", overLimit: true, internal: true, noCode: true });
    const carried = r.detail.carried ?? [];
    const quoted = (list: string[]) => list.map((c) => `"${c}"`).join(", ");
    if (waitsFor) {
      // A mark from an earlier merge of this ticket (BOS-1345) doesn't cover this one: this merge is judged as new.
      await db.update(tickets).set({ goLiveWait: waitsFor, goLiveWaitSince: new Date(), liveMarkedAt: null, liveEvidence: null }).where(eq(tickets.id, t.id));
      await record(db, { companyId: t.companyId, ticketId: t.id, kind: "go_live_wait", summary: `Merged as ${commit!.slice(0, 12)}; ${goLiveWaitWords(waitsFor)}. The after-merge checks (${quoted(r.detail.afterMerge!)}) start when it is live; the assignee is woken then.` });
      if (carried.length) await tellCeo(t, "after merge carried", `"${t.title}" merged with ${quoted(carried)} still at fail. It stays open as after-merge ${carried.length > 1 ? "checks" : "check"} and starts when the change is live (${goLiveWaitWords(waitsFor)}). Nothing to do unless it stalls.`).catch(() => undefined);
      await announceMerged(t.id);
      return { outcome: "merged" as const, delivered: null, detail: { ...r.detail, commit, goLiveWait: waitsFor }, release };
    }
    const carriedWhy = carried.length ? ` ${quoted(carried)} ${carried.length > 1 ? "were" : "was"} still at fail when it merged, so ${carried.length > 1 ? "they stay" : "it stays"} on this ticket as after-merge ${carried.length > 1 ? "checks" : "check"}, not a separate ticket.` : "";
    // Tell the assignee (and the CEO about carried checks) before any release starts, so a server stop mid-release
    // cannot lose the wake for checks that are due now (BOS-4612).
    const delivered = await tellAgent(
      { ...t, systemState: "in_progress" },
      `${merged}The work is live, so these checks can only be made now: ${quoted(r.detail.afterMerge!)}.${carriedWhy} Report pass or fail for each and move the ticket to done. If only the owner can check one, put a card in front of them (raise_decision with blocksTicketId): answering it records their answer as that check's pass or fail, so you can close the ticket once they have. If a check fails on the live work, report it as fail and move the ticket to done: Boss Man opens the follow-up ticket for it, assigned to you, so don't make one by hand.`,
      "after merge",
      causedByRunId,
    ).catch(() => null);
    // The CEO hears when a merge leaves a put-off check on its ticket (BOS-575): that is the moment BOS-542 was lost.
    if (carried.length) await tellCeo(t, "after merge carried", `"${t.title}" merged with ${quoted(carried)} still at fail. Boss Man kept it open with its assignee as after-merge ${carried.length > 1 ? "checks" : "check"} until ${carried.length > 1 ? "they are" : "it is"} reported; no follow-up ticket is needed. Nothing to do unless it stalls.`).catch(() => undefined);
    await announceMerged(t.id);
    return { outcome: "merged" as const, delivered, detail: { ...r.detail, commit }, release };
  }

  /** After a real merge: close the ticket, or send it back to show the checks only a live host can settle. */
  async function closeAfterMerge(t: typeof tickets.$inferSelect, commit: string | null, causedByRunId?: string | null, files?: string[], at?: Date) {
    const { release, ...result } = await prepareMerged(t, commit, causedByRunId, files, at);
    await release();
    return result;
  }

  /**
   * A merged ticket that fixes a live problem (BOS-639) wakes the CEO with the same words the deploy card will
   * lead with, so the chat says it too. Only a hand-set "fixes live" marker counts, never priority. Nothing is
   * deployed: the owner still approves the deploy card, which the host deployer raises once it sees the merge.
   */
  async function tellCeoLiveFix(t: { id: string; companyId: string; number: number | null; fixesLive: string | null }, commit: string) {
    const symptom = t.fixesLive?.trim();
    if (!symptom) return;
    const [c] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, t.companyId));
    const ref = ticketRef(c?.prefix ?? null, t.number) ?? "this ticket";
    const heading = fixesLiveHeading([{ symptom, ref }]);
    await tellCeo(
      t,
      "fixes live merged",
      `${heading}. It merged as ${commit.slice(0, 12)}. The live server still runs the old code until the owner approves the deploy card, which Boss Man raises headed with these words and sorted first in Decisions. Make sure the owner knows; Boss Man never deploys by itself.`,
    );
  }

  /**
   * BOS-1516: the owner's Priority 1 work merged. A company with a card that puts work live pages through that card (Boss Man's
   * own update card: "Ready to put live", see self-deploy urgentFor; a deploy target: the deploy card, see deploys.ts). A company
   * with neither has no card, so it is paged here, once, when the last ticket of the group merges: "Priority 1 work merged" and
   * the next step if the ticket names one.
   */
  async function pagePriorityMerge(t: { id: string; companyId: string; title: string; number: number | null; urgent: boolean; ownerSetup: string | null }) {
    const [mark] = await db.select({ byOwner: tickets.urgentByOwner }).from(tickets).where(eq(tickets.id, t.id));
    if (!t.urgent || !mark?.byOwner) return;
    const [target] = await db.select({ id: deployTargets.id }).from(deployTargets).where(eq(deployTargets.companyId, t.companyId)).limit(1);
    if (target) return;
    const [card] = await db.select({ id: decisions.id }).from(decisions).where(and(eq(decisions.companyId, t.companyId), sql`${decisions.context}->>'type' = 'self_deploy'`)).limit(1);
    if (card) return;
    if (!(await priorityGroup(db, t.id)).every((m) => m.finished)) return;
    const [c] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, t.companyId));
    const ref = ticketRef(c?.prefix ?? null, t.number);
    const next = plainSetupStep(t.ownerSetup?.trim().split("\n")[0] ?? "").slice(0, 200);
    await deps.notes?.notify({
      companyId: t.companyId,
      agentId: null,
      level: "page",
      urgentReason: "Work you marked Priority 1 has merged",
      title: `Priority 1 work merged: ${t.title}${ref ? ` (${ref})` : ""}`,
      body: next ? `Next step: ${next}` : "Nothing more is needed from you for it to be in place.",
      link: `#/tickets/${t.id}`,
    });
  }

  /** BOS-2288: wakes the tickets watching for "a gate CI wait failed" (any ticket's). Never stops the merge. */
  async function wakeCiWatchers(t: { id: string; title: string }, outcome: string) {
    if (!state.wake) return;
    await wakeWatchers(db, state.wake as WatchNotify, "gate_ci_failed", `${t.title}: GitHub CI wait ended as ${outcome}`, { exceptTicketId: t.id }).catch(() => undefined);
  }

  /** Wakes the company's CEO about a ticket, with a note; nothing when the company has no CEO. */
  async function tellCeo(t: { id: string; companyId: string }, reason: string, note: string) {
    const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, t.companyId), eq(agents.role, "ceo")));
    if (ceo) await state.wake?.(ceo.id, { ticketId: t.id, reason, note });
    return ceo?.id ?? null;
  }

  /**
   * BOS-1873: raises a merge or check card and, when it went to the CEO first, wakes the CEO about it. The ladder's
   * handover clock only starts with a CEO run that can see the card, so an unwoken CEO would leave it waiting for the outer cap.
   */
  async function mergeStuck(t: { id: string; title: string; companyId: string }, why: string) {
    const [card] = await raiseMergeStuck(db, t, why);
    if (card?.ceoFirst) await tellCeo(t, "decision", ceoFirstMergeNote(t.title, card.id, `its merge didn't finish (${why.slice(0, 300)})`)).catch(() => undefined);
    return card ?? null;
  }
  async function checkStuck(t: { companyId: string; id: string; title: string }, command: string, reason: string, output: string, own?: Parameters<typeof raiseCheckStuck>[5]) {
    const card = await raiseCheckStuck(db, t, command, reason, output, own);
    if (card?.ceoFirst) await tellCeo(t, "decision", ceoFirstMergeNote(t.title, card.id, `the merge check \`${command}\` couldn't finish (it ${reason.slice(0, 300)})`)).catch(() => undefined);
    return card;
  }

  /**
   * BOS-1860: flags the ticket's state note with Boss Man's own line (shown as "after this was written, <reason>") while a merge
   * retries after a push/fetch failure, or clears it (reason null). `only`: change it only while the flag is one of these
   * reasons. Setting one only replaces no flag or our own, so an owner-acted flag (stale-requests.ts) is never overwritten
   * or cleared here. A ticket with no note is left alone.
   */
  async function setGitNote(ticketId: string, reason: string | null, only?: string[]) {
    const ours = [GIT_RETRY_NOTE, GIT_RETRY_CARD_NOTE];
    await db
      .update(tickets)
      .set({ stateNoteStaleAt: reason ? new Date() : null, stateNoteStaleReason: reason })
      .where(
        and(
          eq(tickets.id, ticketId),
          isNotNull(tickets.stateNote),
          only ? inArray(tickets.stateNoteStaleReason, only) : sql`(${tickets.stateNoteStaleAt} is null or ${inArray(tickets.stateNoteStaleReason, ours)})`,
        ),
      );
  }

  /** The ticket stays in review with the host's reason; the owner hears once per new reason. */
  async function wait(t: typeof tickets.$inferSelect, note: string, hold: HoldReason = "host") {
    const changed = note !== t.pullRequestNote;
    await db.update(tickets).set({ pullRequestNote: note }).where(eq(tickets.id, t.id));
    await lineEvent(db, t, { event: "hold_started", hold, note: note.slice(0, 200) });
    if (changed)
      await deps.notes?.notify({
        companyId: t.companyId,
        agentId: null,
        level: "note",
        title: `Pull request waiting: ${t.title}`,
        body: `${note}${t.pullRequestUrl ? `\n${t.pullRequestUrl}` : ""}`,
        link: `#/tickets/${t.id}`,
      });
    return { outcome: "pull_request" as const, delivered: null, detail: { note, url: t.pullRequestUrl } };
  }

  /** Tells the ticket's assignee: into its live run if it has one, otherwise by waking it (notify decides). */
  async function tellAgent(ticket: typeof tickets.$inferSelect, text: string, reason: string, causedByRunId?: string | null) {
    if (!ticket.assigneeAgentId || !state.wake) throw new ReviewError(409, "The ticket has no assignee to send this to.");
    return deliveredWords((await state.wake(ticket.assigneeAgentId, { ticketId: ticket.id, reason, priority: 3, note: text, causedByRunId })) as { status: string; statusReason?: string | null });
  }

  /** BOS-1762: whether finish may carry a passed merge across a file-disjoint main move. On unless the owner turned it off. */
  async function mergeCarry(): Promise<boolean> {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, MERGE_CARRY_KEY));
    return row?.value !== false && row?.value !== "false";
  }

  /** BOS-1344/1820/1821: whether a waiting merge is rebuilt on a moved main while it waits. On unless the owner turned it off. */
  async function mergeRetarget(): Promise<boolean> {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, MERGE_RETARGET_KEY));
    return row?.value !== false && row?.value !== "false";
  }

  /** BOS-1762: the landing turn's cap in minutes; 0 means no turns. */
  async function mergeTurnMinutes(): Promise<number> {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, MERGE_TURN_KEY));
    const n = Number(row?.value);
    return row && Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), MERGE_TURN_MAX_MIN) : MERGE_TURN_DEFAULT_MIN;
  }

  async function templates(companyId: string): Promise<GitTemplates> {
    const [row] = await db.select().from(settings).where(eq(settings.key, `git_templates:${companyId}`));
    return { ...DEFAULT_GIT_TEMPLATES, ...((row?.value as Partial<GitTemplates> | undefined) ?? {}) };
  }

  /** Checks a "Passed, hold merge" before anything is recorded (BOS-808): a reason, something it waits for, and nothing already held. */
  async function checkHoldInput(t: typeof tickets.$inferSelect, hold: HoldInput, reviewerAgentId: string | null | undefined) {
    if (!reviewerAgentId) throw new ReviewError(422, "Only a reviewer holds a merge; the owner can simply not approve it yet.");
    if (t.systemState !== "review") throw new ReviewError(409, "A merge can only be held while the ticket is in review.");
    if (!hold.reason.trim()) throw new ReviewError(422, "Say why the merge is held (holdReason).");
    if (!hold.waitsOn.length && !hold.releaseAt) throw new ReviewError(422, "A hold needs something to end it: the tickets or decisions it waits on (waitsOn), a date (holdUntil), or both.");
    if (hold.releaseAt && hold.releaseAt.getTime() <= Date.now()) throw new ReviewError(422, "The hold date is already past (holdUntil).");
    if (await openHold(db, t.id)) throw new ReviewError(409, "This ticket already has a hold. Release or cancel it first.");
    for (const w of hold.waitsOn) {
      if ("ticketId" in w) {
        const [o] = await db.select({ companyId: tickets.companyId, state: tickets.systemState }).from(tickets).where(eq(tickets.id, w.ticketId));
        if (!o || o.companyId !== t.companyId) throw new ReviewError(422, "A ticket the hold waits on was not found in this company.");
        if (w.ticketId === t.id) throw new ReviewError(422, "A ticket can't wait on itself.");
        if (o.state === "done") throw new ReviewError(422, "A ticket the hold waits on is already closed.");
      } else {
        const [o] = await db.select({ companyId: decisions.companyId, status: decisions.status }).from(decisions).where(eq(decisions.id, w.decisionId));
        if (!o || o.companyId !== t.companyId) throw new ReviewError(422, "A decision the hold waits on was not found in this company.");
        if (o.status !== "open") throw new ReviewError(422, "A decision the hold waits on is already answered.");
      }
    }
  }

  /** Records the hold and the activity line for it (BOS-808). */
  async function startHold(t: typeof tickets.$inferSelect, row: ReviewRow, hold: HoldInput, reviewer: string) {
    const h = await createHold(db, { ticketId: t.id, reviewRequestId: row.id, reviewerAgentId: row.reviewerAgentId, reason: hold.reason.trim(), releaseAt: hold.releaseAt, waits: hold.waitsOn });
    await record(db, { companyId: t.companyId, agentId: row.reviewerAgentId, ticketId: t.id, kind: "review_hold_started", summary: `${reviewer} passed the review but is holding the merge: ${hold.reason.trim()}` });
    return h;
  }

  /** "BOS-1095, BOS-1100" for these tickets, by reference (title when a ticket has no number). */
  async function refsOf(ticketIds: string[]): Promise<string> {
    if (!ticketIds.length) return "";
    const rows = await db.select({ id: tickets.id, number: tickets.number, title: tickets.title, prefix: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(inArray(tickets.id, ticketIds));
    return rows.map((r) => ticketRef(r.prefix, r.number) ?? `"${r.title}"`).join(", ");
  }

  /**
   * The wait before any check runs (BOS-1173, DR-053): an approved ticket whose merge waits on another ticket (its
   * own waits-on link, or an open ticket marked as fixing the merge check) goes into "Passed, held" on it. Nothing
   * is checked, nothing goes back to the author, no loop failure is counted and no card is raised; the hold is
   * released by itself once that ticket is merged and live. Null when nothing holds it.
   *
   * BOS-3747: `afterFailure` is the call made once the ticket's own check or GitHub CI has failed and the failure stands. It
   * still holds on a merge-check fix and on a link a person added (BOS-1173, BOS-1643: they say the failure is main's), but
   * not on a same-file link the overlap hold made: that only orders two merges, so the failure is this branch's. On 5 Dec
   * BOS-3678 failed GitHub CI twice in its own tests, was held on urgent tickets' yield links instead of going back, and
   * would have rejoined the line to fail a third time.
   */
  async function holdForWaits(ticketId: string, o: { afterFailure?: boolean; beforePush?: boolean } = {}): Promise<ReviewHeldError | null> {
    const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
    if (!t) return null;
    let waits = await mergeWaits(db, t);
    if (o.afterFailure && waits.length) {
      const ordering = await overlapLinkBlockers(db, ticketId);
      if (ordering.size) {
        const fixes = new Set((await db.select({ id: tickets.id }).from(tickets).where(and(inArray(tickets.id, waits), eq(tickets.fixesMergeCheck, true)))).map((r) => r.id));
        waits = waits.filter((id) => fixes.has(id) || !ordering.has(id));
      }
    }
    if (!waits.length) return null;
    const refs = await refsOf(waits);
    const { added } = await ensureSystemHold(db, t.id, waits, `Waits on ${refs}: it merges by itself once ${waits.length > 1 ? "they are" : "that is"} merged and live.`);
    if (added) {
      await lineEvent(db, t, { event: "hold_started", hold: "waits_on", note: `waits on ${refs}`.slice(0, 200) });
      const why = o.beforePush ? `added while the merge check ran, so nothing was pushed` : `so the check didn't run and nothing was sent back`;
      await record(db, { companyId: t.companyId, ticketId: t.id, kind: "review_hold_started", summary: `Approved and held: the merge waits on ${refs}, ${why}. It merges by itself once ${refs} is merged and live; the reviews and any sign-off stand. Nothing to do.` });
    }
    return new ReviewHeldError(
      o.beforePush
        ? `This ticket's merge waits on ${refs}, so nothing was pushed. It stays approved in "Passed, held" and merges by itself once ${refs} is merged and live; leave it in review.`
        : `This ticket's merge waits on ${refs}, so nothing was checked or merged. It stays approved in "Passed, held" and merges by itself once ${refs} is merged and live; leave it in review.`,
    );
  }

  /** BOS-3247: puts a ticket that an earlier shared failure sent back into "Passed, held" on the fault, when its author has not started on it. Never throws. */
  async function holdEarlierFailure(e: { ticketId: string; at: Date }, cardId: string, key: string): Promise<void> {
    try {
      const [o] = await db.select().from(tickets).where(eq(tickets.id, e.ticketId));
      if (!o || o.systemState !== "in_progress" || o.mergedAt) return;
      const [ran] = await db.select({ id: runs.id }).from(runs).where(and(eq(runs.ticketId, o.id), gte(runs.startedAt, e.at))).limit(1);
      if (ran) return;
      const now = new Date();
      let moved = false;
      try {
        moved = (await moveTicket(db, o.id, "review", { from: ["in_progress"], internal: true, overLimit: true, reviewRound: "keep", note: "Boss Man: the same check failure is on other tickets and not from this branch, so it is held on that fault", now })).changed;
      } catch (err) {
        if (isPlanApprovalError(err)) await notePlanMoveRefused(db, o, { source: "shared_failure", at: now });
      }
      if (!moved) return;
      await ensureFaultHold(db, o.id, cardId, "The same check failure is on other tickets; this one is held on that fault and tried again when it closes.");
      await db.update(wakes).set({ status: "dropped", statusReason: "the failure is a shared fault (the ticket is held on it), not this author's to fix" }).where(and(eq(wakes.ticketId, o.id), eq(wakes.status, "queued"), gte(wakes.createdAt, e.at)));
      await lineEvent(db, o, { event: "hold_started", hold: "card", decisionId: cardId, note: "the same check failure is on other tickets" });
      await record(db, { companyId: o.companyId, ticketId: o.id, kind: "review_hold_started", summary: `Back in review, held: the check failure that sent it back (${key.slice(0, 120)}) turned out to be on other tickets too and not from this branch. The infra engineer has the fault; this merge starts again by itself when it closes. Nothing to do.` });
    } catch (err) {
      console.warn(`holding an earlier failed ticket ${e.ticketId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * BOS-3247: a failed check that is the same on several tickets and not caused by this branch (check-failure-key.ts) is one
   * stuck-work fault, and this ticket is held on its card instead of being sent back to its assignee. Returns the held error
   * to throw, or null when the failure is this branch's own (or the fault could not be raised): the caller sends it back as
   * before. A failure to judge never stops the send-back.
   */
  async function holdForSharedFailure(ticketId: string, f: FailureKey & { source: FailureSource; jobId?: string; signature?: string | null }): Promise<ReviewHeldError | null> {
    try {
      const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
      if (!t) return null;
      const outcome = await noteCheckFailure(db, { fault: deps.fault, open: deps.faultOpen, ownerHeld: deps.ownerHeld }, t, { ...f, at: new Date() });
      if (!outcome) return null;
      const { added } = await ensureFaultHold(db, t.id, outcome.cardId, "The same check failure is on other tickets; this one is held on that fault and tried again when it closes.");
      if (added) {
        await lineEvent(db, t, { event: "hold_started", hold: "card", decisionId: outcome.cardId, note: "the same check failure is on other tickets".slice(0, 200) });
        await record(db, { companyId: t.companyId, ticketId: t.id, kind: "review_hold_started", summary: `Approved and held: the check failure matches an open fault (${f.key.slice(0, 120)}) that is not from this branch, so nothing was sent back. The infra engineer has the fault; this merge starts again by itself when it closes. Nothing to do.` });
      }
      // The tickets that failed the same way before the fault was known were sent back to their authors. One whose author has
      // not started on it since (no run) and whose branch is unchanged is not theirs to fix either: put it back in review, held
      // on the same fault, and drop the send-back wake that has not started a run.
      for (const e of outcome.earlier) await holdEarlierFailure(e, outcome.cardId, f.key);
      return new ReviewHeldError(`This check failure is the same on other tickets and doesn't come from this branch, so it is one fault for the infra engineer to fix. The ticket stays approved in "Passed, held" and its merge starts again by itself when that fault closes; leave it in review and change nothing.`);
    } catch (err) {
      console.warn(`shared check failure for ${ticketId}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * BOS-2303: approved (or overruled) while its own quick check is queued or running, with no pass on that commit yet.
   * Boss Man's own hold, with no waits, puts it in "Passed, held" with the approvals kept; the check's end starts the
   * merge again (checkHold.onEnded, or the release sweep after a restart), and a failure there sends it back.
   */
  async function holdForCheck(ticketId: string, commit: string, github = false): Promise<ReviewHeldError> {
    const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
    // BOS-3118: GitHub's CI before review uses the same bossman-ci branch as the merge's CI, so a merge now would cancel it.
    const what = github ? `GitHub's CI before review (on ${commit.slice(0, 8)})` : `Its quick check of ${commit.slice(0, 8)}`;
    const text = github
      ? `${what} is still running, so nothing was merged and no merge copy went to GitHub (it would cancel that run). It stays approved in "Passed, held": the merge starts by itself when the run ends. Leave it in review.`
      : `${what} hasn't finished, so nothing was merged and no merge copy went to GitHub. It stays approved in "Passed, held": a pass starts the merge by itself, and a failure sends it back to its agent. Leave it in review.`;
    if (!t) return new ReviewHeldError(text);
    const { added } = await ensureSystemHold(db, t.id, [], github ? `Approved while its GitHub CI before review was running: it merges by itself once that run ends.` : `Approved while its quick check of ${commit.slice(0, 8)} was running: it merges by itself once that check passes.`);
    if (added) {
      await lineEvent(db, t, { event: "hold_started", hold: "quick_check", note: `${github ? GITHUB_WAIT_LABEL : CHECK_WAIT_LABEL} (${commit.slice(0, 8)})` });
      await record(db, {
        companyId: t.companyId,
        ticketId: t.id,
        kind: "review_hold_started",
        summary: github
          ? `Approved and held: GitHub's CI before review is still running on ${commit.slice(0, 8)}, and the merge's own GitHub run would cancel it, so nothing was merged yet. The merge starts by itself when that run ends. The reviews and any sign-off stand.`
          : `Approved and held: its quick check of ${commit.slice(0, 8)} is still running, so nothing was merged yet. A pass starts the merge by itself; a failure sends it back to its agent. The reviews and any sign-off stand.`,
      });
    }
    return new ReviewHeldError(text);
  }

  /**
   * BOS-3211 / BOS-4157: the project's release window is open and this ticket changes workflow files or the
   * "Docs checked up to" line in CHANGELOG.md. Boss Man's own hold, with no waits, puts it in
   * "Passed, held: release window (…)" with the approvals kept; releaseReadyHolds leaves it while the window is open,
   * and the window's close (or a CEO override with a reason) starts the merge again. Null when the window doesn't hold it.
   */
  async function holdForWindow(ticketId: string): Promise<ReviewHeldError | null> {
    const w = await releaseWindowHold(db, ticketId);
    if (!w) return null;
    const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
    const what = w.because === "docs_record" ? 'the "Docs checked up to" line in CHANGELOG.md' : "workflow files";
    const whyHalfMade = w.halfMade
      ? `A half-made release${w.halfMade.version ? ` of ${w.halfMade.version}` : ""} is waiting to be finished, and resuming it requires ${what} to stay as they are.`
      : `The Release Manager's docs check is on main, and a Release can't use it if ${what} change before the Release runs.`;
    const text = `Passed, held: ${w.label}. ${whyHalfMade} It stays approved and merges by itself when the window closes; leave it in review.`;
    if (!t) return new ReviewHeldError(text);
    const holdReason = w.halfMade
      ? `Release window: a half-made release${w.halfMade.version ? ` of ${w.halfMade.version}` : ""} is waiting to be finished, so this change to ${what} waits until a Release run finishes the release.`
      : `Release window: it changes ${what}, so it merges by itself once a Release run releases or is refused.`;
    const { added } = await ensureSystemHold(db, t.id, [], holdReason);
    if (added) {
      await lineEvent(db, t, { event: "hold_started", hold: "release_window", note: w.label.slice(0, 200) });
      await record(db, { companyId: t.companyId, ticketId: t.id, kind: "review_hold_started", summary: `Approved and held: ${w.label}. ${whyHalfMade} It merges by itself when the window closes; the reviews and any sign-off stand. Nothing to do.` });
    }
    return new ReviewHeldError(text);
  }

  /** True while the owner's "Merge it, or send it back?" sign-off card for this ticket is open (BOS-471). */
  async function ownerSignoffOpen(ticketId: string): Promise<boolean> {
    return !!(await openSignoffCard(db, ticketId));
  }

  /**
   * BOS-4262: puts a ticket in "Passed, held" on an already-open shared-gate-fault card so it waits safely
   * without attempting a push or losing its reviews.
   */
  async function holdOnGateFaultCard(ticketId: string, cardId: string): Promise<ReviewHeldError> {
    const [t] = await db.select({ id: tickets.id, companyId: tickets.companyId }).from(tickets).where(eq(tickets.id, ticketId));
    if (t) {
      const { added } = await ensureFaultHold(db, t.id, cardId, "The merge queue is paused for a shared gate fault (not caused by this branch); it merges by itself once pushes succeed again.");
      if (added) {
        await lineEvent(db, t, { event: "hold_started", hold: "card", decisionId: cardId, note: "shared gate fault" });
        await record(db, { companyId: t.companyId, ticketId: t.id, kind: "review_hold_started", summary: "Approved and held: the merge queue is paused under a shared gate-fault card that is not caused by this branch. Reviews stand and the merge resumes automatically once pushes succeed again. Nothing to do." });
      }
    }
    return new ReviewHeldError(`The merge queue is paused because of a shared gate fault not caused by this branch. The ticket stays approved in "Passed, held" and merges by itself once pushes succeed again; leave it in review.`);
  }

  /** BOS-4262: a second refusal shows the first one was the host too: that ticket waits under the card and its merge card goes. */
  async function holdFirstRefused(ticketId: string, cardId: string, push: PushKind | null): Promise<void> {
    const [first] = await db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, ticketId));
    if (first?.state !== "review") return;
    await noteGateFaultRefusal(db, cardId, ticketId, push);
    await holdOnGateFaultCard(ticketId, cardId);
    await clearMergeCards(db, ticketId, { by: "system", note: "Another ticket's merge was refused the same way, so this was not this ticket's fault: it waits under the one shared card and merges by itself.", at: now().toISOString() });
  }

  /**
   * BOS-4262: classifies a merge error; when it is a gate fault no branch caused (such as a refused push to the git
   * host or a runner disk/memory fault), raises/folds one shared-gate-fault card and holds this ticket on it instead
   * of raising a per-ticket merge-stuck card. Returns null for branch-specific refusals or unrelated errors.
   */
  async function holdForGateFault(ticketId: string, errMessage: string): Promise<ReviewHeldError | null> {
    try {
      if (!deps.fault) return null;
      const match = gateFaultKey(errMessage);
      if (!match) return null;
      const [row] = await db
        .select({ t: tickets, projectName: projects.name })
        .from(tickets)
        .innerJoin(projects, eq(projects.id, tickets.projectId))
        .where(eq(tickets.id, ticketId));
      if (!row) return null;
      const { t, projectName } = row;
      const standing = await standingProjectGateFault(db, t.companyId, t.projectId);
      if (standing) {
        await noteGateFaultRefusal(db, standing.id, t.id, match.push);
        return holdOnGateFaultCard(t.id, standing.id);
      }
      const judged = await claimOwnRefusal(db, t.companyId, t.projectId, t.id, match.push, now());
      if (judged.own) return null;
      const words =
        match.category === "push_refused"
          ? `The git host refused a merge push in "${projectName}" (${match.summary}). Because this refusal is not caused by any single branch, Boss Man paused the merge queue for "${projectName}" under this one card and held approved tickets in "Passed, held" with their reviews intact. Boss Man probes every 5 minutes and will close this card and resume merging automatically once a push goes through. Marking it "Got it" does not restart the queue.`
          : `A runner machine fault stopped a merge in "${projectName}" (${match.summary}). Boss Man paused the merge queue for "${projectName}" under this one card and held approved tickets in "Passed, held" with their reviews intact. Boss Man probes every 5 minutes and will close this card and resume merging automatically once a merge goes through. Marking it "Got it" does not restart the queue.`;
      // No ticketId: the card is the project's, so the first ticket closing must not take it down.
      const card = await deps.fault("shared-gate-fault", {
        companyId: t.companyId,
        subject: t.projectId,
        ref: {
          key: `shared-gate-fault:${t.projectId}`,
          projectId: t.projectId,
          category: match.category,
          push: match.push,
          toOwner: match.category === "push_refused",
          words,
        },
      });
      if (!card) return null;
      await noteGateFaultRefusal(db, card.id, t.id, match.push);
      await forgetOwnRefusals(db, t.companyId, t.projectId, match.push);
      const held = await holdOnGateFaultCard(t.id, card.id);
      if (judged.first) await holdFirstRefused(judged.first, card.id, match.push);
      return held;
    } catch (err) {
      console.warn(`shared gate fault for ${ticketId}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * Throws the refusal for whatever holds this ticket's merge (DR-061 Q2b, mergeHolds): the owner's sign-off card,
   * then a hold, then a holding card, then a wait on another ticket (which also puts it in "Passed, held").
   * With `beforePush` (BOS-3925), also records a `hold_started` row for hold kinds that do not create a new system hold
   * (sign-off card, reviewer hold, holding card) and uses mid-check wording for waits-on links.
   */
  async function refuseIfHeld(ticketId: string, o: { beforePush?: boolean; bypassFaultCardId?: string } = {}): Promise<void> {
    const holds = await mergeHolds(db, ticketId, o.bypassFaultCardId ? { bypassFaultCardId: o.bypassFaultCardId } : undefined);
    const [first] = holds;
    if (!first) return;
    if (first.kind === "signoff") throw new SignoffPendingError(first.id);
    // BOS-2303 / BOS-3211 / BOS-3925 / BOS-4262: Boss Man's own system hold delegates to the specific hold helper so it keeps the right
    // wording and never writes a duplicate hold_started row; only a reviewer's hold logs `review_hold`.
    const check = holds.find((h): h is Extract<typeof h, { kind: "check" }> => h.kind === "check");
    const gateFault = holds.find((h): h is Extract<typeof h, { kind: "gate_fault" }> => h.kind === "gate_fault");
    if (first.kind === "hold") {
      const h = await openHold(db, ticketId);
      const isSystem = !!h && !h.reviewerAgentId && !h.reviewRequestId;
      if (isSystem && check) throw await holdForCheck(ticketId, check.commit, !!check.github);
      if (isSystem && holds.some((x) => x.kind === "waits")) {
        const waiting = await holdForWaits(ticketId, o.beforePush ? { beforePush: true } : {});
        if (waiting) throw waiting;
      }
      if (isSystem && gateFault) throw await holdOnGateFaultCard(ticketId, gateFault.id);
      if (isSystem && holds.some((x) => x.kind === "release_window")) {
        const w = await holdForWindow(ticketId);
        if (w) throw w;
      }
      if (o.beforePush && !isSystem) {
        const [t] = await db.select({ id: tickets.id, companyId: tickets.companyId }).from(tickets).where(eq(tickets.id, ticketId));
        if (t) await lineEvent(db, t, { event: "hold_started", hold: "review_hold", ...(h?.reason ? { note: h.reason.slice(0, 200) } : {}) });
      }
      throw new ReviewHeldError();
    }
    if (first.kind === "card") {
      if (o.beforePush) {
        const [t] = await db.select({ id: tickets.id, companyId: tickets.companyId }).from(tickets).where(eq(tickets.id, ticketId));
        if (t) await lineEvent(db, t, { event: "hold_started", hold: "card", decisionId: first.id, note: "an open card holds this merge" });
      }
      throw cardHeld(first.id);
    }
    if (first.kind === "check") throw await holdForCheck(ticketId, first.commit, !!first.github);
    if (first.kind === "gate_fault") throw await holdOnGateFaultCard(ticketId, first.id);
    const waiting = await holdForWaits(ticketId, o.beforePush ? { beforePush: true } : {});
    if (waiting) throw waiting;
    if (gateFault) throw await holdOnGateFaultCard(ticketId, gateFault.id);
    const window = await holdForWindow(ticketId);
    if (window) throw window;
  }

  return {
    db,
    deps,
    now,
    state,
    landings,
    gate,
    queue,
    scanListWarning,
    landingBeat,
    phases,
    ciWaits,
    ciBudgetWaits,
    turnWaits,
    pushing,
    gitRetried,
    ciPassedTrees,
    ciCardWaiting,
    ciSweepFailures,
    ciTiming,
    beatNow,
    ticketWithRepo,
    clashOnMain,
    namedTickets,
    landingStale,
    prTarget,
    otherOpenBranches,
    carriedBetween,
    approvedAndWaiting,
    carriedOnHost,
    holdForSharedFailure,
    holdForGateFault,
    refuseUnchecked,
    refuseCarried,
    announceMerged,
    releaseMerged,
    finishMerged,
    afterMergeLeft,
    releaseGoLive,
    prepareMerged,
    closeAfterMerge,
    tellCeoLiveFix,
    pagePriorityMerge,
    tellCeo,
    wakeCiWatchers,
    mergeStuck,
    checkStuck,
    setGitNote,
    wait,
    tellAgent,
    mergeCarry,
    mergeRetarget,
    mergeTurnMinutes,
    templates,
    checkHoldInput,
    startHold,
    refsOf,
    holdForWaits,
    holdForWindow,
    ownerSignoffOpen,
    refuseIfHeld,
  };
}

/** The shared state and helpers a moved part takes as its `ctx` (BOS-1886 plan, section 2). */
export type ReviewCtx = ReturnType<typeof reviewContext>;

/**
 * A moved part's arguments after `ctx`: what its delegate line in review.ts takes. The `any` return is on purpose: matched
 * against `any`, TypeScript doesn't resolve the part's own return type, which (through `this.approve` and the like) depends
 * on the review service's type, so `unknown` here would make that type circular. Parameters<> does the same.
 */
export type Rest<F> = F extends (ctx: ReviewCtx, ...a: infer A) => any ? A : never;
