// One closer for every card Boss Man raises itself (DR-016, BOS-470). A card names the conditions
// under which its cause is gone in `context.clearWhen`; this checks them against the database and
// withdraws the card with a one-line reason the owner can read, on any tier: Boss Man is closing
// its own card, not overruling a person. Agent-raised questions have no conditions and are left to
// a person, except an add-on's setup card (raise_decision with setsUp, DR-023 D, BOS-522), which goes
// once that add-on is seen working.
import { and, eq, gt, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import { stateWordsInSentence } from "@boss-man/shared";
import { releaseClearedKey } from "./card-keys.js";
import { isAlertKind, kindRow } from "./alert-kinds.js";
import { mergeContext } from "./decision-context.js";
import type { Db } from "../db/client.js";
import { DEFAULT_LOGIN_ID } from "./account-used-up.js";
import { agents, decisions, expectations, features, fundingSources, modelPrices, reviewHolds, reviewRequests, runners, runs, secrets, settings, ticketDependencies, tickets, wakes, watchdogFlags } from "../db/schema.js";
import { COST_REPAIR_HELD } from "./cost-repair.js";
import { PRICE_REFRESH_KEY, type PriceRefreshState } from "./model-price-read.js";
import { record } from "./activity.js";
import { dropSettledCardWakes } from "./settled-card-wakes.js";
import { notifyCeoPlansCardClosed } from "./plan-refs.js";
import { signoffClearedReason } from "./signoff.js";
import { allMergeOrder, commitIsLive } from "./go-live-wait.js";
import { runnerImageCommit } from "./runner-image.js";
import { ADDON_LABELS, ADDONS, type Addon, type AddonFacts } from "./addons.js";
import { FAILURE_WINDOW_MS, failedSince } from "./merge-failures.js";
import { backInBandReason, unpricedGoneReason } from "./cost-check.js";
import { reconcileClosedReason } from "./spend-reconcile.js";
import { idleSlotsGoneReason } from "./idle-slots-alert.js";
import { backupFreshReason } from "./daily-backup.js";
import { sweepStepOkReason } from "./sweep-step-guard.js";
import { hostWarningGoneReason } from "./host-warnings.js";
import { releaseResultWatchOkReason } from "./release-result-watch.js";
import { reservedMemoryOkReason, runnerMemoryFitsReason } from "./check-limit.js";
import { ceoCardAnsweredReason } from "./owner-follow-up.js";
import { expectationMetReason, updateWaitGoneReason, trendUpReason } from "./stuck-ledger.js";
import { featureHasOpenDeliveryTickets } from "./stuck-ledger-readback.js";
import { lineClearReason } from "./stuck-line-rules.js";
import { fundingFiguresAgreeNow } from "./stuck-ledger-funding.js";
import { folderFlag } from "./folder-ceilings.js";
import { googleAgents } from "./google-stopped-card.js";
import { dailyInstallFreshReason } from "./stuck-ledger-daily-install.js";
import { groupedUndeliveredQuestion, type UndeliveredGroup, type UndeliveredMember } from "./fault-match.js";
import type { ActiveWait } from "./update-waits.js";

/** One machine-checkable reason a card can go: a fixed shape, never free text. */
export type ClearWhen =
  | { kind: "runActive"; runId: string }
  /**
   * A silent-run card (BOS-4652): the run ended, or posted on its ticket after the card was raised.
   * Unlike runActive this ignores lastEventAt, so a busy run that still has not posted keeps its card.
   */
  | { kind: "runPostedOrEnded"; runId: string }
  | { kind: "agentRanOk"; agentId: string }
  | { kind: "ticketDone"; ticketId: string }
  | { kind: "ticketLeft"; ticketId: string; state: string }
  /** An agent's question names the ticket whose merge settles it (BOS-1161): merged (a merge commit is recorded) or done. */
  | { kind: "ticketMerged"; ticketId: string }
  /**
   * An agent's question waits on a runner rebuild (BOS-1161): the company's runner image is no longer the one it
   * was when the card was raised (`from`, null when no commit was recorded then), and a commit is now recorded.
   */
  | { kind: "runnerRebuilt"; companyId: string; from: string | null }
  /** An agent's question waits on a deploy containing a commit (BOS-1161): the running server was built from it or from a later merge. `commit` is the full sha. */
  | { kind: "serverHasCommit"; commit: string }
  /**
   * A roadmap feature that had no open ticket now has one (BOS-595): the work for it is underway, so
   * the CEO's card has done its job. A sub-task alone doesn't count: it belongs to a parent already
   * counted, so this looks at top-level tickets only.
   */
  | { kind: "featureHasTicket"; featureId: string }
  /** Start-failure cards name the wake that failed: the runner must be connected and that wake must have started (BOS-475 E). */
  | { kind: "runnerConnected"; companyId: string; wakeId?: string }
  /** Usage-limit cards: the account has room again (the same test as the scheduler's account pick). */
  | { kind: "limitReset"; fundingSourceId: string }
  /**
   * Auth and credit-failure cards: a run on that account has finished cleanly since the card was raised.
   * A revoked key or an empty credit balance leaves the quota windows untouched, so "room again" is true
   * at once; only a clean run proves the credential is fixed (BOS-469, security review).
   */
  | { kind: "accountRanOk"; fundingSourceId: string }
  /**
   * The owner's sign-off card (DR-021): the ticket no longer waits on the sign-off. It was signed off, merged,
   * cancelled or moved out of review, a new review round started, or its risk no longer needs the owner.
   */
  | { kind: "signoffNotWaiting"; ticketId: string }
  /** BOS-2582: the owner's card for a review no agent could take: the ticket left review, or a reviewer now holds an open review. */
  | { kind: "noReviewerGone"; ticketId: string }
  /**
   * An add-on's setup card (DR-023 D): the add-on reads running, seen working after the card was raised.
   * "Running" alone isn't enough: Tailscale stays running for a day after its last request and ntfy until
   * the next push fails, so a card raised to fix one that has just broken would close at once on the old
   * reading (the BOS-469 lesson). A request through the edge or a push that went through since then proves it.
   */
  | { kind: "addonRunning"; addon: Addon }
  /** No-progress cards (BOS-593): a work run in that company has finished cleanly since the card was raised. */
  | { kind: "companyRanOk"; companyId: string }
  /** A server-health card (BOS-640): its rule (memory or freezes) has stayed under its level for 30 minutes. */
  | { kind: "serverCalm"; rule: "memory" | "freezes" }
  /** BOS-4032: the runner-memory-over card: the launcher's last budget fits the machine. */
  | { kind: "runnerMemoryFits" }
  /** BOS-4103: the reserved-memory-near card: the server's and database's memory is under 70% of their limits. */
  | { kind: "reservedMemoryOk" }
  /**
   * The owner's held-off-portal card (BOS-1358): the feature's portal place is settled some other way —
   * someone ticked it on, or marked it keep-off by hand — so asking is no longer needed.
   */
  | { kind: "featurePortalSettled"; featureId: string }
  /** A repeated-merge-failure card (BOS-1461): no failed attempt of that reason for 30 minutes. */
  | { kind: "mergeFailuresCalm"; companyId: string; reason: string }
  /** The cost sanity check's card (BOS-1866): the company's latest checked runs are all in band. */
  | { kind: "costBackInBand"; companyId: string }
  /** The monthly spend reconciliation's card (BOS-3207): the month is back in band, or it is over (a month after it). */
  | { kind: "spendReconcileClosed"; companyId: string; month: string }
  /** The held-cost-repair card (BOS-3206): the owner applied the correction anyway, so the held marker is gone. */
  | { kind: "costRepairReleased"; companyId: string }
  /** The Google sign-in card (BOS-3379): agy on the company's runner (any runner, on an older card) says it is signed in again. */
  | { kind: "googleSignedIn"; fundingSourceId: string; companyId?: string }
  /** The ChatGPT sign-in card (BOS-4885): the company's runner is signed in again, or its sign-in was removed on purpose. */
  | { kind: "chatgptSignedIn"; companyId: string }
  /** The Google-agents-stopped card (BOS-4616): the company's runner starts agy again (or there is no Google source or runner any more). */
  | { kind: "googleAgyStarts"; companyId: string }
  /** The owner's Google-agents-stopped card (BOS-4616): the CEO can act again, so the next reading tells it instead. */
  | { kind: "ceoCanAct"; companyId: string }
  /** BOS-5088: the CEO-cannot-work owner card's cause (a shared start-hold code) is gone. */
  | { kind: "ceoStartCauseGone"; companyId: string; cause: string }
  /** The idle-slots alert's card (BOS-1881): free slots no longer outnumber the startable Ready tickets, or nobody is idle. */
  | { kind: "idleSlotsGone"; companyId: string }
  /** The daily-backup card (BOS-2176): a new automatic backup was saved, so the newest is under 36 hours old. */
  | { kind: "backupFresh" }
  /** The landing-turn-late card (BOS-2359): that ticket no longer holds its project's landing turn. */
  | { kind: "landingTurnEnded"; companyId: string; ticketId: string }
  /** A failing sweep step's card (BOS-2160): the step ran without an error in the last pass. */
  | { kind: "sweepStepOk"; step: string }
  | { kind: "hostWarningGone"; key: string }
  /** A release-result watch alert (BOS-4769): the GitHub releases list was read successfully again. */
  | { kind: "releaseResultWatchOk"; key: string }
  /** BOS-3397: an owner follow-up notice ("the CEO has not answered"): the CEO's card it follows is no longer open. */
  | { kind: "ceoCardAnswered"; decisionId: string }
  /** A token-expiry card (BOS-2825): that secret now has a newer version (a new value was saved), or its end date changed (BOS-4012). */
  | { kind: "secretReplaced"; secretId: string; version: number; expiresAt?: string | null }
  /** BOS-2870: the card about a review hold left unreleased: the hold was released or cancelled. */
  | { kind: "holdClosed"; holdId: string }
  /** DR-085 (BOS-3245): a stuck-work fault from the ledger's table: its rule's `met` is now true (stuck-ledger.ts). */
  | { kind: "expectationMet"; expectationId: string }
  /** DR-085 (BOS-3245): an overdue update wait's fault: that wait (kind and start) is no longer on. */
  | { kind: "updateWaitGone"; waitKind: string; since: string }
  /** DR-085 (BOS-3249): a feature whose tickets were all done is now marked Released. */
  | { kind: "featureReleased"; featureId: string }
  /** DR-085 (BOS-3249): a pile that was up more than 30% week on week is no longer up (trend-up's fault). */
  | { kind: "stuckTrendCalm"; pile: string }
  /** DR-085 (BOS-3247), the merge and check line's faults (stuck-line-rules.ts lineClearReason): */
  /** no check has failed with that key for 30 minutes (shared-check-failure). */
  | { kind: "checkFailureQuiet"; companyId: string; key: string }
  /** BOS-4262: a push of the refused kind (`push`; anything landing when null) went through after the card was raised (shared-gate-fault). */
  | { kind: "gateFaultCleared"; companyId: string; projectId: string; key: string; push: string | null }
  /** the stall (empty seat or thrash) no longer stands on that project's merge train (merge-line-stalled). */
  | { kind: "mergeStallGone"; projectId: string; cause: string }
  /** the queued check that sat behind a free slot is running or finished (idle-check-slot). */
  | { kind: "checkJobTaken"; jobId: string }
  /** the project's main is no longer red (main-red). */
  | { kind: "mainGreen"; projectId: string }
  /** the check queue is no longer growing (queue-growing). */
  | { kind: "queueGrowthOver"; companyId: string }
  /** BOS-4085: no queued pre-review check for the company has waited past QUICK_CEILING_MIN (quick-check-overdue). */
  | { kind: "quickChecksWithinCeiling"; companyId: string }
  /** DR-085 (BOS-3392): a Claude account's booked use and its own quota reading agree again on the last complete day (funding-figure-mismatch's fault). */
  | { kind: "fundingFiguresAgree"; sourceId: string }
  /** BOS-3548: a Boss Man folder is back under its ceiling, or has stopped growing, or is no longer measured (folder-over-ceiling's fault). */
  | { kind: "folderUnderCeiling"; key: string }
  /** BOS-4225: the daily install test's stored newest run is fresh and green again (daily-install-stale's fault). */
  | { kind: "dailyInstallFresh"; companyId: string }
  /**
   * BOS-3383: a model with no list price on a dollar-measured funding source. Closes when Boss Man has a price for the
   * model, or the source is gone or no longer of the kind (`sourceKind`) the card was raised for (cost-check.ts).
   */
  | { kind: "unpricedModelGone"; fundingSourceId: string; model: string; sourceKind: string }
  /** BOS-4538: a grouped undelivered-wakes alert holds each member's own clearWhen; each member drops off when met, and the card closes when none are left. */
  | { kind: "undeliveredGroupCleared" }
  /** A held price (BOS-3485): the CEO applied or kept it, or the provider's price came back within 2x, so nothing is held. */
  | { kind: "priceHeldGone"; provider: string; model: string }
  /** An unreadable price list (BOS-3485): it has been read again, or nothing needs it any more. */
  | { kind: "priceSourceRead"; provider: string }
  /** BOS-5038: none of the watchdog flags the card lists (context.ruleCard.flagIds) is still open. */
  | { kind: "watchdogFlagsClosed" };

type Card = { id: string; companyId: string; status: string; createdAt: Date; question: string; context: unknown };

/** The conditions on a card, if they are well formed. A value that isn't one of the rows is ignored rather than guessed at. */
export function clearWhenOf(context: unknown): ClearWhen[] {
  const raw = (context as { clearWhen?: unknown } | null)?.clearWhen;
  if (!Array.isArray(raw)) return [];
  // Cards raised before BOS-4012 keep the token's date only in tokenExpiry.expiresAt; fall back to it so clearing or
  // moving the stored date still closes them.
  const tokenExpiry = (context as { tokenExpiry?: unknown } | null)?.tokenExpiry;
  const raisedExpiresAt =
    tokenExpiry && typeof tokenExpiry === "object" && typeof (tokenExpiry as Record<string, unknown>).expiresAt === "string"
      ? ((tokenExpiry as Record<string, unknown>).expiresAt as string)
      : undefined;
  const out: ClearWhen[] = [];
  for (const x of raw) {
    if (!x || typeof x !== "object") continue;
    const c = x as Record<string, unknown>;
    switch (c.kind) {
      case "runActive":
        if (typeof c.runId === "string") out.push({ kind: "runActive", runId: c.runId });
        break;
      case "runPostedOrEnded":
        if (typeof c.runId === "string") out.push({ kind: "runPostedOrEnded", runId: c.runId });
        break;
      case "agentRanOk":
        if (typeof c.agentId === "string") out.push({ kind: "agentRanOk", agentId: c.agentId });
        break;
      case "ticketDone":
        if (typeof c.ticketId === "string") out.push({ kind: "ticketDone", ticketId: c.ticketId });
        break;
      case "ticketLeft":
        if (typeof c.ticketId === "string" && typeof c.state === "string") out.push({ kind: "ticketLeft", ticketId: c.ticketId, state: c.state });
        break;
      case "ticketMerged":
        if (typeof c.ticketId === "string") out.push({ kind: "ticketMerged", ticketId: c.ticketId });
        break;
      case "runnerRebuilt":
        if (typeof c.companyId === "string" && (c.from === null || typeof c.from === "string")) out.push({ kind: "runnerRebuilt", companyId: c.companyId, from: c.from });
        break;
      case "serverHasCommit":
        if (typeof c.commit === "string" && /^[0-9a-f]{40}$/i.test(c.commit)) out.push({ kind: "serverHasCommit", commit: c.commit.toLowerCase() });
        break;
      case "featureHasTicket":
        if (typeof c.featureId === "string") out.push({ kind: "featureHasTicket", featureId: c.featureId });
        break;
      case "runnerConnected":
        if (typeof c.companyId === "string") out.push({ kind: "runnerConnected", companyId: c.companyId, ...(typeof c.wakeId === "string" ? { wakeId: c.wakeId } : {}) });
        break;
      case "limitReset":
        if (typeof c.fundingSourceId === "string") out.push({ kind: "limitReset", fundingSourceId: c.fundingSourceId });
        break;
      case "accountRanOk":
        if (typeof c.fundingSourceId === "string") out.push({ kind: "accountRanOk", fundingSourceId: c.fundingSourceId });
        break;
      case "companyRanOk":
        if (typeof c.companyId === "string") out.push({ kind: "companyRanOk", companyId: c.companyId });
        break;
      case "signoffNotWaiting":
        if (typeof c.ticketId === "string") out.push({ kind: "signoffNotWaiting", ticketId: c.ticketId });
        break;
      case "noReviewerGone":
        if (typeof c.ticketId === "string") out.push({ kind: "noReviewerGone", ticketId: c.ticketId });
        break;
      case "addonRunning":
        if ((ADDONS as readonly unknown[]).includes(c.addon)) out.push({ kind: "addonRunning", addon: c.addon as Addon });
        break;
      case "serverCalm":
        if (c.rule === "memory" || c.rule === "freezes") out.push({ kind: "serverCalm", rule: c.rule });
        break;
      case "backupFresh":
        out.push({ kind: "backupFresh" });
        break;
      case "runnerMemoryFits":
        out.push({ kind: "runnerMemoryFits" });
        break;
      case "reservedMemoryOk":
        out.push({ kind: "reservedMemoryOk" });
        break;
      case "featurePortalSettled":
        if (typeof c.featureId === "string") out.push({ kind: "featurePortalSettled", featureId: c.featureId });
        break;
      case "costBackInBand":
        if (typeof c.companyId === "string") out.push({ kind: "costBackInBand", companyId: c.companyId });
        break;
      case "unpricedModelGone":
        if (typeof c.fundingSourceId === "string" && typeof c.model === "string" && typeof c.sourceKind === "string") out.push({ kind: "unpricedModelGone", fundingSourceId: c.fundingSourceId, model: c.model, sourceKind: c.sourceKind });
        break;
      case "priceHeldGone":
        if (typeof c.provider === "string" && typeof c.model === "string") out.push({ kind: "priceHeldGone", provider: c.provider, model: c.model });
        break;
      case "priceSourceRead":
        if (typeof c.provider === "string") out.push({ kind: "priceSourceRead", provider: c.provider });
        break;
      case "spendReconcileClosed":
        if (typeof c.companyId === "string" && typeof c.month === "string") out.push({ kind: "spendReconcileClosed", companyId: c.companyId, month: c.month });
        break;
      case "costRepairReleased":
        if (typeof c.companyId === "string") out.push({ kind: "costRepairReleased", companyId: c.companyId });
        break;
      case "googleSignedIn":
        if (typeof c.fundingSourceId === "string") out.push({ kind: "googleSignedIn", fundingSourceId: c.fundingSourceId, ...(typeof c.companyId === "string" ? { companyId: c.companyId } : {}) });
        break;
      case "chatgptSignedIn":
        if (typeof c.companyId === "string") out.push({ kind: "chatgptSignedIn", companyId: c.companyId });
        break;
      case "googleAgyStarts":
        if (typeof c.companyId === "string") out.push({ kind: "googleAgyStarts", companyId: c.companyId });
        break;
      case "ceoCanAct":
        if (typeof c.companyId === "string") out.push({ kind: "ceoCanAct", companyId: c.companyId });
        break;
      case "ceoStartCauseGone":
        if (typeof c.companyId === "string" && typeof c.cause === "string") out.push({ kind: "ceoStartCauseGone", companyId: c.companyId, cause: c.cause });
        break;
      case "idleSlotsGone":
        if (typeof c.companyId === "string") out.push({ kind: "idleSlotsGone", companyId: c.companyId });
        break;
      case "hostWarningGone":
        if (typeof c.key === "string") out.push({ kind: "hostWarningGone", key: c.key });
        break;
      case "releaseResultWatchOk":
        if (typeof c.key === "string") out.push({ kind: "releaseResultWatchOk", key: c.key });
        break;
      case "ceoCardAnswered":
        if (typeof c.decisionId === "string") out.push({ kind: "ceoCardAnswered", decisionId: c.decisionId });
        break;
      case "secretReplaced":
        if (typeof c.secretId === "string" && typeof c.version === "number") {
          const expiresAt = typeof c.expiresAt === "string" || c.expiresAt === null ? c.expiresAt : raisedExpiresAt;
          out.push({
            kind: "secretReplaced",
            secretId: c.secretId,
            version: c.version,
            ...(expiresAt !== undefined ? { expiresAt } : {}),
          });
        }
        break;
      case "sweepStepOk":
        if (typeof c.step === "string") out.push({ kind: "sweepStepOk", step: c.step });
        break;
      case "landingTurnEnded":
        if (typeof c.companyId === "string" && typeof c.ticketId === "string") out.push({ kind: "landingTurnEnded", companyId: c.companyId, ticketId: c.ticketId });
        break;
      case "mergeFailuresCalm":
        if (typeof c.companyId === "string" && typeof c.reason === "string") out.push({ kind: "mergeFailuresCalm", companyId: c.companyId, reason: c.reason });
        break;
      case "holdClosed":
        if (typeof c.holdId === "string") out.push({ kind: "holdClosed", holdId: c.holdId });
        break;
      case "expectationMet":
        if (typeof c.expectationId === "string") out.push({ kind: "expectationMet", expectationId: c.expectationId });
        break;
      case "updateWaitGone":
        if (typeof c.waitKind === "string" && typeof c.since === "string") out.push({ kind: "updateWaitGone", waitKind: c.waitKind, since: c.since });
        break;
      case "featureReleased":
        if (typeof c.featureId === "string") out.push({ kind: "featureReleased", featureId: c.featureId });
        break;
      case "stuckTrendCalm":
        if (typeof c.pile === "string") out.push({ kind: "stuckTrendCalm", pile: c.pile });
        break;
      case "checkFailureQuiet":
        if (typeof c.companyId === "string" && typeof c.key === "string") out.push({ kind: "checkFailureQuiet", companyId: c.companyId, key: c.key });
        break;
      case "gateFaultCleared":
        if (typeof c.companyId === "string" && typeof c.projectId === "string" && typeof c.key === "string") out.push({ kind: "gateFaultCleared", companyId: c.companyId, projectId: c.projectId, key: c.key, push: typeof c.push === "string" ? c.push : null });
        break;
      case "mergeStallGone":
        if (typeof c.projectId === "string" && typeof c.cause === "string") out.push({ kind: "mergeStallGone", projectId: c.projectId, cause: c.cause });
        break;
      case "checkJobTaken":
        if (typeof c.jobId === "string") out.push({ kind: "checkJobTaken", jobId: c.jobId });
        break;
      case "mainGreen":
        if (typeof c.projectId === "string") out.push({ kind: "mainGreen", projectId: c.projectId });
        break;
      case "queueGrowthOver":
        if (typeof c.companyId === "string") out.push({ kind: "queueGrowthOver", companyId: c.companyId });
        break;
      case "quickChecksWithinCeiling":
        if (typeof c.companyId === "string") out.push({ kind: "quickChecksWithinCeiling", companyId: c.companyId });
        break;
      case "fundingFiguresAgree":
        if (typeof c.sourceId === "string") out.push({ kind: "fundingFiguresAgree", sourceId: c.sourceId });
        break;
      case "folderUnderCeiling":
        if (typeof c.key === "string") out.push({ kind: "folderUnderCeiling", key: c.key });
        break;
      case "dailyInstallFresh":
        if (typeof c.companyId === "string") out.push({ kind: "dailyInstallFresh", companyId: c.companyId });
        break;
      case "undeliveredGroupCleared":
        out.push({ kind: "undeliveredGroupCleared" });
        break;
      case "watchdogFlagsClosed":
        out.push({ kind: "watchdogFlagsClosed" });
        break;
      default:
        break;
    }
  }
  return out;
}

/** What an agent may name in raise_decision's `clearsWhen` (BOS-1161): only conditions Boss Man can check. Each is an alternative. */
export type ClearsWhenInput = { ticketMerged?: string; ticketDone?: string; runnerRebuilt?: boolean; serverHasCommit?: string };

/**
 * Turns an agent's `clearsWhen` into stored conditions, or says why it can't. A ticket must be in the company, and a
 * commit must be one Boss Man can place in merge order (the server has no git), so a condition that could never be
 * checked is refused now rather than leaving a card that never closes.
 */
export async function clearsWhenToConditions(db: Db, companyId: string, input: ClearsWhenInput): Promise<{ error: string } | { clearWhen: ClearWhen[] }> {
  const out: ClearWhen[] = [];
  for (const [key, ticketId] of [["ticketMerged", input.ticketMerged], ["ticketDone", input.ticketDone]] as const) {
    if (!ticketId) continue;
    const [t] = await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.companyId, companyId)));
    if (!t) return { error: `clearsWhen.${key}: no ticket with that ID in your company.` };
    out.push(key === "ticketMerged" ? { kind: "ticketMerged", ticketId } : { kind: "ticketDone", ticketId });
  }
  if (input.runnerRebuilt) out.push({ kind: "runnerRebuilt", companyId, from: await runnerImageCommit(db, companyId) });
  if (input.serverHasCommit) {
    const want = input.serverHasCommit.toLowerCase();
    const hits = (await allMergeOrder(db, companyId)).filter((c) => c.startsWith(want));
    if (hits.length !== 1) return { error: `clearsWhen.serverHasCommit: ${hits.length ? "that prefix matches more than one merge" : "Boss Man can't place that commit"}; give the full or a longer sha of a commit that a ticket merged as.` };
    out.push({ kind: "serverHasCommit", commit: hits[0]! });
  }
  if (!out.length) return { error: "clearsWhen names no condition. Give ticketMerged, ticketDone, runnerRebuilt or serverHasCommit, or leave clearsWhen out." };
  return { clearWhen: out };
}

