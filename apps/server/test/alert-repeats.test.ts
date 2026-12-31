// BOS-4788: an answered alert card must not silence its problem for good. Every alert kind either raises again or is
// listed here as silent on purpose.
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { agents, decisions, fundingSources, quotaSamples, runs } from "../src/db/schema.js";
import { ALERT_KIND_NAMES, ALERT_KINDS, type AlertKindRow } from "../src/services/alert-kinds.js";
import { makeApp, signIn, type TestApp } from "./helpers.js";

let t: TestApp | undefined;
afterEach(async () => {
  await t?.close();
  t = undefined;
});

async function setup() {
  t = await makeApp();
  const { cookie } = await signIn(t);
  const res = await t.app.inject({ method: "POST", url: "/api/companies", payload: { name: "App Co" }, headers: { cookie } });
  const companyId = (res.json() as { company: { id: string } }).company.id;
  const [ceo] = await t.db.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
  return { companyId, ceo: ceo!, db: t.db, alerts: t.alerts };
}

// The answer's time is moved back rather than the clock forward: the ladder runs on the real clock.
const answered = (db: TestApp["db"], id: string, agoMs: number) => db.update(decisions).set({ status: "answered", answer: "Got it", answeredAt: new Date(Date.now() - agoMs) }).where(eq(decisions.id, id));

const HOUR = 60 * 60_000;
/** Silent for good once answered. Adding a kind here is a choice to never tell anyone about that cause again. */
const ONCE_EVER = ["cost_repair_held", "spend_reconcile", "stalled_run", "unproven_cause"];

describe("an answered alert (BOS-4788)", () => {
  it("is silent for good only for the kinds listed on purpose", () => {
    const once = ALERT_KIND_NAMES.filter((k) => (ALERT_KINDS[k] as AlertKindRow).repeat === "once");
    expect(once.sort()).toEqual(ONCE_EVER);
  });

  it("raises again for every other kind after its quiet time, and not before", async () => {
    const c = await setup();
    for (const kind of ALERT_KIND_NAMES) {
      const raise = () => c.alerts.raise({ companyId: c.companyId, kind, question: `made-up ${kind}`, dedupeKey: `table:${kind}` });
      const first = await raise();
      expect(first, `${kind} raises`).not.toBeNull();
      const quiet = (ALERT_KINDS[kind] as AlertKindRow).repeat ?? 24 * HOUR;
      const wait = quiet === "once" ? 400 * 24 * HOUR : quiet;
      if (quiet !== "once") {
        await answered(c.db, first!.id, wait - 60_000);
        expect(await raise(), `${kind} stays quiet just inside its time`).toBeNull();
      }
      await answered(c.db, first!.id, wait + 60_000);
      const again = await raise();
      if (quiet === "once") expect(again, `${kind} stays silent`).toBeNull();
      else expect(again?.id, `${kind} raises again`).toEqual(expect.any(String));
    }
  }, 120_000);

  const cleanRun = async (c: Awaited<ReturnType<typeof setup>>) => {
    const start = new Date(Date.now() + 1000);
    await c.db.insert(runs).values({ id: randomUUID(), companyId: c.companyId, agentId: c.ceo.id, startedAt: start, endedAt: start, outcome: "success" });
  };

  it("raises again at once when code saw the problem clear", async () => {
    const c = await setup();
    const raise = () => c.alerts.raise({ companyId: c.companyId, kind: "no_serving_source", question: "made-up source", about: [c.ceo.id], dedupeKey: `alert:source:${c.ceo.id}` });
    const first = (await raise())!;
    await answered(c.db, first.id, 0);
    await c.alerts.sweep();
    expect(await raise()).toBeNull();
    await cleanRun(c);
    await c.alerts.sweep();
    expect(await raise()).not.toBeNull();
  });

  it("keeps an account limit card quiet for the day even while the figures show room", async () => {
    const c = await setup();
    const [source] = await c.db.insert(fundingSources).values({ name: "Claude Max", kind: "subscription", provider: "anthropic" }).returning();
    await c.db.insert(quotaSamples).values({ fundingSourceId: source!.id, window: "five_hour", utilization: 0.2, resetsAt: new Date(Date.now() + 6 * HOUR), observedAt: new Date() });
    const raise = () => c.alerts.raise({ companyId: c.companyId, kind: "account_limit", question: "made-up refusal", cause: { account: { fundingSourceId: source!.id, name: "Claude Max" }, agents: [c.ceo.id] } });
    const first = (await raise())!;
    await answered(c.db, first.id, 0);
    await c.alerts.sweep();
    expect(await raise()).toBeNull();
    await answered(c.db, first.id, 24 * HOUR + 60_000);
    expect(await raise()).not.toBeNull();
  });

  it.each(["self_wake", "chain_loop", "ticketless_limit"] as const)("keeps %s quiet for its hour even after a clean run by the looping agent", async (kind) => {
    const c = await setup();
    const raise = () => c.alerts.raise({ companyId: c.companyId, kind, question: "made-up loop", about: [c.ceo.id], dedupeKey: `alert:loop:${c.ceo.id}` });
    const first = (await raise())!;
    await answered(c.db, first.id, 0);
    await cleanRun(c);
    await c.alerts.sweep();
    expect(await raise()).toBeNull();
    await answered(c.db, first.id, HOUR + 60_000);
    expect(await raise()).not.toBeNull();
  });
});

