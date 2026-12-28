// BOS-2555: when the owner answers a card that asked them for information (a log, a screenshot, a value), the result and the
// next step reach them where they are (a chat line and a feed flag), without them asking; and if no result comes within 30
// minutes, the CEO is woken to post it.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RunnerCommand } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, decisions, notifications, ownerChatMessages, runs, tickets, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import {
  answerReceivedLine,
  ceoResultNote,
  FOLLOW_HOURS,
  infoAskOf,
  INFO_ASK_MINUTES,
  isInterimReply,
  mirrorLaterReply,
  noteResultReported,
  ownContentOf,
  reportBackNote,
  resultWaitingFlag,
  resultWaitingLine,
} from "../src/services/owner-result.js";
import { notificationsService } from "../src/services/notifications.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const dev = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Dougal" })).json() as { id: string };
  const project = (await req("POST", `/api/companies/${company.id}/projects`, { name: "Customer app" })).json() as { id: string };
  const reg = (await req("POST", `/api/companies/${company.id}/runner`)).json() as { runnerId: string };
  const sent: RunnerCommand[] = [];
  built.runners.connect(reg.runnerId, (c) => (sent.push(c), true));
  const ticket = (title: string) => db.insert(tickets).values({ companyId: company.id, projectId: project.id, title, systemState: "in_progress", assigneeAgentId: dev.id, stateNote: "Working on it.", stateNoteAt: new Date() }).returning().then((r) => r[0]!);
  const card = async (t: { id: string }, question: string) =>
    (
      await db
        .insert(decisions)
        .values({ companyId: company.id, kind: "question", question, options: ["Sent it"], recommendedOption: "Sent it", raisedByAgentId: dev.id, tier: "owner", context: { type: "question", ticketId: t.id } })
        .returning()
    )[0]!;
  const chatLines = async () => (await req("GET", `/api/companies/${company.id}/chat`)).json().items as Array<{ role: string; text: string }>;
  const flags = () => db.select().from(notifications).where(eq(notifications.companyId, company.id));
  /** The owner's feed, as the server's own notify would send it (no phone, no fetch). */
  const notify = (n: { companyId: string | null; agentId?: string | null; level: "note" | "flag" | "page" | "ask"; title: string; body?: string | null; link: string }) => notificationsService(db, { reveal: () => Promise.resolve(null) }).notify(n);
  const dueCount = async (id: string) => (await db.select().from(decisions).where(eq(decisions.id, id)))[0]!.infoAskDueAt;
  return { ...built, db, req, company, ceo, dev, project, sent, ticket, card, chatLines, flags, notify, dueCount };
}

describe("which cards ask the owner for information", () => {
  const base = { kind: "question" as const, context: { type: "question" } };
  it("a pasted log, a screenshot or a value is one", () => {
    expect(infoAskOf({ ...base, question: "Please paste the deploy log from the failed update." })).not.toBeNull();
    expect(infoAskOf({ ...base, question: "Can you send me a screenshot of the Settings page?" })).not.toBeNull();
    expect(infoAskOf({ ...base, question: "What does the terminal show when you run it?" })).not.toBeNull();
    expect(infoAskOf({ ...base, question: "Reply with the commit hash you see on the Updates page." })).not.toBeNull();
  });
  it("an approval, a choice, or a card with steps for the owner is not", () => {
    expect(infoAskOf({ ...base, question: "Shall I deploy the fix now?" })).toBeNull();
    expect(infoAskOf({ ...base, question: "Which do you prefer: blue or green?" })).toBeNull();
    expect(infoAskOf({ ...base, question: "Please send me a screenshot", context: { type: "question", ownerMustDo: true, steps: ["Open the app"] } })).toBeNull();
    expect(infoAskOf({ ...base, kind: "permission", question: "Please paste the log" })).toBeNull();
  });
  it("a plain question about what the product does is not a request for information", () => {
    expect(infoAskOf({ ...base, question: "What do you show on the dashboard?" })).toBeNull();
    expect(infoAskOf({ ...base, question: "What should the settings page say?" })).toBeNull();
  });
});

