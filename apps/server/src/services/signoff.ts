// The owner's sign-off on a ticket (R48, BOS-446, DR-013, BOS-503, DR-021). "Waiting on the owner's sign-off" is
// worked out from the facts: the review policy, the latest review round and the recorded sign-off. The card only
// shows that state. A ticket that waits with no open card (lost, never raised, the policy switched on after the
// reviews) is "missing": the sweep raises the card again, and no merge path lands it in the meantime.
import { and, desc, eq, gt, gte, inArray, isNull, sql } from "drizzle-orm";
import { mergeContext } from "./decision-context.js";
import { RISK_TIERS, riskOf, ruleFor, stateWords, stateWordsInSentence, type RiskTier } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, agents, companies, decisions, projects, reviewHolds, reviewRequests, ticketDependencies, ticketReviews, tickets } from "../db/schema.js";
import { APPROVE_MERGE, APPROVE_WORK, SIGNOFF_SEND_BACK, signoffWords, supersedeSignoffs } from "./decisions.js";
import { notifyCeoPlansCardClosed } from "./plan-refs.js";
import { evaluate, hasInconsistentApprovedHeads, latestRows } from "./review-kinds.js";
import { effectivePolicy } from "./review-policy.js";
import { addTicketDependency, WorkError } from "./ticket-links.js";
import { overlapHold } from "./overlap-hold.js";
import { TRIAL_STEP_BUDGET_MS, trialWithin, type TrialRunners } from "./trial-clash.js";
import { record } from "./activity.js";
import { openChangeRequestsOnHead } from "./review-change-requests.js";
import { isPlanApprovalError, moveTicket, notePlanMoveRefused, planMoveRefusedIds, type PlanMoveWake } from "./ticket-moves.js";
import { signoffFacts, type SignoffFacts } from "./signoff-facts.js";

/** BOS-3855: the sign-off Why line, built from the ticket's own reviews and last quick check. */
export function signoffWhy(f: Pick<SignoffFacts, "reviews" | "quickCheck">, opts?: { noRepo?: boolean; noReviewer?: boolean }): string {
  const passed = f.reviews.filter((r) => r.verdict === "passed");
  const overruled = f.reviews.filter((r) => r.verdict === "overruled");
  const waiting = f.reviews.filter((r) => r.verdict === "waiting");
  const kindsOf = (rows: typeof passed) => [...new Set(rows.map((r) => r.kind))];
  const phrases: string[] = [];
  if (passed.length) {
    const kinds = kindsOf(passed);
    phrases.push(`${passed.length} review${passed.length === 1 ? "" : "s"} passed${kinds.length ? ` (${kinds.join(", ")})` : ""}`);
  }
  if (overruled.length) {
    const kinds = kindsOf(overruled);
    phrases.push(`${overruled.length}${passed.length ? "" : ` review${overruled.length === 1 ? "" : "s"}`} ${overruled.length === 1 ? "was" : "were"} overruled${kinds.length ? ` (${kinds.join(", ")})` : ""}`);
  }
  const reviewText = phrases.join(" and ");
  if (!opts?.noReviewer) {
    const reviews = reviewText || "the reviewer approved it";
    if (opts?.noRepo) return reviews;
    if (f.quickCheck?.result === "passed") return `${reviews}${overruled.length ? "," : ""} and the quick check passed`;
    if (f.quickCheck?.result === "failed") return `${reviews}. The last quick check failed, but the work is checked again before it merges`;
    return `${reviews}, and the work is checked before it merges`;
  }
  // The "No agent can review it" card: the owner's approval settles the reviews nobody took, and an agent's open
  // review still holds up the merge. Its question says no agent can review it, so never talk of waiting for one.
  const ownerKinds = kindsOf(waiting.filter((r) => r.heldByOwner !== false));
  const agentKinds = kindsOf(waiting.filter((r) => r.heldByOwner === false));
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const join = (parts: string[]) => parts.map((p, i) => (i ? cap(p) : p)).join(". ");
  const kindList = (kinds: string[], noun: "review" | "reviews") => `the ${kinds.join(" and ")} ${noun}`;
  const build = (withReviews: boolean): string => {
    const parts: string[] = [];
    if (withReviews && reviewText) parts.push(reviewText);
    if (ownerKinds.length) {
      parts.push(`your approval is the only ${ownerKinds.join(" and ")} review${ownerKinds.length === 1 ? "" : "s"} it gets`);
    } else if (!reviewText) {
      parts.push("your approval is the only review it gets");
    }
    if (agentKinds.length) {
      const single = agentKinds.length === 1;
      parts.push(`the ${agentKinds.join(" and ")} review${single ? "" : "s"} ${single ? "isn't" : "aren't"} finished${opts.noRepo ? " yet" : ", so nothing merges yet"}`);
      return join(parts);
    }
    const base = join(parts);
    if (opts.noRepo) return base;
    if (f.quickCheck?.result === "passed") return `${base}${base.endsWith("gets") ? "," : ""} and the quick check passed`;
    if (f.quickCheck?.result === "failed") return `${base}. The last quick check failed, but the work is checked again before it merges`;
    return `${base}, and the work is checked before it merges`;
  };
  const full = build(true);
  if (full.length <= 160 || !reviewText) return full;
  return build(false);
}

/**
 * BOS-3855: rebuilds the saved Why line on a ticket's open sign-off cards when its reviews change, so a card
 * that stays open (for example the "No agent can review it" card while an agent's review is still pending)
 * never keeps saying a review is unfinished after it passed, or that an overruled review still waits.
 */
