// BOS-3701: a funding source the provider refused for a usage limit is "used up" until its reset. On 4-5 Dec 721 runs
// started on one used-up Claude account and failed at once, and five "no verdict" alerts blamed the reviewers. These tests
// replay that: after the first refusal no run starts on the account until the reset, one alert names the account and the
// reset, held wakes start (spread out) at the reset, agents with an account that has room keep running, and the stall and
// no-verdict sweeps name the account, not the agent.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq, like, or } from "drizzle-orm";
import type { RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, companies, decisions, failureSignatures, fundingSources, quotaSamples, reviewRequests, runners, runs, tickets, wakes } from "../src/db/schema.js";
import { REVIEW_REASON } from "../src/services/scheduler.js";
import { agentProcessExitedError, isAgentProcessExitedError } from "@boss-man/shared";
import { heldWords, MAX_PROBE_MS, parseLimitReset, PROBE_MS, probeGapMs, recordUsedUp, spreadOffsetMs, SPREAD_MS, USED_UP_PREFIX, usedUpLimit, usedUpView, windowCapMs } from "../src/services/account-used-up.js";

const START = new Date("2026-11-14T15:00:00Z"); // a Saturday
const RESET = new Date("2026-11-16T15:00:00Z"); // Monday 15:00 UTC, as the refusal below states it
const REFUSAL = "Claude Max: You've hit your weekly limit · resets Nov 16, 3pm (UTC)";
const MIN = 60_000;
const TOKEN = ["sk-ant-oat01", "MadeUpTestTokenNotReal0123456789abcdef"].join("-");

describe("parseLimitReset: the reset time a refusal states", () => {
  const at = new Date("2026-11-14T15:00:00Z");
  it("reads a month, day and time, in the zone given (UTC when none is)", () => {
    expect(parseLimitReset(REFUSAL, at)?.toISOString()).toBe(RESET.toISOString());
    expect(parseLimitReset("You've hit your weekly limit · resets Nov 16, 3pm", at)?.toISOString()).toBe(RESET.toISOString());
    // Europe/London is UTC+0 in December and UTC+1 in July.
    expect(parseLimitReset("weekly limit · resets Dec 6, 2pm (Europe/London)", new Date("2026-12-05T12:00:00Z"))?.toISOString()).toBe("2026-12-06T14:00:00.000Z");
    expect(parseLimitReset("weekly limit · resets Jul 6 at 2:30pm (Europe/London)", new Date("2026-07-05T12:00:00Z"))?.toISOString()).toBe("2026-07-06T13:30:00.000Z");
  });
  it("reads a time alone as the next one to come, a 24-hour time, an epoch, a relative time, and Codex's Try again at/on forms", () => {
    expect(parseLimitReset("5-hour limit reached · resets 3pm", new Date("2026-11-14T16:00:00Z"))?.toISOString()).toBe("2026-11-15T15:00:00.000Z");
    expect(parseLimitReset("session limit · resets 17:30 (UTC)", at)?.toISOString()).toBe("2026-11-14T17:30:00.000Z");
    expect(parseLimitReset(`Claude AI usage limit reached|${at.getTime() / 1000 + 7200}`, at)?.toISOString()).toBe("2026-11-14T17:00:00.000Z");
    expect(parseLimitReset("weekly usage limit reached, try again in 2h 30m", at)?.toISOString()).toBe("2026-11-14T17:30:00.000Z");
    // BOS-4886: real Codex usage_limit_reached emits "You’ve hit your usage limit. Try again at 7:09 PM."
    // and on a later day includes an ordinal day and year, e.g. "Try again at Dec 29th, 2026 8:19 PM."
    expect(
      parseLimitReset(
        "The ChatGPT plan hit its usage limit, so work on it is paused until the limit resets (Boss Man never switches to a paid key by itself). You’ve hit your usage limit. Try again at 7:09 PM.",
        at,
      )?.toISOString(),
    ).toBe("2026-11-14T19:09:00.000Z");
    const decAt = new Date("2026-12-28T18:19:00Z");
    expect(parseLimitReset("You’ve hit your usage limit. Try again at Dec 29th, 2026 8:19 PM.", decAt)?.toISOString()).toBe("2026-12-29T20:19:00.000Z");
    expect(parseLimitReset("You’ve hit your usage limit. Try again at Jan 1st, 2027 6:19 PM.", decAt)?.toISOString()).toBe("2027-01-01T18:19:00.000Z");
    expect(parseLimitReset("You’ve hit your usage limit. Try again at Jan 2nd, 2027 12:05 AM.", decAt)?.toISOString()).toBe("2027-01-02T00:05:00.000Z");
    expect(parseLimitReset("You’ve hit your usage limit. Try again at Jan 3rd, 2027 12:00 PM.", decAt)?.toISOString()).toBe("2027-01-03T12:00:00.000Z");
    expect(parseLimitReset("You’ve hit your usage limit. Try again at 8:19 PM on Dec 29th, 2026.", decAt)?.toISOString()).toBe("2026-12-29T20:19:00.000Z");
    expect(parseLimitReset("You’ve hit your usage limit. Try again on Nov 16, 7:09 PM.", at)?.toISOString()).toBe("2026-11-16T19:09:00.000Z");
    expect(parseLimitReset("You’ve hit your usage limit. Try again at 7:09 PM on Nov 16.", at)?.toISOString()).toBe("2026-11-16T19:09:00.000Z");
  });
  it("gives null rather than a guess", () => {
    expect(parseLimitReset("You've hit your weekly limit · resets later", at)).toBeNull();
    expect(parseLimitReset("weekly limit · resets 14", at)).toBeNull();
    expect(parseLimitReset("weekly limit · resets 3pm (Mars/Olympus)", at)).toBeNull();
    // More than 8 days ahead: no provider window is that long.
    expect(parseLimitReset("weekly limit · resets Dec 30, 3pm", at)).toBeNull();
    expect(parseLimitReset("You've hit your weekly limit", at)).toBeNull();
  });
});

describe("usedUpLimit: which refusals use an account up", () => {
  it("a weekly, 5-hour or usage limit does; a login, key, credit or short rate limit does not", () => {
    expect(usedUpLimit("error: Claude Max: You've hit your weekly limit")).toEqual({ window: "the weekly limit" });
    expect(usedUpLimit("error: 5-hour limit reached · resets 3pm")).toEqual({ window: "the 5-hour limit" });
    expect(usedUpLimit("error: Ollama Cloud: weekly usage limit reached")).not.toBeNull();
    expect(usedUpLimit("error: Rate limit exceeded, retry in 10s")).toBeNull();
    expect(usedUpLimit("error: Invalid API key")).toBeNull();
    expect(usedUpLimit("error: Your credit balance is too low")).toBeNull();
    expect(usedUpLimit("error: tests failed")).toBeNull();
    expect(usedUpLimit(null)).toBeNull();
  });
});