describe("BOS-2593: which answers carry the owner's own content", () => {
  const pic = "![shot](/api/ticket-images/0b7e3f4a-1c2d-4e5f-8a9b-0c1d2e3f4a5b)";
  const steps = { kind: "question" as const, raisedByAgentId: "a1", options: ["Done", "Not now"], context: { type: "question", ownerMustDo: true, steps: ["Open it", "Press Publish"] } };
  it("a picture, a note, or words beyond the buttons count, on a steps card too", () => {
    expect(ownContentOf(steps, `Done ${pic}`, { custom: true })).toContain("picture");
    expect(ownContentOf(steps, "Done", { note: `see ${pic}` })).toContain("picture");
    expect(ownContentOf(steps, "Done", { note: "step 4 showed an error" })).toContain("note");
    expect(ownContentOf(steps, "I think step 4 failed", { custom: true })).toContain("own words");
  });
  it("a button press, a blank note, or a typed copy of an option does not", () => {
    expect(ownContentOf(steps, "Done", {})).toBeNull();
    expect(ownContentOf(steps, "Done", { note: "  \n " })).toBeNull();
    expect(ownContentOf(steps, " Not now ", { custom: true })).toBeNull();
  });
  it("a permission card, a card Boss Man raised itself, or another card type is left out", () => {
    expect(ownContentOf({ ...steps, kind: "permission", context: { type: "permission" } }, "Allow", { note: "only this once" })).toBeNull();
    expect(ownContentOf({ ...steps, raisedByAgentId: null }, "Done", { note: "step 4 failed" })).toBeNull();
    expect(ownContentOf({ ...steps, context: { type: "rule_proposal" } }, "Add it", { note: "but narrower" })).toBeNull();
  });
});