export async function refreshSignoffWhy(db: Db, ticketId: string): Promise<void> {
  const cards = await db
    .select({ id: decisions.id, question: decisions.question, context: decisions.context })
    .from(decisions)
    .where(and(eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'risk_review'`, sql`${decisions.context}->>'ticketId' = ${ticketId}`));
  if (!cards.length) return;
  const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
  if (!t) return;
  const repo = await noRepoSignoff(db, t);
  for (const card of cards) {
    const c = card.context as { files?: unknown; head?: unknown; noReviewer?: boolean };
    const noReviewer = c.noReviewer === true || card.question.includes("No agent can review it");
    const why = signoffWhy(
      await signoffFacts(db, ticketId, typeof c.files === "number" ? c.files : null, typeof c.head === "string" ? c.head : null),
      { noRepo: repo.noRepo, noReviewer },
    );
    await db.update(decisions).set({ recommendedWhy: why }).where(and(eq(decisions.id, card.id), eq(decisions.status, "open")));
  }
}

type Ticket = typeof tickets.$inferSelect;
export type SignedOff = { head: string; risk: string | null; at: string };
/** The runner's answer to "does the owner's sign-off on an earlier commit still cover the branch head?" (BOS-734, DR-038). */
export type SignoffCover = { covers: boolean; reason: string; newCommits: number; handMerges: number };

/** From the facts alone, with no regard to cards that are open. */
export type DerivedSignoff =
  /** The policy doesn't ask the owner for this ticket's risk. */
  | { state: "not_needed" }
  /** Reviews are still running, or failed: nothing to sign off yet. */
  | { state: "reviews_pending" }
  /** Every review passed and the owner hasn't signed off this round (or this commit). */
  | { state: "waiting"; since: Date; reviewer: string; reviewerAgentId: string | null }
  /** The owner signed off; `head` is the commit they signed off, when it is known. */
  | { state: "signed_off"; at: Date; head: string | null };

/** For people: the derived state with the card on top. */
export type SignoffState =
  | { state: "waiting"; cardId: string; since: Date }
  | { state: "missing"; since: Date; reviewer: string; reviewerAgentId: string | null }
  | { state: "signed_off"; at: Date; head: string | null }
  | { state: "none" };

/** The open sign-off card for a ticket, if there is one. */
export async function openSignoffCard(db: Db, ticketId: string): Promise<string | null> {
  const [d] = await db
    .select({ id: decisions.id })
    .from(decisions)
    .where(and(eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'risk_review'`, sql`${decisions.context}->>'ticketId' = ${ticketId}`))
    .orderBy(desc(decisions.createdAt))
    .limit(1);
  return d?.id ?? null;
}

/**
 * The owner's last commit sign-off on this ticket, and whether it covers `head` (DR-013). It is reused only when the
 * newest answered sign-off card is an "Approve and merge" (or "Approve" with no code repo) for the same commit, nobody sent the ticket back since (the
 * card's "Send it back" makes a newer answered card; the review page and reviewers leave a changes-requested
 * ticket_reviews row), and the risk is no higher than what the owner saw. `earlier` names the last signed-off commit.
 */
export async function priorSignoff(db: Db, t: { id: string; risk: RiskTier | null }, head: string | null): Promise<{ reuse: SignedOff | null; earlier: SignedOff | null; current: SignedOff | null }> {
  const cards = await db
    .select({ answer: decisions.answer, context: decisions.context })
    .from(decisions)
    .where(and(eq(decisions.status, "answered"), sql`${decisions.context}->>'type' = 'risk_review'`, sql`${decisions.context}->>'ticketId' = ${t.id}`))
    .orderBy(desc(decisions.answeredAt));
  const signed = cards.find((c) => (c.answer === APPROVE_MERGE || c.answer === APPROVE_WORK) && (c.context as { signedOff?: SignedOff }).signedOff);
  const earlier = signed ? (signed.context as { signedOff: SignedOff }).signedOff : null;
  // `current`: the newest sign-off still stands (not sent back, risk not raised), whatever commit it covers.
  let current: SignedOff | null = null;
  if (earlier && cards[0] === signed && earlier.risk && RISK_TIERS.indexOf(riskOf(t.risk)) <= RISK_TIERS.indexOf(earlier.risk as RiskTier)) {
    const [sentBack] = await db
      .select({ id: ticketReviews.id })
      .from(ticketReviews)
      .where(and(eq(ticketReviews.ticketId, t.id), eq(ticketReviews.verdict, "changes_requested"), gt(ticketReviews.createdAt, new Date(earlier.at))))
      .limit(1);
    if (!sentBack) current = earlier;
  }
  return { reuse: current && head && current.head === head ? current : null, earlier, current };
}

/**
 * Where the ticket stands on the owner's sign-off, from the facts (DR-021). With `head` (a merge about to land
 * that commit), a commit sign-off counts only for that commit. Without it (board, sweep, page), a sign-off counts
 * when it came after the last review, or when that review's approval reused it for the same commit (DR-013).
 */