// BOS-3741: the agent's own session may write into the stderr that ends a dead process's error text, so the hold never
// takes a reset from it; and a reset longer than the window the refusal names is not believed either.
const STDERR_FORM = (tail: string) => `error: ${agentProcessExitedError(1, tail)}`;
const WEEK_AHEAD = "You've hit your weekly limit · resets Nov 21, 3pm (UTC)"; // 7 days ahead of START: a believable weekly reset

describe("the dead-process error form (BOS-3741, BOS-4036)", () => {
  it("is the exact words the runner has always sent, plus signal and memory-kill forms, found with or without 'error: '", () => {
    expect(agentProcessExitedError(1, "boom\n")).toBe("The agent process exited (code 1). boom");
    expect(agentProcessExitedError(null, "")).toBe("The agent process exited (code null).");
    expect(agentProcessExitedError(null, "", { signal: "SIGKILL" })).toBe("The agent process exited (killed by SIGKILL).");
    expect(agentProcessExitedError(null, "boom", { signal: "SIGTERM" })).toBe("The agent process exited (killed by SIGTERM). boom");
    const oom = agentProcessExitedError(null, "", { signal: "SIGKILL", oomKill: { agentPeakBytes: 18 * 1024 ** 3, childrenPeakBytes: 512 * 1024 ** 2 } });
    expect(oom).toBe("The agent process was killed for memory (killed by SIGKILL), after using up to 18.0 GB itself and up to 0.5 GB in the programs it started.");
    expect(isAgentProcessExitedError("error: The agent process exited (code 137). x")).toBe(true);
    expect(isAgentProcessExitedError("The agent process exited (code 0). x")).toBe(true);
    expect(isAgentProcessExitedError("error: The agent process exited (killed by SIGKILL). weekly limit resets tomorrow")).toBe(true);
    expect(isAgentProcessExitedError(`error: ${oom} weekly limit resets tomorrow`)).toBe(true);
    // A refusal that merely mentions it is the provider's, not the process's.
    expect(isAgentProcessExitedError("Claude Max: weekly limit · the agent process exited (code 1)")).toBe(false);
    expect(isAgentProcessExitedError(`error: ${REFUSAL}`)).toBe(false);
    expect(isAgentProcessExitedError(null)).toBe(false);
  });
});

describe("windowCapMs: the longest reset a refusal's window allows", () => {
  it("is 5 hours for a 5-hour or session limit, 7 days for the weekly one, none for a window that is not named", () => {
    expect(windowCapMs("the 5-hour limit", "x")).toBe(5 * 3_600_000);
    expect(windowCapMs("the five-hour limit", "x")).toBe(5 * 3_600_000);
    expect(windowCapMs("the limit reached", "Session limit reached ∙ resets 3pm")).toBe(5 * 3_600_000);
    expect(windowCapMs("the weekly limit", "x")).toBe(7 * 24 * 3_600_000);
    expect(windowCapMs("the usage limit", "usage limit reached")).toBeNull();
  });
});

describe("probeGapMs: the gap grows when no reset time is given (BOS-4630)", () => {
  const HOUR = 60 * MIN;
  it("tries at 30 min, 1 h, 2 h, 4 h, 8 h, then every 12 h when each try comes on time", () => {
    let t = START.getTime();
    const gaps: number[] = [];
    for (let i = 0; i < 8; i++) {
      const gap = probeGapMs(START, new Date(t));
      gaps.push(gap / HOUR);
      t += gap;
    }
    expect(gaps).toEqual([0.5, 1, 2, 4, 8, 12, 12, 12]);
  });

  it("a monthly limit with no reset time now costs 6 refused runs on day one and 2 a day after, not 48 a day", () => {
    // The first refusal, then each try on the schedule; BOS-3702 counted 16 on Ollama in the 10-11 Dec period.
    let t = START.getTime();
    const tries = [t];
    while (t < START.getTime() + 3 * 24 * HOUR) tries.push((t += probeGapMs(START, new Date(t))));
    const inDay = (d: number) => tries.filter((x) => x >= START.getTime() + d * 24 * HOUR && x < START.getTime() + (d + 1) * 24 * HOUR).length;
    expect([inDay(0), inDay(1), inDay(2)]).toEqual([6, 2, 2]);
  });

  it("starts at 30 minutes with no period start, and never goes past 12 hours", () => {
    expect(probeGapMs(null, START)).toBe(PROBE_MS);
    expect(probeGapMs(START, new Date(START.getTime() - HOUR))).toBe(PROBE_MS);
    expect(probeGapMs(START, new Date(START.getTime() + 40 * 24 * HOUR))).toBe(MAX_PROBE_MS);
  });
});

