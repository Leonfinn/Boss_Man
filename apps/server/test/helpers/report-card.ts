// BOS-4167: the server's own one-line "is done" report card for a ticket with two wiki pages. Its raw text is over
// 300 characters, so tests of every plain-text cut path use the real shape (no blank line before "The report:", which
// the server never writes).
import { eq } from "drizzle-orm";
import type { Db } from "../../src/db/client.js";
import { decisions, projects, tickets, wikiPages } from "../../src/db/schema.js";
import { raiseReportCard } from "../../src/services/chat-report-back.js";

export const REPORT_SLUG = "engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes";
export const REPORT_SLUG_2 = "engineering/architecture/cock-ups-answer-3-dec-2026";
export const REPORT_TITLE = "Where the 253 GB on the data disk goes";
export const REPORT_TITLE_2 = "Cock-ups answer, 3 Dec 2026";

/** Raises a real report card through the server's builder and leaves it open, with its ticket and question. */
export async function reportCardFixture(db: Db, companyId: string, at: Date): Promise<{ id: string; ticketId: string; question: string }> {
  const [project] = await db.insert(projects).values({ companyId, name: "Report project" }).returning();
  const [ticket] = await db
    .insert(tickets)
    .values({
      companyId,
      projectId: project!.id,
      title: REPORT_TITLE,
      systemState: "done",
      outcome: "completed",
      noCode: true,
      reportInChatAt: at,
      stateChangedAt: at,
    })
    .returning();
  await db.insert(wikiPages).values([
    { companyId, slug: REPORT_SLUG, title: REPORT_TITLE, body: "The report.", ticketId: ticket!.id },
    { companyId, slug: REPORT_SLUG_2, title: REPORT_TITLE_2, body: "The notes.", ticketId: ticket!.id },
  ]);
  const [id] = await raiseReportCard(db, ticket!.id, at);
  if (!id) throw new Error("report card was not raised");
  const [card] = await db.select().from(decisions).where(eq(decisions.id, id));
  return { id, ticketId: ticket!.id, question: card!.question };
}

/** Raises a real report card through the server's builder and returns its question, then removes that card. */
export async function reportCardQuestion(db: Db, companyId: string, at: Date): Promise<string> {
  const { id, question } = await reportCardFixture(db, companyId, at);
  await db.delete(decisions).where(eq(decisions.id, id));
  return question;
}
