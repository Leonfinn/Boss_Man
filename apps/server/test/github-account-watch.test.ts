// BOS-4316: the daily tokenless read of the CI account's public GitHub profile page. A 404 or a redirect away raises one CEO
// alert a day; the answers are counted as GitHub reads (BOS-4245), kept 90 days and pruned by BOS-4245's daily prune.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { asc, eq, sql } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions, githubAccountChecks, githubCallCounts } from "../src/db/schema.js";
import { githubAccountWatchService } from "../src/services/github-account-watch.js";
import { githubCallsService } from "../src/services/github-calls.js";

const DAY_MS = 86_400_000;
const CI_TOKEN_VALUE = "stub-ci-credential";

let ctx: Awaited<ReturnType<typeof setup>>;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const co = (await built.app.inject({ method: "POST", url: "/api/companies", headers: { cookie }, payload: { name: "Watch Co" } })).json() as { company: { id: string } };
  return { ...built, db, close, companyId: co.company.id };
}

beforeEach(async () => {
  ctx = await setup();
});
afterEach(async () => {
  await ctx.app.close();
  await ctx.close();
});

type Seen = { url: string; headers: Record<string, string>; redirect?: string };

/** A fetch stub that answers by URL and says what was asked. Unknown URLs fail the test (no "anything else" reply). */
function stub(answers: Record<string, () => Response>) {
  const seen: Seen[] = [];
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)), redirect: init?.redirect });
    const answer = answers[url];
    if (!answer) throw new Error(`no stub for GET ${url}`);
    return answer();
  }) as typeof fetch;
  return { seen, fetchStub };
}

const user = (login: string) => () => new Response(JSON.stringify({ login }), { status: 200, headers: { "content-type": "application/json" } });
const status = (code: number, headers: Record<string, string> = {}) => () => new Response(null, { status: code, headers });

function watch(opts: { fetch: typeof fetch; clock: { now: Date }; token?: string | null; paused?: boolean }) {
  const raised: Array<{ kind?: string; question: string; dedupeKey?: string }> = [];
  const calls = githubCallsService(ctx.db, { now: () => opts.clock.now });
  const svc = githubAccountWatchService(ctx.db, {
    fetch: opts.fetch,
    now: () => opts.clock.now,
    alert: async (input) => {
      raised.push(input);
      return ctx.alerts.raise(input);
    },
    record: (e) => calls.record(e),
    ciToken: async () => (opts.token === undefined ? CI_TOKEN_VALUE : opts.token),
    paused: async () => !!opts.paused,
  });
  return { svc, raised, calls };
}

const rows = () => ctx.db.select().from(githubAccountChecks).orderBy(asc(githubAccountChecks.day));
const openCards = async () =>
  (await ctx.db.select({ id: decisions.id }).from(decisions).where(sql`${decisions.status} = 'open' and ${decisions.context}->'ladder'->>'kind' = 'github_account_hidden'`)).length;

