import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { RunnerEvent } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { costEvents, notifications, quotaSamples, runners, runs } from "../src/db/schema.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup(logQuery?: (sql: string) => void) {
  const { db, close } = await openPglite(undefined, logQuery ? { logQuery } : {});
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  const sub = (await req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };
  return { ...built, db, close, req, company, sub };
}

// A reset a few hours off, as Claude reports it (epoch seconds).
const resetIn = (hours: number) => Math.floor(Date.now() / 1000 + hours * 3600);
const meta = (fiveHour: number, reset: number, week = 0.2, weekReset = resetIn(100)) => ({
  "_claude/rateLimit": { status: "allowed", rateLimitType: "five_hour", overageInUse: false, unifiedWindows: { five_hour: { utilization: fiveHour, resetsAt: reset }, seven_day: { utilization: week, resetsAt: weekReset } } },
});

describe("limit estimate and daily use (R78)", () => {
  it("forecasts when a window runs out from its recent readings", async () => {
    const c = (ctx = await setup());
    const reset = resetIn(4);
    const weekReset = resetIn(100);
    // An hour ago: 30% of the 5-hour window, 20% of the week.
    const hourAgo = new Date(Date.now() - 3_600_000);
    await c.db.insert(quotaSamples).values([
      { fundingSourceId: c.sub.id, window: "five_hour", utilization: 0.3, resetsAt: new Date(reset * 1000), observedAt: hourAgo },
      { fundingSourceId: c.sub.id, window: "seven_day", utilization: 0.2, resetsAt: new Date(weekReset * 1000), observedAt: hourAgo },
    ]);
    await c.req("POST", "/api/quota-samples", { fundingSourceId: c.sub.id, claudeMeta: meta(0.6, reset, 0.2, weekReset) });

    const status = (await c.req("GET", `/api/funding-sources/${c.sub.id}/status`)).json();
    const five = status.forecasts.five_hour;
    expect(five.perHour).toBeCloseTo(0.3, 1);
    expect(five.beforeReset).toBe(true);
    // 40% left at 30% an hour: about 80 minutes from now, well before the reset in 4 hours.
    const minutes = (new Date(five.runsOutAt).getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(70);
    expect(minutes).toBeLessThan(90);
    expect(status.forecasts.seven_day).toMatchObject({ perHour: 0, runsOutAt: null, beforeReset: false });
  });

  // BOS-1012: the owner's page said Claude Max 2 ran out on Thu 12 Nov from a short busy spell,
  // when the week's own pace reached Saturday's reset at about half used. The week's readings are
  // all read back, not just the last two hours.
  it("forecasts a week from its own readings, so a burst doesn't make it run out early", async () => {
    const c = (ctx = await setup());
    const weekStart = Date.now() - 44.5 * 3_600_000;
    const weekReset = Math.floor((Date.now() + 5.5 * 86_400_000) / 1000);
    // 14% over the 44.5 h so far, then 3% in the last hour: the last two hours read ~2% an hour.
    const rows = Array.from({ length: 45 }, (_, h) => ({ fundingSourceId: c.sub.id, window: "seven_day", utilization: (0.14 * h) / 44.5, resetsAt: new Date(weekReset * 1000), observedAt: new Date(weekStart + h * 3_600_000) }));
    rows.push({ fundingSourceId: c.sub.id, window: "seven_day", utilization: 0.17, resetsAt: new Date(weekReset * 1000), observedAt: new Date() });
    await c.db.insert(quotaSamples).values(rows);

    const f = (await c.req("GET", `/api/funding-sources/${c.sub.id}/status`)).json().forecasts.seven_day;
    expect(f.perHour).toBeLessThan(0.01);
    expect(f.beforeReset).toBe(false);
    expect(new Date(f.runsOutAt).getTime()).toBeGreaterThanOrEqual(weekReset * 1000);
  });

  // BOS-3633: Claude Max at 100% for the week said Fable "runs out Sat 5 Dec 01:21". Fable runs out at its own 50% cap, and
  // nothing outlasts a used-up week.
  it("stops Fable at its 50% cap, and gives no limit a run-out time once the week is used up", async () => {
    const c = (ctx = await setup());
    const weekReset = new Date(Date.now() + 3_600_000);
    const fableReset = new Date(Date.now() + 20 * 3_600_000);
    const fable = "seven_day_overage_included";
    const rows = (week: number) => [
      { fundingSourceId: c.sub.id, window: fable, utilization: 0.1, resetsAt: fableReset, observedAt: new Date(Date.now() - 12 * 3_600_000) },
      { fundingSourceId: c.sub.id, window: fable, utilization: 0.34, resetsAt: fableReset, observedAt: new Date() },
      { fundingSourceId: c.sub.id, window: "seven_day", utilization: 0.3, resetsAt: weekReset, observedAt: new Date(Date.now() - 12 * 3_600_000) },
      { fundingSourceId: c.sub.id, window: "seven_day", utilization: week, resetsAt: weekReset, observedAt: new Date() },
    ];
    await c.db.insert(quotaSamples).values(rows(0.6));
    const open = (await c.req("GET", `/api/funding-sources/${c.sub.id}/status`)).json().forecasts[fable];
    // 24% over 12 h is 2% an hour: 8 hours to the 50% cap (33 hours to 100%), and the fable window resets in 20.
    const startedAt = rows(0.6)[1]!.observedAt.getTime();
    expect((new Date(open.runsOutAt).getTime() - startedAt) / 3_600_000).toBeCloseTo(8, 0);
    expect(open.beforeReset).toBe(true);

    await c.db.delete(quotaSamples);
    await c.db.insert(quotaSamples).values(rows(1));
    const status = (await c.req("GET", `/api/funding-sources/${c.sub.id}/status`)).json();
    for (const w of ["seven_day", fable]) {
      expect(status.forecasts[w]).toMatchObject({ runsOutAt: null, runsOutPerHour: null, beforeReset: false, usedUpUntil: weekReset.toISOString() });
    }
  });

  it("adds up a week of runs and spend per day", async () => {    const c = (ctx = await setup());
    const agent = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer", fundingSourceId: c.sub.id })).json() as { id: string };
    const credit = (await c.req("POST", "/api/funding-sources", { name: "API", kind: "api_credit", provider: "anthropic", monthlyGrantUsd: 100, cycleAnchor: new Date(Date.now() - 86_400_000).toISOString() })).json() as { id: string };
    const other = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Writer", fundingSourceId: credit.id })).json() as { id: string };
    const now = new Date();
    const yesterday = new Date(now.getTime() - 86_400_000);
    await c.db.insert(runs).values([
      { companyId: c.company.id, agentId: agent.id, fundingSourceId: c.sub.id, startedAt: now, inputTokens: 1000, outputTokens: 200 },
      { companyId: c.company.id, agentId: agent.id, fundingSourceId: c.sub.id, startedAt: yesterday, inputTokens: 500, outputTokens: 50 },
      // Another source's run: not counted here.
      { companyId: c.company.id, agentId: other.id, fundingSourceId: credit.id, startedAt: now, inputTokens: 9999, outputTokens: 9999 },
      // Too old for the week.
      { companyId: c.company.id, agentId: agent.id, fundingSourceId: c.sub.id, startedAt: new Date(now.getTime() - 9 * 86_400_000), inputTokens: 7, outputTokens: 7 },
    ]);
    const [paid] = await c.db.insert(runs).values({ companyId: c.company.id, agentId: other.id, startedAt: now, inputTokens: 10, outputTokens: 5 }).returning();
    await c.db.insert(costEvents).values({ fundingSourceId: credit.id, companyId: c.company.id, runId: paid!.id, costMicros: 1_500_000, occurredAt: now });

    // Freeze the server's clock at the instant the runs were stamped, so "today" is the same day for both (a run across midnight UTC can't split them).
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    let daily: Array<{ day: string; runs: number; inputTokens: number; outputTokens: number }>;
    try {
      daily = (await c.req("GET", `/api/funding-sources/${c.sub.id}/status?tz=UTC`)).json().daily;
    } finally {
      vi.useRealTimers();
    }
    expect(daily).toHaveLength(7);
    expect(daily.at(-1)!.day).toBe(now.toISOString().slice(0, 10));
    expect(daily.at(-1)).toMatchObject({ runs: 1, inputTokens: 1000, outputTokens: 200 });
    expect(daily.at(-2)).toMatchObject({ day: yesterday.toISOString().slice(0, 10), runs: 1, inputTokens: 500, outputTokens: 50 });
    expect(daily.slice(0, -2).every((d) => d.runs === 0)).toBe(true);

    // API credit counts its cost events, and the run they were charged to.
    const api = (await c.req("GET", `/api/funding-sources/${credit.id}/status?tz=UTC`)).json().daily as Array<{ runs: number; costMicros: number }>;
    expect(api.at(-1)).toMatchObject({ runs: 2, costMicros: 1_500_000 });
  });

  it("counts days in the owner's timezone, so late evening in BST isn't put on the next UTC day", async () => {
    const c = (ctx = await setup());
    const agent = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer", fundingSourceId: c.sub.id })).json() as { id: string };
    // 00:30 on 16 Oct in London (BST, UTC+1) is 23:30 on 15 Oct UTC.
    const now = new Date("2026-10-16T12:00:00Z");
    await c.db.insert(runs).values({ companyId: c.company.id, agentId: agent.id, fundingSourceId: c.sub.id, startedAt: new Date("2026-10-15T23:30:00Z"), inputTokens: 100, outputTokens: 10 });
    const london = await c.funding.daily(c.sub.id, now, "Europe/London");
    expect(london.map((d) => d.day)).toEqual(["2026-10-10", "2026-10-11", "2026-10-12", "2026-10-13", "2026-10-14", "2026-10-15", "2026-10-16"]);
    expect(london.at(-1)).toMatchObject({ day: "2026-10-16", runs: 1, inputTokens: 100 });
    expect((await c.funding.daily(c.sub.id, now, "UTC")).at(-2)).toMatchObject({ day: "2026-10-15", runs: 1 });
    // The page asks with the browser's zone.
    const status = (await c.req("GET", `/api/funding-sources/${c.sub.id}/status?tz=Europe%2FLondon`)).json();
    expect(status.daily).toHaveLength(7);
    expect((await c.req("GET", `/api/funding-sources/${c.sub.id}/status?tz=Not%2FAZone`)).statusCode).toBe(200);
  });

  // BOS-3385: the owner's Claude app showed no use today on Claude Max while its chart showed a normal day, because
  // runs a switch had moved to Claude Max 2 were still added up under the agent's configured account.
  it("counts each run on the account that served it, and shows a run with no account record apart", async () => {
    const c = (ctx = await setup());
    const max2 = (await c.req("POST", "/api/funding-sources", { name: "Claude Max 2", kind: "subscription", provider: "anthropic" })).json() as { id: string };
    // Every agent is set to Claude Max (c.sub), as on the owner's server.
    const agent = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer", fundingSourceId: c.sub.id })).json() as { id: string };
    const now = new Date();
    const base = { companyId: c.company.id, agentId: agent.id, startedAt: now };
    await c.db.insert(runs).values([
      { ...base, fundingSourceId: c.sub.id, inputTokens: 100, outputTokens: 10 },
      // Switched to Claude Max 2 when Claude Max reached its hold level.
      { ...base, fundingSourceId: max2.id, inputTokens: 5000, outputTokens: 500 },
      { ...base, fundingSourceId: max2.id, inputTokens: 5000, outputTokens: 500 },
      // Older record shape: no account on the run, but its cost row was booked to Claude Max 2.
      { ...base, fundingSourceId: null, inputTokens: 700, outputTokens: 70 },
      // No record of the account at all.
      { ...base, fundingSourceId: null, inputTokens: 300, outputTokens: 30 },
    ]);
    const [booked] = await c.db.select().from(runs).where(eq(runs.inputTokens, 700));
    await c.db.insert(costEvents).values({ fundingSourceId: max2.id, companyId: c.company.id, runId: booked!.id, costMicros: 1, occurredAt: now });

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    try {
      const max = (await c.req("GET", `/api/funding-sources/${c.sub.id}/status?tz=UTC`)).json();
      expect(max.daily.at(-1)).toMatchObject({ runs: 1, inputTokens: 100, outputTokens: 10 });
      expect(max.byCompany).toEqual([expect.objectContaining({ runs: 1, tokens: expect.objectContaining({ total: 110 }) })]);
      // The run nothing records is told apart, not added to the configured account's bars.
      expect(max.notRecorded).toEqual({ runs: 1, tokens: expect.objectContaining({ total: 330 }) });
      expect(max.timeZone).toBe("UTC");

      const two = (await c.req("GET", `/api/funding-sources/${max2.id}/status?tz=UTC`)).json();
      expect(two.daily.at(-1)).toMatchObject({ runs: 3, inputTokens: 10_700, outputTokens: 1070 });
      expect(two.byCompany).toEqual([expect.objectContaining({ runs: 3, tokens: expect.objectContaining({ total: 11_770 }) })]);
      // No agent is set to Claude Max 2, so no run is left unrecorded there.
      expect(two.notRecorded).toEqual({ runs: 0, tokens: expect.objectContaining({ total: 0 }) });
    } finally {
      vi.useRealTimers();
    }
  });

  // BOS-643: daily() built a date formatter per row per day; a busy week (~8,000 runs) froze the
  // server for 3-4 s on every quota reading. Today's code takes ~3 s here; the fix takes milliseconds.
  it("adds up a busy week quickly", async () => {
    const c = (ctx = await setup());
    const agent = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer", fundingSourceId: c.sub.id })).json() as { id: string };
    const now = new Date("2026-10-16T12:00:00Z");
    const rows = Array.from({ length: 6000 }, (_, i) => ({ companyId: c.company.id, agentId: agent.id, fundingSourceId: c.sub.id, startedAt: new Date(now.getTime() - (i % 7) * 86_400_000 - i * 1000), inputTokens: 10, outputTokens: 1 }));
    for (let i = 0; i < rows.length; i += 1000) await c.db.insert(runs).values(rows.slice(i, i + 1000));
    await c.funding.daily(c.sub.id, now, "Europe/London"); // warm up the query
    const t = performance.now();
    const daily = await c.funding.daily(c.sub.id, now, "Europe/London");
    const ms = performance.now() - t;
    expect(daily.reduce((n, d) => n + d.runs, 0)).toBe(6000);
    expect(daily.reduce((n, d) => n + d.inputTokens, 0)).toBe(60_000);
    expect(ms).toBeLessThan(750);
  });

  it("tells the owner once per window when the limit runs out before it resets", async () => {
    const c = (ctx = await setup());
    const reg = (await c.req("POST", `/api/companies/${c.company.id}/runner`)).json() as { runnerId: string };
    const [runnerRow] = await c.db.select().from(runners).where(eq(runners.id, reg.runnerId));
    let seq = 0;
    const emit = (event: RunnerEvent) => c.runners.ingest(runnerRow!, { seq: ++seq, at: new Date().toISOString(), event });
    const reset = resetIn(4);
    await c.db.insert(quotaSamples).values({ fundingSourceId: c.sub.id, window: "five_hour", utilization: 0.3, resetsAt: new Date(reset * 1000), observedAt: new Date(Date.now() - 3_600_000) });

    await emit({ type: "run.quota", fundingSourceId: c.sub.id, claudeMeta: meta(0.6, reset) });
    await vi.waitFor(async () => expect(await c.db.select().from(notifications)).toHaveLength(1));
    await emit({ type: "run.quota", fundingSourceId: c.sub.id, claudeMeta: meta(0.65, reset) });
    await new Promise((r) => setTimeout(r, 100));
    const sent = await c.db.select().from(notifications);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ requested: "flag", link: "#/funding", title: expect.stringMatching(/^Claude Max: the limit "5-hour window" runs out about \w{3} \d{1,2} \S+ at \d\d:\d\d$/) });
    expect(sent[0]!.body).toContain("60%");
  });

  // BOS-604 / BOS-649 T1: the alert only needs the forecasts, but it used to build the whole
  // Funding page status (a week of runs per day, per company, and every cost event) on each event.
  it("checks the quota alert without reading runs or spend, even with 20,000 runs", async () => {
    const queries: string[] = [];
    let logging = false;
    const c = (ctx = await setup((q) => logging && queries.push(q)));
    const agent = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Engineer", fundingSourceId: c.sub.id })).json() as { id: string };
    const now = Date.now();
    const rows = Array.from({ length: 20_000 }, (_, i) => ({ companyId: c.company.id, agentId: agent.id, startedAt: new Date(now - (i % 7) * 86_400_000 - i * 1000), inputTokens: 10, outputTokens: 1 }));
    for (let i = 0; i < rows.length; i += 2000) await c.db.insert(runs).values(rows.slice(i, i + 2000));
    await c.db.insert(costEvents).values(Array.from({ length: 2000 }, (_, i) => ({ fundingSourceId: c.sub.id, companyId: c.company.id, costMicros: 10, occurredAt: new Date(now - i * 60_000) })));
    const reg = (await c.req("POST", `/api/companies/${c.company.id}/runner`)).json() as { runnerId: string };
    const [runnerRow] = await c.db.select().from(runners).where(eq(runners.id, reg.runnerId));
    const reset = resetIn(4);
    await c.db.insert(quotaSamples).values({ fundingSourceId: c.sub.id, window: "five_hour", utilization: 0.3, resetsAt: new Date(reset * 1000), observedAt: new Date(now - 3_600_000) });

    logging = true;
    const t = performance.now();
    await c.runners.ingest(runnerRow!, { seq: 1, at: new Date().toISOString(), event: { type: "run.quota", fundingSourceId: c.sub.id, claudeMeta: meta(0.6, reset) } });
    await vi.waitFor(async () => expect(await c.db.select().from(notifications)).toHaveLength(1), { interval: 5 });
    const ms = performance.now() - t;
    logging = false;

    // Measured at 20,000 runs: the old path ran 18 queries (2 of them over runs and cost events)
    // in ~340 ms; this one runs 10 in ~65 ms. The table check is the guard; the counts leave room
    // for ingest to grow and for a busy runner.
    const touches = (table: string) => queries.filter((q) => q.includes(`from "${table}"`) || q.includes(`join "${table}"`));
    expect(touches("runs")).toEqual([]);
    expect(touches("cost_events")).toEqual([]);
    const own = queries.filter((q) => !(q.startsWith("select") && q.includes('from "notifications"'))); // minus the test's own polling
    expect(own.length).toBeLessThanOrEqual(15);
    expect(ms).toBeLessThan(1000);
  });
});