export async function derivedSignoff(db: Db, t: Ticket, head?: string | null): Promise<DerivedSignoff> {
  if (!ruleFor(await effectivePolicy(db, t), t.risk).ownerSignoff) return { state: "not_needed" };
  const [latest] = await db.select({ reviewer: ticketReviews.reviewer, verdict: ticketReviews.verdict, at: ticketReviews.createdAt }).from(ticketReviews).where(eq(ticketReviews.ticketId, t.id)).orderBy(desc(ticketReviews.createdAt)).limit(1);
  const rows = await latestRows(db, t.id);
  // The owner's own approval (the ticket page or review page, with no card) is the sign-off when it is the
  // ticket's newest review verdict and no review round started after it: approve() records it moments before
  // the merge starts. It still counts while that round's reviews are open (the owner may approve over them), but
  // an approval from an earlier round never signs off the next one (Freddy's round-1 finding: it used to).
  const roundStart = rows.length ? Math.max(...rows.map((r) => r.createdAt.getTime())) : 0;
  if (latest?.reviewer === "the owner" && latest.verdict === "approved" && latest.at.getTime() >= roundStart) return { state: "signed_off", at: latest.at, head: null };
  const prior = await priorSignoff(db, t, head ?? null);
  if (head && prior.reuse) return { state: "signed_off", at: new Date(prior.reuse.at), head: prior.reuse.head };
  // With no review requests (a policy with no review kinds), the approval itself is the round: an agent's approval
  // as the ticket's newest verdict, recorded by review.approve before it raised the card.
  let since: Date;
  if (rows.length) {
    if (evaluate(rows) !== "passed") return { state: "reviews_pending" };
    // BOS-4454: a round whose stamped approvals disagree (or mix stamped and unstamped rows) will be rejected by
    // passedHead at merge time, so it is never ready for an owner sign-off card.
    if (hasInconsistentApprovedHeads(rows)) return { state: "reviews_pending" };
    since = new Date(Math.max(...rows.map((r) => (r.decidedAt ?? r.createdAt).getTime())));
  } else if (latest?.verdict === "approved") since = latest.at;
  else return { state: "reviews_pending" };
  if (!head && prior.current) {
    if (new Date(prior.current.at) >= since) return { state: "signed_off", at: new Date(prior.current.at), head: prior.current.head };
    // The last round's approval reused the sign-off for the same commit (review.approve records it).
    const [reused] = await db.select({ id: activity.id }).from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, "signoff_reused"), gte(activity.at, since))).limit(1);
    if (reused) return { state: "signed_off", at: new Date(prior.current.at), head: prior.current.head };
  }
  // A card answered with no commit on record (raised before DR-013, or when the runner couldn't say the head):
  // answered after the last review, it signs off that round.
  const [legacy] = await db
    .select({ at: decisions.answeredAt })
    .from(decisions)
    .where(and(eq(decisions.status, "answered"), inArray(decisions.answer, [APPROVE_MERGE, APPROVE_WORK]), sql`${decisions.context}->>'type' = 'risk_review'`, sql`${decisions.context}->>'ticketId' = ${t.id}`, sql`${decisions.context}->>'head' is null`, gte(decisions.answeredAt, since)))
    .orderBy(desc(decisions.answeredAt))
    .limit(1);
  if (legacy?.at) return { state: "signed_off", at: legacy.at, head: null };
  const approvers = [...new Set(rows.filter((r) => r.status === "approved" && r.reviewerAgentId).map((r) => r.reviewerAgentId!))];
  const names = approvers.length ? (await db.select({ name: agents.name }).from(agents).where(inArray(agents.id, approvers))).map((a) => a.name) : [];
  const last = [...rows].filter((r) => r.reviewerAgentId).sort((a, b) => (b.decidedAt ?? b.createdAt).getTime() - (a.decidedAt ?? a.createdAt).getTime())[0];
  return { state: "waiting", since, reviewer: names.length ? names.join(" and ") : (latest?.reviewer ?? "The reviewers"), reviewerAgentId: last?.reviewerAgentId ?? null };
}

/** Where a ticket in review stands, for the board, the page and the tools: the derived state plus its card. */
export async function signoffState(db: Db, t: Ticket): Promise<SignoffState> {
  if (t.systemState !== "review") return { state: "none" };
  const d = await derivedSignoff(db, t);
  if (d.state === "signed_off") return d;
  if (d.state !== "waiting") return { state: "none" };
  const open = await openSignoffCard(db, t.id);
  if (open) return { state: "waiting", cardId: open, since: d.since };
  return { state: "missing", since: d.since, reviewer: d.reviewer, reviewerAgentId: d.reviewerAgentId };
}

const hhmm = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ") + " UTC";

/** One line for the CEO's and agents' tools. */
export function signoffLine(s: SignoffState): string {
  if (s.state === "waiting") return `Owner sign-off: waiting on the owner since ${hhmm(s.since)} (card ${s.cardId}, in their Decisions and the board's Your review lane).`;
  if (s.state === "missing") return `Owner sign-off: waiting on the owner since ${hhmm(s.since)}, but no card is open; Boss Man raises it on its next sweep, and nothing merges it meanwhile.`;
  if (s.state === "signed_off") return `Owner sign-off: signed off at ${hhmm(s.at)}${s.head ? ` for commit ${s.head.slice(0, 8)}` : ""}; it merges next.`;
  return "Owner sign-off: not waiting on it (not needed, or the reviews aren't all in).";
}

/** The ticket's last few sign-off cards and how each closed, so a lost card can be traced from the ticket. */
export async function signoffHistory(db: Db, ticketId: string, limit = 5): Promise<string | null> {
  const rows = await db
    .select({ id: decisions.id, status: decisions.status, answer: decisions.answer, createdAt: decisions.createdAt, answeredAt: decisions.answeredAt, context: decisions.context })
    .from(decisions)
    .where(and(sql`${decisions.context}->>'type' = 'risk_review'`, sql`${decisions.context}->>'ticketId' = ${ticketId}`))
    .orderBy(desc(decisions.createdAt))
    .limit(limit);
  if (!rows.length) return null;
  const lines = rows.map((r) => {
    const c = r.context as { head?: string; withdrawn?: { by?: string; note?: string }; settledBy?: unknown };
    const how =
      r.status === "open"
        ? "open"
        : r.status === "answered"
          ? `answered "${r.answer}"${r.answeredAt ? ` at ${hhmm(r.answeredAt)}` : ""}`
          : `${r.status}${r.answeredAt ? ` at ${hhmm(r.answeredAt)}` : ""}${c.withdrawn ? ` by ${c.withdrawn.by ?? "?"}: ${c.withdrawn.note ?? ""}` : ""}`;
    return `  - ${r.id}, raised ${hhmm(r.createdAt)}${c.head ? ` for ${c.head.slice(0, 8)}` : ""}: ${how}`;
  });
  return `Sign-off history (newest first):\n${lines.join("\n")}`;
}

