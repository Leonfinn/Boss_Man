// BOS-5076: the safety_kept_stopped migration decides whether an owner who already chose is asked again. Its backfill
// runs here over the states an earlier version left, followed by the sweeps that close what is already answered.
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { SandboxReport } from "@boss-man/shared";
import { openPglite } from "../src/db/client.js";
import { activity, companies, decisions, runners } from "../src/db/schema.js";
import { fenceDefaultSweep, guardHoldSweep } from "../src/services/fence-default.js";

const drizzle = new URL("../drizzle/", import.meta.url);
// Found by name: the merge gate may renumber it.
const file = readdirSync(drizzle).find((f) => f.endsWith("_safety_kept_stopped.sql"))!;
const UPDATES = readFileSync(new URL(file, drizzle), "utf8")
  .split("--> statement-breakpoint")
  .filter((s) => /^UPDATE /m.test(s));

const broken: SandboxReport = { landlockAbi: 0, errno: null, level: "unavailable", missing: [], userns: false, probe: false, guard: { state: "absent", reason: "connected to the gateway", errno: null, ms: 3 }, platform: { kernel: "6.1.0-test", dockerVersion: "27.0.1", osType: "linux" } };

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

const FEATURES = [
  {
    feature: "fence",
    keep: "Owner chose to keep agents stopped until the fence works",
    without: ["Owner chose to run agents without the fence: this company's runner can't fence agents", "Owner set the agent fence to off"],
    at: (c: typeof companies.$inferSelect) => c.fenceKeptStoppedAt,
  },
  {
    feature: "guard",
    keep: "Owner chose to keep agents stopped until the network guard is proven",
    without: ["Owner chose to run agents without the network guard on this runner"],
    at: (c: typeof companies.$inferSelect) => c.guardKeptStoppedAt,
  },
];

describe("migration safety_kept_stopped: earlier answers", () => {
  for (const f of FEATURES) {
    it(`keeps only a latest 'Keep agents stopped' for the ${f.feature}, and its old card is closed`, async () => {
      const opened = await openPglite();
      close = opened.close;
      const { db } = opened;
      const raised = Date.now() - 3_600_000;
      const company = async (name: string, card: { status: "open" | "answered"; answer?: string } | null, choices: string[] = []) => {
        const [co] = await db.insert(companies).values({ name }).returning();
        await db.insert(runners).values({ companyId: co!.id, tokenHash: name, sandbox: broken, sandboxCheckedAt: new Date() });
        if (card) await db.insert(decisions).values({ companyId: co!.id, kind: "question", tier: "owner", question: "An old card in one paragraph.", recommendedOption: "Keep agents stopped", dedupeKey: `${f.feature}-unavailable:${co!.id}`, createdAt: new Date(raised), ...card });
        for (const [i, summary] of choices.entries()) await db.insert(activity).values({ companyId: co!.id, kind: "settings", summary, at: new Date(raised + (i + 1) * 60_000) });
        return co!.id;
      };
      const kept = {
        answeredKeep: await company("answered keep", { status: "answered", answer: "Keep agents stopped" }),
        openKeep: await company("open, keep last", { status: "open" }, [...f.without, f.keep]),
      };
      const asked = {
        answeredOther: await company("answered run", { status: "answered", answer: "Something else" }),
        openWithout: await company("open, run without last", { status: "open" }, [f.keep, f.without[0]!]),
        openUnanswered: await company("open, no choice", { status: "open" }),
        noCard: await company("no card", null),
      };

      for (const s of UPDATES) await db.execute(sql.raw(s));
      const marked = async (id: string) => !!f.at((await db.select().from(companies).where(eq(companies.id, id)))[0]!);
      for (const id of Object.values(kept)) expect(await marked(id)).toBe(true);
      for (const id of Object.values(asked)) expect(await marked(id)).toBe(false);

      await fenceDefaultSweep(db, new Date());
      await guardHoldSweep(db, new Date());
      const openCards = async (id: string) => (await db.select().from(decisions).where(eq(decisions.companyId, id))).filter((d) => d.status === "open" && d.dedupeKey === `${f.feature}-unavailable:${id}`).length;
      for (const id of Object.values(kept)) expect(await openCards(id)).toBe(0);
      expect(await openCards(asked.openWithout)).toBe(1);
      expect(await openCards(asked.openUnanswered)).toBe(1);
      for (const id of Object.values(kept)) expect(await marked(id)).toBe(true);
    });
  }
});