describe("recordUsedUp: what a refusal may set (BOS-3741)", () => {
  const at = START;
  const noReal = async () => {
    throw new Error("the account's real reset must not be read for a stderr-only limit");
  };
  const held = async (c: NonNullable<typeof ctx>) => (await c.db.select().from(fundingSources).where(eq(fundingSources.id, c.source.id)))[0]!;

  it("a limit with a reset found only in a dead process's stderr gets the 30-minute probe, not that reset (and not the account's real one)", async () => {
    const c = (ctx = await setup());
    const forged = STDERR_FORM(`weekly limit reached · resets Nov 21, 3pm (UTC)`);
    const result = await recordUsedUp(c.db, { fundingSourceId: c.source.id, text: forged, at }, noReal);
    expect(result).toMatchObject({ known: false });
    expect(result!.until.toISOString()).toBe(new Date(at.getTime() + PROBE_MS).toISOString());
    expect(await held(c)).toMatchObject({ usedUpResetKnown: false, usedUpWindow: "the weekly limit" });
    // The same text as the provider's own refusal is believed, exactly as before.
    const own = await recordUsedUp(c.db, { fundingSourceId: c.source.id, text: `error: Claude Max: ${WEEK_AHEAD}`, at });
    expect(own).toMatchObject({ known: true });
    expect(own!.until.toISOString()).toBe("2026-11-21T15:00:00.000Z");
  });

  it("a stderr form with a relative or epoch reset is treated the same way", async () => {
    const c = (ctx = await setup());
    for (const tail of ["5-hour limit reached, try again in 2h 30m", `usage limit reached|${at.getTime() / 1000 + 7200}`]) {
      const r = await recordUsedUp(c.db, { fundingSourceId: c.source.id, text: STDERR_FORM(tail), at }, noReal);
      expect(r).toMatchObject({ known: false });
      expect(r!.until.getTime()).toBe(at.getTime() + PROBE_MS);
    }
  });

  it("a stderr form never shortens or replaces a reset the provider gave for the same period", async () => {
    const c = (ctx = await setup());
    await recordUsedUp(c.db, { fundingSourceId: c.source.id, text: `error: ${REFUSAL}`, at });
    const later = new Date(at.getTime() + 5 * MIN);
    const r = await recordUsedUp(c.db, { fundingSourceId: c.source.id, text: STDERR_FORM("weekly limit · resets Nov 15, 3pm (UTC)"), at: later }, noReal);
    expect(r).toMatchObject({ known: true, newPeriod: false });
    expect(r!.until.toISOString()).toBe(RESET.toISOString());
  });

  it("a stderr text that names no limit still holds nothing", async () => {
    const c = (ctx = await setup());
    expect(await recordUsedUp(c.db, { fundingSourceId: c.source.id, text: STDERR_FORM("Segmentation fault"), at }, noReal)).toBeNull();
    expect((await held(c)).usedUpUntil).toBeNull();
  });

  it("a reset further off than its window is not believed: the probe goes ahead instead", async () => {
    const c = (ctx = await setup());
    const cases: Array<[string, boolean, number]> = [
      // [the refusal, believed?, hours from START]
      ["Claude Max: 5-hour limit reached · resets in 2h 30m", true, 2.5],
      ["Claude Max: 5-hour limit reached · resets in 5h", true, 5],
      ["Claude Max: 5-hour limit reached · resets in 6h", false, 0],
      ["Claude Max: 5-hour limit reached · resets Nov 21, 3pm (UTC)", false, 0],
      ["Claude Max: Session limit reached · resets 3pm (UTC)", false, 0], // the next 3pm is 24 hours ahead
      ["Claude Max: You've hit your weekly limit · resets Nov 21, 3pm (UTC)", true, 168],
      ["Claude Max: You've hit your weekly limit · resets Nov 22, 3pm (UTC)", false, 0], // 8 days: inside the old ceiling, past the week
    ];
    for (const [text, believed, hours] of cases) {
      await c.db.update(fundingSources).set({ usedUpUntil: null, usedUpSince: null, usedUpResetKnown: false }).where(eq(fundingSources.id, c.source.id));
      const r = await recordUsedUp(c.db, { fundingSourceId: c.source.id, text: `error: ${text}`, at });
      expect({ text, known: r!.known }).toEqual({ text, known: believed });
      expect(r!.until.getTime() - at.getTime()).toBe(believed ? hours * 3_600_000 : PROBE_MS);
    }
  });

  it("an over-long reset falls back to the account's own real reading when it has one", async () => {
    const c = (ctx = await setup());
    const real = new Date(at.getTime() + 2 * 3_600_000);
    const r = await recordUsedUp(c.db, { fundingSourceId: c.source.id, text: "error: Claude Max: 5-hour limit reached · resets Nov 21, 3pm (UTC)", at }, async () => real);
    expect(r).toMatchObject({ known: true });
    expect(r!.until.toISOString()).toBe(real.toISOString());
  });
});

describe("usedUpView: the hold, the spread after the reset and the probe", () => {
  const held = { usedUpUntil: RESET, usedUpSince: START, usedUpResetKnown: true };
  const wake = { id: "5b0f8a52-7a0e-4a3e-9d55-0c2b8f3f6a11", statusReason: `${USED_UP_PREFIX} waiting for Claude Max to reset at Mon 16 Nov 15:00 UTC` };
  it("holds until the reset, then each held wake at its own place in a 10-minute spread; a new wake goes at once", () => {
    expect(usedUpView(held, new Date(RESET.getTime() - MIN), wake)).toMatchObject({ state: "held", until: RESET });
    const end = RESET.getTime() + spreadOffsetMs(wake.id);
    if (end > RESET.getTime()) expect(usedUpView(held, RESET, wake)).toMatchObject({ state: "held", resetAt: RESET });
    expect(usedUpView(held, new Date(end), wake)).toEqual({ state: "free" });
    expect(usedUpView(held, RESET, { id: wake.id, statusReason: null })).toEqual({ state: "free" });
  });
  it("with no reset known, the probe time passing lets a probe through; never used up is free", () => {
    expect(usedUpView({ ...held, usedUpResetKnown: false }, RESET)).toEqual({ state: "probe" });
    expect(usedUpView({ usedUpUntil: null, usedUpSince: null, usedUpResetKnown: false }, RESET)).toEqual({ state: "free" });
  });
  it("spreads wakes across the 10 minutes", () => {
    const offsets = ["a1", "b2", "c3", "d4", "e5", "f6"].map((x) => spreadOffsetMs(`0000000${x}-0000-4000-8000-000000000000`));
    for (const o of offsets) expect(o >= 0 && o < SPREAD_MS).toBe(true);
    expect(new Set(offsets).size).toBeGreaterThan(3);
  });
});

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  ctx?.release();
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup(opts: { secondAccount?: boolean; defaultLogin?: boolean } = {}) {
  const { db, close } = await openPglite();
  const clock = { t: new Date(START) };
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", now: () => new Date(clock.t) });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const [runnerRow] = await db.select().from(runners).where(eq(runners.id, reg.runnerId));
  const commands: Extract<RunnerCommand, { type: "run.start" }>[] = [];
  // `line.up` false: the runner still counts as connected but nothing sent to it arrives.
  const line = { up: true };
  const connect = () =>
    built.runners.connect(reg.runnerId, (c) => {
      if (!line.up) return false;
      if (c.type === "run.start") commands.push(c);
      return true;
    });
  let disconnect = connect();
  const release = () => disconnect();
  const reconnect = () => {
    disconnect = connect();
  };
  let seq = 0;
  const endRun = (runId: string, error: string | null) => built.runners.ingest(runnerRow!, { seq: ++seq, at: clock.t.toISOString(), event: { type: "run.ended", runId, stopReason: error ? null : "end_turn", error } });
  const source = (await req("POST", "/api/funding-sources", { name: "Claude Max", kind: "subscription", provider: "anthropic" })).json() as { id: string };
  let second: { id: string } | null = null;
  if (opts.secondAccount) {
    // The owner's ranked list (BOS-383): Claude Max first, Claude Max 2 (with its own login) as the fallback.
    const secretId = (await req("POST", "/api/secrets", { name: "Claude two", kind: "claude_oauth_token", value: TOKEN })).json().secret.id as string;
    second = (await req("POST", "/api/funding-sources", { name: "Claude Max 2", kind: "subscription", provider: "anthropic", secretId, fallbackRank: 2 })).json() as { id: string };
    await db.update(fundingSources).set({ fallbackRank: 1 }).where(eq(fundingSources.id, source.id));
  }
  const hire = async (name: string) => (await req("POST", `/api/companies/${company.id}/agents`, { name })).json() as { id: string };
  const rex = await hire("Rex");
  const rod = await hire("Rod");
  // The built-in Wiki Maintainer is paid from the plan too (BOS-3586): the company's POST /api/companies ran before the
  // source existed, so POST /api/funding-sources linked it when Claude Max was added.
  const [wiki] = await db.select().from(agents).where(and(eq(agents.companyId, company.id), eq(agents.duty, "wiki")));
  // With defaultLogin, no "Paid from" account: the agents run on the company's default login (BOS-3730).
  for (const a of opts.defaultLogin ? [ceo, rex, rod, wiki!] : [ceo, rex, rod]) await db.update(agents).set({ fundingSourceId: opts.defaultLogin ? null : source.id }).where(eq(agents.id, a.id));
  const tick = async () => {
    await built.scheduler.slow();
    return built.scheduler.tick();
  };
  const accountCards = () => db.select().from(decisions).where(and(eq(decisions.companyId, company.id), like(decisions.question, opts.defaultLogin ? "%default Claude login%" : "%Claude Max%")));
  return { ...built, db, close, req, company, ceo, rex, rod, wiki: wiki!, source, second, commands, endRun, tick, clock, release, reconnect, line, accountCards };
}

