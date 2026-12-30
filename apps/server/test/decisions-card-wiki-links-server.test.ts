// BOS-4167: the Decisions screen's answered and closed rows render a card's text as words, so the server cuts
// those rows to length only after turning links into their words. These tests use the server's own one-line
// report card (two pages, over 300 characters): a raw cut at 300 or 600 would land inside a page address.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, decisions, ticketMessages, watchdogActions } from "../src/db/schema.js";
import { closeOldReportCards, REPORT_CARD_DAYS } from "../src/services/chat-report-back.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { REPORT_TITLE, REPORT_TITLE_2, reportCardFixture, reportCardQuestion } from "./helpers/report-card.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "Boss Man Co" })).json() as { company: { id: string } };
  return { app: built.app, db, close, req, companyId: company.id };
}

const noRawLink = (text: string) => expect(text).not.toMatch(/\]\(|#\/wiki\/|\[\[|\]\]/);

describe("BOS-4167: Decisions' answered and closed rows link words, never half an address", () => {
  it("the answered list cuts after linkWords, so a one-line report card stays whole words", async () => {
    ctx = await setup();
    const at = new Date();
    const question = await reportCardQuestion(ctx.db, ctx.companyId, at);
    expect(question.length).toBeGreaterThan(300);
    expect(question.split("\n")).toHaveLength(1);
    await ctx.db.insert(decisions).values({ companyId: ctx.companyId, kind: "question", question, options: ["Got it"], recommendedOption: "Got it", status: "answered", answer: "Got it", answeredAt: at, context: { type: "question" } });
    const r = (await ctx.req("GET", "/api/decisions/answered")).json() as { items: Array<{ question: string }> };
    const shown = r.items[0]!.question;
    expect(shown).toContain(REPORT_TITLE);
    expect(shown).toContain(REPORT_TITLE_2);
    noRawLink(shown);
  });

  it("recently advised cuts advised, settled, withdrawn and alert-resolved rows to words, never half an address", async () => {
    ctx = await setup();
    const at = new Date();
    const question = await reportCardQuestion(ctx.db, ctx.companyId, at);
    expect(question.length).toBeGreaterThan(300);
    const base = { companyId: ctx.companyId, kind: "question" as const, question, options: ["Got it"], recommendedOption: "Got it" };
    const [advised, settled, withdrawn, resolved] = await ctx.db
      .insert(decisions)
      .values([
        { ...base, status: "answered", answer: "Got it", answeredAt: at, context: { type: "question", advice: { state: "handled", at: at.toISOString() } } },
        { ...base, status: "answered", answer: "Got it", answeredAt: at, context: { type: "question", settled: { name: "Casey", note: "Closed.", at: at.toISOString() } } },
        { ...base, status: "withdrawn", answer: null, answeredAt: at, context: { type: "question", withdrawn: { by: "ceo", at: at.toISOString(), note: "No longer needed." } } },
        { ...base, status: "answered", answer: "Got it", answeredAt: at, context: { type: "question" } },
      ])
      .returning({ id: decisions.id });
    await ctx.db.insert(watchdogActions).values({ companyId: ctx.companyId, kind: "alert_resolved", reason: "Settled by the team.", after: { decisionId: resolved!.id } });
    const items = (await ctx.req("GET", "/api/decisions/advised")).json() as Array<{ id: string; question: string }>;
    for (const id of [advised!.id, settled!.id, withdrawn!.id, resolved!.id]) {
      const row = items.find((i) => i.id === id);
      expect(row, `row ${id} is listed`).toBeTruthy();
      expect(row!.question).toContain(REPORT_TITLE);
      expect(row!.question).toContain(REPORT_TITLE_2);
      noRawLink(row!.question);
    }
  });

  it("answering the real report card posts whole words on its ticket, never half a wiki address", async () => {
    ctx = await setup();
    const at = new Date();
    const { id, ticketId, question } = await reportCardFixture(ctx.db, ctx.companyId, at);
    expect(question.length).toBeGreaterThan(300);
    const res = await ctx.req("POST", `/api/decisions/${id}/answer`, { answer: "Got it" });
    expect(res.statusCode).toBe(200);
    const msgs = await ctx.db.select({ text: ticketMessages.text }).from(ticketMessages).where(eq(ticketMessages.ticketId, ticketId));
    const asked = msgs.map((m) => m.text).find((t) => t.includes("The card asked:"));
    expect(asked, "the answer is posted on the ticket").toBeTruthy();
    expect(asked).toContain(REPORT_TITLE);
    expect(asked).toContain(REPORT_TITLE_2);
    noRawLink(asked!);
  });

  it("a report card that closes itself after seven days logs whole words, never half a wiki address", async () => {
    ctx = await setup();
    const now = new Date();
    const at = new Date(now.getTime() - (REPORT_CARD_DAYS + 1) * 86_400_000);
    await reportCardFixture(ctx.db, ctx.companyId, at);
    expect(await closeOldReportCards(ctx.db, { now: () => now })).toBe(1);
    const rows = await ctx.db.select({ summary: activity.summary }).from(activity).where(and(eq(activity.companyId, ctx.companyId), eq(activity.kind, "decision_withdrawn")));
    const summary = rows.map((r) => r.summary).find((s) => s.includes(REPORT_TITLE));
    expect(summary, "the self-close activity row names the first page").toBeTruthy();
    expect(summary).toContain("by itself");
    noRawLink(summary!);
  });
});