export type AlertClearingDeps = {
  /** Whether a runner is connected right now (the runners service knows; the database only has lastSeenAt). */
  isConnected: (runnerId: string) => boolean;
  /** Whether a funding source has room for a new run again; the scheduler's own test, so the two never disagree. */
  hasRoom: (fundingSourceId: string) => Promise<boolean>;
  /** Which add-ons are running (DR-023); without it an add-on setup card stays open. */
  addons?: () => Promise<AddonFacts>;
  /** Moves a ticket that waited on a closed card back to ready once nothing else holds it, and wakes its assignee. */
  release?: (ticketId: string) => Promise<unknown>;
  /** Why a server-health rule's card can go (server-health.ts), or null while it can't; without it those cards stay open. */
  serverCalm?: (rule: "memory" | "freezes") => string | null;
  /** How many more work runs the company could start now (the scheduler's `freeSlots`). No longer read by the "nothing is running" card's closer (BOS-2358). */
  freeSlots?: (companyId: string) => Promise<number>;
  /** BOS-4616: whether the company's CEO can act on a card now (google-stopped-card.ts stuckCeo); without it that condition never clears. */
  ceoCanAct?: (companyId: string) => Promise<boolean>;
  /** BOS-5088: the cause that stops the CEO starting, or null; for the CEO-cannot-work card's closer. */
  ceoStartCause?: (companyId: string) => Promise<{ code: string; retrying?: boolean } | null>;
  /** BOS-2359: whether the ticket still holds a landing turn in the company; without it the landing-turn-late card stays open. */
  landingTurnHeld?: (companyId: string, ticketId: string) => Promise<boolean>;
  /** The commit this server was built from (BOSSMAN_COMMIT); without it a "server has commit" condition never clears. */
  liveCommit?: () => string | null;
  /** DR-085: the live update waits with the landing facts (app.ts currentUpdateWaits); absent: activeWaits(db) alone. */
  updateWaits?: () => Promise<ActiveWait[]>;
  /** BOS-3247: whether the merge train still has that stall standing (merge-stall.ts); without it a merge-line-stalled fault stays open. */
  mergeStallStanding?: (projectId: string, cause: string) => boolean;
  now?: () => Date;
};