describe("CI account profile watch", () => {
  it("reads the public profile with no token, counts it as a read, and does not alert when the page is there", async () => {
    const clock = { now: new Date("2026-12-17T08:00:00.000Z") };
    const { seen, fetchStub } = stub({ "https://api.github.com/user": user("example-ci-bot"), "https://github.com/example-ci-bot": status(200) });
    const { svc, raised } = watch({ fetch: fetchStub, clock });

    const first = await svc.checkCompany(ctx.companyId);
    expect(first).toMatchObject({ outcome: "checked", login: "example-ci-bot", answer: "visible", alerted: false });

    const profile = seen.find((s) => s.url === "https://github.com/example-ci-bot")!;
    expect(profile.redirect).toBe("manual");
    expect(Object.keys(profile.headers).map((h) => h.toLowerCase())).not.toContain("authorization");
    expect(JSON.stringify(profile)).not.toContain(CI_TOKEN_VALUE); // the token goes only to the users API, never to the profile page

    // Counted with the other GitHub calls: the profile as an anonymous read, the login lookup under the token's secret name.
    const counts = await ctx.db.select().from(githubCallCounts).where(eq(githubCallCounts.companyId, ctx.companyId));
    const find = (tokenName: string) => counts.filter((c) => c.tokenName === tokenName && c.kind === "read" && c.result === "ok").reduce((n, c) => n + c.count, 0);
    expect(find("anonymous")).toBe(1);
    expect(find("GIT_CI_TOKEN")).toBe(1);

    expect(raised).toEqual([]);
    expect(await rows()).toHaveLength(1);

    // The same day again (a restart, the timer firing early) reads nothing. The next day reads the profile only: one request.
    const before = seen.length;
    expect(await svc.checkCompany(ctx.companyId)).toMatchObject({ outcome: "skipped" });
    expect(seen.length).toBe(before);
    clock.now = new Date("2026-12-18T08:00:00.000Z");
    await svc.checkCompany(ctx.companyId);
    expect(seen.length).toBe(before + 1);
    expect(seen.at(-1)!.url).toBe("https://github.com/example-ci-bot");
    expect(await rows()).toHaveLength(2);
  });

  it("a 404 raises one CEO alert naming the account and the time, and a second answer the same day raises none", async () => {
    const clock = { now: new Date("2026-12-17T08:15:00.000Z") };
    const { seen, fetchStub } = stub({ "https://api.github.com/user": user("example-ci-bot"), "https://github.com/example-ci-bot": status(404) });
    const { svc, raised } = watch({ fetch: fetchStub, clock });

    const first = await svc.checkCompany(ctx.companyId);
    expect(first).toMatchObject({ answer: "hidden", alerted: true });
    expect(raised).toHaveLength(1);
    expect(raised[0]!.kind).toBe("github_account_hidden");
    expect(raised[0]!.question).toContain("example-ci-bot");
    expect(raised[0]!.question).toContain("2026-12-17 08:15 UTC");
    expect(raised[0]!.question).toContain("404");
    expect(raised[0]!.question).not.toContain(CI_TOKEN_VALUE);
    expect(await openCards()).toBe(1);

    // A second 404 the same day (a forced read, as after a retry): read again, no second alert, no second card.
    clock.now = new Date("2026-12-17T20:00:00.000Z");
    const second = await svc.checkCompany(ctx.companyId, { force: true });
    expect(second).toMatchObject({ answer: "hidden", alerted: true });
    expect(raised).toHaveLength(1);
    expect(await openCards()).toBe(1);
    expect(seen.filter((s) => s.url === "https://github.com/example-ci-bot").length).toBeGreaterThanOrEqual(2);
    const [row] = await rows();
    expect(row).toMatchObject({ day: "2026-12-17", answer: "hidden", status: 404, alerted: true });

    // The next day, with the first card still open, no second card is stacked on it.
    clock.now = new Date("2026-12-18T08:00:00.000Z");
    await svc.checkCompany(ctx.companyId);
    expect(await openCards()).toBe(1);
    expect(await rows()).toHaveLength(2);
  });

  it("a redirect away from the profile raises one alert; a redirect to the same profile in other letters does not", async () => {
    const clock = { now: new Date("2026-12-17T08:00:00.000Z") };
    const away = stub({ "https://api.github.com/user": user("example-ci-bot"), "https://github.com/example-ci-bot": status(302, { location: "https://github.com/login?return_to=%2Fexample-ci-bot" }) });
    const a = watch({ fetch: away.fetchStub, clock });
    expect(await a.svc.checkCompany(ctx.companyId)).toMatchObject({ answer: "redirected", alerted: true });
    expect(a.raised).toHaveLength(1);
    expect(a.raised[0]!.question).toContain("302");

    clock.now = new Date("2026-12-19T08:00:00.000Z");
    const same = stub({ "https://github.com/example-ci-bot": status(301, { location: "/Example-CI-Bot/" }) });
    const b = watch({ fetch: same.fetchStub, clock });
    expect(await b.svc.checkCompany(ctx.companyId)).toMatchObject({ answer: "visible", alerted: false });
    expect(b.raised).toEqual([]);
  });

  it("a rate limit, a server error or no answer is kept as unclear, never alerts, and is tried again the same day", async () => {
    const clock = { now: new Date("2026-12-17T08:00:00.000Z") };
    let code = 429;
    const { fetchStub } = stub({ "https://api.github.com/user": user("example-ci-bot"), "https://github.com/example-ci-bot": () => new Response(null, { status: code }) });
    const { svc, raised } = watch({ fetch: fetchStub, clock });
    expect(await svc.checkCompany(ctx.companyId)).toMatchObject({ answer: "unclear", alerted: false });
    code = 503;
    expect(await svc.checkCompany(ctx.companyId)).toMatchObject({ outcome: "checked", answer: "unclear" });
    code = 200;
    expect(await svc.checkCompany(ctx.companyId)).toMatchObject({ answer: "visible" });
    expect(raised).toEqual([]);
    const [row] = await rows();
    expect(row).toMatchObject({ answer: "visible", status: 200 });
  });

  it("makes no call without a second-account token, or while that token is paused", async () => {
    const clock = { now: new Date("2026-12-17T08:00:00.000Z") };
    const { seen, fetchStub } = stub({});
    expect(await watch({ fetch: fetchStub, clock, token: null }).svc.checkCompany(ctx.companyId)).toMatchObject({ outcome: "skipped" });
    expect(await watch({ fetch: fetchStub, clock, paused: true }).svc.checkCompany(ctx.companyId)).toMatchObject({ outcome: "skipped" });
    expect(seen).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  it("a renamed account is looked up again before an alert, so a new name that answers is not called hidden", async () => {
    const clock = { now: new Date("2026-12-17T08:00:00.000Z") };
    let login = "old-name";
    let oldPage = 200;
    const { fetchStub } = stub({
      "https://api.github.com/user": () => user(login)(),
      "https://github.com/old-name": () => new Response(null, { status: oldPage }),
      "https://github.com/new-name": status(200),
    });
    const { svc, raised } = watch({ fetch: fetchStub, clock });
    expect(await svc.checkCompany(ctx.companyId)).toMatchObject({ login: "old-name", answer: "visible" });

    // The next day the account has been renamed: its old page is gone, but the token says the new name, and that page is there.
    login = "new-name";
    oldPage = 404;
    clock.now = new Date("2026-12-18T08:00:00.000Z");
    expect(await svc.checkCompany(ctx.companyId)).toMatchObject({ login: "new-name", answer: "visible", alerted: false });
    expect(raised).toEqual([]);
  });

  it("the daily prune keeps the last 90 days of answers, at most 90 rows a company, and removes the rest", async () => {
    const now = new Date("2026-12-17T12:00:00.000Z");
    const day = (ago: number) => new Date(now.getTime() - ago * DAY_MS).toISOString().slice(0, 10);
    const values = Array.from({ length: 100 }, (_, ago) => ({
      companyId: ctx.companyId,
      day: day(ago),
      login: "example-ci-bot",
      answer: "visible",
      status: 200,
      checkedAt: new Date(now.getTime() - ago * DAY_MS),
    }));
    await ctx.db.insert(githubAccountChecks).values(values);
    expect(await rows()).toHaveLength(100);

    const calls = githubCallsService(ctx.db, { now: () => now });
    const res = await calls.prune({ now });
    expect(res.accountDeleted).toBe(10);
    const left = await rows();
    expect(left).toHaveLength(90);
    expect(left[0]!.day).toBe(day(89));
    expect(left.at(-1)!.day).toBe(day(0));

    // Pruning again the same day changes nothing.
    expect((await calls.prune({ now })).accountDeleted).toBe(0);
    expect(await rows()).toHaveLength(90);
  });
});