describe("the exact words the owner and the CEO read", () => {
  const ticketId = "11111111-2222-4333-8444-555555555555";
  const question = "Please paste the deploy log from the failed update.";

  it("answerReceivedLine names the raiser and the question, and adds the ticket link only when there is one", () => {
    const line = answerReceivedLine("Dougal", question, ticketId);
    expect(line).toContain("Dougal");
    expect(line).toContain(question);
    expect(line).toContain(`Ticket: #/tickets/${ticketId}`);
    expect(answerReceivedLine("Dougal", question, null)).not.toContain("#/tickets/");
    // BOS-3243 (settled fact who-is-acting): the answer is with the raiser; no run backs "is looking at it" yet.
    expect(line).toContain("It is with Dougal, and the result");
    expect(line).not.toMatch(/looking at/);
  });

  it("answerReceivedLine squashes a long question with newlines and repeated spaces to one 120-character line", () => {
    const messy = `${"Please paste the log. ".repeat(10)}\n\n   more   detail`;
    const squashed = messy.replace(/\s+/g, " ").trim().slice(0, 120);
    const line = answerReceivedLine("Dougal", messy, null);
    expect(squashed.length).toBe(120);
    expect(line).toContain(`"${squashed}"`);
    expect(line).not.toContain("\n");
    expect(line).not.toContain(messy.replace(/\s+/g, " ").trim().slice(0, 121));
  });

  it("reportBackNote uses the ref when given, else the ticket id, names both reply tools, and cuts the question to 200", () => {
    const withRef = reportBackNote({ ownerVoice: "The owner", question, ticketId, ref: "APP-42" });
    expect(withRef).toContain("(APP-42)");
    expect(withRef).not.toContain(ticketId);
    expect(withRef).toContain("notAnAsk");
    expect(withRef).toContain("closesOwnerLoop");
    expect(reportBackNote({ ownerVoice: "The owner", question, ticketId, ref: null })).toContain(ticketId);
    const long = "x ".repeat(300);
    const cut = long.replace(/\s+/g, " ").trim().slice(0, 200);
    expect(cut.length).toBe(200);
    expect(reportBackNote({ ownerVoice: "The owner", question: long, ticketId, ref: null })).toContain(`"${cut}"`);
  });

  it("resultWaitingLine names the raiser and the CEO, and adds the ticket link only with a ticket", () => {
    const line = resultWaitingLine("Dougal", "Rex", question, ticketId);
    expect(line).toContain("Dougal");
    expect(line).toContain("Rex");
    expect(line).toContain(question);
    expect(line).toContain(`Ticket: #/tickets/${ticketId}`);
    expect(resultWaitingLine("Dougal", "Rex", question, null)).not.toContain("#/tickets/");
  });

  it("resultWaitingFlag names both, cuts the title to 60 characters, and links to the ticket or the notifications", () => {
    const long = "a ".repeat(100);
    const cut = long.replace(/\s+/g, " ").trim().slice(0, 60);
    const flag = resultWaitingFlag("Dougal", "Rex", long, ticketId);
    expect(cut.length).toBe(60);
    expect(flag.title).toBe(`No result yet on "${cut}"`);
    expect(flag.body).toContain("Dougal");
    expect(flag.body).toContain("Rex");
    expect(flag.link).toBe(`#/tickets/${ticketId}`);
    expect(resultWaitingFlag("Dougal", "Rex", question, null).link).toBe("#/notifications");
  });

  it("ceoResultNote points at the ticket and keeps the follow-hours line when there is a ticket", () => {
    const note = ceoResultNote({ ownerVoice: "The owner", raiser: "Dougal", question, answer: "It showed a stale image.", ticketId, ref: "APP-42", received: true });
    expect(note).toContain(`#/tickets/${ticketId}`);
    expect(note).toContain(`For the next ${FOLLOW_HOURS} hours`);
    expect(note).toContain("what they sent is on the ticket's conversation");
  });

  it("ceoResultNote says to ask the raiser, and drops the follow-hours line and the ticket-only aside, without a ticket", () => {
    const note = ceoResultNote({ ownerVoice: "The owner", raiser: "Dougal", question, answer: "It showed a stale image.", ticketId: null, ref: null, received: true });
    expect(note).toContain("ask Dougal");
    expect(note).not.toContain(`For the next ${FOLLOW_HOURS} hours`);
    expect(note).not.toContain("what they sent is on the ticket's conversation");
    expect(note).not.toContain("#/tickets/");
  });

  it("ceoResultNote shows the ticket aside only when the answer was received, and cuts the answer to 300", () => {
    const long = "b ".repeat(400);
    const cut = long.replace(/\s+/g, " ").trim().slice(0, 300);
    expect(cut.length).toBe(300);
    const notReceived = ceoResultNote({ ownerVoice: "The owner", raiser: "Dougal", question, answer: long, ticketId, ref: null, received: false });
    expect(notReceived).toContain(`Their answer: ${cut}`);
    expect(notReceived).not.toContain("what they sent is on the ticket's conversation");
    expect(ceoResultNote({ ownerVoice: "The owner", raiser: "Dougal", question, answer: long, ticketId, ref: null, received: true })).toContain("what they sent is on the ticket's conversation");
  });

  it("BOS-4167: a card question naming a wiki page reads as the page title, never raw or cut-off link markup", () => {
    const company = "8c7f803d-8266-4cae-b17b-79e289142018";
    const link = `[Where the 253 GB on the data disk goes](#/wiki/${company}/engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes)`;
    const long = `Please read ${link} and reply with what you find on the disk today.`;
    const lines = [
      answerReceivedLine("Dougal", long, ticketId),
      resultWaitingLine("Dougal", "Rex", long, ticketId),
      resultWaitingFlag("Dougal", "Rex", long, ticketId).title,
      ceoResultNote({ ownerVoice: "The owner", raiser: "Dougal", question: long, answer: "Done", ticketId, ref: "APP-42", received: true }),
    ];
    for (const line of lines) {
      expect(line).toContain("Where the 253 GB on the data disk goes");
      expect(line).not.toContain("](#/wiki/");
      expect(line).not.toContain("engineering/bos-3455");
    }
  });

  it("isInterimReply treats 'still working' notes as interim, in any case, and a real result as not", () => {
    expect(isInterimReply("Still checking the signatures.")).toBe(true);
    expect(isInterimReply("BACK SHORTLY")).toBe(true);
    expect(isInterimReply("We will report back once the build finishes.")).toBe(true);
    expect(isInterimReply("The update finished; press Restart.")).toBe(false);
  });
});