const hhmm = (d: Date) => d.toISOString().slice(11, 16);

/**
 * BOS-4788: the conditions that mean the problem itself is over, so an answered card may let go of its key.
 * Left out: a card raised once ever (spend reconcile, held cost repair, stalled run), one whose answered key
 * is read back (held-off portal), and one that only hands the news to someone else (ceoCanAct).
 */
const SAYS_PROBLEM_GONE = new Set<ClearWhen["kind"]>([
  "accountRanOk", "addonRunning", "agentRanOk", "backupFresh", "ceoStartCauseGone", "chatgptSignedIn", "checkFailureQuiet", "companyRanOk", "costBackInBand",
  "featureHasTicket", "folderUnderCeiling", "fundingFiguresAgree", "gateFaultCleared", "googleAgyStarts", "googleSignedIn", "hostWarningGone",
  "idleSlotsGone", "landingTurnEnded", "limitReset", "mainGreen", "mergeFailuresCalm", "mergeStallGone", "noReviewerGone",
  "queueGrowthOver", "quickChecksWithinCeiling", "releaseResultWatchOk", "reservedMemoryOk", "runnerConnected", "runnerMemoryFits", "secretReplaced", "serverCalm",
  "stuckTrendCalm", "sweepStepOk", "unpricedModelGone",
]);