/**
 * Raises the one "Merge it, or send it back?" card for a ticket and holds the ticket on it. Any older open
 * sign-off card is closed first, so there is never more than one per ticket (BOS-446); all three in one
 * transaction, so a crash can't leave a card without its hold or a hold without its card. The card closes
 * itself once the ticket stops waiting on the sign-off (`signoffNotWaiting`, DR-021).
 */
export async function raiseSignoffCard(db: Db, t: Ticket, o: { reviewer: string; reviewerAgentId: string | null; head?: string | null; /** How many files the branch changes at that head (BOS-1236); kept on the card so listing it needs no runner call. */ files?: number; earlier?: SignedOff | null; /** Why this replaces an earlier card for older code (BOS-734). */ changed?: string; /** Why the owner has to approve this one whatever its risk (BOS-1094), e.g. it changes scripts/check-all.sh. */ because?: string; /** A real conflict with a branch ahead in the merge queue (BOS-1411): one line on the card, never a hold. */ conflictsBecause?: string; /** BOS-2582: the whole question, for a ticket no agent can review (the default says a reviewer approved it). */ question?: string; /** BOS-2582: what closes the card, when it isn't "the ticket stops waiting on a sign-off". */ clearWhen?: Array<{ kind: string; [k: string]: unknown }>; /** BOS-4017: the approve/send-back words; the default promises a merge. */ options?: string[]; /** BOS-3855: the "No agent can review it" card, whose Why line must not claim a reviewer approved it. */ noReviewer?: boolean }): Promise<string> {
  const earlier = o.earlier ? `\n\nYou approved an earlier version (${o.earlier.head.slice(0, 8)}) on ${hhmm(new Date(o.earlier.at))}; the code has changed since.` : o.changed ? `\n\nThis replaces an earlier card: since then the branch changed (${o.changed}).` : "";
  const conflict = o.conflictsBecause ? `\n\n${o.conflictsBecause}` : "";
  const deferred: Array<{ id: string; companyId: string; note: string }> = [];
  // BOS-4017: when the caller gives no wording of its own, a project with no code repo has nothing to merge, so the
  // default "Merge ..." question and "Approve and merge" option become "Approve this work? ..." and "Approve". Every
  // caller that raises the card by default path (a reviewer's approval under the owner-signoff policy, a lost card the
  // sweep raises again) follows suit; one that passes its own question/options keeps them.
  const repo = await noRepoSignoff(db, t);
  const words = o.question && o.options ? null : repo;
  const options = o.options ?? words?.options ?? [APPROVE_MERGE, "Send it back"];
  const question = o.question ?? (words && words.noRepo
    ? `${words.question(t.title)} ${o.reviewer} approved it, and it is rated ${riskOf(t.risk)} risk.${o.because ? `\n\n${o.because}` : ""}${earlier}${conflict}`
    : `Merge "${t.title}"? ${o.reviewer} approved it, and it is rated ${riskOf(t.risk)} risk.${o.because ? `\n\n${o.because}` : ""}${earlier}${conflict}`);
  const why = signoffWhy(await signoffFacts(db, t.id, o.files ?? null, o.head ?? null), { noRepo: repo.noRepo, noReviewer: o.noReviewer });
  const id = await db.transaction(async (txn) => {
    const tx = txn as unknown as Db;
    await supersedeSignoffs(tx, t.id, { by: "system", note: "Replaced by a newer sign-off card after a new review round.", at: new Date().toISOString() }, deferred);
    const [d] = await tx
      .insert(decisions)
      .values({
        companyId: t.companyId,
        kind: "approval",
        question,
        options,
        recommendedOption: options[0]!,
        recommendedWhy: why,
        raisedByAgentId: o.reviewerAgentId,
        tier: "owner",
        dedupeKey: `risk-review:${t.id}:${Date.now()}`,
        context: { type: "risk_review", ticketId: t.id, reviewer: o.reviewer, ...(o.head ? { head: o.head, risk: riskOf(t.risk) } : {}), ...(o.files !== undefined ? { files: o.files } : {}), ...(o.conflictsBecause ? { conflictsBecause: o.conflictsBecause } : {}), ...(o.noReviewer ? { noReviewer: true } : {}), clearWhen: o.clearWhen ?? [{ kind: "signoffNotWaiting", ticketId: t.id }] },
      })
      .returning({ id: decisions.id });
    await addTicketDependency(tx, { companyId: t.companyId, blockedTicketId: t.id, blockerDecisionId: d!.id, actor: { type: "system" } });
    return d!.id;
  });
  for (const c of deferred) await notifyCeoPlansCardClosed(db, c.companyId, c.id, { how: "closed by Boss Man", detail: c.note });
  return id;
}

/**
 * Makes the cards match the state (DR-021): a ticket that waits gets exactly one open card (raised if none),
 * and the CEO hears once per card raised here. Returns the raised card's id, or null when none was needed
 * (so a second call, or a race with a fresh approval, adds nothing). Cards on tickets that no longer wait
 * are closed by their own `signoffNotWaiting` condition.
 */