describe("BOS-2555: an information answer reaches the owner", () => {
  it("puts a line in their chat at the answer (and no extra flag, BOS-3724), and wakes the raiser to report back", async () => {
    const c = await setup();
    const t = await c.ticket("Find the deploy failure");
    const d = await c.card(t, "Please paste the deploy log from the failed update.");
    const res = await c.req("POST", `/api/decisions/${d.id}/answer`, { answer: "Sent it", note: "Full log pasted" });
    expect(res.statusCode).toBe(200);
    const lines = (await c.chatLines()).filter((l) => l.role === "system");
    expect(lines.some((l) => l.text.includes("your answer to") && l.text.includes("Dougal"))).toBe(true);
    // BOS-3724: the answer adds no feed flag: the chat line is the one thing, and the card's own row is read.
    expect((await c.flags()).filter((n) => n.title.includes("Dougal"))).toEqual([]);
    const [after] = await c.db.select().from(decisions).where(eq(decisions.id, d.id));
    expect(after!.infoAskWhy).not.toBeNull();
    expect(after!.infoAskDueAt).not.toBeNull();
    const w = await c.db.select().from(wakes).where(eq(wakes.agentId, c.dev.id));
    expect(w.some((x) => x.reason === "decision answered" && x.note?.includes("report back"))).toBe(true);
  });

  // BOS-3724: one event, one item. The card has one row in Notifications; answering it clears that row and leaves nothing else.
  it("raising a card gives one Notifications item; answering it with information clears that item and adds no other", async () => {
    const c = await setup();
    const t = await c.ticket("Find the deploy failure");
    const d = await c.card(t, "Please paste the deploy log from the failed update.");
    await c.notes.syncDecisions();
    await c.notes.syncDecisions();
    expect(await c.flags()).toHaveLength(1);
    expect((await c.flags())[0]).toMatchObject({ decisionId: d.id, readAt: null });
    expect((await c.req("POST", `/api/decisions/${d.id}/answer`, { answer: "Sent it", note: "Full log pasted" })).statusCode).toBe(200);
    const after = await c.flags();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ decisionId: d.id });
    expect(after[0]!.readAt).not.toBeNull();
    // The chat line, the one thing the answer adds, stays.
    expect((await c.chatLines()).some((l) => l.role === "system" && l.text.includes("your answer to"))).toBe(true);
  });

  it("a normal question card does not schedule a result", async () => {
    const c = await setup();
    const t = await c.ticket("Pick a colour");
    const d = await c.card(t, "Which colour do you prefer: blue or green?");
    await c.req("POST", `/api/decisions/${d.id}/answer`, { answer: "Sent it" });
    expect(await c.dueCount(d.id)).toBeNull();
    expect((await c.chatLines()).filter((l) => l.text.includes("your answer to"))).toEqual([]);
  });

  // BOS-2593 (DR-076 B): the 25 Nov case. A release steps card answered "I think step 4 failed" with a screenshot got nothing back.
  it("a steps card answered with a note and a picture starts the loop: line, deadline and report-back note, no flag", async () => {
    const c = await setup();
    const t = await c.ticket("Release beta.2");
    const [d] = await c.db
      .insert(decisions)
      .values({ companyId: c.company.id, kind: "question", question: "Release beta.2: follow the steps, then press Done.", options: ["Done", "Not now"], recommendedOption: "Done", raisedByAgentId: c.dev.id, tier: "owner", context: { type: "question", ticketId: t.id, ownerMustDo: true, steps: ["Open the Releases page", "Press Publish", "Wait for the build", "Check the download works"] } })
      .returning();
    // A plain Done first, on a twin card: no owed result, no line (no noise).
    const [plain] = await c.db.insert(decisions).values({ ...d!, id: undefined, createdAt: undefined }).returning();
    expect((await c.req("POST", `/api/decisions/${plain!.id}/answer`, { answer: "Done" })).statusCode).toBe(200);
    expect(await c.dueCount(plain!.id)).toBeNull();
    expect((await c.chatLines()).filter((l) => l.text.includes("your answer to"))).toEqual([]);
    const answer = "I think step 4 failed ![screenshot](/api/ticket-images/0b7e3f4a-1c2d-4e5f-8a9b-0c1d2e3f4a5b)";
    const res = await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Done", note: answer });
    expect(res.statusCode).toBe(200);
    const [after] = await c.db.select().from(decisions).where(eq(decisions.id, d!.id));
    expect(after!.infoAskWhy).toContain("picture");
    expect(after!.infoAskDueAt).not.toBeNull();
    expect((await c.chatLines()).some((l) => l.role === "system" && l.text.includes("your answer to") && l.text.includes("Dougal"))).toBe(true);
    expect((await c.flags()).filter((n) => n.title.includes("Dougal"))).toEqual([]);
    const w = await c.db.select().from(wakes).where(eq(wakes.agentId, c.dev.id));
    expect(w.some((x) => x.reason === "decision answered" && x.note?.includes("report back") && x.note.includes("step 4 failed"))).toBe(true);
  });

  it("a note on an ordinary card starts the loop; a plain button press does not", async () => {
    const c = await setup();
    const t = await c.ticket("Pick a colour");
    const noted = await c.card(t, "Which colour do you prefer: blue or green?");
    await c.req("POST", `/api/decisions/${noted.id}/answer`, { answer: "Sent it", note: "Blue, but the header looked broken on my phone" });
    expect(await c.dueCount(noted.id)).not.toBeNull();
    const plain = await c.card(t, "Shall I deploy the fix now?");
    await c.req("POST", `/api/decisions/${plain.id}/answer`, { answer: "Sent it", note: "   " });
    expect(await c.dueCount(plain.id)).toBeNull();
  });

  it("the raiser's status-only reply on the ticket is posted into the owner's chat, and the deadline clears", async () => {
    const c = await setup();
    const t = await c.ticket("Find the deploy failure");
    const d = await c.card(t, "Please paste the deploy log from the failed update.");
    await c.req("POST", `/api/decisions/${d.id}/answer`, { answer: "Sent it" });
    expect(await c.dueCount(d.id)).not.toBeNull();
    const posted = await noteResultReported(c.db, { companyId: c.company.id, ticketId: t.id, agentId: c.dev.id, text: "The deploy failed because the runner image pin was stale; redeploying now, nothing for you to do." }, { notify: c.notify });
    expect(posted).toBe(true);
    const chat = await c.chatLines();
    expect(chat.some((l) => l.text.includes("Dougal checked what you sent") && l.text.includes("nothing for you to do"))).toBe(true);
    expect(await c.dueCount(d.id)).toBeNull();
    // A second reply for the same card does not post a second result: the deadline is already cleared, so it posts nothing.
    const lines = (await c.chatLines()).length;
    await noteResultReported(c.db, { companyId: c.company.id, ticketId: t.id, agentId: c.dev.id, text: "again" }, { notify: c.notify });
    expect((await c.chatLines()).length).toBe(lines);
  });

  it("BOS-4167: the result and update lines and notification titles name the page, not raw or cut-off link markup", async () => {
    const c = await setup();
    const t = await c.ticket("Check the disk");
    const link = `[Where the 253 GB on the data disk goes](#/wiki/${c.company.id}/engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes)`;
    const d = await c.card(t, `Please paste the log for ${link} and reply with what it shows.`);
    await c.req("POST", `/api/decisions/${d.id}/answer`, { answer: "Sent it" });
    await noteResultReported(c.db, { companyId: c.company.id, ticketId: t.id, agentId: c.dev.id, text: "It failed on the disk check." }, { notify: c.notify });
    const resultFlag = (await c.flags()).find((n) => n.title.startsWith("Result on"));
    expect(resultFlag?.title).toContain("Where the 253 GB");
    expect(resultFlag?.title).not.toContain("](#/wiki/");
    expect(resultFlag?.title).not.toContain("engineering/bos-3455");
    expect((await c.chatLines()).find((l) => l.text.includes("checked what you sent"))?.text).not.toContain("](#/wiki/");
    await mirrorLaterReply(c.db, { companyId: c.company.id, ticketId: t.id, agentId: c.dev.id, text: "Correction: the disk is fine now." }, { notify: c.notify });
    const updateFlag = (await c.flags()).find((n) => n.title.startsWith("Update on"));
    expect(updateFlag?.title).toContain("Where the 253 GB");
    expect(updateFlag?.title).not.toContain("](#/wiki/");
    expect(updateFlag?.title).not.toContain("engineering/bos-3455");
    expect((await c.chatLines()).find((l) => l.text.includes("a later word on"))?.text).not.toContain("](#/wiki/");
  });

  // BOS-3346: the 30-minute result-in-chat stage now lives in the stuck-work ledger's owner-answer-no-result rule
  // (stuck-ledger-runs.test.ts proves it raises). The old owner-result sweep raises nothing for the same answer, and its
  // answer path still records the result and keeps the follow-up loop open (proven below and in the "loop stays open" block).
  it("after 30 minutes with no result, the old owner-result sweep raises nothing: the ledger's rule chases it", async () => {
    const c = await setup();
    const t = await c.ticket("Find the deploy failure");
    const d = await c.card(t, "Please paste the deploy log from the failed update.");
    await c.req("POST", `/api/decisions/${d.id}/answer`, { answer: "Sent it" });
    await c.db.update(decisions).set({ infoAskDueAt: new Date(Date.now() - 60_000) }).where(eq(decisions.id, d.id));
    const before = (await c.db.select().from(wakes).where(eq(wakes.agentId, c.ceo.id))).map((w) => w.id);
    await c.sweeps.run();
    const ceoWakes = (await c.db.select().from(wakes).where(eq(wakes.agentId, c.ceo.id))).filter((w) => !before.includes(w.id));
    expect(ceoWakes.some((w) => w.reason === "a result for the owner")).toBe(false);
    const chat = await c.chatLines();
    expect(chat.some((l) => l.text.includes("hasn't reported the result"))).toBe(false);
    expect((await c.flags()).some((n) => n.level === "flag" && n.title.includes("No result yet"))).toBe(false);
    // The answer-received line is still the only line, and the result path still works.
    expect(chat.filter((l) => l.text.includes("your answer to")).length).toBe(1);
    INFO_ASK_MINUTES;
  });
});

