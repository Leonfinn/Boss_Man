// Loop guards (R49, R50). Review rounds are counted, and the same finding coming back three
// times, or too many rounds, goes to the owner instead of round four. Failures (run errors,
// failed checks) are reduced to signatures; the same one three times in two hours means the
// agent is going round in circles and needs a different approach.
import { and, count, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { AGY_SIGNIN_NEEDED, CHATGPT_PLAN_RATE_LIMIT_PREFIX, CHATGPT_SIGNIN_NEEDED, CHATGPT_TOKEN_EXPIRED_STOP, cleanRecommendedWhy, failureSignature, findingFingerprint, movableFailures, providerLabel, readCriteria, type ReviewComment } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, decisions, failureSignatures, fundingSources, runs, secretGrantAgents, secretGrants, ticketReviews, tickets } from "../db/schema.js";
import { servedAccounts } from "./served-account.js";
import { DEFAULT_LOGIN_ID, defaultLogin, usedUpView } from "./account-used-up.js";
import { addTicketDependency } from "./ticket-links.js";
import type { AlertInput } from "./alert-ladder.js";
import { MOVE_AFTER_MERGE } from "./decisions.js";

export type LoopLimits = { repeatedFinding: number; maxRounds: number; circularFailures: number; circularWindowMs: number };
export const DEFAULT_LOOP_LIMITS: LoopLimits = { repeatedFinding: 3, maxRounds: 3, circularFailures: 3, circularWindowMs: 2 * 3_600_000 };

export const SEND_BACK = "Send it back anyway";
export const STOP_WORK = "Stop work on it";

/** Where the owner replaces the one Claude token a company holds (BOS-2825, BOS-5088); a second Add is refused. */
export const CLAUDE_TOKEN_PLACE = "Settings → Secrets and find All stored secrets";

const ACCOUNT_CLOSING = "This card closes by itself once the account works again.";

/**
 * A refused Claude plan token's own words (BOS-2825, BOS-5088): the one next step for the owner, with no raw
 * error text or wake names. Kept apart from the usage-limit card so the owner isn't told to wait for room that
 * a dead token will never find. `who` is "The CEO" or the failing agent's name.
 */
export const REFUSED_CLAUDE = (who = "The CEO") =>
  `${who} can't work: Claude refused its token.\n\nThe token is wrong, has expired or was cancelled, so waiting won't fix it. On your own computer, run \`claude setup-token\`, sign in with the same Claude account and copy the new token. Then go to ${CLAUDE_TOKEN_PLACE}. Open the old Claude setup-token, paste the new one into Rotate: new value and press Rotate.\n\n${ACCOUNT_CLOSING}`;

/** A refused Anthropic API key's own words (BOS-5088): create a key, then rotate the one the company holds. */
export const REFUSED_ANTHROPIC_KEY = (who = "The CEO") =>
  `${who} can't work: Anthropic refused its API key.\n\nThe key is wrong, has expired or was cancelled, so waiting won't fix it. Go to platform.claude.com, open API keys and press Create key. Then go to Settings → Secrets and find All stored secrets. Open the old Anthropic API key, paste the new one into Rotate: new value and press Rotate.\n\n${ACCOUNT_CLOSING}`;

/** An Anthropic API account with no credit left (BOS-5088): buying credit fixes it, without a new key. */
export const ANTHROPIC_NO_CREDIT = (who = "The CEO") =>
  `${who} can't work: its Anthropic account has no credit left.\n\nWaiting won't fix it. Go to platform.claude.com, open Billing and buy some credit. You don't need a new key.\n\n${ACCOUNT_CLOSING}`;

/** A refused API key at OpenAI (not a ChatGPT plan), OpenRouter, Ollama or Synthetic (BOS-5088, Soo's third version). */
export const REFUSED_PROVIDER_KEY = (who: string, provider: string) =>
  `${who} can't work: ${provider} refused its API key.\n\nThe key is wrong, has expired or was cancelled, so waiting won't fix it. Sign in on ${provider}'s website and create a new API key. Then go to Settings → Secrets and find All stored secrets. Open the old ${provider} key, paste the new one into Rotate: new value and press Rotate.\n\n${ACCOUNT_CLOSING}`;

