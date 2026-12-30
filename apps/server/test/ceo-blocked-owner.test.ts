import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { openPglite } from "../src/db/client.js";
import { agents, decisions, fundingSources, runs, secretGrants, secrets } from "../src/db/schema.js";
import { alertLadder, type Ladder } from "../src/services/alert-ladder.js";
import { OTHER_ACCOUNT_PROBLEM, PROVIDER_NO_CREDIT, REFUSED_ANTHROPIC_KEY, REFUSED_CLAUDE, REFUSED_PROVIDER_KEY } from "../src/services/loop-guards.js";

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  let clock = new Date();
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => clock });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const co = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const companyId = co.company.id;
  const [ceo] = await db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
  const advance = (minutes: number) => (clock = new Date(clock.getTime() + minutes * 60_000));
  return { ...built, db, close, req, companyId, ceo: ceo!, advance, now: () => clock };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

const openCards = (kind: string) =>
  ctx.db.select().from(decisions).where(and(eq(decisions.companyId, ctx.companyId), eq(decisions.status, "open"), sql`${decisions.context}->>'decisionsKind' = ${`alert:${kind}`}`));

const ownerBlockedCards = () => openCards("ceo_blocked_owner");

async function connectFunding() {
  // A key is never auto-linked to the CEO, so an account is connected and none is chosen.
  return (await ctx.req("POST", "/api/funding-sources", { name: "API key", kind: "api_payg", provider: "anthropic" })).json() as { id: string };
}