// A card inserted directly with a key of its own goes silent after its answer unless something frees the key.
describe("cards raised without the ladder (BOS-4788)", () => {
  /** Each file that inserts a keyed card, and why an answered one can't silence a returning problem. */
  const KNOWN: Record<string, string> = {
    "services/alert-ladder.ts": "freed by releaseAnsweredKey after the kind's quiet time",
    "services/chat-report-back.ts": "one key per close of a ticket",
    "services/data-health.ts": "freed by releaseAnsweredKey, and at once when seen clear",
    "services/decisions.ts": "owner to-dos and fix cards are freed by releaseAnsweredKey; merge cards are freed when answered",
    "services/deploy-wait.ts": "one key per hold and deadline",
    "services/deploys.ts": "the one direct insert has no key",
    "services/disk.ts": "low space is freed when answered or clear; the size notices have one key per day",
    "services/feature-portal.ts": "on purpose: asked once per feature",
    "services/fence-default.ts": "freed when the episode ends; the old-default question is asked once on purpose",
    "services/goal-check.ts": "on purpose: asked once per feature",
    "services/instruction-reviews.ts": "one key per review; a later change to the files opens a new review",
    "services/loop-guards.ts": "direct inserts run only with no alert hook; the app always sets one",
    "services/maintenance.ts": "one key per hold and deadline",
    "services/retro.ts": "on purpose: asked once per lesson or change",
    "services/review-common.ts": "merge cards are freed when answered",
    "services/review-ctx.ts": "the carried-changes card is freed by releaseAnsweredKey",
    "services/review-rounds.ts":"on purpose: asked once per lesson",
    "services/runners.ts": "one key per cap, so a new cap warns again",
    "services/scheduler.ts": "ticket cap and unassigned are freed; budget and project cap keys name the period and limit",
    "services/self-deploy.ts": "one key per target and commit",
    "services/setup-readback.ts": "one key per answered card",
    "services/signoff.ts": "one key per sign-off round",
    "services/sweeps.ts": "stale blockers are freed when answered; the catch-up summary is sent once on purpose",
    "services/work-kind-settings.ts": "freed by releaseAnsweredKey after the quiet time; runner-need-unknown is also freed when seen clear",
  };

  it("are all accounted for", () => {
    const dir = join(import.meta.dirname, "../src");
    const found = readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts"))
      .filter((f) => {
        const src = readFileSync(join(dir, f), "utf8");
        return /insert\(decisions\)/.test(src) && /dedupeKey/.test(src);
      })
      .sort();
    expect(found).toEqual(Object.keys(KNOWN).sort());
  });
});
