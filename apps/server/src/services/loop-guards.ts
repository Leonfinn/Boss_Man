// Loop guards (R49, R50). Review rounds are counted, and the same finding coming back three
// times, or too many rounds, goes to the owner instead of round four. Failures (run errors,
// failed checks) are reduced to signatures; the same one three times in two hours means the
// agent is going round in circles and needs a different approach.
import { and, count, eq, gt, sql } from "drizzle-orm";
import { AGY_SIGNIN_NEEDED, cleanRecommendedWhy, failureSignature, findingFingerprint, movableFailures, readCriteria, type ReviewComment } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { decisions, failureSignatures, fundingSources, runs, ticketReviews, tickets } from "../db/schema.js";
import { servedAccounts } from "./served-account.js";
import { DEFAULT_LOGIN_ID, defaultLogin, usedUpView } from "./account-used-up.js";
import { addTicketDependency } from "./ticket-links.js";
import type { AlertInput } from "./alert-ladder.js";
import { MOVE_AFTER_MERGE } from "./decisions.js";

export type LoopLimits = { repeatedFinding: number; maxRounds: number; circularFailures: number; circularWindowMs: number };
export const DEFAULT_LOOP_LIMITS: LoopLimits = { repeatedFinding: 3, maxRounds: 3, circularFailures: 3, circularWindowMs: 2 * 3_600_000 };

export const SEND_BACK = "Send it back anyway";
export const STOP_WORK = "Stop work on it";

/** Where the owner makes a new Claude token and pastes it in (BOS-2825); the one place the card sends them. */
export const CLAUDE_TOKEN_PLACE = "Settings → Secrets → Add, choose Claude setup-token";

/**
 * A refused Claude token's own words (BOS-2825): what Claude said, then the two steps that fix it. Kept apart from
 * the usage-limit card so the owner isn't told to wait for room that a dead token will never find.
 */
export const REFUSED_CLAUDE = (what: string) =>
  `Claude refused the account's token: make a new one and paste it in ${CLAUDE_TOKEN_PLACE}. A run's Claude login is no longer accepted (wrong, expired or revoked), so this isn't a usage limit and waiting won't clear it. On your own computer run \`claude setup-token\`, sign in with the same Claude account, and paste the token it prints. This closes by itself once a run on the account works again.\n\n${what}`;

/** Whether the failing account is a Claude account, which a refusal fixes by a new token rather than waiting for room. */
function refusedClaude(source: { id: string; name: string; provider?: string } | null): boolean {
  if (!source) return false;
  // The source says which provider it is billed to; without one (an account named on the error alone), read the name.
  if (source.provider) return source.provider === "anthropic";
  return /claude|anthropic/i.test(source.name);
}

/**
 * With `alert`, the guards' decisions go up the alert ladder (BOS-64) instead of straight to the
 * owner: a stuck review to the CEO first (stopping work is beyond the Scrum Master), a circular
 * failure to the Scrum Master first.
 */