export async function restoreSignoffCard(db: Db, t: Ticket, why: string, head?: string | null, because?: string): Promise<string | null> {
  const s = await signoffState(db, t);
  if (s.state !== "missing") return null;
  const id = await raiseSignoffCard(db, t, { reviewer: s.reviewer, reviewerAgentId: s.reviewerAgentId, head, because });
  await record(db, { companyId: t.companyId, ticketId: t.id, kind: "signoff_restored", summary: `Every review passed but no sign-off card was open, so Boss Man raised one (${why}).` });
  return id;
}

/**
 * Keeps open sign-off cards honest when a ticket's head moves after the card was raised (BOS-734). A card whose
 * commit is still covered (only clean main merges came in) is moved to the new head; any other change replaces
 * it with a card for the current head that says what changed. Heads or the runner that can't be read leave the
 * card alone until the next pass. Returns how many cards it moved or replaced.
 */
export async function refreshSignoffCards(
  db: Db,
  deps: { headOf: (ticketId: string) => Promise<string | null>; covers: (ticketId: string, signed: string, head?: string) => Promise<SignoffCover | null>; withdraw: (ticketId: string, cardHead: string, head: string, why: string) => Promise<unknown> },
): Promise<number> {
  const open = await db
    .select({ id: decisions.id, context: decisions.context, question: decisions.question })
    .from(decisions)
    .where(and(eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'risk_review'`, sql`${decisions.context}->>'head' is not null`));
  let changed = 0;
  for (const card of open) {
    const ctx = card.context as { ticketId: string; head: string; reviewer: string };
    const [t] = await db.select().from(tickets).where(eq(tickets.id, ctx.ticketId));
    if (!t || t.systemState !== "review") continue;
    const head = await deps.headOf(t.id).catch(() => null);
    if (!head || head === ctx.head) continue;
    const c = await deps.covers(t.id, ctx.head, head).catch(() => null);
    if (c?.covers) {
      const line = `\n\nUpdated: the branch moved to ${head.slice(0, 8)} since this card was raised, but only main was merged in automatically, with no clashes and no new code from the ticket.`;
      await db.update(decisions).set({ question: card.question + line, context: sql`${decisions.context} || ${JSON.stringify({ head })}::jsonb` }).where(and(eq(decisions.id, card.id), eq(decisions.status, "open")));
    } else if (!c) {
      continue; // the runner couldn't say: leave the card, try again next pass
    } else {
      // New code the reviewers haven't seen: withdraw the card and send the ticket back for a new review (security review).
      await deps.withdraw(t.id, ctx.head, head, c.reason || "new code came in");
      changed++;
      continue;
    }
    await record(db, { companyId: t.companyId, ticketId: t.id, kind: "signoff_card_moved", summary: `The sign-off card was for ${ctx.head.slice(0, 8)} but the branch is at ${head.slice(0, 8)}, so it was moved to the new commit.` });
    changed++;
  }
  return changed;
}

/** Two raises that raced (an approval and the sweep, say) can leave two open cards: keep the newest. */
async function closeExtraCards(db: Db, ticketId: string) {
  const open = await db
    .select({ id: decisions.id, context: decisions.context })
    .from(decisions)
    .where(and(eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'risk_review'`, sql`${decisions.context}->>'ticketId' = ${ticketId}`))
    .orderBy(desc(decisions.createdAt));
  for (const extra of open.slice(1)) {
    const at = new Date().toISOString();
    const note = "A second sign-off card for the same ticket; the newer one stays open.";
    const [done] = await db
      .update(decisions)
      .set({ status: "withdrawn", answeredAt: new Date(at), dedupeKey: null, context: mergeContext({ withdrawn: { by: "system", note, at } }) })
      .where(and(eq(decisions.id, extra.id), eq(decisions.status, "open")))
      .returning({ id: decisions.id, companyId: decisions.companyId });
    if (done) {
      await db.delete(ticketDependencies).where(eq(ticketDependencies.blockerDecisionId, extra.id));
      await notifyCeoPlansCardClosed(db, done.companyId, done.id, { how: "closed by Boss Man", detail: note });
    }
  }
}

/** Whether an open sign-off card's cause is gone, in plain words, or null while the ticket still waits. */
export async function signoffClearedReason(db: Db, ticketId: string): Promise<string | null> {
  const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
  if (!t) return "the ticket is no longer on record";
  if (t.systemState === "done") return `the ticket "${t.title}" is finished`;
  if (t.systemState !== "review") return `the ticket "${t.title}" is now ${stateWordsInSentence(t.systemState)}`;
  const d = await derivedSignoff(db, t);
  if (d.state === "waiting") return null;
  if (d.state === "signed_off") return "the owner signed it off";
  if (d.state === "not_needed") return "its risk no longer needs the owner's sign-off";
  // reviews_pending: a new review round started, or a review in this round asked for changes.
  return "its reviews are open again (a new review round started, or a review asked for changes)";
}

/**
 * The sweep (BOS-503): every ticket in review that waits on the owner's sign-off with no open card gets one,
 * and the CEO is told once per card raised. Paused companies are left alone, as the other sweeps do.
 */
export async function sweepMissingSignoffs(db: Db, tellCeo?: (companyId: string, note: string) => Promise<unknown>): Promise<number> {
  const rows = await db
    .select({ t: tickets })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(and(eq(tickets.systemState, "review"), eq(companies.paused, false)));
  let raised = 0;
  for (const { t } of rows) {
    await closeExtraCards(db, t.id);
    const id = await restoreSignoffCard(db, t, "found by the sign-off sweep");
    if (!id) continue;
    raised++;
    await tellCeoOfRaisedCard(db, id, t.companyId, `"${t.title}" (${t.id}) passed every review and waits on the owner's sign-off, but no sign-off card was open. Boss Man raised it again (card ${id}); it is in the owner's Decisions. Nothing to do unless it stays unanswered.`, tellCeo);
  }
  return raised;
}

