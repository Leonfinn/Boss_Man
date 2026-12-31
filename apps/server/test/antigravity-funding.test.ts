// BOS-3379: a Google AI subscription, run through Google's own agy on the runner. The server keeps one Google source,
// relays the owner's one-time sign-in code to the runner without keeping it, stores what agy says is left per model
// group, holds Google work while agy is signed out (one owner card, closed by itself), and holds an agent only by its
// own model group's windows.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { parseAgyUsageText, type RunnerCommand, type RunnerEvent } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, decisions, fundingSources, notifications, quotaSamples, runners, runs, wakes } from "../src/db/schema.js";
import { googleStoppedText } from "../src/services/google-stopped-card.js";
import { weeklyMeters } from "../src/services/plan-share.js";

const CODE ="4/0-made-up-one-time-code";
let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup(features: string[] = ["antigravity"]) {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const sent: RunnerCommand[] = [];
  built.runners.connect(
    reg.runnerId,
    (c) => {
      sent.push(c);
      // Stands in for agy on the runner: a link for a start, signed in for the right code.
      if (c.type === "antigravity.signin.start") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: { url: "https://accounts.google.com/o/oauth2/v2/auth?state=x", expiresAt: new Date(Date.now() + 900_000).toISOString() } }));
      if (c.type === "antigravity.signin.code") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: { signedIn: c.code === CODE } }));
      if (c.type === "antigravity.signout") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: { signedIn: false } }));
      return true;
    },
    features,
  );
  let seq = 0;
  const emit = (event: RunnerEvent) => built.runners.ingest(runnerRow!, { seq: ++seq, at: new Date().toISOString(), event });
  const reading = (signedIn: boolean | "unknown", left: Record<string, number> = {}, resetsAtOverride?: Record<string, string | null>) =>
    emit({
      type: "runner.antigravity",
      version: "1.5.23",
      signedIn,
      windows: Object.entries(left).map(([k, v]) => {
        const [group = "other", window = "weekly"] = k.split(".");
        const resetsAt = resetsAtOverride && k in resetsAtOverride ? resetsAtOverride[k]! : new Date(Date.now() + 3 * 3_600_000).toISOString();
        return { group, window: window as "five_hour" | "weekly", remainingFraction: v, resetsAt };
      }),
      readAt: new Date().toISOString(),
    });
  const google = async () => (await req("POST", "/api/funding-sources", { name: "Google AI Pro", kind: "subscription", provider: "google" })).json() as { id: string };
  /** A Gemini (or other) agent on the Google source, with one queued wake. */
  const agentOn = async (sourceId: string, model: string | null) => {
    const a = (await req("POST", `/api/companies/${company.id}/agents`, { name: `Agent ${model ?? "unset"}` })).json() as { id: string };
    await db.update(agents).set({ agentKind: "antigravity", fundingSourceId: sourceId, model }).where(eq(agents.id, a.id));
    await db.delete(wakes);
    const [w] = await db.insert(wakes).values({ companyId: company.id, agentId: a.id, reason: "assigned", note: "work" }).returning();
    return w!.id;
  };
  const wake = async (id: string) => (await db.select().from(wakes).where(eq(wakes.id, id)))[0]!;
  /** A second company with its own connected runner (its own agy sign-in), and a reading from that runner. */
  const secondCompany = async () => {
    const { company: b } = (await req("POST", "/api/companies", { name: "Shop Co" })).json() as { company: { id: string } };
    const regB = (await req("POST", `/api/companies/${b.id}/runner`)).json() as { runnerId: string };
    const [rowB] = await db.select().from(runners).where(eq(runners.id, regB.runnerId));
    const sentB: RunnerCommand[] = [];
    built.runners.connect(
      regB.runnerId,
      (c) => {
        sentB.push(c);
        if (c.type === "antigravity.signin.start") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: { url: "https://accounts.google.com/o/oauth2/v2/auth?state=b", expiresAt: new Date(Date.now() + 900_000).toISOString() } }));
        if (c.type === "antigravity.signout") queueMicrotask(() => built.runners.resolveReply({ requestId: c.requestId, ok: true, data: { signedIn: false } }));
        return true;
      },
      features,
    );
    let seqB = 0;
    const readingB = (signedIn: boolean | "unknown") =>
      built.runners.ingest(rowB!, { seq: ++seqB, at: new Date().toISOString(), event: { type: "runner.antigravity", version: "1.5.23", signedIn, windows: [], readAt: new Date().toISOString() } });
    const agentOnB = async (sourceId: string, model: string) => {
      const a = (await req("POST", `/api/companies/${b.id}/agents`, { name: `B ${model}` })).json() as { id: string };
      await db.update(agents).set({ agentKind: "antigravity", fundingSourceId: sourceId, model }).where(eq(agents.id, a.id));
      const [w] = await db.insert(wakes).values({ companyId: b.id, agentId: a.id, reason: "assigned", note: "work" }).returning();
      return w!.id;
    };
    return { id: b.id, sentB, readingB, agentOnB };
  };
  return { ...built, db, close, req, company, sent, emit, reading, google, agentOn, wake, secondCompany };
}

