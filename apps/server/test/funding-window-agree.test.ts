// BOS-3593: a Funding card's header, chart, "by company", "Who used it" and "not recorded" line read ONE window.
//
// The owner's Claude Max 2 card showed 4.0B tokens / 4,404 runs in its header and 4.5B / 5,102 runs under "by company":
// the chart (and so the header) counted from local midnight six days back, "by company" and "Who used it" counted a rolling
// 7 x 24 hours, so a company's runs could exceed the card's own total. This test pins a fixed `now` and puts runs just
// either side of both old boundaries, then checks every part of the card adds up to the header for the same account, in
// several zones. It fails on the old code (the run 6.5 days back is in "by company" but not in the header).
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, costEvents, runs } from "../src/db/schema.js";
import { usageWindow } from "../src/services/funding.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const source = async (name: string, kind: string, provider: string) => (await req("POST", "/api/funding-sources", { name, kind, provider })).json() as { id: string };
  const company = async (name: string) => ((await req("POST", "/api/companies", { name })).json() as { company: { id: string } }).company.id;
  const agent = async (companyId: string, name: string, paidFrom: string) => {
    const a = (await req("POST", `/api/companies/${companyId}/agents`, { name })).json() as { id: string };
    await db.update(agents).set({ fundingSourceId: paidFrom }).where(eq(agents.id, a.id));
    return a.id;
  };
  return { ...built, db, close, source, company, agent };
}

const sum = (n: number[]) => n.reduce((a, b) => a + b, 0);
type Tk = { total: number; input: number; output: number; cacheRead: number; cacheWrite: number };

describe("usageWindow (BOS-3593)", () => {
  it("starts at the local midnight of the oldest chart day, in any zone", () => {
    const now = new Date("2026-12-04T14:50:00Z");
    expect(usageWindow(now, "Europe/London").start.toISOString()).toBe("2026-11-28T00:00:00.000Z");
    expect(usageWindow(now, "Europe/London").dates).toEqual(["2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"]);
    // Auckland is UTC+13 in December: it is already 5 Dec there, so the oldest day is 29 Nov, which began at 11:00Z on 28 Nov.
    expect(usageWindow(now, "Pacific/Auckland").start.toISOString()).toBe("2026-11-28T11:00:00.000Z");
    // New York is UTC-5: the oldest day is 28 Nov, beginning 05:00Z.
    expect(usageWindow(now, "America/New_York").start.toISOString()).toBe("2026-11-28T05:00:00.000Z");
    // A clock-change day inside the window (UK clocks went back on 25 Oct 2026, a 25-hour day): the start is still local midnight.
    expect(usageWindow(new Date("2026-10-28T12:00:00Z"), "Europe/London").start.toISOString()).toBe("2026-10-21T23:00:00.000Z");
  });
});