// BOS-2594: on 25 Nov "press again", then "don't press", were written only on tickets after the first result; the loop had
// closed, so neither reached the owner's chat.
describe("BOS-2594: the loop stays open after the first result", () => {
  const later = (c: Awaited<ReturnType<typeof setup>>) => async () => (await c.chatLines()).filter((l) => l.text.includes("a later word on"));
  const firstResult = async (c: Awaited<ReturnType<typeof setup>>, t: { id: string }) =>
    expect(await noteResultReported(c.db, { companyId: c.company.id, ticketId: t.id, agentId: c.dev.id, text: "It failed because Release was pressed early; press it again, it should work." }, { notify: c.notify })).toBe(true);
  const followUntilOf = async (c: Awaited<ReturnType<typeof setup>>, id: string) => (await c.db.select().from(decisions).where(eq(decisions.id, id)))[0]!.infoAskFollowUntil;

  it("a correction after the first result reaches the owner's chat and feed; an interim note does not", async () => {
    const c = await setup();
    const laterLines = later(c);
    const t = await c.ticket("Release beta.2");
    const d = await c.card(t, "Please paste the Release log.");
    await c.req("POST", `/api/decisions/${d.id}/answer`, { answer: "Sent it" });
    const before = Date.now();
    await firstResult(c, t);
    const after = Date.now();
    // The window is 24 h from the first result (bounded by the clock reads on either side of it, not a time limit).
    const until = (await followUntilOf(c, d.id))!.getTime();
    expect(until).toBeGreaterThanOrEqual(before + FOLLOW_HOURS * 3_600_000);
    expect(until).toBeLessThanOrEqual(after + FOLLOW_HOURS * 3_600_000);
    const said = "Correction: don't press Release again. The images were already published; nothing for you to do.";
    expect(await mirrorLaterReply(c.db, { companyId: c.company.id, ticketId: t.id, agentId: c.dev.id, text: said }, { notify: c.notify })).toBe(true);
    const lines = await laterLines();
    expect(lines.length).toBe(1);
    expect(lines[0]!.text).toContain("don't press Release again");
    expect(lines[0]!.role).toBe("assistant");
    expect((await c.flags()).some((n) => n.level === "flag" && n.title.startsWith("Update on") && (n.body ?? "").includes("don't press"))).toBe(true);
    // AC3: an interim note stays on the ticket.
    expect(await mirrorLaterReply(c.db, { companyId: c.company.id, ticketId: t.id, agentId: c.dev.id, text: "Still checking the signatures, back shortly." }, { notify: c.notify })).toBe(false);
    expect((await laterLines()).length).toBe(1);
  });

  it("the CEO's reply on the ticket the card blocks counts; another agent's, or one on an unrelated ticket, does not", async () => {
    const c = await setup();
    const laterLines = later(c);
    const own = await c.ticket("Release beta.2");
    const held = await c.ticket("Release log");
    const other = await c.ticket("Something else");
    const [d] = await c.db
      .insert(decisions)
      .values({ companyId: c.company.id, kind: "question", question: "Please paste the Release log.", options: ["Sent it"], recommendedOption: "Sent it", raisedByAgentId: c.dev.id, tier: "owner", context: { type: "question", ticketId: own.id, blockedTicketId: held.id } })
      .returning();
    await c.req("POST", `/api/decisions/${d!.id}/answer`, { answer: "Sent it" });
    await firstResult(c, own);
    const bystander = (await c.req("POST", `/api/companies/${c.company.id}/agents`, { name: "Zebedee" })).json() as { id: string };
    expect(await mirrorLaterReply(c.db, { companyId: c.company.id, ticketId: own.id, agentId: bystander.id, text: "The signatures are there." }, { notify: c.notify })).toBe(false);
    expect(await mirrorLaterReply(c.db, { companyId: c.company.id, ticketId: other.id, agentId: c.dev.id, text: "Unrelated: the docs page is fixed." }, { notify: c.notify })).toBe(false);
    expect((await laterLines()).length).toBe(0);
    expect(await mirrorLaterReply(c.db, { companyId: c.company.id, ticketId: held.id, agentId: c.ceo.id, text: "I need to correct what I told you earlier: don't press Release again." }, { notify: c.notify })).toBe(true);
    expect((await laterLines()).map((l) => l.text).join("\n")).toContain("don't press Release again");
  });

  it("AC2: after the raiser closes the matter, or once 24 h pass, later replies stay on the ticket", async () => {
    const c = await setup();
    const laterLines = later(c);
    const t = await c.ticket("Release beta.2");
    const d = await c.card(t, "Please paste the Release log.");
    await c.req("POST", `/api/decisions/${d.id}/answer`, { answer: "Sent it" });
    await firstResult(c, t);
    expect(await mirrorLaterReply(c.db, { companyId: c.company.id, ticketId: t.id, agentId: c.dev.id, text: "Beta.2 is out and signed. Done.", closes: true }, { notify: c.notify })).toBe(true);
    expect((await laterLines())[0]!.text).toContain("now closed");
    expect(await followUntilOf(c, d.id)).toBeNull();
    expect(await mirrorLaterReply(c.db, { companyId: c.company.id, ticketId: t.id, agentId: c.dev.id, text: "Correction: one more note." }, { notify: c.notify })).toBe(false);
    // A second card on its own ticket, past its 24 h.
    const t2 = await c.ticket("Release beta.3");
    const d2 = await c.card(t2, "Please paste the second Release log.");
    await c.req("POST", `/api/decisions/${d2.id}/answer`, { answer: "Sent it" });
    expect(await c.dueCount(d2.id)).not.toBeNull();
    await firstResult(c, t2);
    await c.db.update(decisions).set({ infoAskFollowUntil: new Date(Date.now() - 60_000) }).where(eq(decisions.id, d2.id));
    expect(await mirrorLaterReply(c.db, { companyId: c.company.id, ticketId: t2.id, agentId: c.dev.id, text: "Correction: don't press." }, { notify: c.notify })).toBe(false);
    expect((await laterLines()).length).toBe(1);
  });

  it("after the first result, the CEO's later reply on the ticket reaches the owner", async () => {
    const c = await setup();
    const t = await c.ticket("Release beta.2");
    const d = await c.card(t, "Please paste the Release log.");
    await c.req("POST", `/api/decisions/${d.id}/answer`, { answer: "Sent it" });
    // Before any result there is no window: a CEO reply is not mirrored yet.
    expect(await mirrorLaterReply(c.db, { companyId: c.company.id, ticketId: t.id, agentId: c.ceo.id, text: "Looking at your log." }, { notify: c.notify })).toBe(false);
    // The first result (the raiser's, on the ticket) opens the follow window (BOS-2594); the ledger's fault chase is
    // covered by stuck-ledger-runs.test.ts, and the old owner-result sweep no longer escalates.
    expect(await noteResultReported(c.db, { companyId: c.company.id, ticketId: t.id, agentId: c.dev.id, text: "Your log shows Release ran 45 s early; nothing for you to do." }, { notify: c.notify })).toBe(true);
    expect(await followUntilOf(c, d.id)).not.toBeNull();
    expect(await mirrorLaterReply(c.db, { companyId: c.company.id, ticketId: t.id, agentId: c.ceo.id, text: "Correction: it was 30 s early, still nothing for you to do." }, { notify: c.notify })).toBe(true);
  });

  it("over ticket_reply: the first result goes once, a later correction follows it, and closesOwnerLoop ends it", async () => {
    const c = await setup();
    await c.app.listen({ host: "127.0.0.1", port: 0 });
    const base = `127.0.0.1:${(c.app.server.address() as { port: number }).port}`;
    const t = await c.ticket("Release beta.2");
    const d = await c.card(t, "Please paste the Release log.");
    await c.req("POST", `/api/decisions/${d.id}/answer`, { answer: "Sent it" });
    const runId = (await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.dev.id, ticketId: t.id, model: "m", startedAt: new Date() }).returning())[0]!.id;
    const token = await issueRunToken(c.db, { companyId: c.company.id, agentId: c.dev.id, runId });
    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const reply = async (text: string, extra: Record<string, unknown> = {}) => {
      const r = await client.callTool({ name: "ticket_reply", arguments: { ticketId: t.id, text, notAnAsk: true, ...extra } });
      expect((r as { isError?: boolean }).isError).toBeFalsy();
    };
    const chat = async () => (await c.req("GET", `/api/companies/${c.company.id}/chat?agentId=${c.ceo.id}`)).json().items as Array<{ text: string }>;
    await reply("Release was pressed early; it is fine now, nothing for you to do.");
    expect((await chat()).filter((l) => l.text.includes("checked what you sent")).length).toBe(1);
    expect((await chat()).some((l) => l.text.includes("a later word on"))).toBe(false);
    await reply("Correction: the images were never signed; don't press Release until the fix is in. Nothing for you to do now.");
    expect((await chat()).filter((l) => l.text.includes("a later word on") && l.text.includes("never signed")).length).toBe(1);
    await reply("Fixed and released; beta.2 is out.", { closesOwnerLoop: true });
    await reply("Tidied the release notes.");
    await client.close();
    const lines = (await chat()).filter((l) => l.text.includes("a later word on"));
    expect(lines.length).toBe(2);
    expect(lines.some((l) => l.text.includes("Tidied"))).toBe(false);
  });
});

