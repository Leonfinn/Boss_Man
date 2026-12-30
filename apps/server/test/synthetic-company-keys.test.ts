// BOS-4715: a Synthetic source is read only with its own key or the key of the company that uses it, never another
// company's. Every test has two companies with a key each; the fake Synthetic answers each key with its own account's use,
// and records which key asked. The hold and the warnings are checked end to end: a held wake, and the owner's notices.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { desc, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { notifications, providerQuotaReadings, quotaSamples, runs, secrets, wakes } from "../src/db/schema.js";

const QUOTA_URL = "https://api.synthetic.new/v2/quotas";
const MODEL = "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017";
const MINUTE = 60_000;
/** The card's words when the companies' keys differ; the page adds the full stop. */
const DIFFERENT_KEYS =
  "the companies using this source or set to pay from it have different Synthetic API keys, so Boss Man can't tell which account to read. The key you pick counts for all of them. If they have separate Synthetic accounts, give each company its own funding source and pick its key there";

type Ctx = Awaited<ReturnType<typeof setup>>;
let ctx: Ctx;
beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

async function setup() {
  let offset = 0;
  const clock = () => new Date(Date.now() + offset);
  /** The keys that asked Synthetic, in order. */
  const asked: string[] = [];
  /** Percent of the week used on each key's account; a key not here is refused, and `down` fails every call. */
  const used: Record<string, number> = { "key-a": 20, "key-b": 97 };
  const synthetic = { down: false };
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) !== QUOTA_URL) return new Response("{}", { status: 404 });
    const key = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    asked.push(key);
    const percent = used[key];
    if (synthetic.down || percent === undefined) return new Response("{}", { status: 503 });
    return new Response(JSON.stringify({ planWeeklyLimit: { nextRegenAt: new Date(clock().getTime() + 180 * MINUTE).toISOString(), percentRemaining: 100 - percent, nextRegenPercent: 2 } }), { status: 200 });
  }) as typeof globalThis.fetch;
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, fetch, now: clock, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = async (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => {
    const res = await built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300);
    return res.json();
  };
  /** A company with a runner and its own Synthetic key. */
  const company = async (name: string, key: string | null) => {
    const { company } = (await req("POST", "/api/companies", { name })) as { company: { id: string } };
    const { runnerId } = (await req("POST", `/api/companies/${company.id}/runner`)) as { runnerId: string };
    built.runners.connect(runnerId, () => true);
    let secretId: string | null = null;
    if (key) {
      secretId = ((await req("POST", "/api/secrets", { name: `${name} key`, kind: "generic", value: key })) as { secret: { id: string } }).secret.id;
      await req("POST", `/api/secrets/${secretId}/grants`, { companyId: company.id, envName: "SYNTHETIC_API_KEY" });
    }
    return { id: company.id, secretId };
  };
  const agent = async (companyId: string, name: string, fundingSourceId?: string) =>
    (await req("POST", `/api/companies/${companyId}/agents`, { name, agentKind: "opencode", model: MODEL, ...(fundingSourceId ? { fundingSourceId } : {}) })) as { id: string };
  const source = async (secretId?: string) =>
    (await req("POST", "/api/funding-sources", { name: "Synthetic", kind: "subscription", provider: "synthetic", ...(secretId ? { secretId } : {}) })) as { id: string };
  /** A run of this agent on the source that has ended. */
  const ranOn = async (companyId: string, agentId: string, fundingSourceId: string) => {
    await db.insert(runs).values({ id: randomUUID(), companyId, agentId, fundingSourceId, startedAt: new Date(clock().getTime() - 2 * MINUTE), endedAt: new Date(clock().getTime() - MINUTE) });
  };
  const quota = async (id: string) => (await req("GET", `/api/funding-sources/${id}/status`)).providerQuota;
  /** Wakes the agent for routine work, and says what became of the wake. */
  const wake = async (agentId: string) => {
    await req("POST", `/api/agents/${agentId}/wake`, { priority: 2 });
    return wakeState(agentId);
  };
  const wakeState = async (agentId: string) => {
    await req("POST", "/api/scheduler/tick");
    const [row] = await db.select().from(wakes).where(eq(wakes.agentId, agentId)).orderBy(desc(wakes.createdAt)).limit(1);
    return row!.status;
  };
  const notices = async () => (await db.select().from(notifications)).map((n) => n.title);
  return { ...built, db, close, req, company, agent, source, ranOn, quota, wake, wakeState, notices, asked, used, synthetic, clock, advance: (ms: number) => (offset += ms) };
}