/** A review in the ticket's newest round asked for changes and has not been overruled (BOS-4575). */
async function unoverruledChangesRequested(db: Db, ticketId: string): Promise<boolean> {
  return (await latestRows(db, ticketId)).some((r) => r.status === "changes_requested");
}

/**
 * BOS-4575: tells the CEO about a raised card only while that card is still open. A card can be withdrawn in the
 * same moment, for example when the ticket leaves review, and then saying it is in the owner's Decisions would be false.
 */
export async function tellCeoOfRaisedCard(
  db: Db,
  cardId: string,
  companyId: string,
  note: string,
  tellCeo?: (companyId: string, note: string) => Promise<unknown>,
): Promise<boolean> {
  const [card] = await db.select({ status: decisions.status }).from(decisions).where(eq(decisions.id, cardId)).limit(1);
  if (card?.status !== "open") return false;
  await tellCeo?.(companyId, note).catch(() => undefined);
  return true;
}

/**
 * BOS-4017: the approve/send-back words a sign-off card uses for this ticket. A project with no code repo has nothing
 * to merge, so its card asks to "Approve this work?" and offers "Approve", never "Approve and merge".
 */
export async function noRepoSignoff(db: Db, t: Ticket): Promise<{ noRepo: boolean; approve: string; options: string[]; question: (title: string) => string }> {
  const [p] = await db.select({ repoUrl: projects.repoUrl }).from(projects).where(eq(projects.id, t.projectId));
  const noRepo = !p?.repoUrl;
  return { noRepo, ...signoffWords(noRepo) };
}

/**
 * BOS-4024: the review kinds the owner holds on a ticket's newest round, because no agent could take them (a pending
 * review with no reviewer). Empty when every open review has an agent. A ticket with nothing to sign off returns none.
 */
export async function ownerHeldReviewKinds(db: Db, ticketId: string): Promise<string[]> {
  return (await latestRows(db, ticketId)).filter((r) => r.status === "pending" && !r.reviewerAgentId).map((r) => r.kind);
}

/**
 * BOS-4024 (Dougal's round-1 finding): the review kinds an agent still has open on the ticket's newest round. The owner's
 * approval settles only the reviews they hold; an agent's review is that reviewer's wait, so the merge must not start
 * (which would bounce or bypass it) until no agent-held review is pending.
 */
export async function pendingAgentReviewKinds(db: Db, ticketId: string): Promise<string[]> {
  return (await latestRows(db, ticketId)).filter((r) => r.status === "pending" && !!r.reviewerAgentId).map((r) => r.kind);
}

/**
 * BOS-4024: the owner's one approval settles every review kind they hold. Marks each of the newest round's pending
 * owner-held reviews approved, so the reviews pass and the merge goes through on that one press; a reply is then
 * not needed from a card that doesn't exist. Returns the kinds it settled.
 */
export async function settleOwnerHeldReviews(db: Db, ticketId: string, at: Date = new Date(), head?: string | null): Promise<string[]> {
  const round = await latestRows(db, ticketId);
  const rows = round.filter((r) => r.status === "pending" && !r.reviewerAgentId);
  if (!rows.length) return [];
  // BOS-4024 (Dougal's round-1 finding): stamp the head the owner's card was raised for, on every row it settles. A repo
  // ticket whose agent review already stamped its own head would otherwise have mixed stamped/unstamped heads, and
  // passedHead() would read no single passed head and bounce the ticket back to in_progress as mismatched commits.
  // When the card carried no head (a no-repo ticket, or a runner that couldn't say), adopt the one head this round's
  // agent approvals already share, so the settled rows agree with them rather than leaving a mixed round.
  const approvedHeads = [...new Set(round.filter((r) => r.status === "approved" && r.head).map((r) => r.head!))];
  const stamp = head ?? (approvedHeads.length === 1 ? approvedHeads[0]! : null);
  for (const r of rows) await db.update(reviewRequests).set({ status: "approved", decidedAt: at, ...(stamp ? { head: stamp } : {}), notes: r.notes ?? "Approved by the owner on the ticket's card (no agent could take this review)." }).where(eq(reviewRequests.id, r.id));
  // The owner's approval is also the sign-off (DR-013): record it as the ticket's newest review verdict, so a ticket
  // with no commit (no code repo) derives "signed off" and lands on this one press instead of asking again. Only once
  // every review is settled: an agent's review still open is that reviewer's wait, never signed off ahead of it.
  const after = await latestRows(db, ticketId);
  if (after.length && after.every((r) => r.status === "approved" || r.status === "overruled")) await db.insert(ticketReviews).values({ ticketId, reviewer: "the owner", verdict: "approved", createdAt: at });
  return rows.map((r) => r.kind);
}

/** BOS-4024: "the code and security reviews", "the security review". Used to build the card's sentence. */
function ownerReviewsList(kinds: string[]): string {
  return kinds.length === 1 ? `the ${kinds[0]} review` : `the ${kinds.slice(0, -1).join(", ")} and ${kinds[kinds.length - 1]} reviews`;
}

/** BOS-4024: "Approves the code and security reviews", or null when the owner holds none. Used on the card and in notes. */
export function ownerReviewsPhrase(kinds: string[]): string | null {
  return kinds.length ? `Approves ${ownerReviewsList(kinds)}` : null;
}