describe("BOS-2555: the record it keeps", () => {
  it("the answer line and the deadline are kept per card, so one card never borrows another's result", async () => {
    const c = await setup();
    const t = await c.ticket("Find the deploy failure");
    const d = await c.card(t, "Please paste the deploy log from the failed update.");
    await c.req("POST", `/api/decisions/${d.id}/answer`, { answer: "Sent it" });
    const lines = await c.db.select().from(ownerChatMessages).where(eq(ownerChatMessages.infoAskCardId, d.id));
    expect(lines.length).toBe(1);
    expect(lines[0]!.role).toBe("system");
  });

  it("the raiser's ticket_reply with notAnAsk on the card's ticket posts the result into the owner's chat (the MCP route)", async () => {
    const c = await setup();
    await c.app.listen({ host: "127.0.0.1", port: 0 });
    const base = `127.0.0.1:${(c.app.server.address() as { port: number }).port}`;
    const t = await c.ticket("Find the deploy failure");
    const d = await c.card(t, "Please paste the deploy log from the failed update.");
    await c.req("POST", `/api/decisions/${d.id}/answer`, { answer: "Sent it" });
    const runId = (await c.db.insert(runs).values({ companyId: c.company.id, agentId: c.dev.id, ticketId: t.id, model: "m", startedAt: new Date() }).returning())[0]!.id;
    const token = await issueRunToken(c.db, { companyId: c.company.id, agentId: c.dev.id, runId });
    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const r = await client.callTool({ name: "ticket_reply", arguments: { ticketId: t.id, text: "The deploy log shows a stale runner image; redeploying now, nothing for you to do.", notAnAsk: true } });
    expect((r as { isError?: boolean }).isError).toBeFalsy();
    await client.close();
    const chatIn = (await c.req("GET", `/api/companies/${c.company.id}/chat?agentId=${c.ceo.id}`)).json().items as Array<{ role: string; text: string }>;
    expect(chatIn.some((l) => l.text.includes("Dougal checked what you sent") && l.text.includes("nothing for you to do"))).toBe(true);
    expect(await c.dueCount(d.id)).toBeNull();
  });
});