describe("the Google funding source", () => {
  it("is a subscription only, and there is one", async () => {
    const c = (ctx = await setup());
    expect((await c.req("POST", "/api/funding-sources", { name: "G key", kind: "api_payg", provider: "google" })).statusCode).toBe(400);
    expect((await c.req("POST", "/api/funding-sources", { name: "Google AI Pro", kind: "subscription", provider: "google" })).statusCode).toBe(201);
    const again = await c.req("POST", "/api/funding-sources", { name: "Google AI Ultra", kind: "subscription", provider: "google" });
    expect(again.statusCode).toBe(409);
    expect(again.json().message).toMatch(/one person's subscription/);
    // Turning another source into a second Google one is refused the same way.
    const other = (await c.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    expect((await c.req("PATCH", `/api/funding-sources/${other.id}`, { provider: "google" })).statusCode).toBe(409);
  });

  it("stays one when two saves race (Freddy's B2)", async () => {
    const c = (ctx = await setup());
    const both = await Promise.all([
      c.req("POST", "/api/funding-sources", { name: "Google AI Pro", kind: "subscription", provider: "google" }),
      c.req("POST", "/api/funding-sources", { name: "Google AI Ultra", kind: "subscription", provider: "google" }),
    ]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(await c.db.select().from(fundingSources).where(eq(fundingSources.provider, "google"))).toHaveLength(1);
    // A create racing an edit that turns another source into Google also leaves one (both take the same lock).
    await c.db.delete(fundingSources).where(eq(fundingSources.provider, "google"));
    const claude = (await c.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    const mixed = await Promise.all([
      c.req("PATCH", `/api/funding-sources/${claude.id}`, { provider: "google" }),
      c.req("POST", "/api/funding-sources", { name: "Google AI Pro", kind: "subscription", provider: "google" }),
    ]);
    // One of the two saves wins (the edit's 200 or the create's 201); the other is refused.
    expect(mixed.filter((r) => r.statusCode === 409)).toHaveLength(1);
    expect(mixed.filter((r) => r.statusCode === 200 || r.statusCode === 201)).toHaveLength(1);
    expect(await c.db.select().from(fundingSources).where(eq(fundingSources.provider, "google"))).toHaveLength(1);
  });

  it("never runs past the allowance on Google's paid AI credits, whatever is asked", async () => {
    const c = (ctx = await setup());
    const extra = await c.req("POST", "/api/funding-sources", { name: "Google AI Pro", kind: "subscription", provider: "google", quotaOverage: "all" });
    expect(extra.statusCode).toBe(400);
    expect(extra.json().message).toMatch(/never runs Google agents on Google's paid AI credits/);
    const g = await c.google();
    expect((await c.req("PATCH", `/api/funding-sources/${g.id}`, { quotaOverage: "urgent" })).statusCode).toBe(400);
    expect((await c.req("PATCH", `/api/funding-sources/${g.id}`, { quotaHoldAt: 0.9, quotaOverage: "pause" })).statusCode).toBe(200);
    // A source switched to Google is put on "hold at the limit", whatever it had.
    await c.req("DELETE", `/api/funding-sources/${g.id}`);
    const was = (await c.req("POST", "/api/funding-sources", { name: "Old plan", kind: "subscription", provider: "anthropic", quotaOverage: "all" })).json() as { id: string };
    expect((await c.req("PATCH", `/api/funding-sources/${was.id}`, { provider: "google" })).statusCode).toBe(200);
    const [row] = await c.db.select().from(fundingSources).where(eq(fundingSources.id, was.id));
    expect(row!.quotaOverage).toBe("pause");
  });

  it("relays the one-time code to the runner and keeps it nowhere", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    const start = await c.req("POST", `/api/funding-sources/${g.id}/google/signin`, {});
    expect(start.statusCode).toBe(200);
    expect(start.json()).toMatchObject({ url: expect.stringMatching(/^https:\/\/accounts\.google\.com\//), companyId: c.company.id });
    const done = await c.req("POST", `/api/funding-sources/${g.id}/google/code`, { code: CODE });
    expect(done.json()).toMatchObject({ signedIn: true });
    expect(c.sent.find((s) => s.type === "antigravity.signin.code")).toMatchObject({ code: CODE });
    // Not in any table: walk every one.
    const tables = (await c.db.execute(sql`select table_name from information_schema.tables where table_schema = 'public'`)) as unknown as { rows: Array<{ table_name: string }> };
    for (const { table_name } of tables.rows) {
      const rows = (await c.db.execute(sql.raw(`select * from "${table_name}"`))) as unknown as { rows: unknown[] };
      expect(JSON.stringify(rows.rows), table_name).not.toContain(CODE);
    }
    // A refused code says so, and an empty one is refused without echoing anything.
    expect((await c.req("POST", `/api/funding-sources/${g.id}/google/code`, { code: "wrong" })).json()).toMatchObject({ signedIn: false });
    const empty = await c.req("POST", `/api/funding-sources/${g.id}/google/code`, { code: " " });
    expect(empty.statusCode).toBe(400);
  });

  it("tells the owner to update a runner that can't run agy", async () => {
    const c = (ctx = await setup([]));
    const g = await c.google();
    const r = await c.req("POST", `/api/funding-sources/${g.id}/google/signin`, {});
    expect(r.statusCode).toBe(409);
    expect(r.json().message).toMatch(/Build and update runners/);
    expect(c.sent.some((s) => s.type.startsWith("antigravity."))).toBe(false);
  });

  // Freddy's round 3 note: deleting the source took its Sign out button with it and left the sign-in on the runner.
  it("deleting the Google source signs agy out on the runner, and deleting another source sends nothing", async () => {
    const c = (ctx = await setup());
    const other = (await c.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    expect((await c.req("DELETE", `/api/funding-sources/${other.id}`)).statusCode).toBe(200);
    expect(c.sent.filter((s) => s.type === "antigravity.signout")).toHaveLength(0);
    const g = await c.google();
    const del = await c.req("DELETE", `/api/funding-sources/${g.id}`);
    expect(del.statusCode).toBe(200);
    expect(c.sent.filter((s) => s.type === "antigravity.signout")).toHaveLength(1);
    expect(del.json().googleSignOut).toEqual({ signedOut: 1, notSignedOut: 0 });
  });

  it("refuses sign-in on any other source", async () => {
    const c = (ctx = await setup());
    const other = (await c.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    expect((await c.req("POST", `/api/funding-sources/${other.id}/google/signin`, {})).statusCode).toBe(400);
  });
});

describe("agy's readings", () => {
  it("store what is left per model group as used, and the sign-in state", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    await c.reading(true, { "gemini.weekly": 0.989, "partner.weekly": 1 });
    const rows = await c.db.select().from(quotaSamples).where(eq(quotaSamples.fundingSourceId, g.id));
    expect(rows.map((r) => [r.window, Math.round(r.utilization * 1000) / 1000]).sort()).toEqual([
      ["gemini.weekly", 0.011],
      ["partner.weekly", 0],
    ]);
    const [src] = await c.db.select().from(fundingSources).where(eq(fundingSources.id, g.id));
    expect(src!.signinState).toBe("signed_in");
    // An unreadable report stores no figure, only the state.
    await c.reading("unknown");
    expect(await c.db.select().from(quotaSamples).where(eq(quotaSamples.fundingSourceId, g.id))).toHaveLength(2);
    expect((await c.db.select().from(fundingSources).where(eq(fundingSources.id, g.id)))[0]!.signinState).toBe("unknown");
  });

  it("do nothing at all with no Google source (off by default)", async () => {
    const c = (ctx = await setup());
    await c.reading(false);
    expect(await c.db.select().from(quotaSamples)).toHaveLength(0);
    expect(await c.db.select().from(decisions).where(sql`${decisions.dedupeKey} like 'google-signin:%'`)).toHaveLength(0);
  });

  it("no card on the first sign-in: its readings say not signed in before the code is pasted (round 3 blocker)", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    // Sign in starts the runner's timer at once; its readings say "not signed in" (or can't be read) until the code is in.
    expect((await c.req("POST", `/api/funding-sources/${g.id}/google/signin`, {})).statusCode).toBe(200);
    await c.reading(false);
    await c.reading("unknown");
    await c.reading(false);
    expect((await c.req("POST", `/api/funding-sources/${g.id}/google/code`, { code: CODE })).json()).toMatchObject({ signedIn: true });
    await c.reading(true, { "gemini.weekly": 0.9 });
    // A lapse card is written as its reading is stored (app.ts awaits it), so none here means none was raised.
    expect(await c.db.select().from(decisions).where(sql`${decisions.dedupeKey} like 'google-signin:%'`)).toHaveLength(0);
  });

  it("no card after the owner's own Sign out", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    await c.reading(true, { "gemini.weekly": 0.9 });
    // The runner marks the readings after the owner's Sign out (Antigravity.signOut) until agy is signed in again.
    await c.emit({ type: "runner.antigravity", version: "1.5.23", signedIn: false, windows: [], readAt: new Date().toISOString(), ownerSignedOut: true });
    await c.emit({ type: "runner.antigravity", version: "1.5.23", signedIn: false, windows: [], readAt: new Date().toISOString(), ownerSignedOut: true });
    // After a runner restart the mark is gone, but the server's record already says signed out, so still no card.
    await c.reading(false);
    expect(await c.db.select().from(decisions).where(sql`${decisions.dedupeKey} like 'google-signin:%'`)).toHaveLength(0);
    expect((await c.db.select().from(fundingSources).where(eq(fundingSources.id, g.id)))[0]!.signinState).toBe("signed_out");
  });

  it("a lapse through a failed reading (signed in, unknown, signed out) still raises the card", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    await c.reading(true, { "gemini.weekly": 0.9 });
    await c.reading("unknown");
    await c.reading(false);
    expect(await c.db.select().from(decisions).where(eq(decisions.dedupeKey, `google-signin:${c.company.id}:${g.id}`))).toHaveLength(1);
  });

  it("signed out after signed in: one owner card, closed by itself once signed in again", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    await c.reading(true, { "gemini.weekly": 0.9 });
    await c.reading(false);
    await c.reading(false);
    const key = `google-signin:${c.company.id}:${g.id}`;
    const deadline = Date.now() + 10_000;
    const cards = await c.db.select().from(decisions).where(eq(decisions.dedupeKey, key));
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toMatch(/Settings → Funding → Funding sources, press Sign in to Google on the Google AI Pro card/);
    await c.reading(true, { "gemini.weekly": 0.9 });
    let open = cards[0]!.status;
    while (open === "open" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      open = (await c.db.select().from(decisions).where(eq(decisions.id, cards[0]!.id)))[0]!.status;
    }
    expect(open).not.toBe("open");
  });
});

// BOS-4616: the runner starts no agy that lets other programs at its sign-in. Its reading carries the reason, apart from the sign-in.
describe("a runner that isn't starting agy", () => {
  const OPEN = "Google agents are waiting because Google's agy tool 1.5.24 no longer keeps other programs on this machine away from its sign-in. Other agents are not affected.";
  const UNSURE = "Google agents are waiting because Boss Man couldn't confirm that Google's agy tool 1.5.24 keeps other programs on this machine away from its sign-in: its local port gave no clear answer. Other agents are not affected.";
  const stopped = (c: NonNullable<typeof ctx>, reason: string, sure: boolean, extra: { ownerSignedOut?: boolean } = {}) =>
    c.emit({ type: "runner.antigravity", version: "1.5.24", signedIn: "unknown", windows: [], readAt: new Date().toISOString(), error: reason.slice(0, 300), stopped: { reason, sure }, ...extra });
  const cards = (c: NonNullable<typeof ctx>) => c.db.select().from(decisions).where(sql`${decisions.question} like 'Google agents are waiting%'`);
  const lapseCards = (c: NonNullable<typeof ctx>) => c.db.select().from(decisions).where(sql`${decisions.dedupeKey} like 'google-signin:%'`);
  const closed = async (c: NonNullable<typeof ctx>, id: string) => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const [d] = await c.db.select().from(decisions).where(eq(decisions.id, id));
      if (d!.status !== "open" || Date.now() > deadline) return d!.status;
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  /** The stop's own end is handled after the reading is stored, so wait for the answered card's key to go. */
  const keyGone = async (c: NonNullable<typeof ctx>, id: string) => {
    const deadline = Date.now() + 10_000;
    while ((await c.db.select().from(decisions).where(eq(decisions.id, id)))[0]!.dedupeKey && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  };

  it("holds the work with the reason, shows it on the Google source and tells the CEO once; never says to sign in", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    const w = await c.agentOn(g.id, "gemini-3-pro");
    await c.db.insert(agents).values({ companyId: c.company.id, name: "Gone Away", role: "worker", agentKind: "antigravity", fundingSourceId: g.id, paused: true, retiredAt: new Date() } as never);
    await c.reading(true, { "gemini.weekly": 0.9 });
    await stopped(c, OPEN, true);
    await stopped(c, OPEN, true);
    await c.scheduler.tickOnce();
    expect(await c.wake(w)).toMatchObject({ status: "deferred", statusReason: OPEN });
    const [src] = (await c.req("GET", "/api/funding-sources")).json() as Array<Record<string, unknown>>;
    // The sign-in is still there, so the card goes on saying so (and Sign out goes on reaching the runner).
    expect(src).toMatchObject({ signinState: "signed_in", signinStopReason: OPEN });
    const made = await cards(c);
    expect(made).toHaveLength(1);
    expect(made[0]!.question).toContain(OPEN);
    expect(made[0]!.question).toContain("Agent gemini-3-pro");
    expect(made[0]!.question).not.toContain("Gone Away");
    expect(made[0]!.question).not.toMatch(/press Sign in/i);
    expect(made[0]!.tier).toBe("ceo");

    // A runner that starts agy again: the card closes by itself and the work starts.
    await c.reading(true, { "gemini.weekly": 0.9 });
    expect(await closed(c, made[0]!.id)).not.toBe("open");
    await c.scheduler.tickOnce();
    expect((await c.wake(w)).status).toBe("launched");
    expect((await c.db.select().from(fundingSources).where(eq(fundingSources.id, g.id)))[0]!.signinStopReason).toBeNull();
    expect(await lapseCards(c)).toHaveLength(0);
  });

  it("holds at once on one 'couldn't confirm', but tells the CEO only when the next reading says it again", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    const w = await c.agentOn(g.id, "gemini-3-pro");
    await c.reading(true, { "gemini.weekly": 0.9 });
    await stopped(c, UNSURE, false);
    await c.scheduler.tickOnce();
    expect(await c.wake(w)).toMatchObject({ status: "deferred", statusReason: UNSURE });
    expect(await cards(c)).toHaveLength(0);
    await stopped(c, UNSURE, false);
    expect(await cards(c)).toHaveLength(1);
  });

  it("a stop after the CEO answered the last card makes a new one", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    await c.agentOn(g.id, "gemini-3-pro");
    await stopped(c, OPEN, true);
    const [first] = await cards(c);
    await c.db.update(decisions).set({ status: "answered" }).where(eq(decisions.id, first!.id));
    await stopped(c, OPEN, true); // the same stop: answered, so not asked again
    expect(await cards(c)).toHaveLength(1);
    await c.reading(true, { "gemini.weekly": 0.9 });
    await keyGone(c, first!.id);
    await stopped(c, OPEN, true);
    expect(await cards(c)).toHaveLength(2);
  });

  // Freddy's round 2 blocker: the same stop holds a CEO on Google, so its card waited unread and nobody was told.
  const ceoIs = (c: NonNullable<typeof ctx>, set: Partial<typeof agents.$inferInsert>) => c.db.update(agents).set(set).where(and(eq(agents.companyId, c.company.id), eq(agents.role, "ceo")));
  const told = async (c: NonNullable<typeof ctx>, id: string) => (await c.db.select().from(notifications).where(eq(notifications.decisionId, id))).length;

  it("the CEO on Google: the owner is told, once, with the steps; the CEO takes over once it is moved off Google", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    await c.agentOn(g.id, "gemini-3-pro");
    await ceoIs(c, { name: "Morgan", agentKind: "antigravity", fundingSourceId: g.id, model: "gemini-3-pro" });
    await c.reading(true, { "gemini.weekly": 0.9 });
    await stopped(c, OPEN, true);
    await stopped(c, OPEN, true);
    await c.alerts.sweep();
    const made = await cards(c);
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ tier: "owner", status: "open" });
    expect(made[0]!.question).toContain("Your CEO, Morgan, is one of them");
    expect(made[0]!.question).toContain("open the menu on Morgan's row and press Edit Morgan, choose an Agent other than Antigravity (Google), choose a Model, check the account shown under Paid from, then press Save");
    expect(await told(c, made[0]!.id)).toBe(1);

    // The owner moves the CEO: their card closes, and the next reading gives the CEO its own, for the agents still waiting.
    await ceoIs(c, { agentKind: "claude_code", fundingSourceId: null, model: null });
    await stopped(c, OPEN, true);
    await c.alerts.sweep();
    expect(await closed(c, made[0]!.id)).not.toBe("open");
    await stopped(c, OPEN, true);
    const open = (await cards(c)).filter((d) => d.status === "open");
    expect(open.map((d) => d.tier)).toEqual(["ceo"]);
    expect(open[0]!.question).not.toContain("Morgan");
  });

  it("the CEO on Google: the owner's card closes when the stop ends, and an answered one doesn't silence the next stop", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    await ceoIs(c, { agentKind: "antigravity", fundingSourceId: g.id, model: "gemini-3-pro" });
    await stopped(c, OPEN, true);
    const [first] = await cards(c);
    await c.reading(true, { "gemini.weekly": 0.9 });
    expect(await closed(c, first!.id)).not.toBe("open");
    await stopped(c, OPEN, true);
    const second = (await cards(c)).find((d) => d.status === "open")!;
    await c.db.update(decisions).set({ status: "answered" }).where(eq(decisions.id, second.id));
    await stopped(c, OPEN, true);
    expect(await cards(c)).toHaveLength(2);
    await c.reading(true, { "gemini.weekly": 0.9 });
    await keyGone(c, second.id);
    await stopped(c, OPEN, true);
    expect((await cards(c)).filter((d) => d.status === "open").map((d) => d.tier)).toEqual(["owner"]);
  });

  it("a paused CEO: the owner is told; a CEO that can work: the owner is not", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    await c.agentOn(g.id, "gemini-3-pro");
    await stopped(c, OPEN, true);
    const [forCeo] = await cards(c);
    expect(forCeo!.tier).toBe("ceo");
    expect(await told(c, forCeo!.id)).toBe(0);
    await c.db.delete(decisions).where(eq(decisions.id, forCeo!.id));
    await ceoIs(c, { name: "Morgan", paused: true });
    await stopped(c, OPEN, true);
    const [forOwner] = await cards(c);
    expect(forOwner!.tier).toBe("owner");
    expect(forOwner!.question).toContain("Your CEO, Morgan, is paused");
    expect(forOwner!.question).not.toContain("is one of them");
  });

  // BOS-4653, Freddy's simulation on BOS-4616: a CEO going in and out of its usage limit gave the owner a card and a notice each time.
  /** The CEO on a Claude account that is used up, or has room again. */
  const claudeCeo = async (c: NonNullable<typeof ctx>) => {
    const claude = (await c.req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    await ceoIs(c, { name: "Morgan", agentKind: "claude_code", fundingSourceId: claude.id });
    return (usedUp: boolean) =>
      c.db
        .update(fundingSources)
        .set(usedUp ? { usedUpSince: new Date(), usedUpUntil: new Date(Date.now() + 3_600_000), usedUpResetKnown: true } : { usedUpSince: null, usedUpUntil: null, usedUpResetKnown: false })
        .where(eq(fundingSources.id, claude.id));
  };
  const ownerCards = async (c: NonNullable<typeof ctx>) => (await cards(c)).filter((d) => d.tier === "owner");
  const notices = async (c: NonNullable<typeof ctx>) => {
    let n = 0;
    for (const d of await ownerCards(c)) n += await told(c, d.id);
    return n;
  };

  it("one stop, the CEO in and out of its limit 15 times: one card and one notice for the owner; the next stop gives new ones", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    await c.agentOn(g.id, "gemini-3-pro");
    const limit = await claudeCeo(c);
    for (let i = 0; i < 15; i++) {
      await limit(true);
      await stopped(c, OPEN, true);
      expect((await ownerCards(c)).filter((d) => d.status === "open")).toHaveLength(1);
      await limit(false);
      await c.alerts.sweep();
      expect((await ownerCards(c)).filter((d) => d.status === "open")).toHaveLength(0);
      await stopped(c, OPEN, true); // the CEO's turn: it has its own card
    }
    expect((await cards(c)).filter((d) => d.tier === "ceo")).toHaveLength(1);
    expect(await ownerCards(c)).toHaveLength(1);
    expect(await notices(c)).toBe(1);

    // Now it stays stuck: the same card is open again, and stays open, with nothing left of its closing.
    await limit(true);
    await stopped(c, OPEN, true);
    await c.alerts.sweep();
    await stopped(c, OPEN, true);
    const [first] = await ownerCards(c);
    expect(first).toMatchObject({ status: "open", answeredAt: null });
    expect(first!.context).not.toHaveProperty("withdrawn");
    expect(await ownerCards(c)).toHaveLength(1);
    expect(await notices(c)).toBe(1);

    // Google's tool starts again, then stops again: a new card, and the owner is told again.
    await c.reading(true, { "gemini.weekly": 0.9 });
    expect(await closed(c, first!.id)).toBe("withdrawn");
    await stopped(c, OPEN, true);
    const after = await ownerCards(c);
    expect(after).toHaveLength(2);
    expect(after.filter((d) => d.status === "open").map((d) => d.id)).not.toContain(first!.id);
    expect(after.filter((d) => d.status === "open")).toHaveLength(1);
    expect(await notices(c)).toBe(2);
  });

  it("a stop that ended while the owner's card was closed doesn't bring that card back in the next one", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    await c.agentOn(g.id, "gemini-3-pro");
    const limit = await claudeCeo(c);
    await limit(true);
    await stopped(c, OPEN, true);
    await limit(false);
    await c.alerts.sweep();
    // The runner's record says the stop is over, but the server went down before it handled that.
    await c.db.update(runners).set({ agyStopReason: null }).where(eq(runners.companyId, c.company.id));
    await limit(true);
    await stopped(c, OPEN, true);
    const made = await ownerCards(c);
    expect(made.map((d) => d.status).sort()).toEqual(["open", "withdrawn"]);
    expect(await notices(c)).toBe(2);
  });

  it("a card the owner answered stays quiet for a day, whatever the CEO does; still stopped and stuck after that is a new card (BOS-4788)", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    await c.agentOn(g.id, "gemini-3-pro");
    const limit = await claudeCeo(c);
    await limit(true);
    await stopped(c, OPEN, true);
    const [card] = await ownerCards(c);
    await c.db.update(decisions).set({ status: "answered", answeredAt: new Date() }).where(eq(decisions.id, card!.id));
    await limit(false);
    await c.alerts.sweep();
    await limit(true);
    await stopped(c, OPEN, true);
    expect((await ownerCards(c)).map((d) => d.status)).toEqual(["answered"]);
    await c.db.update(decisions).set({ answeredAt: new Date(Date.now() - 25 * 3_600_000) }).where(eq(decisions.id, card!.id));
    await stopped(c, OPEN, true);
    expect((await ownerCards(c)).map((d) => d.status).sort()).toEqual(["answered", "open"]);
  });

  it("a CEO both paused and on Google: the card has the steps for both, and drops each once it is done, with no second notice", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    await c.agentOn(g.id, "gemini-3-pro");
    await ceoIs(c, { name: "Morgan", paused: true, agentKind: "antigravity", fundingSourceId: g.id, model: "gemini-3-pro" });
    await stopped(c, OPEN, true);
    const [card] = await ownerCards(c);
    expect(card!.question).toContain("Your CEO, Morgan, is one of them and is paused too");
    expect(card!.question).toContain("press Edit Morgan, choose an Agent other than Antigravity (Google)");
    expect(card!.question).toContain("press Start on Morgan's row");

    // Moved off Google, still paused. The once-a-minute sweep rewrites the card; it doesn't wait for the runner's next reading.
    await ceoIs(c, { agentKind: "claude_code", fundingSourceId: null, model: null });
    await c.alerts.sweep();
    const [moved] = await ownerCards(c);
    expect(moved).toMatchObject({ id: card!.id, status: "open" });
    expect(moved!.question).toContain("Your CEO, Morgan, is paused");
    expect(moved!.question).toContain("press Start on Morgan's row");
    expect(moved!.question).not.toContain("is one of them");
    expect(moved!.question).not.toContain("Edit Morgan");
    expect(moved!.question).toContain("Waiting here: Agent gemini-3-pro.");
    await stopped(c, OPEN, true);
    expect(await ownerCards(c)).toHaveLength(1);
    expect(await notices(c)).toBe(1);

    // Started: the CEO can deal with it, so the owner's card goes.
    await ceoIs(c, { paused: false });
    await c.alerts.sweep();
    expect((await ownerCards(c)).map((d) => d.status)).toEqual(["withdrawn"]);
  });

  it("the other way round: a paused CEO on Google that is started first is asked only to move", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    await ceoIs(c, { name: "Morgan", paused: true, agentKind: "antigravity", fundingSourceId: g.id, model: "gemini-3-pro" });
    await stopped(c, OPEN, true);
    await ceoIs(c, { paused: false });
    await c.alerts.sweep();
    const [card] = await ownerCards(c);
    expect(card).toMatchObject({ status: "open" });
    expect(card!.question).toContain("press Edit Morgan");
    expect(card!.question).not.toContain("press Start");
    // Only the CEO is on Google, so there is nobody else to move; moved while paused again, the card has nothing left to say.
    expect(card!.question).not.toContain("move the others");
    await ceoIs(c, { paused: true, agentKind: "claude_code", fundingSourceId: null, model: null });
    await c.alerts.sweep();
    expect((await ownerCards(c)).map((d) => d.status)).toEqual(["withdrawn"]);
  });

  // The Writer's words, in full, for every state the card can be in (wiki: BOS-4653 words for the card).
  describe("the card's words", () => {
    const steps = "choose an Agent other than Antigravity (Google), choose a Model, check the account shown under Paid from, then press Save.";
    const moveRobin = `To get work going again, move the CEO off Google: on the Agents page, open the menu on Robin's row and press Edit Robin, ${steps}`;
    const moveAny = `move each waiting agent to another model`;
    const anySteps = `on the Agents page, open the menu on the agent's row and press Edit, ${steps}`;
    const closes = "This card closes by itself once the runner starts Google's tool again";
    const ownerEnd = `${closes}, once no agent here is on Google, or once the CEO can work.`;
    const causes = "its account has reached a usage limit, or was refused because of its sign-in, key or credit. So you are told instead.";
    const robin = { name: "Robin", google: false, paused: false, cannotRun: false };
    const onGoogle = { ...robin, google: true, cannotRun: true };
    it.each([
      ["the CEO and others on Google", ["Ada", "Robin"], onGoogle, `Your CEO, Robin, is one of them, so it can't deal with this and you are told instead. ${moveRobin} The CEO can then move the others. ${ownerEnd}`],
      ["only the CEO on Google", ["Robin"], onGoogle, `Your CEO, Robin, is the one waiting, so it can't deal with this and you are told instead. ${moveRobin} ${ownerEnd}`],
      ["the CEO on Google and paused", ["Ada", "Robin"], { ...onGoogle, paused: true }, `Your CEO, Robin, is one of them and is paused too, so it can't deal with this and you are told instead. ${moveRobin} Then, on the same page, press Start on Robin's row, since it is paused too. The CEO can then move the others. ${ownerEnd}`],
      ["only the CEO on Google, and paused", ["Robin"], { ...onGoogle, paused: true }, `Your CEO, Robin, is the one waiting and is paused too, so it can't deal with this and you are told instead. ${moveRobin} Then, on the same page, press Start on Robin's row, since it is paused too. ${ownerEnd}`],
      ["the CEO paused", ["Ada"], { ...robin, paused: true }, `Your CEO, Robin, is paused, so you are told instead. To let the CEO deal with it, press Start on Robin's row on the Agents page. Or ${moveAny} yourself: ${anySteps} ${ownerEnd}`],
      ["the CEO paused and unable to run", ["Ada"], { ...robin, paused: true, cannotRun: true }, `Your CEO, Robin, is paused, and couldn't work if you started it: ${causes} If the work can't wait, ${moveAny}: ${anySteps} ${ownerEnd}`],
      ["the CEO unable to run", ["Ada"], { ...robin, cannotRun: true }, `Your CEO, Robin, can't work right now: ${causes} If the work can't wait, ${moveAny}: ${anySteps} ${ownerEnd}`],
      ["no CEO", ["Ada"], { ...robin, name: null }, `This company has no CEO, so you are told instead. If the work can't wait, ${moveAny}: ${anySteps} ${closes}, or once no agent here is on Google.`],
      ["the CEO's own card", ["Ada"], null, `If their work can't wait, move them to another model. ${closes}, or once no agent here is on Google.`],
    ])("%s", (_case, waiting, stuck, words) => {
      expect(googleStoppedText(OPEN, waiting, stuck)).toBe(`${OPEN} Waiting here: ${waiting.join(", ")}. Signing in to Google again doesn't help. ${words}`);
    });
  });

  it("no card when nobody works on the Google source, or after the owner's own Sign out", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    await stopped(c, OPEN, true);
    expect(await cards(c)).toHaveLength(0);
    await c.agentOn(g.id, "gemini-3-pro");
    await stopped(c, OPEN, true, { ownerSignedOut: true });
    expect(await cards(c)).toHaveLength(0);
  });

  it("the runner lost its sign-in during the stop: the lapse card still comes once agy is asked again", async () => {
    const c = (ctx = await setup());
    await c.google();
    await c.reading(true, { "gemini.weekly": 0.9 });
    await stopped(c, UNSURE, false);
    expect(await lapseCards(c)).toHaveLength(0);
    await c.reading(false);
    expect(await lapseCards(c)).toHaveLength(1);
  });
});

