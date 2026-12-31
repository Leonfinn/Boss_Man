// BOS-3724: the migration that gives a notification row its reminder count carries every existing row over: none lost,
// none doubled, each at 0 reminders and unchanged otherwise. The test reads the committed SQL (found by its name, because
// the merge gate may renumber it), takes the two columns off, seeds rows for open cards as the live server has them, and runs
// the file against them.
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { companies, decisions, notifications } from "../src/db/schema.js";

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../drizzle");
const file = readdirSync(dir).find((f) => f.endsWith("_notification_reminders.sql"));

let db: Awaited<ReturnType<typeof openPglite>>["db"];
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db, close } = await openPglite());
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false });
  await built.app.close();
});
afterEach(async () => {
  await close();
});

describe("the notification reminders migration (BOS-3724)", () => {
  it("is committed under its name", () => {
    expect(file, "no drizzle/*_notification_reminders.sql").toBeDefined();
  });

  it("carries existing rows for open cards over: none lost or doubled, each at no reminders", async () => {
    const [company] = await db.insert(companies).values({ name: "Co" }).returning();
    const cards = await db
      .insert(decisions)
      .values([
        { companyId: company!.id, kind: "question", question: "Ship the beta?", options: ["Yes", "No"], recommendedOption: "Yes", context: { type: "question" } },
        { companyId: company!.id, kind: "question", question: "Disk is full.", options: ["Got it"], recommendedOption: "Got it", context: { type: "question" } },
        { companyId: company!.id, kind: "question", question: "Add the secrets?", options: ["Done", "Not yet"], recommendedOption: "Done", context: { type: "question" } },
      ])
      .returning();
    // As the server was before: no reminder or push-attempt columns.
    await db.execute(sql`ALTER TABLE "notifications" DROP COLUMN "reminded_count"`);
    await db.execute(sql`ALTER TABLE "notifications" DROP COLUMN "reminded_at"`);
    await db.execute(sql`ALTER TABLE "notifications" DROP COLUMN "push_attempted_at"`);
    const read = new Date(Date.now() - 60_000);
    const ids = [] as string[];
    for (const [i, d] of cards.entries()) {
      const res = await db.execute(sql`INSERT INTO "notifications" ("company_id", "requested", "level", "title", "body", "link", "decision_id", "read_at") VALUES (${company!.id}, 'ask', 'ask', ${`Co needs a decision ${i}`}, ${d.question}, '#/decisions', ${d.id}, ${i === 2 ? read.toISOString() : null}) RETURNING "id"`);
      ids.push((res as unknown as { rows: Array<{ id: string }> }).rows[0]!.id);
    }

    for (const statement of readFileSync(path.join(dir, file!), "utf8").split("--> statement-breakpoint")) if (statement.trim()) await db.execute(sql.raw(statement));

    const rows = await db.select().from(notifications).where(eq(notifications.companyId, company!.id));
    expect(rows.map((r) => r.id).sort()).toEqual([...ids].sort());
    expect(rows.every((r) => r.remindedCount === 0 && r.remindedAt === null && r.pushAttemptedAt === null)).toBe(true);
    // Each card still has exactly one row, with its read mark as it was.
    for (const d of cards) expect(rows.filter((r) => r.decisionId === d.id)).toHaveLength(1);
    expect(rows.find((r) => r.decisionId === cards[2]!.id)!.readAt?.toISOString()).toBe(read.toISOString());
    expect(rows.find((r) => r.decisionId === cards[0]!.id)!.readAt).toBeNull();
  });
});