export function loopGuards(
  db: Db,
  opts: {
    limits?: Partial<LoopLimits>;
    now?: () => Date;
    alert?: (input: AlertInput) => Promise<{ id: string } | null>;
  } = {},
) {
  const limits = { ...DEFAULT_LOOP_LIMITS, ...opts.limits };
  const now = opts.now ?? (() => new Date());

  /**
   * The account that served the failing run, as that run records it (BOS-3395), so a limit card is per account (DR-017 B,
   * BOS-469 point 3) and names the right one even after the agent is moved to another account. Never the agent's setting.
   * A failure with no run (a failed check) or a run with no record of an account has none: the card is the company's.
   */
  async function servingSource(runId: string | null | undefined): Promise<{ id: string; name: string; provider?: string } | null> {
    if (!runId) return null;
    const [run] = await db.select({ id: runs.id, fundingSourceId: runs.fundingSourceId }).from(runs).where(eq(runs.id, runId));
    if (!run) return null;
    const served = (await servedAccounts(db, [run])).get(run.id);
    if (!served) return null;
    const [account] = await db.select({ provider: fundingSources.provider }).from(fundingSources).where(eq(fundingSources.id, served.id));
    return { id: served.id, name: served.name, ...(account ? { provider: account.provider } : {}) };
  }

  return {
    limits,

    /**
     * Records a "changes requested" round. If it would be the round that loops, it holds the
     * message back, blocks the ticket on an owner decision and returns that decision's id.
     */
    async reviewRound(input: { ticketId: string; reviewer: string; comments: ReviewComment[]; message: string; /** Each failing review on its own, when several failed together. */ parts?: { notes: string; comments: ReviewComment[] }[] }): Promise<{ round: number; escalated: string | null }> {
      const fingerprints = input.comments.map((c) => findingFingerprint(c));
      await db.insert(ticketReviews).values({ ticketId: input.ticketId, reviewer: input.reviewer, verdict: "changes_requested", comments: input.comments, fingerprints, createdAt: now() });
      const rounds = await db.select({ fingerprints: ticketReviews.fingerprints }).from(ticketReviews).where(and(eq(ticketReviews.ticketId, input.ticketId), eq(ticketReviews.verdict, "changes_requested")));
      const seen = new Map<string, number>();
      for (const r of rounds) for (const f of new Set(r.fingerprints as string[])) seen.set(f, (seen.get(f) ?? 0) + 1);
      const repeatedIdx = fingerprints.findIndex((f) => (seen.get(f) ?? 0) >= limits.repeatedFinding);
      const tooMany = rounds.length > limits.maxRounds;
      if (repeatedIdx === -1 && !tooMany) return { round: rounds.length, escalated: null };

      const [t] = await db.select().from(tickets).where(eq(tickets.id, input.ticketId));
      const why =
        repeatedIdx !== -1
          ? `the same comment has now come back ${seen.get(fingerprints[repeatedIdx]!)} times: "${input.comments[repeatedIdx]!.path}: ${input.comments[repeatedIdx]!.body.slice(0, 200)}"`
          : `it has been sent back ${rounds.length} times`;
      // Offered only when the reviewers fail nothing but checks that can only be made on the live work (BOS-422).
      // With several reviewers each one must qualify on its own (their numbered verdicts would clash if read as one text).
      const criteria = readCriteria(t!.acceptanceCriteria);
      const parts = input.parts?.length ? input.parts : [{ notes: input.message, comments: input.comments }];
      const each = parts.map((p) => movableFailures(criteria, p.comments, p.notes));
      const movable = each.every((m) => m.length) ? [...new Set(each.flat())] : [];
      const earlier = await db
        .select({ id: decisions.id })
        .from(decisions)
        .where(and(eq(decisions.companyId, t!.companyId), eq(decisions.kind, "approval"), sql`${decisions.context}->>'type' = 'review_loop'`, sql`${decisions.context}->>'ticketId' = ${input.ticketId}`));
      const recommended = movable.length ? MOVE_AFTER_MERGE : earlier.length === 0 ? SEND_BACK : STOP_WORK;
      const recommendedWhy = movable.length
        ? cleanRecommendedWhy(
            movable.length === 1
              ? "this check can only be made once the work is live, so another review round can't pass it"
              : "these checks can only be made once the work is live, so another review round can't pass them",
          )
        : earlier.length === 0
          ? cleanRecommendedWhy("this is the first time it has got stuck, and another round may settle it")
          : cleanRecommendedWhy(`it has got stuck ${earlier.length + 1} times now, so another round is unlikely to pass it`);
      const ask = {
        companyId: t!.companyId,
        question: `Review of "${t!.title}" looks stuck: ${why}. Send the review back again, or stop work on the ticket?${movable.length ? ` Or move ${movable.map((c) => `"${c}"`).join(", ")} to after the merge, since it can only be checked once the work is live?` : ""}`,
        options: movable.length ? [SEND_BACK, STOP_WORK, MOVE_AFTER_MERGE] : [SEND_BACK, STOP_WORK],
        context: { type: "review_loop", ticketId: input.ticketId, message: input.message, reviewer: input.reviewer, ...(movable.length ? { movable } : {}) },
      };
      const [d] = opts.alert
        ? [await opts.alert({ ...ask, cardKind: "approval", kind: "review_loop", recommended, recommendedWhy: recommendedWhy ?? undefined, ticketId: input.ticketId, from: "ceo" })]
        : await db
            .insert(decisions)
            .values({ ...ask, kind: "approval", recommendedOption: recommended, recommendedWhy })
            .returning({ id: decisions.id });
      await addTicketDependency(db, { companyId: t!.companyId, blockedTicketId: input.ticketId, blockerDecisionId: d!.id, actor: { type: "system" }, hold: true, now });
      return { round: rounds.length, escalated: d!.id };
    },

    async approved(ticketId: string, reviewer: string) {
      await db.insert(ticketReviews).values({ ticketId, reviewer, verdict: "approved", createdAt: now() });
    },

    /**
     * Records a failure. The third time the same signature turns up for a ticket (or, without a
     * ticket, for an agent) within the window, the owner is told once and the caller is told to
     * ask for a different approach. `runId` is the failing run, when the failure is a run's: it says which account to name.
     */
    async failure(input: { companyId: string; ticketId: string | null; agentId: string | null; runId?: string | null; text: string; what: string }): Promise<{ count: number; circular: boolean }> {
      const signature = failureSignature(input.text);
      await db.insert(failureSignatures).values({ companyId: input.companyId, ticketId: input.ticketId, agentId: input.agentId, signature, sample: input.text.slice(-1000), createdAt: now() });
      const since = new Date(now().getTime() - limits.circularWindowMs);
      const scope = input.ticketId ? eq(failureSignatures.ticketId, input.ticketId) : eq(failureSignatures.agentId, input.agentId ?? "00000000-0000-0000-0000-000000000000");
      const [row] = await db.select({ n: count() }).from(failureSignatures).where(and(scope, eq(failureSignatures.signature, signature), gt(failureSignatures.createdAt, since)));
      const n = Number(row?.n ?? 0);
      if (n < limits.circularFailures) return { count: n, circular: false };
      const [t] = input.ticketId ? await db.select({ title: tickets.title }).from(tickets).where(eq(tickets.id, input.ticketId)) : [];
      // An account limit or auth error is the owner's, one card per account naming the agents who hit it
      // (DR-015 D, DR-017 B, BOS-469 point 3): the same failure for three agents on one plan is one problem,
      // not three cards and three CEO runs.
      const named = accountOutage(input.text);
      const source: { id: string; name: string; provider?: string } | null = named ? ((await servingSource(input.runId)) ?? { id: "company", name: named.name }) : null;
      // A refused Claude token reads as its own problem, not as a usage limit (BOS-2825): the owner's next step is a
      // new token, and saying "usage limit or auth error" would send them to wait for room that never comes.
      const refused = !!named?.auth && refusedClaude(source);
      // An auth or credit failure closes only on a clean run on the account; a revoked key leaves the quota
      // windows empty, so "room again" would close it at once (BOS-469, security review).
      const outage = named && source ? { fundingSourceId: source.id, name: source.name, ...(named.window ? { window: named.window } : {}), ...(named.auth ? { auth: true } : {}) } : null;
      // BOS-3701: a usage limit on an account that is used up already has its one card for the period (account-used-up.ts),
      // and its runs are held until the reset: a second card per account would only repeat it.
      // A run with no account used the company's default login, which has its own hold and card (BOS-3730).
      if (outage && !named?.auth && source) {
        const [held] = source.id === DEFAULT_LOGIN_ID ? [await defaultLogin(db, input.companyId)] : await db.select({ usedUpUntil: fundingSources.usedUpUntil, usedUpSince: fundingSources.usedUpSince, usedUpResetKnown: fundingSources.usedUpResetKnown }).from(fundingSources).where(eq(fundingSources.id, source.id));
        if (held?.usedUpSince && usedUpView(held, now()).state !== "free") return { count: n, circular: false };
      }
      const plain = `${input.what} has hit the same failure ${n} times in ${Math.round(limits.circularWindowMs / 3_600_000)} hours${t ? ` on "${t.title}"` : ""}. It has been told to try a different approach. Last output: ${input.text.slice(-300)}`;
      const question = refused ? REFUSED_CLAUDE(plain) : plain;
      if (outage) {
        if (opts.alert) {
          await opts.alert({
            companyId: input.companyId,
            kind: "account_limit",
            question,
            ticketId: input.ticketId,
            about: [input.agentId],
            cause: { account: outage, agents: [input.agentId] },
          });
        } else {
          await db
            .insert(decisions)
            .values({ companyId: input.companyId, kind: "question", question, options: ["Got it"], recommendedOption: "Got it", tier: "owner", dedupeKey: `account:${input.companyId}:${outage.fundingSourceId}:account_limit`, context: { type: "question", decisionsKind: "alert:account_limit", clearWhen: [{ kind: "limitReset", fundingSourceId: outage.fundingSourceId }], items: [{ question, at: now().toISOString() }] } })
            .onConflictDoNothing();
        }
        return { count: n, circular: true };
      }
      const ask = {
        companyId: input.companyId,
        question,
        dedupeKey: `circular:${input.ticketId ?? input.agentId}:${signature}`,
      };
      if (opts.alert) await opts.alert({ ...ask, kind: "repeated_failure", ticketId: input.ticketId, about: [input.agentId] });
      else await db.insert(decisions).values({ ...ask, kind: "question", options: ["Got it"], recommendedOption: "Got it", context: { type: "question" } }).onConflictDoNothing();
      return { count: n, circular: true };
    },
  };
}