describe("a Funding card adds up to its own header (BOS-3593)", () => {
  it("counts the same runs in the header, chart, by company, Who used it and the unpriced line", async () => {
    const c = (ctx = await setup());
    const max = await c.source("Claude Max 2", "subscription", "anthropic");
    const other = await c.source("Claude Max", "subscription", "anthropic");
    const synthetic = await c.source("Synthetic", "subscription", "synthetic");
    const credit = await c.source("API credit", "api_credit", "openai");
    const apps = await c.company("App Co");
    const holiday = await c.company("Holiday Co");
    const homelab = await c.company("Homelab Co");
    const dev = await c.agent(apps, "Developer", max.id);
    const rev = await c.agent(apps, "Reviewer", max.id);
    const hol = await c.agent(holiday, "Writer", max.id);
    const lab = await c.agent(homelab, "Tinkerer", max.id);
    const bg = await c.agent(apps, "Background", synthetic.id);
    const pay = await c.agent(apps, "Pay", credit.id);

    const now = new Date("2026-12-04T14:50:00Z");
    // Each line: when it started, whose it is and how many tokens (the cache read dwarfs the rest, as on the live card).
    // Every account gets runs on both sides of the old rolling boundary (27 Nov 14:50Z) and of the chart's (28 Nov 00:00Z).
    const lines: Array<{ on: string; co: string; ag: string; at: string; tk: [number, number, number, number]; spend?: number; unpriced?: boolean }> = [];
    for (const [on, co, ag] of [
      [max.id, apps, dev],
      [max.id, apps, rev],
      [max.id, holiday, hol],
      [max.id, homelab, lab],
      [other.id, apps, dev],
      [synthetic.id, apps, bg],
      [credit.id, apps, pay],
    ] as const) {
      lines.push(
        { on, co, ag, at: "2026-11-27T10:00:00Z", tk: [11, 1, 10_000, 100], spend: 1_000 }, // before both windows
        { on, co, ag, at: "2026-11-27T20:00:00Z", tk: [22, 2, 20_000, 200], spend: 2_000 }, // in the old rolling 7 x 24 h, not the chart
        { on, co, ag, at: "2026-11-28T00:30:00Z", tk: [33, 3, 30_000, 300], spend: 3_000 }, // the chart's first half hour
        { on, co, ag, at: "2026-12-03T09:00:00Z", tk: [44, 4, 40_000, 400], spend: 4_000, unpriced: on === synthetic.id },
        { on, co, ag, at: "2026-12-04T14:00:00Z", tk: [55, 5, 50_000, 500] }, // an hour ago, no cost row (Synthetic Infinite, Ollama)
        { on, co, ag, at: "2026-12-04T15:30:00Z", tk: [99, 9, 90_000, 900], spend: 9_000 }, // after `now`: on no card yet
      );
    }
    for (const l of lines) {
      const [run] = await c.db
        .insert(runs)
        .values({ companyId: l.co, agentId: l.ag, fundingSourceId: l.on, startedAt: new Date(l.at), inputTokens: l.tk[0], outputTokens: l.tk[1], cachedReadTokens: l.tk[2], cachedWriteTokens: l.tk[3], costCheck: l.unpriced ? "skipped:no_list_price" : null })
        .returning();
      if (l.spend) await c.db.insert(costEvents).values({ fundingSourceId: l.on, companyId: l.co, agentId: l.ag, runId: run!.id, costMicros: l.spend, occurredAt: new Date(l.at) });
    }

    for (const tz of ["Europe/London", "UTC", "Pacific/Auckland", "America/New_York"]) {
      const win = usageWindow(now, tz);
      for (const [id, name] of [[max.id, "Claude Max 2"], [other.id, "Claude Max"], [synthetic.id, "Synthetic"], [credit.id, "API credit"]] as const) {
        const card = (await c.funding.status(id, now, tz))!;
        const where = `${name} in ${tz}`;
        // What the fixture says the card must show: the runs on this account that started in [window start, now).
        const mine = lines.filter((l) => l.on === id && new Date(l.at) >= win.start && new Date(l.at) < now);
        const want = { runs: mine.length, tokens: sum(mine.map((l) => l.tk[0] + l.tk[1] + l.tk[2] + l.tk[3])), micros: sum(mine.map((l) => l.spend ?? 0)) };
        expect(want.runs, `${where}: the fixture has runs in the window`).toBeGreaterThan(0);

        // The header's figures (the page adds the chart's days) are the fixture's.
        const header = { runs: sum(card.daily.map((d: { runs: number }) => d.runs)), tokens: sum(card.daily.map((d: { tokens: Tk }) => d.tokens.total)), micros: sum(card.daily.map((d: { costMicros: number }) => d.costMicros)) };
        expect(header, `${where}: header`).toEqual(want);
        // "By company" adds up to the header: runs, tokens and money, for the same account and window.
        const byCompany = { runs: sum(card.byCompany.map((x: { runs: number }) => x.runs)), tokens: sum(card.byCompany.map((x: { tokens: Tk }) => x.tokens.total)), micros: sum(card.byCompany.map((x: { costMicros: number }) => x.costMicros)) };
        expect(byCompany, `${where}: by company`).toEqual(header);
        // "Who used it": its total is the header's (no Boss Man calls in this fixture), and the by-agent and by-project
        // rows plus "others" add up to that total.
        const w = card.whoUsedIt;
        expect(w.totalTokens.total, `${where}: Who used it total tokens`).toBe(header.tokens);
        expect(w.totalMicros, `${where}: Who used it total spend`).toBe(header.micros);
        const rowTokens = (rows: Array<{ tokens: Tk }>, rest: { tokens: Tk } | null | undefined) => sum(rows.map((r) => r.tokens.total)) + (rest?.tokens.total ?? 0);
        expect(rowTokens(w.agents, w.agentsOthers), `${where}: by agent`).toBe(header.tokens);
        expect(rowTokens(w.projects, w.projectsOthers), `${where}: by project`).toBe(header.tokens);
        // Unpriced runs are a subset of the same window, never more runs than the header has.
        expect(card.unpricedRuns.runs, `${where}: unpriced runs`).toBe(mine.filter((l) => l.unpriced).length);
        expect(card.unpricedRuns.runs).toBeLessThanOrEqual(header.runs);
      }
    }
  });
});