export function alertClearing(db: Db, deps: AlertClearingDeps) {
  const now = deps.now ?? (() => new Date());

  /** Plain words for why a condition has stopped being true, or null while it still holds. */
  async function reasonIfCleared(c: ClearWhen, card: Card, addonFacts: () => Promise<AddonFacts | null>): Promise<string | null> {
    switch (c.kind) {
      case "runActive": {
        const [r] = await db.select({ endedAt: runs.endedAt, lastEventAt: runs.lastEventAt, outcome: runs.outcome }).from(runs).where(eq(runs.id, c.runId));
        if (!r) return "the run is no longer on record";
        if (r.endedAt) return `the run ended${(r.outcome ?? "").match(/^(error:|lost:|interrupted)/) ? "" : " normally"} at ${hhmm(r.endedAt)}`;
        if (r.lastEventAt && r.lastEventAt.getTime() > card.createdAt.getTime()) return "the run is active again";
        return null;
      }
      case "runPostedOrEnded": {
        const [r] = await db.select({ endedAt: runs.endedAt, lastPostAt: runs.lastPostAt, outcome: runs.outcome }).from(runs).where(eq(runs.id, c.runId));
        if (!r) return "the run is no longer on record";
        if (r.endedAt) return `the run ended${(r.outcome ?? "").match(/^(error:|lost:|interrupted)/) ? "" : " normally"} at ${hhmm(r.endedAt)}`;
        if (r.lastPostAt && r.lastPostAt.getTime() > card.createdAt.getTime()) return `the agent posted on the ticket at ${hhmm(r.lastPostAt)}`;
        return null;
      }
      case "agentRanOk": {
        // A run that finished without an error, since the card was raised, with no new trip of the same
        // guard after it (a fresh trip frees the key and raises a fresh card, DR-016 E).
        const [clean] = await db
          .select({ endedAt: runs.endedAt, outcome: runs.outcome })
          .from(runs)
          .where(and(eq(runs.agentId, c.agentId), gt(runs.startedAt, card.createdAt), sql`${runs.endedAt} is not null`, sql`coalesce(${runs.outcome}, '') not like 'error:%'`, sql`coalesce(${runs.outcome}, '') not like 'lost:%'`, sql`coalesce(${runs.outcome}, '') not like 'interrupted'`))
          .orderBy(runs.endedAt)
          .limit(1);
        if (!clean?.endedAt) return null;
        return `the agent finished a clean run at ${hhmm(clean.endedAt)}`;
      }
      case "ticketDone": {
        const [t] = await db.select({ state: tickets.systemState, title: tickets.title }).from(tickets).where(eq(tickets.id, c.ticketId));
        if (!t) return "the ticket is no longer on record";
        return t.state === "done" ? `the ticket "${t.title}" is finished` : null;
      }
      case "ticketLeft": {
        const [t] = await db.select({ state: tickets.systemState, title: tickets.title }).from(tickets).where(eq(tickets.id, c.ticketId));
        if (!t) return "the ticket is no longer on record";
        return t.state !== c.state ? `the ticket "${t.title}" is ${t.state === "done" ? "finished" : `now ${stateWordsInSentence(t.state)}`}` : null;
      }
      case "ticketMerged": {
        const [t] = await db.select({ state: tickets.systemState, title: tickets.title, mergeCommit: tickets.mergeCommit }).from(tickets).where(eq(tickets.id, c.ticketId));
        if (!t) return "the ticket is no longer on record";
        return t.state === "done" || t.mergeCommit ? `the ticket "${t.title}" is merged` : null;
      }
      case "runnerRebuilt": {
        const image = await runnerImageCommit(db, c.companyId);
        return image && image !== c.from ? "the runners were rebuilt" : null;
      }
      case "serverHasCommit": {
        // The recorded live commit decides; the commit this process was built from only stands in before any is recorded.
        return (await commitIsLive(db, card.companyId, c.commit, "server", { serverFallback: deps.liveCommit?.() })) ? "the server running now contains that change" : null;
      }
      case "featureHasTicket": {
        const [f] = await db.select({ title: features.title }).from(features).where(eq(features.id, c.featureId));
        if (!f) return "the feature is no longer on record";
        const [t] = await db
          .select({ id: tickets.id })
          .from(tickets)
          .where(and(eq(tickets.featureId, c.featureId), isNull(tickets.parentTicketId), ne(tickets.systemState, "done")))
          .limit(1);
        return t ? `"${f.title}" now has an open ticket` : null;
      }
      case "runnerConnected": {
        const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, c.companyId));
        if (!runner || !deps.isConnected(runner.id)) return null;
        if (!c.wakeId) return "the runner is connected again";
        // The failed wake must have been started since the card was raised, or nothing was fixed (BOS-475 E).
        // A wake's runId is set when its run is launched (and null again when it ends without one).
        const [wake] = await db.select({ runId: wakes.runId, createdAt: wakes.createdAt }).from(wakes).where(eq(wakes.id, c.wakeId));
        return wake?.runId ? "the runner is connected again and the wake has started" : null;
      }
      case "limitReset": {
        return (await deps.hasRoom(c.fundingSourceId)) ? "the account has room again" : null;
      }
      case "accountRanOk": {
        // A run on this account that finished without an error, since the card was raised. Only that proves
        // a revoked key, a logged-out session or an empty credit balance is fixed (BOS-469, security review).
        // "company" is the card's company's default Claude login (BOS-3730): a Claude agent's run there records no source.
        const onAccount =
          c.fundingSourceId === DEFAULT_LOGIN_ID
            ? and(eq(runs.companyId, card.companyId), isNull(runs.fundingSourceId), sql`exists (select 1 from ${agents} where ${agents.id} = ${runs.agentId} and ${agents.agentKind} = 'claude')`)
            : eq(runs.fundingSourceId, c.fundingSourceId);
        const [clean] = await db
          .select({ endedAt: runs.endedAt })
          .from(runs)
          .where(and(onAccount, gt(runs.startedAt, card.createdAt), sql`${runs.endedAt} is not null`, sql`coalesce(${runs.outcome}, '') not like 'error:%'`, sql`coalesce(${runs.outcome}, '') not like 'lost:%'`, sql`coalesce(${runs.outcome}, '') not like 'interrupted'`))
          .orderBy(runs.endedAt)
          .limit(1);
        return clean?.endedAt ? `a run on the account succeeded at ${hhmm(clean.endedAt)}` : null;
      }
      case "companyRanOk": {
        // Ended after the card, not started after it: a long run that was going all along and then finishes
        // cleanly is the company moving again. Chat runs, stopped or cancelled runs, and the CEO run that
        // only read the card (origin "decision") are not progress: the last would close the card at once.
        const [clean] = await db
          .select({ endedAt: runs.endedAt })
          .from(runs)
          .where(and(eq(runs.companyId, c.companyId), gt(runs.endedAt, card.createdAt), sql`${runs.purpose} is distinct from 'chat'`, sql`${runs.origin} is distinct from 'decision'`, sql`coalesce(${runs.outcome}, '') not like 'error:%'`, sql`coalesce(${runs.outcome}, '') not like 'lost:%'`, sql`coalesce(${runs.outcome}, '') not in ('interrupted', 'cancelled')`, sql`coalesce(${runs.outcome}, '') not like 'stopped%'`))
          .orderBy(runs.endedAt)
          .limit(1);
        return clean?.endedAt ? `a run there finished cleanly at ${hhmm(clean.endedAt)}` : null;
      }
      case "signoffNotWaiting":
        return signoffClearedReason(db, c.ticketId);
      case "noReviewerGone": {
        const [t] = await db.select({ state: tickets.systemState, title: tickets.title }).from(tickets).where(eq(tickets.id, c.ticketId));
        if (!t) return "the ticket is no longer on record";
        if (t.state !== "review") return `the ticket "${t.title}" is ${t.state === "done" ? "finished" : `now ${stateWordsInSentence(t.state)}`}`;
        const open = await db.select({ reviewer: reviewRequests.reviewerAgentId }).from(reviewRequests).where(and(eq(reviewRequests.ticketId, c.ticketId), inArray(reviewRequests.status, ["pending", "approved"])));
        return open.length && open.every((r) => r.reviewer) ? "a reviewer now has the review" : null;
      }
      case "addonRunning": {
        const f = (await addonFacts())?.[c.addon];
        if (f?.state !== "running" || !f.since) return null;
        const since = new Date(f.since);
        if (!(since.getTime() > card.createdAt.getTime())) return null;
        return `${ADDON_LABELS[c.addon]} is running (${f.source}, at ${hhmm(since)})`;
      }
      case "serverCalm":
        return deps.serverCalm?.(c.rule) ?? null;
      case "backupFresh":
        return backupFreshReason(db, (deps.now ?? (() => new Date()))());
      case "runnerMemoryFits":
        return runnerMemoryFitsReason(db, (deps.now ?? (() => new Date()))());
      case "reservedMemoryOk":
        return reservedMemoryOkReason(db, (deps.now ?? (() => new Date()))());
      case "costBackInBand":
        return backInBandReason(db, c.companyId, card.createdAt);
      case "unpricedModelGone":
        return unpricedGoneReason(db, c);
      case "priceHeldGone": {
        const [row] = await db.select({ held: modelPrices.heldInputPerM }).from(modelPrices).where(and(eq(modelPrices.provider, c.provider), eq(modelPrices.model, c.model)));
        return row && row.held !== null ? null : "no price is held for this model any more";
      }
      case "priceSourceRead": {
        const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, PRICE_REFRESH_KEY));
        return (row?.value as PriceRefreshState | undefined)?.unread[c.provider] ? null : "the price list has been read again";
      }
      case "spendReconcileClosed":
        return reconcileClosedReason(db, c.companyId, c.month, now());
      case "costRepairReleased": {
        // The correction applies (the held marker is gone), so nothing is waiting on the figure any more.
        const [held] = await db.select({ key: settings.key }).from(settings).where(eq(settings.key, COST_REPAIR_HELD));
        return held ? null : "the held cost correction was applied";
      }
      case "googleSignedIn": {
        // A deleted source has nothing left to sign in to; otherwise only agy's own "signed in" closes it.
        const [s] = await db.select({ state: fundingSources.signinState }).from(fundingSources).where(eq(fundingSources.id, c.fundingSourceId));
        if (!s) return "the Google subscription was removed";
        if (c.companyId) {
          const [r] = await db.select({ state: runners.agySigninState }).from(runners).where(eq(runners.companyId, c.companyId));
          if (!r) return "the company's runner was removed";
          return r.state === "signed_in" ? "Google's agy on the company's runner is signed in again" : null;
        }
        return s.state === "signed_in" ? "Google's agy on the runner is signed in again" : null;
      }
      case "chatgptSignedIn": {
        const [r] = await db.select({ saved: runners.chatgptSignin, account: runners.chatgptFundingSourceId }).from(runners).where(eq(runners.companyId, c.companyId));
        if (!r) return "the company's runner was removed";
        if (!r.account) return "the ChatGPT account was removed from Boss Man";
        if (r.saved?.state === "signed_in") return "the company's runner is signed in with ChatGPT again";
        return r.saved?.ownerSignedOut ? "the ChatGPT sign-in was removed on purpose" : null;
      }
      case "googleAgyStarts": {
        const [s] = await db.select({ id: fundingSources.id }).from(fundingSources).where(eq(fundingSources.provider, "google")).limit(1);
        if (!s) return "the Google subscription was removed";
        const [r] = await db.select({ stop: runners.agyStopReason }).from(runners).where(eq(runners.companyId, c.companyId));
        if (!r) return "the company's runner was removed";
        if (!r.stop) return "the company's runner no longer holds Google agents back";
        return (await googleAgents(db, c.companyId)).length ? null : "no agent here works on Google any more";
      }
      case "ceoCanAct":
        return (await deps.ceoCanAct?.(c.companyId)) ? "the CEO can work again and deals with it from here" : null;
      case "ceoStartCauseGone": {
        const cause = await deps.ceoStartCause?.(c.companyId);
        if (!cause || cause.retrying) return "this problem is fixed or no longer applies";
        return cause.code === c.cause ? null : "the CEO is stopped by a different problem now";
      }
      case "idleSlotsGone":
        return idleSlotsGoneReason(db, c.companyId, (deps.now ?? (() => new Date()))());
      case "sweepStepOk":
        return sweepStepOkReason(db, c.step);
      case "hostWarningGone":
        return hostWarningGoneReason(db, c.key);
      case "releaseResultWatchOk":
        return releaseResultWatchOkReason(db, c.key);
      case "ceoCardAnswered":
        return ceoCardAnsweredReason(db, c.decisionId);
      case "secretReplaced": {
        const [s] = await db.select({ version: secrets.version, name: secrets.name, expiresAt: secrets.expiresAt }).from(secrets).where(eq(secrets.id, c.secretId));
        if (!s) return "the secret is no longer on record";
        if (s.version > c.version) return `a new value was saved for ${s.name}`;
        if (c.expiresAt !== undefined && (s.expiresAt ?? null) !== (c.expiresAt ?? null))
          return s.expiresAt ? `the end date for ${s.name} was changed` : `the end date was removed from ${s.name}`;
        return null;
      }
      case "holdClosed": {
        const [h] = await db.select({ status: reviewHolds.status, closedBy: reviewHolds.closedBy }).from(reviewHolds).where(eq(reviewHolds.id, c.holdId));
        if (!h) return "the hold is no longer on record";
        return h.status === "open" ? null : `the hold was ${h.status}${h.closedBy ? ` by ${h.closedBy}` : ""}`;
      }
      case "expectationMet":
        return expectationMetReason(db, c.expectationId, now(), deps.updateWaits);
      case "updateWaitGone":
        return updateWaitGoneReason(db, c.waitKind, c.since, deps.updateWaits);
      case "checkFailureQuiet":
      case "gateFaultCleared":
      case "mergeStallGone":
      case "checkJobTaken":
      case "mainGreen":
      case "queueGrowthOver":
      case "quickChecksWithinCeiling":
        return lineClearReason(db, c, now(), { ...deps, cardCreatedAt: card.createdAt });
      case "landingTurnEnded":
        if (!deps.landingTurnHeld) return null;
        return (await deps.landingTurnHeld(c.companyId, c.ticketId)) ? null : "that ticket no longer holds the landing turn";
      case "mergeFailuresCalm": {
        // Calm for the whole window, and the card itself is at least that old.
        const since = new Date(now().getTime() - FAILURE_WINDOW_MS);
        if (card.createdAt > since) return null;
        return (await failedSince(db, c.companyId, c.reason, since)) ? null : "no merge has failed for that reason in the last 30 minutes";
      }
      case "featureReleased": {
        const [f] = await db.select({ status: features.status }).from(features).where(eq(features.id, c.featureId));
        if (!f) return "the feature is no longer on record";
        if (f.status === "released") return "the feature is released";
        if (await featureHasOpenDeliveryTickets(db, c.featureId)) return "the feature has open tickets again";
        return null;
      }
      case "stuckTrendCalm": {
        const up = await trendUpReason(db, card.companyId, c.pile, now());
        return up ? null : "the pile is no longer up on a week ago";
      }
      case "fundingFiguresAgree": {
        const v = await fundingFiguresAgreeNow(db, c.sourceId, now());
        if (!v) return "the account is no longer on record";
        return v.agree ? v.reason : null;
      }
      case "folderUnderCeiling":
        return (await folderFlag(db, c.key, now())) ? null : "the folder is back under its ceiling, or has stopped growing";
      case "dailyInstallFresh":
        return dailyInstallFreshReason(db, c.companyId, now());
      case "featurePortalSettled": {
        // The card asks whether a held-off feature should go on the portal. It is settled once someone
        // ticks it on (a publish by hand or by the CEO/PM), or the feature goes from record. The keep-off
        // state the card was raised for is not itself "settled": that is the question.
        const [f] = await db.select({ title: features.title, portalVisible: features.portalVisible, keepOffPortal: features.keepOffPortal }).from(features).where(eq(features.id, c.featureId));
        if (!f) return "the feature is no longer on record";
        if (f.portalVisible && !f.keepOffPortal) return `"${f.title}" was put on the portal`;
        return null;
      }
      case "watchdogFlagsClosed": {
        // The list changes while the card is open (watchdog.ts refreshRuleCards), so it is read from the card itself.
        const ids = (card.context as { ruleCard?: { flagIds?: unknown } }).ruleCard?.flagIds;
        if (!Array.isArray(ids) || !ids.length) return null;
        const [open] = await db.select({ id: watchdogFlags.id }).from(watchdogFlags).where(and(eq(watchdogFlags.companyId, card.companyId), inArray(watchdogFlags.id, ids as string[]), eq(watchdogFlags.status, "open"))).limit(1);
        return open ? null : "none of the tickets on it is stuck any more";
      }
      default:
        return null;
    }
  }

  /**
   * BOS-4538: a grouped undelivered-wakes alert holds each member's own clearWhen.
   * Each member drops off when its own condition holds; the card updates its live member list
   * and stays open until none are left, then returns the combined reasons so check() withdraws it.
   */
  async function evaluateUndeliveredGroup(row: Card, addonFacts: () => Promise<AddonFacts | null>): Promise<string | null> {
    const ctx = row.context as {
      undeliveredWakes?: UndeliveredGroup;
      fault?: { kind?: string; key?: string; expectationId?: string; tallied?: boolean };
      ladder?: { kind?: string; topRung?: string; rung?: string } & Record<string, unknown>;
      decisionsKind?: string;
    } | null;
    const group = ctx?.undeliveredWakes;
    if (!group || !Array.isArray(group.members) || !group.members.length) {
      return "all grouped faults are cleared";
    }
    const clearedReasons: string[] = [];
    // By key, not by card id: the tickets one blocker released share a card (BOS-4495), so they are members with one card id.
    const clearedKeys = new Set<string>();
    for (const member of group.members) {
      const memberConditions = clearWhenOf({ clearWhen: member.clearWhen }).filter((mc) => mc.kind !== "undeliveredGroupCleared");
      if (!memberConditions.length) continue;
      const memberCard: Card = member.createdAt ? { ...row, createdAt: new Date(member.createdAt) } : row;
      let memberCleared: string | null = null;
      for (const mc of memberConditions) {
        const reason = await reasonIfCleared(mc, memberCard, addonFacts);
        if (reason) {
          memberCleared = reason;
          break;
        }
      }
      if (memberCleared) {
        clearedReasons.push(memberCleared);
        clearedKeys.add(member.key);
      }
    }
    if (!clearedKeys.size) return null;
    // Re-read before writing or closing so a member folded in by receipts() during evaluation is not overwritten or dropped.
    const [latest] = await db
      .select({ status: decisions.status, context: decisions.context })
      .from(decisions)
      .where(eq(decisions.id, row.id));
    if (!latest || latest.status !== "open") return null;
    const latestCtx = latest.context as typeof ctx;
    const latestGroup = latestCtx?.undeliveredWakes;
    if (!latestGroup || !Array.isArray(latestGroup.members) || !latestGroup.members.length) {
      return clearedReasons.length ? [...new Set(clearedReasons)].join(", and ") : "all grouped faults are cleared";
    }
    const freshRemaining = latestGroup.members.filter((m) => !clearedKeys.has(m.key));
    if (!freshRemaining.length) {
      return clearedReasons.length ? [...new Set(clearedReasons)].join(", and ") : "all grouped faults are cleared";
    }
    if (freshRemaining.length < latestGroup.members.length) {
      // Review round 3 (C): a dropped member's expectation row still points at this open card, so openEpisode would treat its
      // stall as still raised and the same subject could not be raised again until the whole group closed. Its own condition
      // has cleared, so close its episode here, as a withdrawn standalone card would have.
      const dropped = latestGroup.members.filter((m) => clearedKeys.has(m.key));
      const episodeIds = [
        ...new Set(
          dropped.flatMap((m) => [
            ...(m.expectationId ? [m.expectationId] : []),
            ...clearWhenOf({ clearWhen: m.clearWhen }).flatMap((c) => (c.kind === "expectationMet" && c.expectationId ? [c.expectationId] : [])),
          ]),
        ),
      ];
      if (episodeIds.length) {
        await db
          .update(expectations)
          .set({ metAt: now() })
          .where(and(inArray(expectations.id, episodeIds), eq(expectations.faultId, row.id), isNull(expectations.metAt)));
      }
      const nextGroup: UndeliveredGroup = { ...latestGroup, grouped: true, members: freshRemaining };
      const anyOwner = freshRemaining.some((m) => m.ownerLevel);
      const downgradeOwner = !anyOwner && latestCtx?.decisionsKind === "alert:fault_owner" && latestCtx?.ladder?.rung !== "owner";
      const nextFault = latestCtx?.fault ? { ...latestCtx.fault, kind: freshRemaining[0]!.kind } : undefined;
      await db
        .update(decisions)
        .set({
          question: groupedUndeliveredQuestion(nextGroup),
          context: mergeContext({
            undeliveredWakes: nextGroup,
            ...(nextFault ? { fault: nextFault } : {}),
            ...(downgradeOwner && latestCtx?.ladder
              ? { decisionsKind: "alert:fault", ladder: { ...latestCtx.ladder, kind: "fault", topRung: "ceo" } }
              : {}),
          }),
        })
        .where(and(eq(decisions.id, row.id), eq(decisions.status, "open")));
    }
    return null;
  }

  /**
   * Closes every open card whose conditions have all cleared, on any tier, with the reasons in
   * `context.withdrawn`. Pass cards to check a handful, or nothing for every open card that carries
   * a condition. Returns how many it closed.
   */
  async function check(cards?: Card[]): Promise<number> {
    const t = now();
    const rows =
      cards ??
      (await db
        .select({ id: decisions.id, companyId: decisions.companyId, status: decisions.status, createdAt: decisions.createdAt, question: decisions.question, context: decisions.context })
        .from(decisions)
        .where(and(eq(decisions.status, "open"), sql`jsonb_typeof(${decisions.context}->'clearWhen') = 'array'`)));
    let closed = 0;
    // Read once per pass, and only if a card asks: a failed read leaves those cards open.
    let facts: Promise<AddonFacts | null> | undefined;
    const addonFacts = () => (facts ??= deps.addons ? deps.addons().catch(() => null) : Promise.resolve(null));
    for (const row of rows) {
      if (row.status !== "open") continue;
      const clearWhen = clearWhenOf(row.context);
      // A card with no readable condition is left exactly as it is: no hedge, no guessing.
      if (!clearWhen.length) continue;
      // The conditions are alternatives: the card goes as soon as any one is true (a stalled run whose
      // run stirred, or whose ticket finished). Every true one is named in the reason.
      const reasons: string[] = [];
      // BOS-4653: a CEO that can work again may be stuck again in minutes, with the cause still there. Such a card keeps its
      // dedupe key, so it is opened again (google-stopped-card.ts ownerCardAgain) instead of a new one, with a new notice.
      let causeGone = false;
      for (const c of clearWhen) {
        const reason = c.kind === "undeliveredGroupCleared" ? await evaluateUndeliveredGroup(row, addonFacts) : await reasonIfCleared(c, row, addonFacts);
        if (!reason) continue;
        reasons.push(reason);
        if (c.kind !== "ceoCanAct") causeGone = true;
      }
      if (!reasons.length) continue;
      const note = [...new Set(reasons)].join(", and ");
      const [done] = await db
        .update(decisions)
        .set({ status: "withdrawn", answeredAt: t, ...(causeGone ? { dedupeKey: null } : {}), context: mergeContext({ withdrawn: { by: "system", note, at: t.toISOString() } }) })
        .where(and(eq(decisions.id, row.id), eq(decisions.status, "open")))
        .returning({ id: decisions.id, question: decisions.question });
      if (!done) continue;
      // A sign-off card holds its ticket: the hold goes with it, or the ticket would stay blocked on a closed card.
      if ((row.context as { type?: string } | null)?.type === "risk_review") await db.delete(ticketDependencies).where(eq(ticketDependencies.blockerDecisionId, row.id));
      closed++;
      // BOS-4124: a wake still waiting only for this card (a fault wake held behind a busy fixer or an update) would start a run for nothing.
      // A failed drop is not lost: the scheduler checks the same thing before it launches the wake.
      await dropSettledCardWakes(db, row.companyId, row.id, now).catch(() => 0);
      // A ticket that waited on the card (a setup card raised with blocksTicketId) waits no longer, the
      // same as when its raiser withdraws it; its assignee is woken with the news.
      const freed = await db.delete(ticketDependencies).where(eq(ticketDependencies.blockerDecisionId, row.id)).returning({ ticketId: ticketDependencies.blockedTicketId });
      for (const f of freed) if (f.ticketId) await deps.release?.(f.ticketId);
      // Named on that ticket's activity too, so the owner reads there that it's done.
      const ticketId = freed.find((f) => f.ticketId)?.ticketId;
      await record(db, { companyId: row.companyId, ...(ticketId ? { ticketId } : {}), kind: "decision_withdrawn", summary: `Boss Man closed "${done.question.slice(0, 120)}" by itself: ${note}`, at: t });
      await notifyCeoPlansCardClosed(db, row.companyId, row.id, { how: "closed by Boss Man", detail: note });
    }
    if (!cards) await releaseAnswered(addonFacts);
    return closed;
  }

  /** BOS-4788: an answered card whose problem is now gone lets go of its key, so the problem's return is news. */
  async function releaseAnswered(addonFacts: () => Promise<AddonFacts | null>): Promise<void> {
    const rows = await db
      .select({ id: decisions.id, companyId: decisions.companyId, status: decisions.status, createdAt: decisions.createdAt, question: decisions.question, context: decisions.context, key: decisions.dedupeKey })
      .from(decisions)
      .where(and(ne(decisions.status, "open"), isNotNull(decisions.dedupeKey), sql`jsonb_typeof(${decisions.context}->'clearWhen') = 'array'`));
    for (const row of rows) {
      // A kind with a quiet time of its own keeps it: a looping agent's runs end cleanly, so one is no proof the loop is over.
      const kind = (row.context as { ladder?: { kind?: unknown } } | null)?.ladder?.kind;
      if (isAlertKind(kind) && kindRow(kind, undefined).repeat !== undefined) continue;
      // Room in the quota figures is no proof that an account has stopped refusing runs.
      if (kind === "account_limit") continue;
      for (const c of clearWhenOf(row.context)) {
        if (!SAYS_PROBLEM_GONE.has(c.kind) || !(await reasonIfCleared(c, row, addonFacts))) continue;
        await releaseClearedKey(db, row.key!);
        break;
      }
    }
  }

  /**
   * The permission card a run is waiting on, if its last word was that permission request (BOS-470
   * point 3): a run that is waiting for the owner to answer was told to stop by Boss Man's own
   * permission rule, so it is not stalled. Null when it is not waiting on one.
   */
  async function waitingOnPermission(runId: string): Promise<{ id: string; title: string | null; askedAt: Date } | null> {
    const [perm] = await db
      .select({ id: decisions.id, question: decisions.question, createdAt: decisions.createdAt })
      .from(decisions)
      .where(and(eq(decisions.kind, "permission"), eq(decisions.status, "open"), sql`${decisions.context}->>'runId' = ${runId}`))
      .limit(1);
    return perm ? { id: perm.id, title: perm.question, askedAt: perm.createdAt } : null;
  }

  return { check, waitingOnPermission };
}