/**
 * The account an error is about, when it says the run couldn't use it rather than that the work went
 * wrong (DR-015 D): a usage limit, an auth error or identity verification. The funding source is on the
 * error's sender, when it names one ("Claude Max: ..."); otherwise the card is per company, since the
 * failure signature alone can't say which of the owner's accounts it was.
 */
export function accountOutage(text: string): { fundingSourceId: string; name: string; window?: string; auth?: boolean } | null {
  // BOS-3379: a Google run that found agy signed out has its own card (google_signin) and waits for the sign-in.
  if (text.includes(AGY_SIGNIN_NEEDED)) return null;
  const limit = text.match(/(weekly limit|5-hour limit|five-hour limit|rate limit|usage limit|quota|limit reached|limit will reset|out of credit|credit balance)/i);
  // The credential problems, not a 403 on ordinary work (a git push): a revoked key, a logged-out session,
  // identity verification, or an empty credit balance, which no quota window can tell you has emptied.
  const auth = text.match(/(authentication|unauthori[sz]ed|identity verification|invalid api key|logged out|sign in again|out of credit|credit balance)/i);
  if (!limit && !auth) return null;
  // "<name>: <message>" is how the runner prefixes an error that names the account.
  const named = text.replace(/^error:\s*/i, "").match(/^([A-Za-z0-9 .'-]{2,40}):\s/);
  return { fundingSourceId: "company", name: named?.[1] ?? "The owner's account", ...(limit ? { window: `the ${limit[1]!.toLowerCase()}` } : {}), ...(auth ? { auth: true } : {}) };
}

/** What a looping agent is told on top of the failure itself. */
export const DIFFERENT_APPROACH = (n: number) =>
  `\n\nThis is the ${n}${n === 3 ? "rd" : "th"} time the same failure has come back. Don't repeat what you tried before: step back, find the root cause, and take a different approach. If you're stuck, raise a decision.`;