async function workingFunding() {
  const source = (await ctx.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic", fallbackRank: 1 })).json() as { id: string };
  await ctx.db.update(agents).set({ fundingSourceId: source.id }).where(eq(agents.id, ctx.ceo.id));
  return source;
}

async function failureRun(agentId: string, fundingSourceId: string | null, outcome?: string) {
  const [run] = await ctx.db
    .insert(runs)
    .values({ companyId: ctx.companyId, agentId, fundingSourceId, startedAt: ctx.now(), endedAt: ctx.now(), ...(outcome ? { outcome } : {}) })
    .returning({ id: runs.id });
  return run!.id;
}

async function failCard(kind: "could_not_start" | "repeated_failure", key: string) {
  return ctx.alerts.raise({
    companyId: ctx.companyId,
    kind,
    about: [ctx.ceo.id],
    question: "The CEO could not start on \"First task\": the cause will not clear by itself. Boss Man will keep trying; look into it if the reason does not clear.",
    dedupeKey: key,
  });
}

describe("the one owner card when the CEO can't work (BOS-5088)", () => {
  it("a company whose only agent is the CEO opens exactly one owner card for a cause that won't clear itself", async () => {
    // No account is connected at all: the owner is told to connect one, not to choose between none.
    const raised = await failCard("could_not_start", `start-fail:${ctx.ceo.id}:wake-1`);
    expect(raised).not.toBeNull();
    // The original failure card still parks with the CEO; the owner gets one card saying what to do.
    const [parked] = await ctx.db.select().from(decisions).where(eq(decisions.id, raised!.id));
    expect((parked!.context as { ladder: Ladder }).ladder).toMatchObject({ rung: "ceo", parked: expect.stringContaining("can't start") });
    const cards = await ownerBlockedCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ tier: "owner", status: "open" });
    expect(cards[0]!.question).toBe(
      "The CEO can't work: no working account.\n\nTasks at App Co are waiting because there is no working account to pay for the CEO's work. Open the Dashboard, press Finish setting up in the red bar, then connect an account.\n\nThis card closes by itself once the CEO can work again.",
    );
    const ownerTier = (await ownerBlockedCards()).filter((c) => c.tier === "owner");
    expect(ownerTier).toHaveLength(1);
  });

  it("opens the choose-an-account card only when accounts are connected and none is chosen for a blocked CEO", async () => {
    await connectFunding();
    await failCard("could_not_start", `start-fail:${ctx.ceo.id}:wake-choose`);
    const cards = await ownerBlockedCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toBe(
      "The CEO can't work: no account chosen.\n\nTasks at App Co are waiting because no account is chosen to pay for the CEO's work. Open the Dashboard, press Finish setting up in the red bar, then choose an account.\n\nThis card closes by itself once the CEO can work again.",
    );
  });

  it("opens no card when the CEO can start even with no account chosen", async () => {
    const [secret] = await ctx.db.insert(secrets).values({ name: "Claude login", kind: "claude_oauth", ciphertext: "x", wrappedKey: "x", hint: "…abcd" }).returning({ id: secrets.id });
    await ctx.db.insert(secretGrants).values({ secretId: secret!.id, companyId: ctx.companyId, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    await failCard("could_not_start", `start-fail:${ctx.ceo.id}:wake-none`);
    expect(await ownerBlockedCards()).toHaveLength(0);
  });

  it("the same failure repeated, or another failure kind with the same cause, keeps one open owner card", async () => {
    await failCard("could_not_start", `start-fail:${ctx.ceo.id}:wake-1`);
    await failCard("could_not_start", `start-fail:${ctx.ceo.id}:wake-2`);
    await failCard("repeated_failure", `repeat:${ctx.ceo.id}:1`);
    const cards = await ownerBlockedCards();
    expect(cards).toHaveLength(1);
    expect((cards[0]!.context as { ladder: Ladder }).ladder.groupBy).toBe(`ceo-blocked:${ctx.companyId}:account`);
  });

  it("a refused Claude token on the CEO opens the account_limit owner card on the first failure, once", async () => {
    const source = await workingFunding();
    const makeRun = async () => {
      const [run] = await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.ceo.id, fundingSourceId: source.id, startedAt: ctx.now(), endedAt: ctx.now() }).returning({ id: runs.id });
      return run!.id;
    };
    const text = "Claude Max: invalid api key: authentication failed";
    for (let i = 0; i < 3; i++) {
      await ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: await makeRun(), text, what: "An agent run" });
    }
    const open = await openCards("account_limit");
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ tier: "owner", status: "open" });
    expect((open[0]!.context as { decisionsKind?: string }).decisionsKind).toBe("alert:account_limit");
    expect(open[0]!.question).toBe(REFUSED_CLAUDE("The CEO"));
    expect(open[0]!.question).toContain("Rotate: new value");
    expect(open[0]!.question).not.toContain("under Add");
  });

  it("a bare refused API key on the CEO running on the company's own login opens the API key card on the first failure", async () => {
    const [secret] = await ctx.db.insert(secrets).values({ name: "Anthropic API key", kind: "anthropic_api_key", ciphertext: "x", wrappedKey: "x", hint: "…abcd" }).returning({ id: secrets.id });
    await ctx.db.insert(secretGrants).values({ secretId: secret!.id, companyId: ctx.companyId, envName: "ANTHROPIC_API_KEY" });
    const [run] = await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.ceo.id, fundingSourceId: null, startedAt: ctx.now(), endedAt: ctx.now() }).returning({ id: runs.id });
    await ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: run!.id, text: "Invalid API key", what: "An agent run" });
    const open = await openCards("account_limit");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toBe(REFUSED_ANTHROPIC_KEY("The CEO"));
    expect((open[0]!.context as { decisionsKind?: string }).decisionsKind).toBe("alert:account_limit");
  });

  it("a bare refused key on the CEO running on the company's own Claude setup-token opens the token card, not the API key one", async () => {
    const [secret] = await ctx.db.insert(secrets).values({ name: "Claude login", kind: "claude_oauth_token", ciphertext: "x", wrappedKey: "x", hint: "…abcd" }).returning({ id: secrets.id });
    await ctx.db.insert(secretGrants).values({ secretId: secret!.id, companyId: ctx.companyId, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const [run] = await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.ceo.id, fundingSourceId: null, startedAt: ctx.now(), endedAt: ctx.now() }).returning({ id: runs.id });
    await ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: run!.id, text: "Invalid API key", what: "An agent run" });
    const open = await openCards("account_limit");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toBe(REFUSED_CLAUDE("The CEO"));
    expect(open[0]!.question).not.toContain("platform.claude.com");
  });

  it("a repeated refusal on another agent keeps the card's steps instead of replacing them with a count", async () => {
    const source = await workingFunding();
    const dev = (await ctx.req("POST", `/api/companies/${ctx.companyId}/agents`, { name: "Developer" })).json() as { id: string };
    const makeRun = async () => {
      const [run] = await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: dev.id, fundingSourceId: source.id, startedAt: ctx.now(), endedAt: ctx.now() }).returning({ id: runs.id });
      return run!.id;
    };
    const text = "Claude Max: invalid api key: authentication failed";
    for (let i = 0; i < 4; i++) await ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: dev.id, runId: await makeRun(), text, what: "An agent run" });
    const open = await openCards("account_limit");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toBe(REFUSED_CLAUDE("Developer"));
    expect(open[0]!.question).not.toMatch(/2 runs|1 agent/);
  });

  it("the same failure repeated or several failure kinds with the same cause leave one open owner card", async () => {
    await failCard("could_not_start", `start-fail:${ctx.ceo.id}:wake-1`);
    await failCard("repeated_failure", `circular:${ctx.ceo.id}:same`);
    await failCard("could_not_start", `start-fail:${ctx.ceo.id}:wake-2`);
    expect(await ownerBlockedCards()).toHaveLength(1);
    const ownerTier = (await ownerBlockedCards()).filter((c) => c.tier === "owner");
    expect(ownerTier).toHaveLength(1);
  });

  it("a usage limit that resets by itself opens no new owner card (BOS-469)", async () => {
    const source = await workingFunding();
    const until = new Date(ctx.now().getTime() + 3_600_000);
    await ctx.db.update(fundingSources).set({ usedUpUntil: until, usedUpSince: ctx.now(), usedUpResetKnown: true }).where(eq(fundingSources.id, source.id));
    await failCard("could_not_start", `start-fail:${ctx.ceo.id}:wake-usage`);
    expect(await ownerBlockedCards()).toHaveLength(0);
    const ownerTier = (await ownerBlockedCards()).filter((c) => c.tier === "owner");
    expect(ownerTier).toHaveLength(0);
  });

  it("a cause Boss Man is still retrying opens no new owner card", async () => {
    const ladder = alertLadder(ctx.db, {
      notify: async () => ({ id: randomUUID(), status: "queued" }),
      answer: (id, answer) => ctx.decisions.answer(id, answer),
      watchdog: ctx.watchdog,
      ceoCanRun: async () => true,
      ceoStartCause: async () => ({ code: "claude_code", retrying: true, question: "Claude Code is still being retried." }),
      now: ctx.now,
    });
    const raised = await ladder.raise({
      companyId: ctx.companyId,
      kind: "could_not_start",
      from: "ceo",
      about: [ctx.ceo.id],
      question: "The CEO could not start: Claude Code is not installed yet.",
      dedupeKey: `start-fail:${ctx.ceo.id}:retrying`,
    });
    expect(raised).not.toBeNull();
    expect(await ownerBlockedCards()).toHaveLength(0);
    const ownerTier = (await ownerBlockedCards()).filter((c) => c.tier === "owner");
    expect(ownerTier).toHaveLength(0);
  });

  it("another agent's failure opens the card about the CEO's cause when the CEO can't run for it", async () => {
    const dev = (await ctx.req("POST", `/api/companies/${ctx.companyId}/agents`, { name: "Developer" })).json() as { id: string };
    const raised = await ctx.alerts.raise({
      companyId: ctx.companyId,
      kind: "could_not_start",
      about: [dev.id],
      question: "Developer could not start on \"First task\": no runner.",
      dedupeKey: `start-fail:${dev.id}:wake-1`,
    });
    expect(raised).not.toBeNull();
    const cards = await ownerBlockedCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("The CEO can't work: no working account.");
    expect((cards[0]!.context as { ladder: Ladder }).ladder.about).toEqual([dev.id]);
  });

  it("a refused OpenAI API key on the CEO opens its own card on the first failure (BOS-5088)", async () => {
    const [source] = await ctx.db.insert(fundingSources).values({ name: "OpenAI Pro", kind: "api_payg", provider: "openai" }).returning({ id: fundingSources.id });
    await ctx.db.update(agents).set({ fundingSourceId: source!.id }).where(eq(agents.id, ctx.ceo.id));
    await ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: await failureRun(ctx.ceo.id, source!.id), text: "OpenAI Pro: invalid api key", what: "An agent run" });
    const open = await openCards("account_limit");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toBe(REFUSED_PROVIDER_KEY("The CEO", "OpenAI"));
    expect(open[0]!.question).not.toContain("Claude refused");
    expect(open[0]!.question).not.toContain("Last output:");
  });

  it("no credit left at OpenAI opens the no-credit card, and any other refused login opens the general card (BOS-5088)", async () => {
    const [openai] = await ctx.db.insert(fundingSources).values({ name: "OpenAI Pro", kind: "api_payg", provider: "openai" }).returning({ id: fundingSources.id });
    await ctx.db.update(agents).set({ fundingSourceId: openai!.id }).where(eq(agents.id, ctx.ceo.id));
    await ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: await failureRun(ctx.ceo.id, openai!.id), text: "OpenAI Pro: Your credit balance is too low", what: "An agent run" });
    const credit = await openCards("account_limit");
    expect(credit).toHaveLength(1);
    expect(credit[0]!.question).toBe(PROVIDER_NO_CREDIT("The CEO", "OpenAI"));
    await ctx.decisions.answer(credit[0]!.id, "Got it");
    ctx.advance(25 * 60);

    const [gateway] = await ctx.db.insert(fundingSources).values({ name: "The owner's account", kind: "api_payg", provider: "gateway" }).returning({ id: fundingSources.id });
    await ctx.db.update(agents).set({ fundingSourceId: gateway!.id }).where(eq(agents.id, ctx.ceo.id));
    await ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: await failureRun(ctx.ceo.id, gateway!.id), text: "identity verification required", what: "An agent run" });
    const other = await openCards("account_limit");
    expect(other).toHaveLength(1);
    expect(other[0]!.question).toBe(OTHER_ACCOUNT_PROBLEM("The CEO", "your AI account", "identity verification required"));
  });

  it("a run with no saved account says 'your AI account' instead of taking a name from the error text", async () => {
    const text = "API Error: 403 identity verification required";
    const runId = await failureRun(ctx.ceo.id, null);
    await ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId, text, what: "An agent run" });
    const open = await openCards("account_limit");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toBe(OTHER_ACCOUNT_PROBLEM("The CEO", "your AI account", text));
    expect(open[0]!.question).toContain("Sign in to your AI account on its provider's website");
    expect(open[0]!.question).not.toContain("Sign in to API Error");
  });

  it("a run with no saved account does not take a long error prefix as the account name", async () => {
    const text = "Failed to authenticate. API Error: 401 authentication_error";
    const runId = await failureRun(ctx.ceo.id, null);
    await ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId, text, what: "An agent run" });
    const open = await openCards("account_limit");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toBe(OTHER_ACCOUNT_PROBLEM("The CEO", "your AI account", text));
    expect(open[0]!.question).not.toContain("Sign in to Failed to authenticate");
  });

  it("a run on a saved account still names that account", async () => {
    const [source] = await ctx.db.insert(fundingSources).values({ name: "Gateway Pro", kind: "api_payg", provider: "gateway" }).returning({ id: fundingSources.id });
    await ctx.db.update(agents).set({ fundingSourceId: source!.id }).where(eq(agents.id, ctx.ceo.id));
    const text = "Gateway Pro: identity verification required";
    await ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: await failureRun(ctx.ceo.id, source!.id), text, what: "An agent run" });
    const open = await openCards("account_limit");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toBe(OTHER_ACCOUNT_PROBLEM("The CEO", "Gateway Pro", text));
  });

  it("a failed check with Unauthorized keeps the older same-failure words and does not open on the first failure", async () => {
    const text = "expected 401 Unauthorized to be 200";
    const fail = () => ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, text, what: "The check" });
    await fail();
    expect(await openCards("account_limit")).toHaveLength(0);
    await fail();
    expect(await openCards("account_limit")).toHaveLength(0);
    await fail();
    const open = await openCards("account_limit");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toContain("The check has hit the same failure 3 times in 2 hours");
    expect(open[0]!.question).not.toContain("problem with its AI account");
    expect(open[0]!.question).not.toContain("Sign in to");
  });

  it("a workspace git refusal on the CEO keeps the older same-failure words and opens no account card on the first failure (BOS-5088)", async () => {
    const source = await workingFunding();
    const text =
      "This run didn't start because the runner couldn't prepare the ticket's working copy. Details: git fetch failed (exit 128): fatal: Authentication failed for 'https://github.com/example/repo.git'";
    const fail = async () => ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: await failureRun(ctx.ceo.id, source.id), text, what: "An agent run" });
    await fail();
    expect(await openCards("account_limit")).toHaveLength(0);
    await fail();
    expect(await openCards("account_limit")).toHaveLength(0);
    await fail();
    const open = await openCards("account_limit");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toContain("An agent run has hit the same failure 3 times in 2 hours");
    expect(open[0]!.question).toContain("Last output:");
    expect(open[0]!.question).not.toContain("Claude refused its token");
    expect(open[0]!.question).not.toContain("problem with its AI account");
  });

  it("a bare git authentication failure on the CEO also keeps the older same-failure words (BOS-5088)", async () => {
    const source = await workingFunding();
    const text = "fatal: Authentication failed for 'https://github.com/example/repo.git'";
    const fail = async () => ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: await failureRun(ctx.ceo.id, source.id), text, what: "An agent run" });
    await fail();
    expect(await openCards("account_limit")).toHaveLength(0);
    await fail();
    await fail();
    const open = await openCards("account_limit");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toContain("An agent run has hit the same failure 3 times in 2 hours");
    expect(open[0]!.question).not.toContain("Claude refused its token");
  });

  it("a refused Claude token and a git refusal keep separate owner cards when Claude is refused first (BOS-5088)", async () => {
    const source = await workingFunding();
    const refused = "Claude Max: invalid api key: authentication failed";
    const git = "fatal: Authentication failed for 'https://github.com/example/repo.git'";
    const fail = async (text: string) => ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: await failureRun(ctx.ceo.id, source.id), text, what: "An agent run" });
    await fail(refused);
    expect(await openCards("account_limit")).toHaveLength(1);
    for (let i = 0; i < 3; i++) await fail(git);
    let open = await openCards("account_limit");
    expect(open).toHaveLength(2);
    const claude = open.find((c) => c.question === REFUSED_CLAUDE("The CEO"));
    const gitCard = open.find((c) => c.question.includes("An agent run has hit the same failure 3 times"));
    expect(claude).toBeDefined();
    expect(gitCard).toBeDefined();
    expect(gitCard!.question).toContain("Last output:");
    expect(gitCard!.question).not.toContain("Claude refused its token");
    expect((claude!.context as { ladder: Ladder }).ladder.groupBy).toBe(`account:${ctx.companyId}:${source.id}:account_limit`);
    expect((gitCard!.context as { ladder: Ladder }).ladder.groupBy).toBe(`account:${ctx.companyId}:${source.id}:other-auth`);
    for (let i = 0; i < 10; i++) await fail(refused);
    open = await openCards("account_limit");
    expect(open).toHaveLength(2);
    expect(open.find((c) => c.question === REFUSED_CLAUDE("The CEO"))).toBeDefined();
  });

  it("a refused Claude token keeps its own card when a git refusal came first (BOS-5088)", async () => {
    const source = await workingFunding();
    const refused = "Claude Max: invalid api key: authentication failed";
    const git = "fatal: Authentication failed for 'https://github.com/example/repo.git'";
    const fail = async (text: string) => ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: await failureRun(ctx.ceo.id, source.id), text, what: "An agent run" });
    for (let i = 0; i < 3; i++) await fail(git);
    let open = await openCards("account_limit");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toContain("An agent run has hit the same failure 3 times");
    await fail(refused);
    open = await openCards("account_limit");
    expect(open).toHaveLength(2);
    expect(open.find((c) => c.question === REFUSED_CLAUDE("The CEO"))).toBeDefined();
    expect(open.find((c) => c.question.includes("An agent run has hit the same failure 3 times"))).toBeDefined();
  });

  it("a refused Claude token keeps its own card when four git refusals came first (BOS-5088)", async () => {
    const source = await workingFunding();
    const refused = "Claude Max: invalid api key: authentication failed";
    const git = "fatal: Authentication failed for 'https://github.com/example/repo.git'";
    const fail = async (text: string) => ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: await failureRun(ctx.ceo.id, source.id), text, what: "An agent run" });
    for (let i = 0; i < 4; i++) await fail(git);
    let open = await openCards("account_limit");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toContain("An agent run has hit the same failure 3 times");
    for (let i = 0; i < 10; i++) await fail(refused);
    open = await openCards("account_limit");
    expect(open).toHaveLength(2);
    expect(open.find((c) => c.question === REFUSED_CLAUDE("The CEO"))).toBeDefined();
    expect(open.find((c) => c.question.includes("An agent run has hit the same failure 3 times"))).toBeDefined();
  });

  it("git refusals do not replace an open usage-limit card's words or closing rule (BOS-5088)", async () => {
    const source = await workingFunding();
    const limit = "Claude Max: weekly limit reached";
    const git = "fatal: Authentication failed for 'https://github.com/example/repo.git'";
    const fail = async (text: string) => ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: await failureRun(ctx.ceo.id, source.id), text, what: "An agent run" });
    for (let i = 0; i < 3; i++) await fail(limit);
    for (let i = 0; i < 3; i++) await fail(git);
    const open = await openCards("account_limit");
    expect(open).toHaveLength(2);
    const usage = open.find((c) => c.question.includes("weekly limit reached"));
    const gitCard = open.find((c) => c.question.includes("An agent run has hit the same failure 3 times"));
    expect(usage).toBeDefined();
    expect(gitCard).toBeDefined();
    expect((usage!.context as { clearWhen?: unknown }).clearWhen).toEqual([{ kind: "limitReset", fundingSourceId: source.id }]);
  });

  it("a failed check saying 401 and a refused Claude token keep separate owner cards when the check comes first (BOS-5088)", async () => {
    const [secret] = await ctx.db.insert(secrets).values({ name: "Claude login", kind: "claude_oauth_token", ciphertext: "x", wrappedKey: "x", hint: "…abcd" }).returning({ id: secrets.id });
    await ctx.db.insert(secretGrants).values({ secretId: secret!.id, companyId: ctx.companyId, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const check = "expected 401 Unauthorized to be 200";
    const failCheck = () => ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, text: check, what: "The check" });
    for (let i = 0; i < 3; i++) await failCheck();
    let open = await openCards("account_limit");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toContain("The check has hit the same failure 3 times");
    const [run] = await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.ceo.id, fundingSourceId: null, startedAt: ctx.now(), endedAt: ctx.now() }).returning({ id: runs.id });
    await ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: run!.id, text: "Claude Max: invalid api key: authentication failed", what: "An agent run" });
    open = await openCards("account_limit");
    expect(open).toHaveLength(2);
    const claude = open.find((c) => c.question === REFUSED_CLAUDE("The CEO"));
    const checkCard = open.find((c) => c.question.includes("The check has hit the same failure 3 times"));
    expect(claude).toBeDefined();
    expect(checkCard).toBeDefined();
    expect(checkCard!.question).not.toContain("problem with its AI account");
    expect((checkCard!.context as { ladder: Ladder }).ladder.groupBy).toBe(`account:${ctx.companyId}:company:other-auth`);
    expect((claude!.context as { ladder: Ladder }).ladder.groupBy).toBe(`account:${ctx.companyId}:company:account_limit`);
  });

  it("a failed check saying 401 keeps its own card when a refused Claude token came first (BOS-5088)", async () => {
    const [secret] = await ctx.db.insert(secrets).values({ name: "Claude login", kind: "claude_oauth_token", ciphertext: "x", wrappedKey: "x", hint: "…abcd" }).returning({ id: secrets.id });
    await ctx.db.insert(secretGrants).values({ secretId: secret!.id, companyId: ctx.companyId, envName: "CLAUDE_CODE_OAUTH_TOKEN" });
    const [run] = await ctx.db.insert(runs).values({ companyId: ctx.companyId, agentId: ctx.ceo.id, fundingSourceId: null, startedAt: ctx.now(), endedAt: ctx.now() }).returning({ id: runs.id });
    await ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: run!.id, text: "Claude Max: invalid api key: authentication failed", what: "An agent run" });
    expect(await openCards("account_limit")).toHaveLength(1);
    const check = "expected 401 Unauthorized to be 200";
    for (let i = 0; i < 3; i++) await ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, text: check, what: "The check" });
    const open = await openCards("account_limit");
    expect(open).toHaveLength(2);
    expect(open.find((c) => c.question === REFUSED_CLAUDE("The CEO"))).toBeDefined();
    expect(open.find((c) => c.question.includes("The check has hit the same failure 3 times"))).toBeDefined();
  });

  it("the card comes back after a clean run closes it while the CEO keeps failing", async () => {
    const source = await workingFunding();
    const text = "Claude Max: invalid api key: authentication failed";
    const fail = async () => ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: await failureRun(ctx.ceo.id, source.id), text, what: "An agent run" });
    await fail();
    expect(await openCards("account_limit")).toHaveLength(1);
    ctx.advance(1);
    await failureRun(ctx.ceo.id, source.id, "success");
    await ctx.alerts.sweep();
    expect(await openCards("account_limit")).toHaveLength(0);
    ctx.advance(30);
    await fail();
    expect(await openCards("account_limit")).toHaveLength(1);
  });

  it("the card comes back after Got it once the quiet day ends, even with refusals less than 2 hours apart", async () => {
    const source = await workingFunding();
    const text = "Claude Max: invalid api key: authentication failed";
    const fail = async () => ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: await failureRun(ctx.ceo.id, source.id), text, what: "An agent run" });
    await fail();
    const [card] = await openCards("account_limit");
    await ctx.decisions.answer(card!.id, "Got it");
    expect(await openCards("account_limit")).toHaveLength(0);
    ctx.advance(23 * 60 + 30);
    await fail();
    expect(await openCards("account_limit")).toHaveLength(0);
    ctx.advance(31);
    await fail();
    expect(await openCards("account_limit")).toHaveLength(1);
  });

  it("a refused token that joins an open usage-limit card replaces its question and closing rule", async () => {
    const source = await workingFunding();
    const limit = "Claude Max: weekly limit reached";
    for (let i = 0; i < 3; i++) await ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: await failureRun(ctx.ceo.id, source.id), text: limit, what: "An agent run" });
    const [usage] = await openCards("account_limit");
    expect(usage!.question).toContain("weekly limit reached");
    expect(usage!.question).not.toContain("Claude refused");
    const refused = "Claude Max: invalid api key: authentication failed";
    await ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: await failureRun(ctx.ceo.id, source.id), text: refused, what: "An agent run" });
    const open = await openCards("account_limit");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toBe(REFUSED_CLAUDE("The CEO"));
    expect((open[0]!.context as { clearWhen?: unknown }).clearWhen).toEqual([{ kind: "accountRanOk", fundingSourceId: source.id }]);
    await ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: await failureRun(ctx.ceo.id, source.id), text: limit, what: "An agent run" });
    const still = await openCards("account_limit");
    expect(still).toHaveLength(1);
    expect(still[0]!.question).toBe(REFUSED_CLAUDE("The CEO"));
  });

  it("repeated usage limits on the same account do not replace a refused Claude card raised first (BOS-5088)", async () => {
    const source = await workingFunding();
    const refused = "Claude Max: invalid api key: authentication failed";
    const limit = "Claude Max: weekly limit reached";
    const fail = async (text: string) => ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: await failureRun(ctx.ceo.id, source.id), text, what: "An agent run" });
    await fail(refused);
    const [first] = await openCards("account_limit");
    expect(first!.question).toBe(REFUSED_CLAUDE("The CEO"));
    expect((first!.context as { cause?: { account?: { auth?: boolean } } }).cause?.account?.auth).toBe(true);
    for (let i = 0; i < 5; i++) await fail(limit);
    const open = await openCards("account_limit");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toBe(REFUSED_CLAUDE("The CEO"));
    expect((open[0]!.context as { clearWhen?: unknown }).clearWhen).toEqual([{ kind: "accountRanOk", fundingSourceId: source.id }]);
  });

  it("a refused Claude card joining an open usage-limit card keeps its words through repeated usage limits (BOS-5088)", async () => {
    const source = await workingFunding();
    const refused = "Claude Max: invalid api key: authentication failed";
    const limit = "Claude Max: weekly limit reached";
    const fail = async (text: string) => ctx.loops.failure({ companyId: ctx.companyId, ticketId: null, agentId: ctx.ceo.id, runId: await failureRun(ctx.ceo.id, source.id), text, what: "An agent run" });
    for (let i = 0; i < 3; i++) await fail(limit);
    await fail(refused);
    for (let i = 0; i < 5; i++) await fail(limit);
    const open = await openCards("account_limit");
    expect(open).toHaveLength(1);
    expect(open[0]!.question).toBe(REFUSED_CLAUDE("The CEO"));
  });

  it("a ChatGPT plan not signed in on the CEO's only agent opens the ChatGPT sign-in owner card", async () => {
    const [source] = await ctx.db.insert(fundingSources).values({ name: "ChatGPT Plus", kind: "subscription", provider: "openai" }).returning({ id: fundingSources.id });
    await ctx.db.update(agents).set({ fundingSourceId: source!.id, agentKind: "codex" }).where(eq(agents.id, ctx.ceo.id));
    await failCard("could_not_start", `start-fail:${ctx.ceo.id}:wake-chatgpt`);
    const cards = await ownerBlockedCards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toBe(
      "The CEO can't work: ChatGPT Plus isn't signed in to ChatGPT.\n\nTasks at App Co are waiting because the CEO's work is paid for by this plan. Go to Settings → Funding and find ChatGPT Plus. Tick \"Agents may use my ChatGPT plan when I'm not here\", then press Continue with ChatGPT.\n\nThis card closes by itself once the CEO can work again.",
    );
  });

  it("does not open a second owner card when the ChatGPT sign-in card is already open", async () => {
    const [source] = await ctx.db.insert(fundingSources).values({ name: "ChatGPT Plus", kind: "subscription", provider: "openai" }).returning({ id: fundingSources.id });
    await ctx.db.update(agents).set({ fundingSourceId: source!.id }).where(eq(agents.id, ctx.ceo.id));
    await ctx.alerts.raise({ companyId: ctx.companyId, kind: "chatgpt_signin", from: "owner", question: "Sign in again", dedupeKey: `chatgpt-signin:${ctx.companyId}` });
    await failCard("could_not_start", `start-fail:${ctx.ceo.id}:wake-chatgpt-card`);
    expect(await ownerBlockedCards()).toHaveLength(0);
  });

  it("a failure card parked for another reason opens the owner card once a CEO start cause appears, without waking the CEO or re-appending on each sweep", async () => {
    let canRun = false;
    let cause: { code: string; question: string; retrying?: boolean } | null = null;
    const wakes: string[] = [];
    const ladder = alertLadder(ctx.db, {
      notify: async (agentId) => {
        wakes.push(agentId);
        return { id: randomUUID(), status: "queued" };
      },
      answer: (id, answer) => ctx.decisions.answer(id, answer),
      watchdog: ctx.watchdog,
      ceoCanRun: async () => canRun,
      ceoStartCause: async () => cause,
      now: ctx.now,
    });
    const raised = await ladder.raise({ companyId: ctx.companyId, kind: "could_not_start", from: "ceo", about: [ctx.ceo.id], question: "The CEO could not start.", dedupeKey: `start-fail:${ctx.ceo.id}:parked` });
    expect(raised).not.toBeNull();
    expect(await ownerBlockedCards()).toHaveLength(0);
    canRun = true;
    cause = { code: "account", question: "The CEO can't work: no working account." };
    await ladder.sweep();
    const cards = await ownerBlockedCards();
    expect(cards).toHaveLength(1);
    expect((cards[0]!.context as { items?: unknown[] }).items).toHaveLength(1);
    expect(wakes).toHaveLength(0);
    await ladder.sweep();
    const after = await ownerBlockedCards();
    expect(after).toHaveLength(1);
    expect((after[0]!.context as { items?: unknown[] }).items).toHaveLength(1);
    expect(wakes).toHaveLength(0);
  });

  it("a failure card parked because of a CEO start cause is never handed back to that CEO", async () => {
    const wakes: string[] = [];
    const ladder = alertLadder(ctx.db, {
      notify: async (agentId) => {
        wakes.push(agentId);
        return { id: randomUUID(), status: "queued" };
      },
      answer: (id, answer) => ctx.decisions.answer(id, answer),
      watchdog: ctx.watchdog,
      ceoCanRun: async () => true,
      ceoStartCause: async () => ({ code: "account", question: "The CEO can't work: no working account." }),
      now: ctx.now,
    });
    const raised = await ladder.raise({ companyId: ctx.companyId, kind: "could_not_start", from: "ceo", about: [ctx.ceo.id], question: "The CEO could not start.", dedupeKey: `start-fail:${ctx.ceo.id}:parked-start` });
    expect(raised).not.toBeNull();
    expect(await ownerBlockedCards()).toHaveLength(1);
    await ladder.sweep();
    expect(wakes).toHaveLength(0);
    const [card] = await ctx.db.select().from(decisions).where(eq(decisions.id, raised!.id));
    expect((card!.context as { ladder: Ladder }).ladder).toMatchObject({ rung: "ceo", parked: expect.stringContaining("can't start") });
    expect(await ownerBlockedCards()).toHaveLength(1);
  });

  it("the card closes by itself once the CEO can work again", async () => {
    await failCard("could_not_start", `start-fail:${ctx.ceo.id}:wake-close`);
    expect(await ownerBlockedCards()).toHaveLength(1);
    await workingFunding();
    await ctx.alerts.sweep();
    const cards = await ownerBlockedCards();
    expect(cards).toHaveLength(0);
    const [after] = await ctx.db.select().from(decisions).where(and(eq(decisions.companyId, ctx.companyId), sql`${decisions.context}->>'decisionsKind' = 'alert:ceo_blocked_owner'`));
    expect(after).toMatchObject({ status: "withdrawn" });
    expect((after!.context as { withdrawn?: { note: string } }).withdrawn?.note).toContain("this problem is fixed or no longer applies");
  });
});