/**
 * BOS-2582 (DR-021 amended): a ticket in review that no agent can review is the owner's, and an owner task always has a
 * card. This raises the one card for it (the same "Merge it, or send it back?" kind: "Approve and merge" lands it as the
 * owner, "Send it back" sends it back), when the board would show it as "No agent can review this" and nothing else holds
 * it: no open sign-off card, no other open owner card it waits on, not being checked. A ticket with nothing open gets a
 * 10-minute grace, so the moment between a move to review and its reviews opening raises nothing. The card closes when
 * the ticket leaves review. Returns the card's id, or null when none was needed.
 */
export async function restoreNoReviewerCard(db: Db, t: Ticket, now: Date = new Date(), headOf?: (ticketId: string) => Promise<string | null>, trial?: TrialRunners): Promise<string | null> {
  // BOS-3884: held before review (same files) has no review open on purpose, like "Being checked": not the owner's.
  if (t.systemState !== "review" || t.checkHoldAt || t.reviewHeldAt) return null;
  // BOS-4575: a review of the current round asked for changes and has not been overruled: the ticket is on its way out
  // of review, not waiting for the owner to approve it.
  if (await unoverruledChangesRequested(db, t.id)) return null;
  if (await openSignoffCard(db, t.id)) return null;
  // Any open card the ticket waits on holds it, whatever its tier (a CEO-tier review-loop card too).
  const [other] = await db
    .select({ id: decisions.id })
    .from(ticketDependencies)
    .innerJoin(decisions, eq(decisions.id, ticketDependencies.blockerDecisionId))
    .where(and(eq(ticketDependencies.blockedTicketId, t.id), eq(decisions.status, "open")))
    .limit(1);
  if (other) return null;
  const [noOne] = await db.select({ id: reviewRequests.id }).from(reviewRequests).where(and(eq(reviewRequests.ticketId, t.id), eq(reviewRequests.status, "pending"), isNull(reviewRequests.reviewerAgentId))).limit(1);
  if (!noOne) {
    if (t.pullRequestUrl || now.getTime() - t.stateChangedAt.getTime() < 10 * 60_000) return null;
    // BOS-3875: the grace runs from when the reviews were free to open, not from the move to review. A ticket held for its
    // quick check can sit in review far longer than 10 minutes; the moment its check passes (or a same-files hold is about
    // to be placed) it has no review rows yet, and the sweep used to read that as "no agent can review it".
    const [held] = await db.select({ id: reviewHolds.id }).from(reviewHolds).where(and(eq(reviewHolds.ticketId, t.id), eq(reviewHolds.status, "open"))).limit(1);
    if (held) return null;
    const [opened] = await db
      .select({ at: activity.at })
      .from(activity)
      .where(and(eq(activity.ticketId, t.id), eq(activity.kind, "check_passed_review_opened")))
      .orderBy(desc(activity.at))
      .limit(1);
    if (opened && now.getTime() - opened.at.getTime() < 10 * 60_000) return null;
    const [open] = await db.select({ id: reviewRequests.id }).from(reviewRequests).where(and(eq(reviewRequests.ticketId, t.id), inArray(reviewRequests.status, ["pending", "approved"]))).limit(1);
    if (open || (await derivedSignoff(db, t)).state === "waiting") return null;
    // BOS-3893: no review is open, so the same-files hold (which runs just before reviews open) may still be due: run it before
    // any card. A ticket it parks in Blocked needs no owner card.
    if ((await overlapHold(db, t.id, { now: () => now, trial })).held) return null;
  }
  // The runner is asked for the head only now, for a ticket that really gets a card, so the card follows the head rules.
  const head = headOf ? await headOf(t.id).catch(() => null) : null;
  // BOS-3875: say which rule left each listed reviewer out (pickFromList records it as the review's fallback note).
  const [fb] = await db.select({ summary: activity.summary }).from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, "review_fallback"))).orderBy(desc(activity.at)).limit(1);
  const why = fb ? ` Why: ${fb.summary}.` : "";
  // BOS-4017: with no code repo there is nothing to merge, so the card asks to approve the work, not to merge it.
  const words = await noRepoSignoff(db, t);
  // BOS-4024: name every review kind the owner holds, so one approval settles them all and the card says what it covers.
  const kinds = await ownerHeldReviewKinds(db, t.id);
  const settles = ownerReviewsPhrase(kinds);
  const which = settles ? ` Your one approval also approves ${ownerReviewsList(kinds)}.` : "";
  // BOS-4575: check again at the moment the card is written: a reviewer may have asked for changes while this sweep read the ticket.
  if (await unoverruledChangesRequested(db, t.id)) return null;
  const id = await raiseSignoffCard(db, t, {
    reviewer: "the owner",
    reviewerAgentId: null,
    head,
    question: `${words.question(t.title)} No agent can review it, so it is yours to approve.${which}${why.replace(/\.\.$/, ".")} It is rated ${riskOf(t.risk)} risk. Choose "${words.approve}" to ${words.noRepo ? "finish it" : "land it"}, or "${SIGNOFF_SEND_BACK}".`,
    options: words.options,
    clearWhen: [{ kind: "noReviewerGone", ticketId: t.id }],
    noReviewer: true,
  });
  await record(db, { companyId: t.companyId, ticketId: t.id, kind: "signoff_restored", summary: `No agent can review this ticket, so Boss Man raised a card for the owner to approve it or send it back.${settles ? ` ${settles}.` : ""}` });
  return id;
}