describe("a Synthetic source with no key picked, two companies with a key each (BOS-4715)", () => {
  it("used only by company A: read with A's key alone, whichever company was made first", async () => {
    const b = await ctx.company("Other Co", "key-b");
    const a = await ctx.company("App Co", "key-a");
    await ctx.agent(b.id, "Elsewhere");
    const mine = await ctx.agent(a.id, "Engineer");
    const s = await ctx.source();
    await ctx.ranOn(a.id, mine.id, s.id);
    expect(await ctx.quota(s.id)).toMatchObject({ used: 2000, limit: 10_000, measure: "weekly" });
    await ctx.refreshSyntheticQuota();
    ctx.advance(6 * MINUTE);
    await ctx.refreshSyntheticQuota();
    expect(new Set(ctx.asked)).toEqual(new Set(["key-a"]));
    expect(ctx.asked).toHaveLength(2);
  });

  it("company A has no key: unknown with the reason, and company B's only key is never used", async () => {
    await ctx.company("Other Co", "key-b");
    const a = await ctx.company("App Co", null);
    const mine = await ctx.agent(a.id, "Engineer");
    const s = await ctx.source();
    await ctx.ranOn(a.id, mine.id, s.id);
    const q = await ctx.quota(s.id);
    expect(q).toMatchObject({ used: null, limit: null, ageSeconds: null, history: [], warned: [] });
    expect(q.noKey).toBe("no company using this source or set to pay from it has a Synthetic API key (add it as SYNTHETIC_API_KEY in Settings → Secrets)");
    await ctx.refreshSyntheticQuota();
    expect(ctx.asked).toEqual([]);
    expect(await ctx.db.select().from(quotaSamples)).toHaveLength(0);
  });

  it("nobody pays from it yet: unknown, and no key is tried", async () => {
    await ctx.company("Other Co", "key-b");
    const s = await ctx.source();
    expect((await ctx.quota(s.id)).noKey).toBe("no agent is set to pay from this source and no run used it in the last 7 days, so there is no Synthetic key to read it with. This only matters once an agent pays from it");
    expect(ctx.asked).toEqual([]);
  });

  it("A's 95% hold and usage warnings work, before the first run and after a week without one", async () => {
    await ctx.company("Other Co", "key-b");
    ctx.used["key-b"] = 5;
    ctx.used["key-a"] = 96;
    const a = await ctx.company("App Co", "key-a");
    const s = await ctx.source();
    const mine = await ctx.agent(a.id, "Engineer", s.id);
    await ctx.refreshSyntheticQuota();
    expect(await ctx.wake(mine.id)).toBe("deferred");
    // One notice per level passed: 60, 80 and 92%.
    expect((await ctx.notices()).filter((t) => t.includes("96% of this week's Synthetic credits"))).toHaveLength(3);
    expect((await ctx.quota(s.id)).warned).toEqual([60, 80, 92]);

    // Its one run is now more than 7 days old: still A's key, still held.
    await ctx.ranOn(a.id, mine.id, s.id);
    ctx.advance(8 * 24 * 60 * MINUTE);
    await ctx.refreshSyntheticQuota();
    expect(await ctx.wakeState(mine.id)).toBe("deferred");
    expect(new Set(ctx.asked)).toEqual(new Set(["key-a"]));
  });

  it("used by both: no key is guessed, the hold is off, and picking a key on the source brings it back", async () => {
    const a = await ctx.company("App Co", "key-a");
    const b = await ctx.company("Other Co", "key-b");
    const s = await ctx.source();
    const mine = await ctx.agent(a.id, "Engineer", s.id);
    const theirs = await ctx.agent(b.id, "Builder", s.id);
    await ctx.ranOn(a.id, mine.id, s.id);
    await ctx.ranOn(b.id, theirs.id, s.id);
    const q = await ctx.quota(s.id);
    expect(q).toMatchObject({ used: null, limit: null });
    expect(q.noKey).toBe(DIFFERENT_KEYS);
    // Every company's CEO reads this reason, so it names no company.
    expect(JSON.stringify(await ctx.funding.syntheticUsage(a.id))).not.toContain("Other Co");
    await ctx.refreshSyntheticQuota();
    expect(ctx.asked).toEqual([]);

    await ctx.req("PATCH", `/api/funding-sources/${s.id}`, { secretId: b.secretId });
    await ctx.refreshSyntheticQuota();
    expect(ctx.asked).toEqual(["key-b"]);
    expect(await ctx.quota(s.id)).toMatchObject({ used: 9700 });
    expect((await ctx.quota(s.id)).noKey).toBeUndefined();
    expect(await ctx.wake(theirs.id)).toBe("deferred");
  });

  // Held on A's account, B would never run, so it could never count as a company that has run: it counts from being set to pay.
  it.each([
    { a: 97, b: 5 },
    { a: 5, b: 97 },
  ])("A has run at $a%, B at $b% is only set to pay: no key is guessed, and B is not held on or shown A's account", async ({ a: usedByA, b: usedByB }) => {
    ctx.used["key-a"] = usedByA;
    ctx.used["key-b"] = usedByB;
    const a = await ctx.company("App Co", "key-a");
    const b = await ctx.company("Other Co", "key-b");
    const s = await ctx.source();
    const mine = await ctx.agent(a.id, "Engineer", s.id);
    await ctx.ranOn(a.id, mine.id, s.id);
    // Only A pays from it: read with A's key.
    await ctx.refreshSyntheticQuota();
    expect(ctx.asked).toEqual(["key-a"]);

    // B's agent is set to it: from here A's reading is neither shown nor held on, and nobody is asked.
    const theirs = await ctx.agent(b.id, "Builder", s.id);
    ctx.advance(6 * MINUTE);
    await ctx.refreshSyntheticQuota();
    expect(await ctx.wake(theirs.id)).toBe("launched");
    const q = await ctx.quota(s.id);
    expect(q).toMatchObject({ used: null, limit: null, history: [] });
    expect(q.noKey).toBe(DIFFERENT_KEYS);
    expect(ctx.asked).toEqual(["key-a"]);
  });

  it("A has run, B is only set to pay and shares A's key: still read and held", async () => {
    ctx.used["key-a"] = 97;
    const a = await ctx.company("App Co", "key-a");
    const b = await ctx.company("Other Co", null);
    await ctx.req("POST", `/api/secrets/${a.secretId}/grants`, { companyId: b.id, envName: "SYNTHETIC_API_KEY" });
    const s = await ctx.source();
    const mine = await ctx.agent(a.id, "Engineer", s.id);
    const theirs = await ctx.agent(b.id, "Builder", s.id);
    await ctx.ranOn(a.id, mine.id, s.id);
    await ctx.refreshSyntheticQuota();
    expect(await ctx.quota(s.id)).toMatchObject({ used: 9700 });
    expect(await ctx.wake(theirs.id)).toBe("deferred");
  });

  it("a company with no key makes the key unclear once it has run, not while it is only set to pay", async () => {
    ctx.used["key-a"] = 97;
    const a = await ctx.company("App Co", "key-a");
    const b = await ctx.company("Other Co", null);
    const s = await ctx.source();
    const mine = await ctx.agent(a.id, "Engineer", s.id);
    const theirs = await ctx.agent(b.id, "Builder", s.id);
    await ctx.ranOn(a.id, mine.id, s.id);
    await ctx.refreshSyntheticQuota();
    // B can't spend on the plan without a key, so A's hold stays.
    expect(await ctx.quota(s.id)).toMatchObject({ used: 9700 });
    expect(await ctx.wake(mine.id)).toBe("deferred");

    await ctx.ranOn(b.id, theirs.id, s.id);
    const q = await ctx.quota(s.id);
    expect(q).toMatchObject({ used: null });
    expect(q.noKey).toBe("not every company using this source has a Synthetic API key (add it as SYNTHETIC_API_KEY in Settings → Secrets)");
  });
});