/** Polls until `check` returns true, with a deadline (no fixed sleep: GitHub's runners are several times slower). */
async function waitUntil(what: string, check: () => Promise<boolean>, deadlineMs = 30_000) {
  const end = Date.now() + deadlineMs;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** The CEO's review run starts and the account refuses it; waits for the account's card. */
async function firstRefusal(c: NonNullable<typeof ctx>, error = REFUSAL) {
  await c.scheduler.wake({ agentId: c.ceo.id, reason: REVIEW_REASON, note: "Review BOS-1" });
  await c.tick();
  const run = c.commands.at(-1)!;
  await c.endRun(run.runId, error);
  await waitUntil("the used-up account's card", async () => (await c.accountCards()).length === 1);
  return run;
}

const heldUsedUp = (c: NonNullable<typeof ctx>) => c.db.select().from(wakes).where(and(eq(wakes.status, "deferred"), like(wakes.statusReason, `${USED_UP_PREFIX}%`)));

describe("a used-up account (BOS-3701)", () => {
  it("1. replaying 50 weekly-limit refusals: after the first no run starts on it until the reset, and one alert names the account and the reset", { timeout: 120_000 }, async () => {
    const c = (ctx = await setup());
    await c.db.insert(agents).values({ companyId: c.company.id, name: "Gone Away", role: "worker", agentKind: "claude", fundingSourceId: c.source.id, paused: true, retiredAt: new Date() } as never);
    await firstRefusal(c);
    expect(c.commands).toHaveLength(1);
    const [src] = await c.db.select().from(fundingSources).where(eq(fundingSources.id, c.source.id));
    expect(src).toMatchObject({ usedUpUntil: RESET, usedUpResetKnown: true, usedUpWindow: "the weekly limit" });

    // 49 more runs that were already going on the account end on the same refusal, as on 4-5 Dec.
    const team = [c.ceo, c.rex, c.rod];
    for (let i = 0; i < 49; i++) {
      const [run] = await c.db.insert(runs).values({ companyId: c.company.id, agentId: team[i % 3]!.id, fundingSourceId: c.source.id, startedAt: new Date(START.getTime() - MIN) }).returning();
      await c.endRun(run!.id, REFUSAL);
      await c.usedUp.afterRun(run!.id);
    }
    await waitUntil("all 50 refusals handled", async () => (await c.db.select().from(failureSignatures)).length === 50);

    // And every kind of wake for the three agents, including reviews and alerts that skip the "nearly used up" hold.
    for (const a of team) for (const reason of [REVIEW_REASON, "alert", "nudge"]) await c.scheduler.wake({ agentId: a.id, reason, note: `${reason} for ${a.id}` });
    c.clock.t = new Date(START.getTime() + 2 * 3_600_000); // past BOS-463's made-up hour, still before the reset
    await c.tick();
    await c.tick();
    expect(c.commands).toHaveLength(1);
    const held = await heldUsedUp(c);
    expect(held.length).toBeGreaterThanOrEqual(3);
    for (const w of held) {
      expect(w.statusReason).toBe(`${USED_UP_PREFIX} waiting for Claude Max to reset at Mon 16 Nov 15:00 UTC`);
      expect(w.notBefore?.toISOString()).toBe(RESET.toISOString());
    }

    // Exactly one alert names the account, and it says when it resets and how many agents wait.
    const cards = await c.accountCards();
    expect(cards).toHaveLength(1);
    // Four agents are paid from Claude Max: the CEO, Rex, Rod, and the built-in Wiki Maintainer (BOS-3586 links it to the plan).
    expect(c.wiki.fundingSourceId).toBe(c.source.id);
    expect(cards[0]!.question).toContain("Claude Max is used up until Mon 16 Nov 15:00 UTC. 4 agents are waiting.");
    // The CEO is paid from the same account with nothing to fall back on, so no source has room for it: the owner gets it.
    expect((cards[0]!.context as { decisionsKind?: string }).decisionsKind).toBe("alert:account_used_up_owner");
    expect(cards[0]!.tier).toBe("owner");
  });

  it("2. a held wake starts at the reset, spread out, on the same account", async () => {
    const c = (ctx = await setup());
    await firstRefusal(c);
    for (const a of [c.ceo, c.rex, c.rod]) await c.scheduler.wake({ agentId: a.id, reason: "nudge", note: "carry on" });
    await c.tick();
    expect(await heldUsedUp(c)).toHaveLength(3);

    c.clock.t = new Date(RESET.getTime() - MIN);
    await c.tick();
    expect(c.commands).toHaveLength(1);

    // At the reset each held wake takes its own place in the spread instead of all starting at once.
    c.clock.t = new Date(RESET.getTime() + 1);
    await c.tick();
    const spread = (await heldUsedUp(c)).map((w) => w.notBefore!.getTime());
    for (const at of spread) expect(at >= RESET.getTime() && at < RESET.getTime() + SPREAD_MS).toBe(true);

    c.clock.t = new Date(RESET.getTime() + SPREAD_MS);
    await c.tick();
    expect(c.commands.length).toBeGreaterThan(1);
    const [started] = await c.db.select().from(runs).where(eq(runs.id, c.commands.at(-1)!.runId));
    expect(started!.fundingSourceId).toBe(c.source.id);
  });

  it("1b. a run that ends with made-up limit wording in its dead process's stderr holds its account for one probe, not until the reset it names (BOS-3741)", async () => {
    const c = (ctx = await setup());
    // Eight days of reset in the wording an agent steered by hostile text could leave on stderr.
    await firstRefusal(c, STDERR_FORM("Claude Max: You've hit your weekly limit · resets Nov 22, 3pm (UTC)"));
    const [src] = await c.db.select().from(fundingSources).where(eq(fundingSources.id, c.source.id));
    expect(src).toMatchObject({ usedUpResetKnown: false, usedUpWindow: "the weekly limit" });
    expect(src!.usedUpUntil!.getTime()).toBe(START.getTime() + PROBE_MS);
    for (const a of [c.rex, c.rod]) await c.scheduler.wake({ agentId: a.id, reason: "nudge", note: "carry on" });
    await c.tick();
    expect(c.commands).toHaveLength(1);
    expect((await heldUsedUp(c))[0]!.statusReason).toContain("no reset time given");
    // The probe time comes, one wake tries the account, and a clean run ends the hold: nothing waits for days.
    c.clock.t = new Date(START.getTime() + PROBE_MS + MIN);
    await c.tick();
    expect(c.commands).toHaveLength(2);
  });

  it("2b. an agent whose ranked list has an account with room keeps running there", async () => {
    const c = (ctx = await setup({ secondAccount: true }));
    const first = await firstRefusal(c);
    const [r1] = await c.db.select().from(runs).where(eq(runs.id, first.runId));
    expect(r1!.fundingSourceId).toBe(c.source.id);
    await c.scheduler.wake({ agentId: c.rex.id, reason: REVIEW_REASON, note: "Review BOS-2" });
    await c.tick();
    // Rex's review runs on Claude Max 2 (the CEO may also start, on the card, also on Claude Max 2).
    const [r2] = await c.db.select().from(runs).where(eq(runs.agentId, c.rex.id));
    expect(r2!.fundingSourceId).toBe(c.second!.id);
    const after = await c.db.select().from(runs).where(and(eq(runs.fundingSourceId, c.source.id)));
    expect(after).toHaveLength(1); // nothing else started on the used-up account
    expect(await heldUsedUp(c)).toHaveLength(0);
    // The CEO has room on Claude Max 2 too, so the one card goes to the CEO, not the owner.
    const [card] = await c.accountCards();
    expect((card!.context as { decisionsKind?: string }).decisionsKind).toBe("alert:account_used_up");
    expect(card!.question).toContain("Claude Max is used up until Mon 16 Nov 15:00 UTC. No agents are waiting");
  });

  it("2c. with no reset time given, one wake per account tries after 30 minutes, and a clean run ends the hold", async () => {
    const c = (ctx = await setup());
    await firstRefusal(c, "Claude Max: You've hit your weekly limit");
    for (const a of [c.rex, c.rod]) await c.scheduler.wake({ agentId: a.id, reason: "nudge", note: "carry on" });
    await c.tick();
    expect(c.commands).toHaveLength(1);
    expect((await heldUsedUp(c))[0]!.statusReason).toContain("no reset time given");

    c.clock.t = new Date(START.getTime() + PROBE_MS + MIN);
    await c.tick();
    expect(c.commands).toHaveLength(2); // the probe: one wake, not one per agent
    const [src] = await c.db.select().from(fundingSources).where(eq(fundingSources.id, c.source.id));
    // BOS-4630: the next try waits the time since the period began plus 30 minutes (31 + 30), not a fixed 30.
    expect(src!.usedUpUntil!.getTime()).toBe(c.clock.t.getTime() + PROBE_MS + MIN + PROBE_MS);

    // The probe works: the hold ends and the other wakes start within the spread. BOS-3730: not at the end of BOS-463's
    // made-up "full" hour from the refusal (START + 60 min), which held routine work until then before.
    await c.endRun(c.commands.at(-1)!.runId, null);
    await waitUntil("the hold to end", async () => (await c.db.select().from(fundingSources).where(eq(fundingSources.id, c.source.id)))[0]!.usedUpSince === null);
    c.clock.t = new Date(START.getTime() + PROBE_MS + MIN + SPREAD_MS);
    expect(c.clock.t.getTime()).toBeLessThan(START.getTime() + 60 * MIN);
    await c.tick();
    // The other two held wakes: the agent the probe didn't take, and the CEO's refused review, put back by BOS-1438.
    expect(c.commands).toHaveLength(4);
    expect(await heldUsedUp(c)).toHaveLength(0);
  });

  it("2e. with no reset time given, a refused probe doubles the gap to the next one, and the held wakes say when (BOS-4630)", async () => {
    const c = (ctx = await setup());
    await firstRefusal(c, "Claude Max: You've hit your weekly limit");
    for (const a of [c.rex, c.rod]) await c.scheduler.wake({ agentId: a.id, reason: "nudge", note: "carry on" });
    await c.tick();
    expect(c.commands).toHaveLength(1);
    const read = async () => (await c.db.select().from(fundingSources).where(eq(fundingSources.id, c.source.id)))[0]!;

    // The first probe, 30 minutes in, is refused too: the next try is an hour after it, not 30 minutes.
    c.clock.t = new Date(START.getTime() + PROBE_MS);
    await c.tick();
    expect(c.commands).toHaveLength(2);
    const probeAt = c.clock.t.getTime();
    await c.endRun(c.commands.at(-1)!.runId, "Claude Max: You've hit your weekly limit");
    await waitUntil("the refused probe to be recorded", async () => (await read()).usedUpUntil!.getTime() > probeAt + PROBE_MS);
    const src = await read();
    expect(src.usedUpUntil!.getTime()).toBe(probeAt + 60 * MIN);
    expect(src.usedUpSince!.getTime()).toBe(START.getTime()); // the same period: still one alert
    expect(await c.accountCards()).toHaveLength(1);

    // Half an hour on, where the old fixed gap would have tried again, nothing starts, and a held wake names the real time.
    c.clock.t = new Date(probeAt + 30 * MIN + 1);
    await c.tick();
    expect(c.commands).toHaveLength(2);
    expect((await heldUsedUp(c))[0]!.statusReason).toContain("Boss Man tries one run on it at Sat 14 Nov 16:30 UTC");

    // At the hour the second probe goes, and claiming it moves the next one 2 hours on (1.5 h into the period + 30 min).
    c.clock.t = new Date(probeAt + 60 * MIN);
    await c.tick();
    expect(c.commands).toHaveLength(3);
    expect((await read()).usedUpUntil!.getTime()).toBe(c.clock.t.getTime() + 2 * 60 * MIN);
  });

  it("2f. 24 hours of limit errors with no reset time start at most 6 runs on the account, and a clean run then ends the hold (BOS-4630)", async () => {
    const c = (ctx = await setup());
    await firstRefusal(c, "Claude Max: You've hit your weekly limit");
    for (const a of [c.rex, c.rod]) await c.scheduler.wake({ agentId: a.id, reason: "nudge", note: "carry on" });
    const onAccount = async () => (await c.db.select().from(runs).where(eq(runs.fundingSourceId, c.source.id))).length;
    const nextTry = async () => (await c.db.select().from(fundingSources).where(eq(fundingSources.id, c.source.id)))[0]!.usedUpUntil!;
    const ended = new Set<string>(c.commands.map((cmd) => cmd.runId));
    await c.tick();
    // For a day, a pass a minute before each next try (nothing may start) and one at it (one try starts); every try is
    // refused at once, as BOS-3702's monthly limit did.
    for (let at = await nextTry(); at.getTime() < START.getTime() + 24 * 60 * MIN; at = await nextTry()) {
      const startedBefore = c.commands.length;
      c.clock.t = new Date(at.getTime() - MIN);
      await c.tick();
      expect(c.commands.length).toBe(startedBefore);
      c.clock.t = at;
      await c.tick();
      const fresh = c.commands.filter((cmd) => !ended.has(cmd.runId));
      expect(fresh).toHaveLength(1);
      ended.add(fresh[0]!.runId);
      await c.endRun(fresh[0]!.runId, "Claude Max: You've hit your weekly limit");
      await waitUntil("the refusal to be recorded", async () => (await c.db.select().from(runs).where(eq(runs.id, fresh[0]!.runId)))[0]!.endedAt !== null);
    }
    // The first refusal plus tries at 30 min, 1.5 h, 3.5 h, 7.5 h and 15.5 h: 6, where the fixed 30-minute gap started 49.
    expect(await onAccount()).toBeLessThanOrEqual(6);
    expect(await onAccount()).toBeGreaterThanOrEqual(5);
    expect(await c.accountCards()).toHaveLength(1); // still one alert for the period

    // The next try (27.5 h in) runs cleanly: the hold ends as before.
    const src = (await c.db.select().from(fundingSources).where(eq(fundingSources.id, c.source.id)))[0]!;
    c.clock.t = new Date(src.usedUpUntil!.getTime());
    await c.tick();
    const probe = c.commands.at(-1)!;
    expect(ended.has(probe.runId)).toBe(false);
    await c.endRun(probe.runId, null);
    await waitUntil("the hold to end", async () => (await c.db.select().from(fundingSources).where(eq(fundingSources.id, c.source.id)))[0]!.usedUpSince === null);
  });

  it("2d. with two ranked accounts and no reset time given, probes the first account after 30 minutes even while the fallback is free (BOS-4283)", async () => {
    const c = (ctx = await setup({ secondAccount: true }));
    await c.db.update(fundingSources).set({ name: "Plan Alpha" }).where(eq(fundingSources.id, c.source.id));
    await c.db.update(fundingSources).set({ name: "Plan Beta" }).where(eq(fundingSources.id, c.second!.id));
    await c.scheduler.wake({ agentId: c.ceo.id, reason: REVIEW_REASON, note: "Review BOS-1" });
    await c.tick();
    const first = c.commands.at(-1)!;
    await c.endRun(first.runId, "Plan Alpha: You've hit your weekly limit");
    await waitUntil("usedUpUntil recorded", async () => (await c.db.select().from(fundingSources).where(eq(fundingSources.id, c.source.id)))[0]!.usedUpSince !== null);

    // Before the probe time, work falls back to Plan Beta.
    await c.scheduler.wake({ agentId: c.rex.id, reason: "nudge", note: "before probe" });
    await c.tick();
    const beforeProbe = c.commands.at(-1)!;
    const [rBefore] = await c.db.select().from(runs).where(eq(runs.id, beforeProbe.runId));
    expect(rBefore!.fundingSourceId).toBe(c.second!.id);
    await c.endRun(beforeProbe.runId, null);

    // Once the 30-minute probe time passes, one wake probes Plan Alpha even though Plan Beta is free,
    // and concurrent wakes still use Plan Beta rather than being held.
    c.clock.t = new Date(START.getTime() + PROBE_MS + MIN);
    const beforeProbeTick = c.commands.length;
    await c.scheduler.wake({ agentId: c.rex.id, reason: "nudge", note: "probe candidate 1" });
    await c.scheduler.wake({ agentId: c.rod.id, reason: "nudge", note: "probe candidate 2" });
    await c.tick();
    const launchedAtProbe = c.commands.slice(beforeProbeTick);
    expect(launchedAtProbe.length).toBeGreaterThanOrEqual(2);
    const probeRuns = await Promise.all(launchedAtProbe.map(async (cmd) => (await c.db.select().from(runs).where(eq(runs.id, cmd.runId)))[0]!));
    const onAlpha = probeRuns.filter((r) => r.fundingSourceId === c.source.id);
    const onBeta = probeRuns.filter((r) => r.fundingSourceId === c.second!.id);
    expect(onAlpha).toHaveLength(1);
    expect(onBeta.length).toBeGreaterThanOrEqual(1);

    // A clean probe ends the hold on Plan Alpha; once BOS-463's made-up 1-hour reading expires, runs return to Plan Alpha.
    for (const r of probeRuns) await c.endRun(r.id, null);
    await waitUntil("Plan Alpha hold cleared", async () => (await c.db.select().from(fundingSources).where(eq(fundingSources.id, c.source.id)))[0]!.usedUpSince === null);
    c.clock.t = new Date(START.getTime() + 61 * MIN + SPREAD_MS);
    await c.scheduler.wake({ agentId: c.rex.id, reason: "nudge", note: "back on alpha" });
    await c.tick();
    const [afterClear] = await c.db.select().from(runs).where(eq(runs.id, c.commands.at(-1)!.runId));
    expect(afterClear!.fundingSourceId).toBe(c.source.id);
  });

  it("3. stall and no-verdict alerts for a reviewer held this way name the account, not the reviewer", async () => {
    const c = (ctx = await setup());
    await firstRefusal(c);
    const project = (await c.req("POST", `/api/companies/${c.company.id}/projects`, { name: "Site" })).json() as { id: string };
    const t = (await c.req("POST", `/api/projects/${project.id}/tickets`, { title: "Needs review" })).json() as { id: string };
    await c.db.update(tickets).set({ assigneeAgentId: c.rod.id, systemState: "review" }).where(eq(tickets.id, t.id));
    c.clock.t = new Date(START.getTime() + 3 * 3_600_000);
    const asked = new Date(c.clock.t.getTime() - 3 * 60 * MIN);
    await c.db.insert(reviewRequests).values({ ticketId: t.id, kind: "code", reviewerAgentId: c.rex.id, round: 1, createdAt: asked });
    // Rex's review runs ended on the refusal, as the reviewers' did on 4-5 Dec, and he was woken about it 4 times.
    for (const ago of [170, 130, 90, 50]) {
      const [run] = await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.rex.id, fundingSourceId: c.source.id, startedAt: new Date(c.clock.t.getTime() - ago * MIN + MIN), endedAt: new Date(c.clock.t.getTime() - (ago - 1) * MIN), outcome: `error: ${REFUSAL}` }).returning();
      await c.db.insert(wakes).values({ companyId: c.company.id, agentId: c.rex.id, reason: REVIEW_REASON, status: "launched", runId: run!.id, note: `- ${t.id} "Needs review": x`, createdAt: new Date(c.clock.t.getTime() - ago * MIN) });
    }
    await c.sweeps.run();

    const blaming = await c.db.select().from(decisions).where(or(like(decisions.dedupeKey, "review-silent:%"), like(decisions.dedupeKey, "review-stall:%")));
    expect(blaming).toHaveLength(0);
    const cards = await c.accountCards();
    expect(cards).toHaveLength(1);
    const items =((cards[0]!.context as { items?: Array<{ question: string }> }).items ?? []).map((i) => i.question);
    expect(items).toContain(`"Needs review": its code review waits because Claude Max is used up until Mon 16 Nov 15:00 UTC.`);
    expect(JSON.stringify({ q: cards[0]!.question, items })).not.toContain("Rex");
    // Said once, however often the sweep runs.
    await c.sweeps.run();
    const again = ((await c.accountCards())[0]!.context as { items?: Array<{ question: string }> }).items ?? [];
    expect(again.filter((i) => i.question.includes("Needs review"))).toHaveLength(1);
  });
});