describe("holding Google work", () => {
  it("waits while agy is signed out, and starts once signed in", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    const w = await c.agentOn(g.id, "gemini-3-pro");
    await c.reading(false);
    await c.scheduler.tickOnce();
    expect(await c.wake(w)).toMatchObject({ status: "deferred", statusReason: expect.stringMatching(/^Google sign-in needed/) });
    await c.reading(true, { "gemini.weekly": 0.9 });
    await c.scheduler.tickOnce();
    expect((await c.wake(w)).status).toBe("launched");
  });

  it("each company waits on its own runner's sign-in, not another company's (Freddy's B1)", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    await c.reading(true, { "gemini.weekly": 0.9 });
    const b = await c.secondCompany();
    const wB = await b.agentOnB(g.id, "gemini-3-pro");
    // Company A's runner is signed in; company B's runner never was, so B's Google work waits instead of failing on it.
    await c.scheduler.tickOnce();
    expect(await c.wake(wB)).toMatchObject({ status: "deferred", statusReason: expect.stringMatching(/not signed in on this company's runner yet/) });
    // Sign in with no company named goes to the runner that still needs it: B's.
    const start = await c.req("POST", `/api/funding-sources/${g.id}/google/signin`, {});
    expect(start.json()).toMatchObject({ companyId: b.id, url: expect.stringContaining("state=b") });
    expect(b.sentB.some((s) => s.type === "antigravity.signin.start")).toBe(true);
    // B's runner signs in, then lapses: B gets the card, A's runner staying signed in neither hides it nor closes it.
    await b.readingB(true);
    await b.readingB(false);
    const key = `google-signin:${b.id}:${g.id}`;
    const deadline = Date.now() + 10_000;
    let cards = await c.db.select().from(decisions).where(eq(decisions.dedupeKey, key));
    while (!cards.length && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      cards = await c.db.select().from(decisions).where(eq(decisions.dedupeKey, key));
    }
    expect(cards).toHaveLength(1);
    expect(await c.db.select().from(decisions).where(eq(decisions.dedupeKey, `google-signin:${c.company.id}:${g.id}`))).toHaveLength(0);
    await c.reading(true, { "gemini.weekly": 0.9 });
    expect((await c.db.select().from(decisions).where(eq(decisions.id, cards[0]!.id)))[0]!.status).toBe("open");
    // The owner-wide card still reads signed in, since A's runner is.
    expect((await c.db.select().from(fundingSources).where(eq(fundingSources.id, g.id)))[0]!.signinState).toBe("signed_in");
    // B signs in: its card closes and its work starts.
    await b.readingB(true);
    let open = "open";
    while (open === "open" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      open = (await c.db.select().from(decisions).where(eq(decisions.id, cards[0]!.id)))[0]!.status;
    }
    expect(open).not.toBe("open");
    await c.scheduler.tickOnce();
    expect((await c.wake(wB)).status).toBe("launched");
  });

  it("holds claude-sonnet-5-5 when the Claude/GPT group passes the hold % while Gemini is low, and lets gemini-4-neon run (BOS-4098)", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    // Default hold threshold is 95%: partner 5h at 96% used (4% left), Gemini 5h at 10% used (90% left).
    await c.reading(true, { "gemini.five_hour": 0.9, "gemini.weekly": 0.8, "partner.five_hour": 0.04, "partner.weekly": 0.6 });
    const gemini = await c.agentOn(g.id, "gemini-4-neon");
    await c.scheduler.tickOnce();
    expect((await c.wake(gemini)).status).toBe("launched");

    await c.db.update(agents).set({ fundingSourceId: null }).where(eq(agents.fundingSourceId, g.id));
    const claude = await c.agentOn(g.id, "claude-sonnet-5-5");
    await c.scheduler.tickOnce();
    expect(await c.wake(claude)).toMatchObject({ status: "deferred", statusReason: expect.stringMatching(/partner\.five_hour/) });

    await c.db.update(agents).set({ fundingSourceId: null }).where(and(eq(agents.fundingSourceId, g.id)));
    await c.reading(true, { "gemini.five_hour": 0.02, "partner.five_hour": 0.9 });
    const geminiFull = await c.agentOn(g.id, "gemini-4-neon");
    await c.scheduler.tickOnce();
    expect(await c.wake(geminiFull)).toMatchObject({ status: "deferred", statusReason: expect.stringMatching(/gemini\.five_hour/) });
  });

  it("fails safe: a model with no known group is held by every group's limits, including unknown future groups (BOS-4098)", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    // Held when Claude/GPT passes hold % while Gemini is low.
    await c.reading(true, { "gemini.five_hour": 0.9, "partner.five_hour": 0.02 });
    const unknown1 = await c.agentOn(g.id, "mistral-large");
    await c.scheduler.tickOnce();
    expect(await c.wake(unknown1)).toMatchObject({ status: "deferred", statusReason: expect.stringMatching(/partner\.five_hour/) });

    // Held when Gemini passes hold % while Claude/GPT is low.
    await c.db.update(agents).set({ fundingSourceId: null }).where(eq(agents.fundingSourceId, g.id));
    await c.reading(true, { "gemini.five_hour": 0.02, "partner.five_hour": 0.9 });
    const unknown2 = await c.agentOn(g.id, "mistral-large");
    await c.scheduler.tickOnce();
    expect(await c.wake(unknown2)).toMatchObject({ status: "deferred", statusReason: expect.stringMatching(/gemini\.five_hour/) });

    // Held when an unknown future group passes hold % while both Gemini and Claude/GPT are low.
    await c.db.update(agents).set({ fundingSourceId: null }).where(eq(agents.fundingSourceId, g.id));
    await c.reading(true, { "gemini.five_hour": 0.9, "partner.five_hour": 0.9, "future_models.five_hour": 0.03 });
    const unknown3 = await c.agentOn(g.id, "future-model-1");
    await c.scheduler.tickOnce();
    expect(await c.wake(unknown3)).toMatchObject({ status: "deferred", statusReason: expect.stringMatching(/future_models\.five_hour/) });

    // An agent with no model set also fails safe against every group's limits.
    await c.db.update(agents).set({ fundingSourceId: null }).where(eq(agents.fundingSourceId, g.id));
    const unset = await c.agentOn(g.id, null);
    await c.scheduler.tickOnce();
    expect(await c.wake(unset)).toMatchObject({ status: "deferred", statusReason: expect.stringMatching(/future_models\.five_hour/) });
  });

  /** What the runner sends for this `agy usage` output, read by the runner's own parser. */
  const usageRows = async (c: NonNullable<typeof ctx>, rows: Array<[group: string, left: string]>) => {
    const reset = new Date(Date.now() + 3 * 3_600_000).toISOString();
    const usage = parseAgyUsageText(rows.map(([group, left]) => `${group}\tFive Hour Limit Remaining\t${left}\t${reset}`).join("\n"));
    if (usage.signedIn !== true) throw new Error("the made-up report could not be read");
    await c.emit({ type: "runner.antigravity", version: "1.5.23", signedIn: true, windows: usage.windows.map((w) => ({ ...w, resetsAt: w.resetsAt?.toISOString() ?? null })), readAt: new Date().toISOString() });
  };

  it("fails safe: a Claude agent whose own group the report leaves out is held by the limits it does have (BOS-4098)", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    // An older runner reads Gemini only.
    await c.reading(true, { "gemini.five_hour": 0.02 });
    const claude = await c.agentOn(g.id, "claude-sonnet-5-5");
    await c.scheduler.tickOnce();
    expect(await c.wake(claude)).toMatchObject({ status: "deferred", statusReason: expect.stringMatching(/gemini\.five_hour/) });
    // The owner's notice asks with no model: the source's only agent is that one, so it names the same limit.
    await c.scheduler.slow();
    const paused = (await c.db.select().from(notifications)).filter((n) => /^Routine work paused/.test(n.title));
    expect(paused.map((n) => n.body)).toEqual([expect.stringContaining("Google AI Pro's Gemini models: 5-hour window is at 98%")]);
    // With room left on every limit it has, the work starts.
    await c.reading(true, { "gemini.five_hour": 0.9 });
    await c.scheduler.tickOnce();
    expect((await c.wake(claude)).status).toBe("launched");
  });

  it("fails safe: Google renames the Claude and GPT group, and a used-up limit still holds the Claude agent but not the Gemini one (BOS-4098)", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    // The old name was reported before; the latest report no longer has it.
    await usageRows(c, [["Gemini Models", "90%"], ["Claude and GPT models", "80%"]]);
    await c.db.update(quotaSamples).set({ observedAt: new Date(Date.now() - 600_000) }); // ten minutes ago, as reports come
    await usageRows(c, [["Gemini Models", "90%"], ["Third-party models", "0%"]]);
    const claude = await c.agentOn(g.id, "claude-sonnet-5-5");
    await c.scheduler.tickOnce();
    expect(await c.wake(claude)).toMatchObject({ status: "deferred", statusReason: expect.stringMatching(/third_party_models\.five_hour/) });
    const gemini = await c.agentOn(g.id, "gemini-4-neon");
    await c.scheduler.tickOnce();
    expect((await c.wake(gemini)).status).toBe("launched");
  });

  it("the shares block counts runs by the same latest report as the hold (BOS-4098)", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    await c.reading(true, { "gemini.weekly": 0.9, "partner.weekly": 0.8 });
    await c.db.update(quotaSamples).set({ observedAt: new Date(Date.now() - 600_000) });
    await c.reading(true, { "gemini.weekly": 0.8, "third_party_models.weekly": 0.5 });
    const meters = await weeklyMeters(c.db, { id: g.id, provider: "google" }, new Date(Date.now() + 1000));
    expect(meters.map((m) => [m.window, [...m.reported].sort()]).sort()).toEqual(["gemini.weekly", "partner.weekly", "third_party_models.weekly"].map((w) => [w, ["gemini.weekly", "third_party_models.weekly"]]));
  });

  it("holds the Claude agent when Google splits its group and only the GPT half has room (BOS-4098)", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    await usageRows(c, [["Gemini Models", "90%"], ["GPT models", "100%"], ["Claude models", "0%"]]);
    const claude = await c.agentOn(g.id, "claude-sonnet-5-5");
    await c.scheduler.tickOnce();
    expect(await c.wake(claude)).toMatchObject({ status: "deferred", statusReason: expect.stringMatching(/partner\.five_hour/) });
  });

  it("reports all groups in order, strips 1970 reset dates, and splits 7-day tokens/runs by model group (BOS-4098)", async () => {
    const c = (ctx = await setup());
    const g = await c.google();
    await c.reading(
      true,
      { "acme.weekly": 0.8, "partner.weekly": 1, "partner.five_hour": 1, "gemini.weekly": 0.64, "gemini.five_hour": 0.92 },
      { "partner.weekly": "1970-01-01T00:00:00Z", "partner.five_hour": null },
    );
    const a1 = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Gemini Dev" })).json() as { id: string };
    const a2 = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Claude Dev" })).json() as { id: string };
    const now = new Date();
    await c.db.insert(runs).values([
      { companyId: c.company.id, agentId: a1.id, fundingSourceId: g.id, model: "gemini-4-neon", startedAt: now, endedAt: now, outcome: "completed", inputTokens: 1000, outputTokens: 500, cachedReadTokens: 8500, cachedWriteTokens: 0 },
      { companyId: c.company.id, agentId: a2.id, fundingSourceId: g.id, model: "claude-sonnet-5-5", startedAt: now, endedAt: now, outcome: "completed", inputTokens: 2000, outputTokens: 1000, cachedReadTokens: 0, cachedWriteTokens: 0 },
    ]);
    const st = (await c.req("GET", `/api/funding-sources/${g.id}/status`)).json() as {
      quota: Array<{ window: string; resetsAt: string | null }>;
      windowsSeen: string[];
      byGroup: Array<{ group: string; label: string; runs: number; tokens: { total: number } }>;
    };
    expect(st.windowsSeen).toEqual(["gemini.five_hour", "gemini.weekly", "partner.five_hour", "partner.weekly", "acme.weekly"]);
    expect(st.quota.find((q) => q.window === "partner.weekly")?.resetsAt).toBeNull();
    expect(st.byGroup).toEqual([
      { group: "gemini", label: "Gemini models", runs: 1, tokens: expect.objectContaining({ total: 10_000 }) },
      { group: "partner", label: "Claude and GPT models", runs: 1, tokens: expect.objectContaining({ total: 3_000 }) },
    ]);
  });
});