/** No credit left at one of those four providers (BOS-5088, Soo's third version): buy credit, no new key needed. */
export const PROVIDER_NO_CREDIT = (who: string, provider: string) =>
  `${who} can't work: its ${provider} account has no credit left.\n\nWaiting won't fix it. Sign in on ${provider}'s website, open the billing page and buy some credit. You don't need a new key.\n\n${ACCOUNT_CLOSING}`;

/** Any other refused login (BOS-5088, Soo's third version): says what Boss Man can't fix and shows the start of the error. */
export const OTHER_ACCOUNT_PROBLEM = (who: string, account: string, error: string) =>
  `${who} can't work: there is a problem with its AI account.\n\nBoss Man can't fix this one, and it may not clear by itself. Sign in to ${account} on its provider's website and look for a notice, such as an unpaid bill or an identity check. If you have to make a new key, go to Settings → Secrets, find All stored secrets, open the old key, paste the new one into Rotate: new value and press Rotate. The error was: "${error}"\n\n${ACCOUNT_CLOSING}`;

const CREDIT_EMPTY = /out of credit|credit balance/i;
const CREDENTIAL_REFUSED = /invalid api key|authentication|unauthori[sz]ed|forbidden|logged out|sign in again/i;
/** The four providers whose API-key and credit cards share Soo's wording (OpenAI plans are ChatGPT, not keys). */
const KEY_PROVIDERS = new Set(["openai", "openrouter", "ollama", "synthetic"]);
/**
 * BOS-5088: a git or workspace failure can say "authentication" (a refused GitHub token while fetching or cloning)
 * without the AI account being refused. Such a failure keeps the older same-failure words and the three-failure
 * threshold; the runner's own wording is "couldn't prepare the ticket's working copy" and "git <cmd> failed (exit N)"
 * or "git <cmd> timed out".
 */
const TOOL_FAILURE = /couldn't prepare the ticket's working copy|\bgit \S+ (?:failed \(|timed out)|\bfenced git\b|\bfatal: Authentication failed\b/i;

/** The start of an error for the "any other refused login" card: one line, at most 200 characters, cut at a word. */
function errorStart(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= 200) return clean;
  const cut = clean.slice(0, 200);
  const space = cut.lastIndexOf(" ");
  return (space > 0 ? cut.slice(0, space) : cut).trimEnd();
}