// BOS-4630, review round 1: with the grown gap a claimed try can cost 12 hours, so only a refusal may make the wait longer.
describe.each([
  { on: "a funding source", defaultLogin: false },
  { on: "the company's default login", defaultLogin: true },
])("a try that gets no answer, on $on (BOS-4630)", ({ defaultLogin }) => {
  const HOUR = 60 * MIN;
  const LIMIT = "Claude Max: You've hit your weekly limit";
  const hold = async (c: NonNullable<typeof ctx>) =>
    defaultLogin ? (await c.db.select().from(companies).where(eq(companies.id, c.company.id)))[0]! : (await c.db.select().from(fundingSources).where(eq(fundingSources.id, c.source.id)))[0]!;
  const at = (hours: number) => new Date(START.getTime() + hours * HOUR);

  /** Refused at 0, 0.5, 1.5, 3.5 and 7.5 hours, so the next try is due at 15.5 h and a claim there moves it to 27.5 h. */
  async function dueAt15h30() {
    const c = (ctx = await setup({ defaultLogin }));
    await firstRefusal(c, LIMIT);
    for (const h of [0.5, 1.5, 3.5, 7.5]) {
      c.clock.t = at(h);
      const before = c.commands.length;
      await wakeBoth(c); // on a default login a refused run's wake is not put back, so each try needs work of its own
      await c.tick();
      expect(c.commands).toHaveLength(before + 1);
      await c.endRun(c.commands.at(-1)!.runId, LIMIT);
    }
    expect((await hold(c)).usedUpUntil).toEqual(at(15.5));
    c.clock.t = at(15.5);
    await wakeBoth(c);
    return { c, before: c.commands.length };
  }
  const wakeBoth = async (c: NonNullable<typeof ctx>) => {
    for (const a of [c.rex, c.rod]) await c.scheduler.wake({ agentId: a.id, reason: "nudge", note: "carry on" });
  };

  it("runner offline when the try falls due: the try is not used up, and goes on the first pass once the runner is back", async () => {
    const { c, before } = await dueAt15h30();
    c.release();
    await c.tick();
    expect(c.commands).toHaveLength(before);
    expect((await hold(c)).usedUpUntil).toEqual(at(15.5));
    c.reconnect();
    c.clock.t = new Date(at(15.5).getTime() + MIN);
    await c.tick();
    expect(c.commands).toHaveLength(before + 1);
  });

  it("the start fails on the way to the runner: the claim is given back", async () => {
    const { c, before } = await dueAt15h30();
    c.line.up = false;
    await c.tick();
    expect(c.commands).toHaveLength(before);
    expect((await hold(c)).usedUpUntil).toEqual(at(15.5));
    c.line.up = true;
    await c.tick();
    expect(c.commands).toHaveLength(before + 1);
  });

  it.each(["cancelled", "lost: never started", "interrupted", "stopped: the run time limit", "error: The agent process exited (code 1). Segmentation fault"])("the try ends '%s': the next comes 30 minutes later, not 12 hours", async (outcome) => {
    const { c, before } = await dueAt15h30();
    await c.tick();
    expect(c.commands).toHaveLength(before + 1);
    expect((await hold(c)).usedUpUntil).toEqual(at(27.5));
    c.clock.t = at(15.6);
    await c.runners.endRun(c.commands.at(-1)!.runId, outcome, c.clock.t);
    expect(await hold(c)).toMatchObject({ usedUpUntil: at(16.1), usedUpSince: START });
    c.clock.t = at(16);
    await c.tick();
    expect(c.commands).toHaveLength(before + 1); // a floor of 30 minutes, so a restart loop can't start run after run
    c.clock.t = at(16.1);
    await c.tick();
    expect(c.commands).toHaveLength(before + 2);
    // A refusal still makes the wait longer.
    await c.endRun(c.commands.at(-1)!.runId, LIMIT);
    expect((await hold(c)).usedUpUntil).toEqual(at(28.1));
  });

  it("a cut-off run that was not the try leaves the next try where it is", async () => {
    const { c } = await dueAt15h30();
    await c.tick();
    c.clock.t = at(16);
    const [other] = await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.rod.id, fundingSourceId: defaultLogin ? null : c.source.id, startedAt: at(15.7) }).returning();
    await c.runners.endRun(other!.id, "cancelled", c.clock.t);
    expect((await hold(c)).usedUpUntil).toEqual(at(27.5));
  });

  it("the one open card always names the real next try, and a waiting review's line is not added again as it moves", async () => {
    const c = (ctx = await setup({ defaultLogin }));
    await firstRefusal(c, LIMIT);
    const card = async () => {
      const cards = await c.accountCards();
      expect(cards).toHaveLength(1);
      return { question: cards[0]!.question, items: ((cards[0]!.context as { items?: Array<{ question: string }> }).items ?? []).map((i) => i.question) };
    };
    expect((await card()).question).toContain("Boss Man tries one run on it at Sat 14 Nov 15:30 UTC and waits twice as long after each refused try");
    expect((await card()).question).toContain("press Run now on a held ticket in Ready or In progress");
    const noteReview = async () => {
      const held = (await c.usedUp.holdFor(c.rex.id))!;
      await c.usedUp.noteHeld(c.company.id, held, `"Needs review": its code review waits because ${heldWords(held)}.`);
    };
    await noteReview();
    for (const [h, next] of [[0.5, "Sat 14 Nov 16:30 UTC"], [1.5, "Sat 14 Nov 18:30 UTC"]] as const) {
      c.clock.t = at(h);
      await wakeBoth(c);
      await c.tick();
      expect((await card()).question).toContain(`tries one run on it at ${next}`); // moved by the claim, while the try runs
      await c.endRun(c.commands.at(-1)!.runId, LIMIT);
      await noteReview();
      const now = await card();
      expect(now.question).toContain(`tries one run on it at ${next}`);
      expect(now.items.filter((i) => i.includes("Needs review"))).toEqual([expect.stringContaining(`next tries it at ${next}`)]);
    }
  });
});