describe("a reading taken with another account's key (BOS-4715)", () => {
  /** What the server before this fix left behind: company B's 97%, on a source only A uses, with a live hold on it. */
  async function wrongReading(a: { id: string }) {
    const s = await ctx.source();
    const mine = await ctx.agent(a.id, "Engineer", s.id);
    await ctx.db.insert(providerQuotaReadings).values({ fundingSourceId: s.id, used: 9700, limit: 10_000, takenAt: ctx.clock() });
    await ctx.db.insert(quotaSamples).values({ fundingSourceId: s.id, window: "synthetic_weekly", utilization: 0.97, resetsAt: new Date(ctx.clock().getTime() + 180 * MINUTE), observedAt: ctx.clock() });
    expect(await ctx.wake(mine.id)).toBe("deferred");
    return { s, mine };
  }

  it("is not shown and no longer holds work once the right key is known, even while Synthetic is down", async () => {
    const a = await ctx.company("App Co", "key-a");
    const { s, mine } = await wrongReading(a);
    ctx.synthetic.down = true;
    expect(await ctx.quota(s.id)).toMatchObject({ used: null, history: [] });
    expect(await ctx.wakeState(mine.id)).toBe("launched");
    ctx.synthetic.down = false;
    const q = await ctx.quota(s.id);
    expect(q.used).toBe(2000);
    expect(q.history).toHaveLength(1);
  });

  it("a key deleted under Secrets and replaced: the old account's hold ends even while Synthetic is down", async () => {
    const a = await ctx.company("App Co", "key-b");
    const s = await ctx.source();
    const mine = await ctx.agent(a.id, "Engineer", s.id);
    await ctx.refreshSyntheticQuota();
    expect(await ctx.wake(mine.id)).toBe("deferred");

    ctx.synthetic.down = true;
    await ctx.db.delete(secrets).where(eq(secrets.id, a.secretId!));
    const next = (await ctx.req("POST", "/api/secrets", { name: "New key", kind: "generic", value: "key-a" })).secret.id as string;
    await ctx.req("POST", `/api/secrets/${next}/grants`, { companyId: a.id, envName: "SYNTHETIC_API_KEY" });
    await ctx.refreshSyntheticQuota();
    expect(await ctx.wakeState(mine.id)).toBe("launched");
    expect(await ctx.quota(s.id)).toMatchObject({ used: null, history: [], warned: [] });
  });

  it("is not shown and no longer holds work when there is no key at all", async () => {
    const a = await ctx.company("App Co", null);
    const { s, mine } = await wrongReading(a);
    const q = await ctx.quota(s.id);
    expect(q).toMatchObject({ used: null, history: [] });
    expect(q.noKey).toBeTruthy();
    expect(await ctx.wakeState(mine.id)).toBe("launched");
  });

  it("changing the key on the source drops the old account's reading, hold and warnings, and warns afresh on the new one", async () => {
    const a = await ctx.company("App Co", "key-a");
    // The company moves from an old account to a new one; both keys are its own.
    const old = (await ctx.req("POST", "/api/secrets", { name: "Old key", kind: "generic", value: "key-b" })).secret.id as string;
    await ctx.req("POST", `/api/secrets/${old}/grants`, { companyId: a.id, envName: "OLD_SYNTHETIC_KEY" });
    const s = await ctx.source(old);
    const mine = await ctx.agent(a.id, "Engineer", s.id);
    await ctx.refreshSyntheticQuota();
    expect(await ctx.wake(mine.id)).toBe("deferred");
    expect((await ctx.quota(s.id)).warned).toEqual([60, 80, 92]);

    // Synthetic is down at the change: the old account's hold ends all the same.
    ctx.synthetic.down = true;
    await ctx.req("PATCH", `/api/funding-sources/${s.id}`, { secretId: a.secretId });
    await ctx.refreshSyntheticQuota();
    expect(await ctx.wakeState(mine.id)).toBe("launched");
    expect(await ctx.quota(s.id)).toMatchObject({ used: null, history: [], warned: [] });

    ctx.synthetic.down = false;
    ctx.used["key-a"] = 65;
    await ctx.refreshSyntheticQuota();
    const q = await ctx.quota(s.id);
    expect(q).toMatchObject({ used: 6500, warned: [60] });
    expect(q.history).toHaveLength(1);
    expect((await ctx.notices()).filter((t) => t.includes("65% of this week's Synthetic credits"))).toHaveLength(1);
  });
});