/** Which account served a failing run, as the run records it; `defaultLogin` marks a run that records no account (BOS-5088). */
type FailureSource = { id: string; name: string; provider?: string; kind?: string; defaultLogin?: boolean };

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
  async function servingSource(runId: string | null | undefined): Promise<FailureSource | null> {
    if (!runId) return null;
    const [run] = await db.select({ id: runs.id, fundingSourceId: runs.fundingSourceId }).from(runs).where(eq(runs.id, runId));
    if (!run) return null;
    const served = (await servedAccounts(db, [run])).get(run.id);
    // BOS-5088: a run that records no account ran on the company's own login (BOS-3730); its granted login says which one.
    if (!served) return { id: DEFAULT_LOGIN_ID, name: "", defaultLogin: true };
    const [account] = await db.select({ provider: fundingSources.provider, kind: fundingSources.kind }).from(fundingSources).where(eq(fundingSources.id, served.id));
    return { id: served.id, name: served.name, ...(account ? { provider: account.provider, kind: account.kind } : {}) };
  }

  /**
   * BOS-5088: the Claude login a run with no account of its own used, read from the company's grants: a setup-token
   * is a plan, an API key pays as you go. Claude Code reads the setup-token first when both are granted; OpenCode
   * reads only the API key. Other harnesses, providers and logins keep today's words.
   */
  async function companyLogin(companyId: string, agentId: string | null): Promise<{ provider: "anthropic"; kind: "subscription" | "api_payg" } | null> {
    if (!agentId) return null;
    const [agent] = await db.select({ agentKind: agents.agentKind }).from(agents).where(eq(agents.id, agentId));
    if (!agent) return null;
    const wanted = agent.agentKind === "claude" ? ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] : agent.agentKind === "opencode" ? ["ANTHROPIC_API_KEY"] : [];
    if (!wanted.length) return null;
    const grants = await db
      .select({ id: secretGrants.id, envName: secretGrants.envName })
      .from(secretGrants)
      .where(and(eq(secretGrants.companyId, companyId), isNull(secretGrants.deployTargetId), inArray(secretGrants.envName, wanted)));
    if (!grants.length) return null;
    // A grant limited to other agents never reaches this run.
    const limits = await db.select({ grantId: secretGrantAgents.grantId, agentId: secretGrantAgents.agentId }).from(secretGrantAgents).where(inArray(secretGrantAgents.grantId, grants.map((g) => g.id)));
    const envs = grants.filter((g) => !limits.some((l) => l.grantId === g.id) || limits.some((l) => l.grantId === g.id && l.agentId === agentId)).map((g) => g.envName);
    if (agent.agentKind === "claude" && envs.includes("CLAUDE_CODE_OAUTH_TOKEN")) return { provider: "anthropic", kind: "subscription" };
    if (envs.includes("ANTHROPIC_API_KEY")) return { provider: "anthropic", kind: "api_payg" };
    return null;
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
      // An account limit or auth error is the owner's, one card per account naming the agents who hit it
      // (DR-015 D, DR-017 B, BOS-469 point 3): the same failure for three agents on one plan is one problem,
      // not three cards and three CEO runs.
      const named = accountOutage(input.text);
      // BOS-5088: only a run's own failure gets the account cards and the CEO first-failure rule; a failed check
      // keeps the older "same failure" words. A check has no runId, so its error text can't name an account either.
      // A git or workspace failure that says "authentication" (for example a refused GitHub token while fetching)
      // is not a refused AI account, so it keeps those older words too instead of naming the wrong secret.
      const runFailure = !!input.runId && !TOOL_FAILURE.test(input.text);
      const served = named ? await servingSource(input.runId) : null;
      const source: FailureSource | null = !named ? null : served ? { ...served, name: served.name || named.name } : { id: DEFAULT_LOGIN_ID, name: named.name };
      // BOS-5088: a refused login on the company's own login is named by the granted token or key, not left as raw text.
      if (source?.defaultLogin && named?.auth) {
        const login = await companyLogin(input.companyId, input.agentId);
        if (login) Object.assign(source, login);
      }
      // A refused credential or an empty balance reads as its own problem, not as a usage limit (BOS-2825, BOS-5088):
      // the owner's next step is a new token/key or credit, and saying "usage limit" would send them to wait for room.
      const anthropicAccount = !!source && (source.provider ? source.provider === "anthropic" : /claude|anthropic/i.test(source.name));
      const planToken = !!source && (source.provider ? source.kind === "subscription" : /claude/i.test(source.name));
      const keyProvider = !!source && !!source.provider && KEY_PROVIDERS.has(source.provider) && !(source.provider === "openai" && source.kind === "subscription");
      const provider = source?.provider ? providerLabel(source.provider) : null;
      // BOS-5088: name only the account saved on the run; without one, the error's own words are not an account name.
      const accountName = served?.name && served.name !== "The owner's account" ? served.name : "your AI account";
      const ownWords: ((who?: string) => string) | null =
        runFailure && named?.auth && source
          ? CREDIT_EMPTY.test(input.text)
            ? anthropicAccount
              ? planToken
                ? (who = "The CEO") => OTHER_ACCOUNT_PROBLEM(who, accountName, errorStart(input.text))
                : ANTHROPIC_NO_CREDIT
              : keyProvider && provider
                ? (who = "The CEO") => PROVIDER_NO_CREDIT(who, provider)
                : (who = "The CEO") => OTHER_ACCOUNT_PROBLEM(who, accountName, errorStart(input.text))
            : CREDENTIAL_REFUSED.test(input.text)
              ? anthropicAccount
                ? planToken
                  ? REFUSED_CLAUDE
                  : REFUSED_ANTHROPIC_KEY
                : keyProvider && provider
                  ? (who = "The CEO") => REFUSED_PROVIDER_KEY(who, provider)
                  : (who = "The CEO") => OTHER_ACCOUNT_PROBLEM(who, accountName, errorStart(input.text))
              : (who = "The CEO") => OTHER_ACCOUNT_PROBLEM(who, accountName, errorStart(input.text))
          : null;
      // BOS-5088: any auth refusal on the CEO itself opens its owner card on the first failure: with the CEO as the
      // only agent there may never be a third, and a dead credential never retries itself. With Soo's own words for a
      // refused Claude token, Anthropic key or empty Anthropic credit, a refused key or empty credit at OpenAI,
      // OpenRouter, Ollama or Synthetic, and any other refused login. Every refusal reaches the alert so folding keeps
      // one open card and the 24-hour key lets it come back after "Got it".
      let ceoRefusal = false;
      let authWho = "The CEO";
      if (runFailure && named?.auth && input.agentId) {
        const [who] = await db.select({ role: agents.role, name: agents.name }).from(agents).where(eq(agents.id, input.agentId));
        ceoRefusal = who?.role === "ceo";
        if (who) authWho = who.role === "ceo" && (!who.name || who.name === "CEO") ? "The CEO" : who.name || "An agent";
      }
      if (!ceoRefusal && n < limits.circularFailures) return { count: n, circular: false };
      const [t] = input.ticketId ? await db.select({ title: tickets.title }).from(tickets).where(eq(tickets.id, input.ticketId)) : [];
      // An auth or credit failure closes only on a clean run on the account; a revoked key leaves the quota
      // windows empty, so "room again" would close it at once (BOS-469, security review).
      // BOS-5088: an auth-type failure that is not a refused AI account (!runFailure: git/workspace text or a failed
      // check) gets its own card key, so it can neither hide nor replace the account's refusal card.
      const outage =
        named && source
          ? {
              fundingSourceId: source.id,
              name: source.name,
              ...(named.window ? { window: named.window } : {}),
              ...(named.auth ? { auth: true } : {}),
              ...(named.auth && !runFailure ? { notAccountAuth: true } : {}),
            }
          : null;
      // BOS-3701: a usage limit on an account that is used up already has its one card for the period (account-used-up.ts),
      // and its runs are held until the reset: a second card per account would only repeat it.
      // A run with no account used the company's default login, which has its own hold and card (BOS-3730).
      if (outage && !named?.auth && source) {
        const [held] = source.id === DEFAULT_LOGIN_ID ? [await defaultLogin(db, input.companyId)] : await db.select({ usedUpUntil: fundingSources.usedUpUntil, usedUpSince: fundingSources.usedUpSince, usedUpResetKnown: fundingSources.usedUpResetKnown }).from(fundingSources).where(eq(fundingSources.id, source.id));
        if (held?.usedUpSince && usedUpView(held, now()).state !== "free") return { count: n, circular: false };
      }
      const plain = `${input.what} has hit the same failure ${n} times in ${Math.round(limits.circularWindowMs / 3_600_000)} hours${t ? ` on "${t.title}"` : ""}. It has been told to try a different approach. Last output: ${input.text.slice(-300)}`;
      const question = ownWords ? ownWords(authWho) : plain;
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
            .values({ companyId: input.companyId, kind: "question", question, options: ["Got it"], recommendedOption: "Got it", tier: "owner", dedupeKey: `account:${input.companyId}:${outage.fundingSourceId}:${outage.notAccountAuth ? "other-auth" : "account_limit"}`, context: { type: "question", decisionsKind: "alert:account_limit", clearWhen: [{ kind: "limitReset", fundingSourceId: outage.fundingSourceId }], items: [{ question, at: now().toISOString() }] } })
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
  // BOS-3379 / BOS-4886: a Google or ChatGPT run that needs a sign-in, stopped cleanly for 1-hour token renewal, or hit a short rate limit has its own path.
  if (text.includes(AGY_SIGNIN_NEEDED) || text.includes(CHATGPT_SIGNIN_NEEDED) || text.includes(CHATGPT_TOKEN_EXPIRED_STOP) || text.includes(CHATGPT_PLAN_RATE_LIMIT_PREFIX)) return null;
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