describe("a try shared by two companies (BOS-4630)", () => {
  it("a company whose runner is offline does not use up the try: the other company's wake takes it in the same pass", async () => {
    const c = (ctx = await setup());
    await firstRefusal(c, "Claude Max: You've hit your weekly limit");
    const other = (await c.req("POST", "/api/companies", { name: "Offline Co" })).json() as { company: { id: string }; ceo: { id: string } };
    await c.req("POST", `/api/companies/${other.company.id}/runner`); // registered, never connected
    await c.db.update(agents).set({ fundingSourceId: c.source.id }).where(eq(agents.id, other.ceo.id));
    c.clock.t = new Date(START.getTime() + PROBE_MS);
    await c.scheduler.wake({ agentId: other.ceo.id, reason: "nudge", note: "first in line", priority: 5 });
    await c.scheduler.wake({ agentId: c.rex.id, reason: "nudge", note: "carry on" });
    await c.tick();
    expect(c.commands).toHaveLength(2);
    expect(c.commands.at(-1)!.agentId).not.toBe(other.ceo.id);
  });
});

describe("BOS-3730: the company's default login, the probe and the owner's pass", () => {
  it("4. agents with no account are held when the default login's runs end on a weekly limit, and start again at the reset", async () => {
    const c = (ctx = await setup({ defaultLogin: true }));
    const first = await firstRefusal(c);
    const [r1] = await c.db.select().from(runs).where(eq(runs.id, first.runId));
    expect(r1!.fundingSourceId).toBeNull(); // the run used the company's default login
    const [co] = await c.db.select().from(companies).where(eq(companies.id, c.company.id));
    expect(co).toMatchObject({ usedUpUntil: RESET, usedUpResetKnown: true, usedUpWindow: "the weekly limit" });

    for (const a of [c.ceo, c.rex, c.rod]) for (const reason of [REVIEW_REASON, "nudge"]) await c.scheduler.wake({ agentId: a.id, reason, note: `${reason} for ${a.id}` });
    c.clock.t = new Date(START.getTime() + 2 * 3_600_000);
    await c.tick();
    await c.tick();
    expect(c.commands).toHaveLength(1);
    const held = await heldUsedUp(c);
    expect(held.length).toBeGreaterThanOrEqual(3);
    for (const w of held) expect(w.statusReason).toBe(`${USED_UP_PREFIX} waiting for App Co's default Claude login to reset at Mon 16 Nov 15:00 UTC`);
    const cards = await c.accountCards();
    expect(cards).toHaveLength(1);
    // 4: the CEO, Rex, Rod and the agent the new company starts with, all on the default login.
    expect(cards[0]!.question).toContain("App Co's default Claude login is used up until Mon 16 Nov 15:00 UTC. 4 agents are waiting.");

    // At the reset, spread out, they start again, still on the default login.
    c.clock.t = new Date(RESET.getTime() + SPREAD_MS);
    await c.tick();
    await c.tick();
    expect(c.commands.length).toBeGreaterThan(1);
    const [started] = await c.db.select().from(runs).where(eq(runs.id, c.commands.at(-1)!.runId));
    expect(started!.fundingSourceId).toBeNull();

    // A clean run on the login ends the hold and closes its card.
    await c.endRun(c.commands.at(-1)!.runId, null);
    await waitUntil("the default login's hold to end", async () => (await c.db.select().from(companies).where(eq(companies.id, c.company.id)))[0]!.usedUpSince === null);
    await c.sweeps.run();
    const [card] = await c.accountCards();
    expect(card!.status).not.toBe("open");
  });

  it("5. the probe's clean run ends BOS-463's made-up full reading, so routine work isn't held for the rest of its hour", async () => {
    const c = (ctx = await setup());
    await firstRefusal(c, "Claude Max: You've hit your weekly limit");
    const madeUp = () => c.db.select().from(quotaSamples).where(and(eq(quotaSamples.fundingSourceId, c.source.id), eq(quotaSamples.status, "rejected")));
    expect((await madeUp())[0]!.resetsAt!.getTime()).toBe(START.getTime() + 60 * MIN);
    await c.scheduler.wake({ agentId: c.rex.id, reason: "nudge", note: "carry on" });
    c.clock.t = new Date(START.getTime() + PROBE_MS + MIN);
    await c.tick();
    await c.endRun(c.commands.at(-1)!.runId, null); // the probe works
    await waitUntil("the made-up reading to end", async () => (await madeUp())[0]!.resetsAt!.getTime() === c.clock.t.getTime());
    // A routine wake now starts on the next pass, 29 minutes before the made-up hour would have ended.
    await c.scheduler.wake({ agentId: c.rod.id, reason: "nudge", note: "next job" });
    const before = c.commands.length;
    await c.tick();
    expect(c.commands.length).toBe(before + 1);
    const [run] = await c.db.select().from(runs).where(eq(runs.id, c.commands.at(-1)!.runId));
    expect(run!.agentId).toBe(c.rod.id);
  });

  it("6. Run now and Make Priority 1 on a held ticket start a run despite the used-up hold; its reviewers stay held", async () => {
    const c = (ctx = await setup());
    await firstRefusal(c);
    const project = (await c.req("POST", `/api/companies/${c.company.id}/projects`, { name: "Site" })).json() as { id: string };
    const mk = async (title: string) => {
      const t = (await c.req("POST", `/api/projects/${project.id}/tickets`, { title })).json() as { id: string };
      await c.db.update(tickets).set({ assigneeAgentId: c.rex.id, systemState: "in_progress" }).where(eq(tickets.id, t.id));
      await c.scheduler.wake({ agentId: c.rex.id, ticketId: t.id, reason: "nudge", note: `work on ${title}` });
      return t;
    };
    const one = await mk("Run now one");
    await c.tick();
    expect(c.commands).toHaveLength(1);
    expect((await heldUsedUp(c)).filter((w) => w.ticketId === one.id)).toHaveLength(1);

    // Run now: the ticket's wake starts at once, on the used-up account (the owner chose to try it).
    const res = await c.req("POST", `/api/tickets/${one.id}/run-now`);
    expect(res.statusCode).toBe(200);
    await waitUntil("Run now's run", async () => c.commands.length === 2);
    const [run] = await c.db.select().from(runs).where(eq(runs.id, c.commands.at(-1)!.runId));
    expect(run).toMatchObject({ ticketId: one.id, agentId: c.rex.id, fundingSourceId: c.source.id });
    // The account really is still used up: the run is refused too, which keeps the hold to the same reset.
    await c.endRun(run!.id, REFUSAL);
    await waitUntil("Run now's refusal to be handled", async () => (await c.db.select().from(runs).where(eq(runs.id, run!.id)))[0]!.endedAt !== null);
    expect((await c.db.select().from(fundingSources).where(eq(fundingSources.id, c.source.id)))[0]!.usedUpUntil).toEqual(RESET);

    // Make Priority 1: the assignee's held wake starts on the next pass; a reviewer's wake on the same ticket stays held.
    const two = await mk("Priority one");
    await c.scheduler.wake({ agentId: c.rod.id, ticketId: two.id, reason: REVIEW_REASON, note: `Review ${two.id}` });
    await c.tick();
    const n = c.commands.length;
    const patched = await c.req("PATCH", `/api/tickets/${two.id}`, { urgent: true });
    expect(patched.statusCode).toBe(200);
    await c.tick();
    const started = await c.db.select().from(runs).where(eq(runs.ticketId, two.id));
    expect(started.map((r) => r.agentId)).toEqual([c.rex.id]);
    expect(c.commands.length).toBe(n + 1);
    expect((await heldUsedUp(c)).filter((w) => w.agentId === c.rod.id && w.ticketId === two.id)).toHaveLength(1);
  });
});