describe("a Synthetic source with its own key (BOS-4715)", () => {
  it("is held, warned about, kept through an outage and released exactly as before", async () => {
    await ctx.company("App Co", "key-a");
    const b = await ctx.company("Other Co", "key-b");
    const s = await ctx.source(b.secretId!);
    const mine = await ctx.agent(b.id, "Engineer", s.id);
    await ctx.refreshSyntheticQuota();
    expect(await ctx.wake(mine.id)).toBe("deferred");
    expect((await ctx.notices()).filter((t) => t.includes("97% of this week's Synthetic credits"))).toHaveLength(3);

    // Synthetic goes down: the last good reading stays, with its age, and so does the hold.
    ctx.synthetic.down = true;
    ctx.advance(6 * MINUTE);
    await ctx.refreshSyntheticQuota();
    const down = await ctx.quota(s.id);
    expect(down.used).toBe(9700);
    expect(down.ageSeconds).toBeGreaterThanOrEqual(6 * 60);
    expect(down.noKey).toBeUndefined();
    expect(await ctx.wakeState(mine.id)).toBe("deferred");

    // It answers again, below the hold level: work goes on.
    ctx.synthetic.down = false;
    ctx.used["key-b"] = 90;
    ctx.advance(6 * MINUTE);
    await ctx.refreshSyntheticQuota();
    expect(await ctx.wakeState(mine.id)).toBe("launched");
    expect(new Set(ctx.asked)).toEqual(new Set(["key-b"]));
  });
});