/** BOS-2582 sweep: every ticket in review that no agent can review gets its card, once. Paused companies are left alone. */
export async function sweepNoReviewerCards(db: Db, tellCeo?: (companyId: string, note: string) => Promise<unknown>, headOf?: (ticketId: string) => Promise<string | null>, trial?: TrialRunners): Promise<number> {
  const rows = await db
    .select({ t: tickets })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(and(eq(tickets.systemState, "review"), eq(companies.paused, false)));
  let raised = 0;
  // BOS-4470: one time budget for every trial merge of the step, under the sweep's step limit. On its last fifth the rest
  // waits for the next pass, so no trial is started with next to no time to answer. A trial that was given fair time and
  // still got no answer holds nothing, and the ticket then gets its owner card as it would without a trial.
  const within = trial && trialWithin(trial);
  for (const { t } of rows) {
    if (within && within.left() < TRIAL_STEP_BUDGET_MS / 5) break;
    const id = await restoreNoReviewerCard(db, t, new Date(), headOf, within);
    if (!id) continue;
    raised++;
    await tellCeoOfRaisedCard(db, id, t.companyId, `"${t.title}" (${t.id}) is in review and no agent can review it, so it waited on the owner with no card. Boss Man raised one (card ${id}); it is in the owner's Decisions. Nothing to do unless it stays unanswered.`, tellCeo);
  }
  return raised;
}

/** BOS-1879: said when a move out of review, or a booked check, is refused because the owner already signed off the unchanged head. */
export const SIGNED_OFF_HEAD_REFUSAL = "This head is signed off; the gate only merges from review. Move it to review, or push a new head first.";

/**
 * BOS-1879: the owner signed off the ticket's current head (and nobody sent it back), yet the ticket sits outside
 * review or done. The gate only merges from review, so such a ticket never lands. False when the head can't be read.
 */
export async function signedOffHeadOutsideReview(db: Db, t: Ticket, headOf: (ticketId: string) => Promise<string | null>): Promise<boolean> {
  if (t.systemState === "review" || t.systemState === "done" || t.mergeCommit) return false;
  // Ask the database first: only a ticket with a standing sign-off is worth a runner call for its head.
  const { current } = await priorSignoff(db, { id: t.id, risk: t.risk }, null);
  if (!current) return false;
  const head = await headOf(t.id).catch(() => null);
  return !!head && current.head === head;
}

/**
 * BOS-1879 sweep: moves every ticket that is In progress or Blocked on a head the owner signed off back to review,
 * with a note, so the gate can merge it. Leaves alone a ticket that changed state in the last `graceMs` or has a live
 * run (the gate's own bounce hands the author the work first), and a paused company's.
 */
export async function sweepSignedOffStuck(db: Db, deps: { headOf: (ticketId: string) => Promise<string | null>; now: Date; graceMs: number; wake?: PlanMoveWake }): Promise<number> {
  let moved = 0;
  for (const t of await findSignedOffStuck(db, deps)) {
    const note = "Boss Man: the owner signed off this head and it hasn't changed, but the ticket was not in review, where the gate merges from. Moved to review.";
    let done = false;
    try {
      done = (await moveTicket(db, t.id, "review", { from: ["in_progress", "blocked"], note, overLimit: true, internal: true, now: deps.now, fields: { stateNote: note, stateNoteAt: deps.now } })).changed;
    } catch (err) {
      if (isPlanApprovalError(err)) {
        await notePlanMoveRefused(db, t, { source: "signoff_stuck", at: deps.now, wake: deps.wake });
        continue;
      }
      if (err instanceof WorkError && (err.status === 409 || err.status === 404)) continue;
      throw err;
    }
    if (!done) continue;
    await record(db, { companyId: t.companyId, ticketId: t.id, kind: "signoff_stuck_moved", summary: `Moved from ${stateWords(t.systemState).toLowerCase()} to review: the owner's sign-off covers the unchanged head, and the gate only merges from review.` });
    moved++;
  }
  return moved;
}

/** The tickets `sweepSignedOffStuck` would move now (BOS-1881 names them in the idle-slots alert, so the two never disagree). */
export async function findSignedOffStuck(db: Db, deps: { headOf: (ticketId: string) => Promise<string | null>; now: Date; graceMs: number }): Promise<Ticket[]> {
  const rows = await db
    .select({ t: tickets })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    // watching: no (DR-080): only unmerged tickets are read here, and a watching ticket has merged.
    .where(and(inArray(tickets.systemState, ["in_progress", "blocked"]), eq(companies.paused, false), sql`${tickets.mergeCommit} is null`, sql`${tickets.stateChangedAt} < ${new Date(deps.now.getTime() - deps.graceMs)}`, sql`not exists (select 1 from runs r where r.ticket_id = ${tickets.id} and r.ended_at is null)`, sql`exists (select 1 from decisions d where d.status = 'answered' and d.context->>'type' = 'risk_review' and d.context->>'ticketId' = ${tickets.id}::text and d.context->'signedOff' is not null)`));
  const refused = await planMoveRefusedIds(db, rows.filter(({ t }) => t.planFirst && !t.planApprovedAt).map(({ t }) => t.id));
  const out: Ticket[] = [];
  for (const { t } of rows) {
    if (t.planFirst && !t.planApprovedAt && refused.has(t.id)) continue;
    // Read the head once and share it with the BOS-4580 check below.
    let head: string | null | undefined;
    const readHead = async (id: string) => (head === undefined ? (head = await deps.headOf(id).catch(() => null)) : head);
    if (!(await signedOffHeadOutsideReview(db, t, readHead))) continue;
    // BOS-4580: do not send an unchanged head back to review while a reviewer's request for changes on it is unanswered.
    if (head && (await openChangeRequestsOnHead(db, t.id, head).catch(() => [])).length) continue;
    out.push(t);
  }
  return out;
}
