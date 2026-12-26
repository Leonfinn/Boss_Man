// BOS-4626: an ended watch must close or raise one alert, never write a pass for work nobody reported, and the Board,
// tickets tool and ticket page must show the same end date the sweep uses. A no-code ticket whose approved work landed
// (no commit) is in Watching too, and always has an end date.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { readVerdicts } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, checkTicketLinks, decisions, tickets } from "../src/db/schema.js";
import { WATCH_NEEDS_READING_REASON, watchEndSweeps } from "../src/services/event-check-end.js";
import { watchingRule } from "../src/services/watching-state.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;
let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0, answerBatchMs: 0 }, workspaceRoot: "/ws" });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (url: string, payload: unknown) => built.app.inject({ method: "POST", url, headers: { cookie }, payload: payload as object });
  const get = (url: string) => built.app.inject({ method: "GET", url, headers: { cookie } });
  const { company } = (await req("/api/companies", { name: "Watch Co" })).json() as { company: { id: string } };
  const dev = (await req(`/api/companies/${company.id}/agents`, { name: "Dev" })).json() as { id: string };
  const project = (await req(`/api/companies/${company.id}/projects`, { name: "App" })).json() as { id: string };
  const row = async (id: string) => (await db.select().from(tickets).where(eq(tickets.id, id)))[0]!;
  const ticket = async (v: Partial<typeof tickets.$inferInsert>) => (await db.insert(tickets).values({ companyId: company.id, projectId: project.id, title: `Work ${randomUUID().slice(0, 4)}`, assigneeAgentId: dev.id, ...v }).returning())[0]!;
  const card = async (id: string) => (await built.work.board(project.id)).columns.flatMap((col) => col.tickets).find((t) => t.id === id);
  const woken: Array<{ agentId: string; reason: string; ticketId: string }> = [];
  const endSweep = (at = new Date()) => watchEndSweeps(db, { now: () => at, notify: async (agentId, i) => void woken.push({ agentId, reason: i.reason, ticketId: i.ticketId }), close: (id, outcome, detail) => built.work.updateTicket(id, { state: "done", outcome: outcome ?? "completed", overLimit: true, ...(detail ? { moveDetail: detail } : {}) }) });
  return { db, work: built.work, company, dev, project, row, ticket, card, get, woken, endSweep };
}

describe("BOS-4626: a check ticket with nothing reported ends at the date the Board shows, or raises one alert", () => {
  it("BOS-4087 case: a count watch alerts once at its end, then closes as not observed after the grace with no pass", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 13 * DAY);
    const text = "A week after go-live, the stuck-work check's in-progress-no-run count stays at 3 or fewer";
    const parent = await c.ticket({ systemState: "done", outcome: "completed", mergeCommit: "b".repeat(40), mergedAt: live, liveAt: live, watchUntil: new Date(live.getTime() + 7 * DAY), acceptanceCriteria: [{ text, after: "merge" }], stateNote: null });
    const check = await c.ticket({ systemState: "watching", checksTicketId: parent.id, checksCriterion: 1, acceptanceCriteria: [text], createdAt: new Date() });
    // The Board used to show the parent's 7-day date while the sweep used the 14-day duration floor. It now shows the floor.
    const shown = await c.card(check.id);
    expect(shown?.watchEndsAt).toBe(new Date(live.getTime() + 14 * DAY).toISOString());
    // Days before the real end: nothing happens.
    await c.endSweep(new Date(live.getTime() + 10 * DAY));
    expect(c.woken).toEqual([]);
    expect((await c.row(check.id)).systemState).toBe("watching");
    // A day before: one warning.
    await c.endSweep(new Date(live.getTime() + 13 * DAY));
    expect(c.woken).toHaveLength(1);
    c.woken.length = 0;
    // Just past the end with nothing reported: one alert, no pass, still within the grace.
    const res = await c.endSweep(new Date(live.getTime() + 14 * DAY + HOUR));
    expect(res.checks).toEqual({ warned: 0, closed: 0 });
    const afterAlert = await c.row(check.id);
    expect(afterAlert.systemState).toBe("watching");
    expect(readVerdicts(afterAlert.acceptanceCriteria as never, afterAlert.stateNote).map((r) => r.verdict)).toEqual([null]);
    expect(afterAlert.stateNote ?? "").not.toMatch(/\bpass\b/i);
    expect(c.woken).toEqual([{ agentId: c.dev.id, reason: WATCH_NEEDS_READING_REASON, ticketId: check.id }]);
    c.woken.length = 0;
    await c.endSweep(new Date(live.getTime() + 14 * DAY + HOUR));
    expect(c.woken).toEqual([]);
    // Well past the alert: the watch closes as not observed, still with no pass, so it does not stay in Watching.
    await c.endSweep(new Date(live.getTime() + 15 * DAY));
    const after = await c.row(check.id);
    expect(after.systemState).toBe("done");
    expect(after.outcome).toBe("cancelled");
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual([null]);
    expect(after.stateNote ?? "").not.toMatch(/\bpass\b/i);
    expect(readVerdicts((await c.row(parent.id)).acceptanceCriteria as never, (await c.row(parent.id)).stateNote).map((r) => r.verdict)).toEqual([null]);
  });

  it("BOS-3027 case: a check with folded criteria whose other build has not merged ends at the parent's date and wakes once, never writing a pass", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 20 * DAY);
    const mainText = "On the next release, the install test's removal check passes on both architectures";
    const foldedText = "The install guide shows the release date";
    const parent = await c.ticket({ systemState: "done", outcome: "completed", mergeCommit: "b".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [{ text: mainText, after: "merge" }], stateNote: null });
    const folded = await c.ticket({ systemState: "blocked", acceptanceCriteria: ["Health check returns 200", { text: foldedText, after: "merge" }], stateNote: null });
    const check = await c.ticket({ systemState: "watching", checksTicketId: parent.id, checksCriterion: 1, acceptanceCriteria: [mainText, `For HOL-2 criterion 1, once HOL-2 is live: ${foldedText}`], createdAt: new Date(), stateNote: null });
    await c.db.insert(checkTicketLinks).values({ checkTicketId: check.id, ownCriterion: 2, ticketId: folded.id, criterion: 2, appended: true });
    // The Board still shows the parent's event end, not "no end date" because a folded build is unmerged.
    const shown = await c.card(check.id);
    expect(shown?.watchEndsAt).toBe(new Date(live.getTime() + 7 * DAY).toISOString());
    // Warn a day before the end, then pass it.
    await c.endSweep(new Date(live.getTime() + 6 * DAY));
    expect(c.woken).toHaveLength(1);
    c.woken.length = 0;
    await c.endSweep(new Date(live.getTime() + 7 * DAY + HOUR));
    const afterAlert = await c.row(check.id);
    expect(afterAlert.systemState).toBe("watching");
    expect(readVerdicts(afterAlert.acceptanceCriteria as never, afterAlert.stateNote).map((r) => r.verdict)).toEqual([null, null]);
    expect(afterAlert.stateNote ?? "").not.toMatch(/\bpass\b/i);
    expect(c.woken).toEqual([{ agentId: c.dev.id, reason: WATCH_NEEDS_READING_REASON, ticketId: check.id }]);
    c.woken.length = 0;
    await c.endSweep(new Date(live.getTime() + 7 * DAY + HOUR));
    expect(c.woken).toEqual([]);
    await c.endSweep(new Date(live.getTime() + 8 * DAY));
    const after = await c.row(check.id);
    const fb = await c.row(folded.id);
    expect(after.systemState).toBe("done");
    expect(after.outcome).toBe("cancelled");
    expect(after.stateNote ?? "").not.toMatch(/\bpass\b/i);
    expect(fb.stateNote ?? "").not.toMatch(/\bpass\b/i);
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual([null, null]);
  });

  it("closes a check whose criteria are all already reported at its end, so it does not stay in Watching", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 10 * DAY);
    const text = "On the next real server update, the update card closes by itself";
    const parent = await c.ticket({ systemState: "done", outcome: "completed", mergeCommit: "b".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [{ text, after: "merge" }], stateNote: null });
    const check = await c.ticket({ systemState: "watching", checksTicketId: parent.id, checksCriterion: 1, acceptanceCriteria: [text], stateNote: "1 pass: saw the card close", createdAt: new Date() });
    await c.endSweep(new Date(live.getTime() + 8 * DAY));
    expect((await c.row(check.id)).systemState).toBe("done");
    expect((await c.row(check.id)).outcome).toBe("completed");
    expect((await c.row(parent.id)).stateNote).toContain("reported: 1 pass");
  });

  it("closes a check whose criterion already failed at its end and reports the fail, never a pass", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 10 * DAY);
    const text = "On the next real server update, the update card closes by itself";
    const parent = await c.ticket({ systemState: "watching", mergeCommit: "b".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [{ text, after: "merge" }], stateNote: null });
    const check = await c.ticket({ systemState: "watching", checksTicketId: parent.id, checksCriterion: 1, acceptanceCriteria: [text], stateNote: "1 fail: the card stayed open", createdAt: new Date() });
    await c.endSweep(new Date(live.getTime() + 8 * DAY));
    expect((await c.row(check.id)).systemState).toBe("done");
    expect((await c.row(parent.id)).stateNote).toContain("reported: 1 fail");
    expect((await c.row(parent.id)).stateNote ?? "").not.toMatch(/\b1 pass\b/);
  });
});

describe("BOS-4626: a no-code ticket or check in Watching always has an end date", () => {
  it("marks a no-code merged Watching ticket landed once and gives it a 14-day watch end", async () => {
    const c = await setup();
    const landedAt = new Date(Date.now() - 2 * DAY);
    const text = "A week after the fixes are live, the disk growth per day is low enough that the disk does not fill within 60 days";
    const t = await c.ticket({ systemState: "watching", noCode: true, mergeCommit: null, mergedAt: null, stateChangedAt: landedAt, acceptanceCriteria: [{ text, after: "merge" }], stateNote: null });
    expect((await c.row(t.id)).mergedAt).toBeNull();
    await c.endSweep(new Date());
    const after = await c.row(t.id);
    expect(after.mergeCommit).toBeNull();
    expect(after.mergedAt?.getTime()).toBe(landedAt.getTime());
    expect((await c.card(t.id))?.watchEndsAt).toBe(new Date(landedAt.getTime() + 14 * DAY).toISOString());
    expect(await watchingRule(c.db, t.id)).toBe("merged");
    // Idempotent: a second sweep keeps the same landed time.
    await c.endSweep(new Date());
    expect((await c.row(t.id)).mergedAt?.getTime()).toBe(landedAt.getTime());
  });

  it("closes a check ticket of a no-code build past its end instead of skipping it", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 10 * DAY);
    const text = "On the next real server update, the update card closes by itself";
    const parent = await c.ticket({ systemState: "done", outcome: "completed", noCode: true, mergeCommit: null, mergedAt: live, liveAt: live, acceptanceCriteria: [{ text, after: "merge" }], stateNote: null });
    const check = await c.ticket({ systemState: "watching", checksTicketId: parent.id, checksCriterion: 1, acceptanceCriteria: [text], createdAt: new Date() });
    expect((await c.card(check.id))?.watchEndsAt).toBe(new Date(live.getTime() + 7 * DAY).toISOString());
    await c.endSweep(new Date(live.getTime() + 6 * DAY));
    await c.endSweep(new Date(live.getTime() + 8 * DAY));
    const after = await c.row(check.id);
    expect(after.systemState).toBe("done");
    expect(after.outcome).toBe("completed");
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual(["pass"]);
  });

  it("treats a folded no-code build that landed as landed (not unresolved) for the end and the result", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 10 * DAY);
    const parentText = "On the next real server update, the update card closes by itself";
    const foldedText = "On the next real update, no owner card asks to re-run a merge after a git host failure";
    const parent = await c.ticket({ systemState: "done", outcome: "completed", mergeCommit: "b".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [{ text: parentText, after: "merge" }], stateNote: null });
    const folded = await c.ticket({ systemState: "done", outcome: "completed", noCode: true, mergeCommit: null, mergedAt: live, liveAt: live, acceptanceCriteria: [{ text: foldedText, after: "merge" }], stateNote: null });
    const check = await c.ticket({ systemState: "watching", checksTicketId: parent.id, checksCriterion: 1, acceptanceCriteria: [parentText, `For HOL-2 criterion 1, once HOL-2 is live: ${foldedText}`], createdAt: new Date() });
    await c.db.insert(checkTicketLinks).values({ checkTicketId: check.id, ownCriterion: 2, ticketId: folded.id, criterion: 1, appended: true });
    expect((await c.card(check.id))?.watchEndsAt).toBe(new Date(live.getTime() + 7 * DAY).toISOString());
    await c.endSweep(new Date(live.getTime() + 6 * DAY));
    await c.endSweep(new Date(live.getTime() + 8 * DAY));
    const after = await c.row(check.id);
    expect(after.systemState).toBe("done");
    expect(after.outcome).toBe("completed");
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual(["pass", "pass"]);
    expect(c.woken.filter((w) => w.reason === WATCH_NEEDS_READING_REASON)).toEqual([]);
  });
});

describe("BOS-4626: Board and ticket page show the same watch end", () => {
  it("shows the same date for an event watch and a duration watch on the Board and ticket page", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 2 * DAY);
    const eventText = "On the next real server update, the update card closes by itself";
    const durationText = "Over 3 days live, nothing fails";
    const event = await c.ticket({ systemState: "watching", mergeCommit: "a".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [{ text: eventText, after: "merge" }], stateNote: null });
    const duration = await c.ticket({ systemState: "watching", mergeCommit: "a".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [{ text: durationText, after: "merge" }], stateNote: null });
    const eventEnd = new Date(live.getTime() + 7 * DAY).toISOString();
    const durationEnd = new Date(live.getTime() + 14 * DAY).toISOString();
    expect((await c.card(event.id))?.watchEndsAt).toBe(eventEnd);
    expect((await c.card(event.id))?.watchEndDefault).toBeUndefined();
    expect((await c.card(event.id))?.watchStartedAt).toBe(live.toISOString());
    expect((await c.card(duration.id))?.watchEndsAt).toBe(durationEnd);
    expect((await c.card(duration.id))?.watchEndDefault).toBeUndefined();
    const eventPage = (await c.get(`/api/tickets/${event.id}`)).json() as { watchEndsAt: string | null; watchEndDefault: boolean; watchStartedAt: string | null };
    const durationPage = (await c.get(`/api/tickets/${duration.id}`)).json() as { watchEndsAt: string | null; watchEndDefault: boolean };
    expect(eventPage.watchEndsAt).toBe(eventEnd);
    expect(eventPage.watchEndDefault).toBe(false);
    expect(eventPage.watchStartedAt).toBe(live.toISOString());
    expect(durationPage.watchEndsAt).toBe(durationEnd);
    expect(durationPage.watchEndDefault).toBe(false);
  });

  it("keeps the 14-day default flag for a watch with no criteria, so the Board and ticket page agree on its label", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 2 * DAY);
    const t = await c.ticket({ systemState: "watching", mergeCommit: "a".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [] as never, stateNote: null });
    const end = new Date(live.getTime() + 14 * DAY).toISOString();
    expect((await c.card(t.id))?.watchEndsAt).toBe(end);
    expect((await c.card(t.id))?.watchEndDefault).toBe(true);
    const page = (await c.get(`/api/tickets/${t.id}`)).json() as { watchEndsAt: string | null; watchEndDefault: boolean };
    expect(page.watchEndsAt).toBe(end);
    expect(page.watchEndDefault).toBe(true);
  });

  it("ignores a reported duration criterion when showing the watch end, as the sweep does", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 20 * DAY);
    const t = await c.ticket({
      systemState: "watching",
      mergeCommit: "a".repeat(40),
      mergedAt: live,
      liveAt: live,
      acceptanceCriteria: [{ text: "Over 3 days live, nothing fails", after: "merge" }, { text: "On the next real server update, the update card closes by itself", after: "merge" }],
      stateNote: "1 pass: saw it",
    });
    const expected = new Date(live.getTime() + 7 * DAY).toISOString();
    expect((await c.card(t.id))?.watchEndsAt).toBe(expected);
    const page = (await c.get(`/api/tickets/${t.id}`)).json() as { watchEndsAt: string | null };
    expect(page.watchEndsAt).toBe(expected);
  });
});

describe("BOS-4626: the grace counts from the alert, never cancels shipped work, and cannot repeat a note", () => {
  const READING = "On the live server the owner's paste of the readout is quoted on the ticket";
  const EVENT = "On the next real server update, the update card closes by itself";
  const sweepAt = (c: Awaited<ReturnType<typeof setup>>, at: Date, close?: (id: string, outcome?: "completed" | "cancelled", detail?: Record<string, unknown>) => Promise<unknown>) =>
    watchEndSweeps(c.db, {
      now: () => at,
      notify: async (agentId, i) => void c.woken.push({ agentId, reason: i.reason, ticketId: i.ticketId }),
      close: close ?? ((id, outcome, detail) => c.work.updateTicket(id, { state: "done", outcome: outcome ?? "completed", overLimit: true, ...(detail ? { moveDetail: detail } : {}) })),
    });

  it("keeps a merged build Watching through the alert and closes it completed 12 hours after the alert, never cancelled", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 20 * DAY);
    const t = await c.ticket({ systemState: "watching", mergeCommit: "b".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [{ text: READING, after: "merge" }], stateNote: null });
    await sweepAt(c, new Date(live.getTime() + 6 * DAY));
    expect(c.woken).toHaveLength(1);
    c.woken.length = 0;
    // 13 hours past the end: the alert goes out, but the watch must not close in the same pass.
    const alertPass = new Date(live.getTime() + 7 * DAY + 13 * HOUR);
    await sweepAt(c, alertPass);
    expect(c.woken.map((w) => w.reason)).toEqual([WATCH_NEEDS_READING_REASON]);
    expect((await c.row(t.id)).systemState).toBe("watching");
    c.woken.length = 0;
    await sweepAt(c, new Date(alertPass.getTime() + 11 * HOUR));
    expect((await c.row(t.id)).systemState).toBe("watching");
    await sweepAt(c, new Date(alertPass.getTime() + 13 * HOUR));
    const after = await c.row(t.id);
    expect(after.systemState).toBe("done");
    expect(after.outcome).toBe("completed");
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual([null]);
    expect(after.stateNote ?? "").not.toMatch(/\bpass\b/i);
  });

  it("leaves merged builds in In progress or Blocked open after the alert grace", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 20 * DAY);
    const base = { mergeCommit: "b".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [{ text: READING, after: "merge" as const }], stateNote: null };
    const inProgress = await c.ticket({ systemState: "in_progress", ...base });
    const blocked = await c.ticket({ systemState: "blocked", ...base });
    await sweepAt(c, new Date(live.getTime() + 6 * DAY));
    await sweepAt(c, new Date(live.getTime() + 7 * DAY + HOUR));
    await sweepAt(c, new Date(live.getTime() + 7 * DAY + 14 * HOUR));
    for (const [t, state] of [[inProgress, "in_progress"], [blocked, "blocked"]] as const) {
      const after = await c.row(t.id);
      expect(after.systemState).toBe(state);
      expect(after.outcome).toBeNull();
      expect(after.stateNote ?? "").not.toMatch(/\bpass\b/i);
    }
  });

  it("keeps a Watching build open while an open check ticket or an unread fact clause is still left", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 20 * DAY);
    const tiedBuild = await c.ticket({ systemState: "watching", mergeCommit: "b".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [{ text: READING, after: "merge" }, { text: EVENT, after: "merge" }], stateNote: null });
    await c.ticket({ systemState: "ready", checksTicketId: tiedBuild.id, checksCriterion: 2, acceptanceCriteria: [EVENT], watchUntil: new Date(Date.now() + 30 * DAY), createdAt: new Date() });
    const clauseBuild = await c.ticket({
      systemState: "watching",
      mergeCommit: "c".repeat(40),
      mergedAt: live,
      liveAt: live,
      acceptanceCriteria: [{ text: READING, after: "merge" }, { text: "The live server reports the version (fact: repo.probe = ok)", after: "merge" }],
      stateNote: null,
    });
    await sweepAt(c, new Date(live.getTime() + 6 * DAY));
    await sweepAt(c, new Date(live.getTime() + 7 * DAY + HOUR));
    await sweepAt(c, new Date(live.getTime() + 7 * DAY + 14 * HOUR));
    for (const id of [tiedBuild.id, clauseBuild.id]) {
      const after = await c.row(id);
      expect(after.systemState).toBe("watching");
      expect(after.outcome).toBeNull();
    }
  });

  it("does not cancel a check ticket while an owner card asking for its reading is open", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 20 * DAY);
    const parent = await c.ticket({ systemState: "done", outcome: "completed", mergeCommit: "b".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [{ text: READING, after: "merge" }], stateNote: null });
    const check = await c.ticket({ systemState: "watching", checksTicketId: parent.id, checksCriterion: 1, acceptanceCriteria: [READING], createdAt: new Date() });
    await c.db.insert(decisions).values({ companyId: c.company.id, kind: "question", question: "Paste the readout?", options: ["Done", "No"], recommendedOption: "Done", status: "open", context: { type: "question", ticketId: check.id } });
    await sweepAt(c, new Date(live.getTime() + 6 * DAY));
    await sweepAt(c, new Date(live.getTime() + 7 * DAY + 13 * HOUR));
    await sweepAt(c, new Date(live.getTime() + 8 * DAY));
    const after = await c.row(check.id);
    expect(after.systemState).toBe("watching");
    expect(after.outcome).toBeNull();
  });

  it("writes the Watch ended line once when a close fails, and still reaches the tickets after it", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 20 * DAY);
    const mk = async () => {
      const parent = await c.ticket({ systemState: "done", outcome: "completed", mergeCommit: "b".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [{ text: READING, after: "merge" }], stateNote: null });
      return c.ticket({ systemState: "watching", checksTicketId: parent.id, checksCriterion: 1, acceptanceCriteria: [READING], createdAt: new Date() });
    };
    const first = await mk();
    const second = await mk();
    await sweepAt(c, new Date(live.getTime() + 6 * DAY));
    await sweepAt(c, new Date(live.getTime() + 7 * DAY + HOUR));
    const closeAt = new Date(live.getTime() + 7 * DAY + 14 * HOUR);
    let failures = 0;
    const flaky = async (id: string, outcome?: "completed" | "cancelled", detail?: Record<string, unknown>) => {
      if (id === first.id && failures < 4) {
        failures++;
        throw new Error("refused");
      }
      return c.work.updateTicket(id, { state: "done", outcome: outcome ?? "completed", overLimit: true, ...(detail ? { moveDetail: detail } : {}) });
    };
    for (let i = 0; i < 4; i++) await sweepAt(c, closeAt, flaky);
    expect(failures).toBe(4);
    const firstRow = await c.row(first.id);
    expect((firstRow.stateNote ?? "").split("Watch ended:").length - 1).toBe(1);
    const secondRow = await c.row(second.id);
    expect([secondRow.systemState, secondRow.outcome]).toEqual(["done", "cancelled"]);
  });

  it("keeps a reported fail when a check with an unreported folded criterion closes as not observed, and never turns it into a pass", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 2 * DAY);
    const parent = await c.ticket({ systemState: "watching", mergeCommit: "b".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [{ text: EVENT, after: "merge" }], stateNote: null });
    const folded = await c.ticket({ systemState: "watching", mergeCommit: "c".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [{ text: READING, after: "merge" }], stateNote: null });
    const check = await c.ticket({
      systemState: "watching",
      checksTicketId: parent.id,
      checksCriterion: 1,
      acceptanceCriteria: [EVENT, READING],
      stateNote: "1 fail: the removal left a folder behind",
      createdAt: new Date(),
    });
    await c.db.insert(checkTicketLinks).values({ checkTicketId: check.id, ownCriterion: 2, ticketId: folded.id, criterion: 1, appended: true });
    await sweepAt(c, new Date(live.getTime() + 6 * DAY));
    await sweepAt(c, new Date(live.getTime() + 7 * DAY + HOUR));
    await sweepAt(c, new Date(live.getTime() + 7 * DAY + 14 * HOUR));
    const checkRow = await c.row(check.id);
    expect([checkRow.systemState, checkRow.outcome]).toEqual(["done", "cancelled"]);
    const parentRow = await c.row(parent.id);
    expect(readVerdicts(parentRow.acceptanceCriteria as never, parentRow.stateNote).map((r) => r.verdict)).toEqual(["fail"]);
    expect(parentRow.stateNote ?? "").not.toMatch(/\b1 pass\b/);
    const foldedRow = await c.row(folded.id);
    expect(readVerdicts(foldedRow.acceptanceCriteria as never, foldedRow.stateNote).map((r) => r.verdict)).toEqual([null]);
    expect(foldedRow.stateNote ?? "").not.toMatch(/\bpass\b/i);
  });
});

describe("BOS-4626 round 3: hand-cancelled checks, moved ends, and part reports", () => {
  const READING = "On the live server the owner's paste of the readout is quoted on the ticket";
  const EVENT = "On the next real server update, the update card closes by itself";
  const sweepAt = (c: Awaited<ReturnType<typeof setup>>, at: Date) =>
    watchEndSweeps(c.db, {
      now: () => at,
      notify: async (agentId, i) => void c.woken.push({ agentId, reason: i.reason, ticketId: i.ticketId }),
      close: (id, outcome, detail) => c.work.updateTicket(id, { state: "done", outcome: outcome ?? "completed", overLimit: true, ...(detail ? { moveDetail: detail } : {}) }),
    });

  it("a check cancelled by hand with a pass on its note records nothing on its main build", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 20 * DAY);
    for (const note of ["1 pass: saw it on the old build", "Criterion 1 passed on the test copy, not on the live server. Cancelled as a duplicate."]) {
      const parent = await c.ticket({ systemState: "watching", mergeCommit: "b".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [{ text: EVENT, after: "merge" }], stateNote: null });
      const check = await c.ticket({ systemState: "watching", checksTicketId: parent.id, checksCriterion: 1, acceptanceCriteria: [EVENT], stateNote: note, createdAt: new Date() });
      await c.work.updateTicket(check.id, { state: "done", outcome: "cancelled", overLimit: true });
      const after = await c.row(parent.id);
      expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual([null]);
      expect(after.stateNote ?? "").not.toMatch(/\bpass\b/i);
      expect(after.systemState).toBe("watching");
    }
  });

  it("a check cancelled by hand with passes on its note records nothing on a folded build either", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 20 * DAY);
    const parent = await c.ticket({ systemState: "watching", mergeCommit: "b".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [{ text: EVENT, after: "merge" }], stateNote: null });
    const folded = await c.ticket({ systemState: "watching", mergeCommit: "c".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [{ text: READING, after: "merge" }], stateNote: null });
    const check = await c.ticket({
      systemState: "watching",
      checksTicketId: parent.id,
      checksCriterion: 1,
      acceptanceCriteria: [EVENT, `For HOL-2 criterion 1, once HOL-2 is live: ${READING}`],
      stateNote: "1 pass: saw main; 2 pass: saw folded",
      createdAt: new Date(),
    });
    await c.db.insert(checkTicketLinks).values({ checkTicketId: check.id, ownCriterion: 2, ticketId: folded.id, criterion: 1, appended: true });
    await c.work.updateTicket(check.id, { state: "done", outcome: "cancelled", overLimit: true });
    for (const id of [parent.id, folded.id]) {
      const after = await c.row(id);
      expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual([null]);
      expect(after.stateNote ?? "").not.toMatch(/\bpass\b/i);
      expect(after.systemState).toBe("watching");
    }
  });

  it("a check reopened after a watch-end close and then cancelled by hand still records nothing", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 20 * DAY);
    const parent = await c.ticket({ systemState: "watching", mergeCommit: "b".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [{ text: READING, after: "merge" }], stateNote: null });
    const check = await c.ticket({ systemState: "watching", checksTicketId: parent.id, checksCriterion: 1, acceptanceCriteria: [READING], createdAt: new Date() });
    await sweepAt(c, new Date(live.getTime() + 6 * DAY));
    await sweepAt(c, new Date(live.getTime() + 7 * DAY + HOUR));
    await sweepAt(c, new Date(live.getTime() + 7 * DAY + 14 * HOUR));
    expect([(await c.row(check.id)).systemState, (await c.row(check.id)).outcome]).toEqual(["done", "cancelled"]);
    await c.work.updateTicket(check.id, { state: "watching", stateNote: "1 pass: saw it on the old build", overLimit: true });
    await c.work.updateTicket(check.id, { state: "done", outcome: "cancelled", overLimit: true });
    const after = await c.row(parent.id);
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual([null]);
    expect(after.stateNote ?? "").not.toMatch(/\bpass\b/i);
  });

  it("a check whose end moves after its alert gets a new alert for the new end and restarts the 12 hours", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 30 * DAY);
    const firstEnd = new Date(live.getTime() + 7 * DAY);
    const movedEnd = new Date(live.getTime() + 20 * DAY);
    const parent = await c.ticket({ systemState: "done", outcome: "completed", mergeCommit: "b".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [{ text: READING, after: "merge" }], stateNote: null });
    const check = await c.ticket({ systemState: "watching", checksTicketId: parent.id, checksCriterion: 1, acceptanceCriteria: [READING], watchUntil: firstEnd, createdAt: new Date() });
    await sweepAt(c, new Date(firstEnd.getTime() - DAY));
    expect(c.woken.map((w) => w.reason)).toEqual(["event check ending"]);
    c.woken.length = 0;
    await sweepAt(c, new Date(firstEnd.getTime() + HOUR));
    expect(c.woken).toEqual([{ agentId: c.dev.id, reason: WATCH_NEEDS_READING_REASON, ticketId: check.id }]);
    c.woken.length = 0;
    await c.db.update(tickets).set({ watchUntil: movedEnd }).where(eq(tickets.id, check.id));
    await sweepAt(c, new Date(movedEnd.getTime() + HOUR));
    expect(c.woken).toEqual([{ agentId: c.dev.id, reason: WATCH_NEEDS_READING_REASON, ticketId: check.id }]);
    expect((await c.row(check.id)).systemState).toBe("watching");
    c.woken.length = 0;
    await sweepAt(c, new Date(movedEnd.getTime() + 2 * HOUR));
    expect(c.woken).toEqual([]);
    await sweepAt(c, new Date(movedEnd.getTime() + 11 * HOUR));
    expect((await c.row(check.id)).systemState).toBe("watching");
    await sweepAt(c, new Date(movedEnd.getTime() + 13 * HOUR));
    const after = await c.row(check.id);
    expect([after.systemState, after.outcome]).toEqual(["done", "cancelled"]);
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual([null]);
  });

  it("a build whose end moves after its alert gets a new alert for the new end and restarts the 12 hours", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 30 * DAY);
    const firstEnd = new Date(live.getTime() + 7 * DAY);
    const movedEnd = new Date(live.getTime() + 20 * DAY);
    const t = await c.ticket({ systemState: "watching", mergeCommit: "b".repeat(40), mergedAt: live, liveAt: live, watchUntil: firstEnd, acceptanceCriteria: [{ text: READING, after: "merge" }], stateNote: null });
    await sweepAt(c, new Date(firstEnd.getTime() - DAY));
    c.woken.length = 0;
    await sweepAt(c, new Date(firstEnd.getTime() + HOUR));
    expect(c.woken).toEqual([{ agentId: c.dev.id, reason: WATCH_NEEDS_READING_REASON, ticketId: t.id }]);
    c.woken.length = 0;
    await c.db.update(tickets).set({ watchUntil: movedEnd }).where(eq(tickets.id, t.id));
    await sweepAt(c, new Date(movedEnd.getTime() + HOUR));
    expect(c.woken).toEqual([{ agentId: c.dev.id, reason: WATCH_NEEDS_READING_REASON, ticketId: t.id }]);
    expect((await c.row(t.id)).systemState).toBe("watching");
    c.woken.length = 0;
    await sweepAt(c, new Date(movedEnd.getTime() + 2 * HOUR));
    expect(c.woken).toEqual([]);
    await sweepAt(c, new Date(movedEnd.getTime() + 11 * HOUR));
    expect((await c.row(t.id)).systemState).toBe("watching");
    await sweepAt(c, new Date(movedEnd.getTime() + 13 * HOUR));
    const after = await c.row(t.id);
    expect([after.systemState, after.outcome]).toEqual(["done", "completed"]);
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual([null]);
  });

  it("an old alert row without an end or grace never closes a watch without a new alert", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 20 * DAY);
    const end = new Date(live.getTime() + 7 * DAY);
    const t = await c.ticket({ systemState: "watching", mergeCommit: "b".repeat(40), mergedAt: live, liveAt: live, watchUntil: end, acceptanceCriteria: [{ text: READING, after: "merge" }], stateNote: null });
    await sweepAt(c, new Date(end.getTime() - DAY));
    c.woken.length = 0;
    const oldKey = `watch-needs-reading:${t.id}:1`;
    await c.db.insert(activity).values({ companyId: c.company.id, ticketId: t.id, kind: "after_merge_check", summary: "old alert", detail: { key: oldKey, criteria: [1] }, at: new Date(end.getTime() - 2 * HOUR) });
    await sweepAt(c, new Date(end.getTime() + 14 * HOUR));
    expect(c.woken).toEqual([{ agentId: c.dev.id, reason: WATCH_NEEDS_READING_REASON, ticketId: t.id }]);
    expect((await c.row(t.id)).systemState).toBe("watching");
    c.woken.length = 0;
    await sweepAt(c, new Date(end.getTime() + 27 * HOUR));
    const after = await c.row(t.id);
    expect([after.systemState, after.outcome]).toEqual(["done", "completed"]);
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual([null]);
  });

  it("a part report after the alert reuses the alert and does not restart the 12 hours", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 20 * DAY);
    const end = new Date(live.getTime() + 7 * DAY);
    const second = "The owner's figures for the month are quoted on the ticket";
    const t = await c.ticket({ systemState: "watching", mergeCommit: "b".repeat(40), mergedAt: live, liveAt: live, watchUntil: end, acceptanceCriteria: [{ text: READING, after: "merge" }, { text: second, after: "merge" }], stateNote: null });
    await sweepAt(c, new Date(end.getTime() - DAY));
    c.woken.length = 0;
    const alertAtDate = new Date(end.getTime() + HOUR);
    await sweepAt(c, alertAtDate);
    expect(c.woken).toEqual([{ agentId: c.dev.id, reason: WATCH_NEEDS_READING_REASON, ticketId: t.id }]);
    c.woken.length = 0;
    await c.db.update(tickets).set({ stateNote: "1 pass: saw it" }).where(eq(tickets.id, t.id));
    await sweepAt(c, new Date(alertAtDate.getTime() + HOUR));
    expect(c.woken).toEqual([]);
    await sweepAt(c, new Date(alertAtDate.getTime() + 11 * HOUR));
    expect((await c.row(t.id)).systemState).toBe("watching");
    await sweepAt(c, new Date(alertAtDate.getTime() + 13 * HOUR));
    const after = await c.row(t.id);
    expect([after.systemState, after.outcome]).toEqual(["done", "completed"]);
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual(["pass", null]);
  });

  it("closes a landed no-code build whose only unreported criterion is tied to an open check", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 20 * DAY);
    const build = await c.ticket({ systemState: "watching", noCode: true, mergeCommit: null, mergedAt: live, liveAt: live, acceptanceCriteria: [{ text: EVENT, after: "merge" }], stateNote: null });
    const check = await c.ticket({ systemState: "watching", checksTicketId: build.id, checksCriterion: 1, acceptanceCriteria: [EVENT], watchUntil: new Date(Date.now() + 30 * DAY), createdAt: new Date() });
    await c.endSweep(new Date());
    const after = await c.row(build.id);
    expect([after.systemState, after.outcome]).toEqual(["done", "completed"]);
    expect((await c.row(check.id)).systemState).toBe("watching");
  });

  it("reuses the alert when a later-ending criterion passes and the remaining end is earlier", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 20 * DAY);
    const duration = "Over 3 days live, nothing fails";
    const t = await c.ticket({
      systemState: "watching",
      mergeCommit: "b".repeat(40),
      mergedAt: live,
      liveAt: live,
      acceptanceCriteria: [{ text: READING, after: "merge" }, { text: duration, after: "merge" }],
      stateNote: null,
    });
    // Ends at day 7 (reading) and day 14 (duration); no watchUntil set.
    await sweepAt(c, new Date(live.getTime() + 13 * DAY));
    c.woken.length = 0;
    const alertAtDate = new Date(live.getTime() + 14 * DAY + HOUR);
    await sweepAt(c, alertAtDate);
    expect(c.woken).toEqual([{ agentId: c.dev.id, reason: WATCH_NEEDS_READING_REASON, ticketId: t.id }]);
    c.woken.length = 0;
    await sweepAt(c, new Date(alertAtDate.getTime() + 2 * HOUR));
    expect(c.woken).toEqual([]);
    await sweepAt(c, new Date(alertAtDate.getTime() + 11 * HOUR));
    expect((await c.row(t.id)).systemState).toBe("watching");
    await sweepAt(c, new Date(alertAtDate.getTime() + 13 * HOUR));
    const after = await c.row(t.id);
    expect([after.systemState, after.outcome]).toEqual(["done", "completed"]);
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual([null, "pass"]);
  });

  it("reuses the alert when the later-ending reading criterion is reported and the remaining end is earlier", async () => {
    const c = await setup();
    const live = new Date(Date.now() - 20 * DAY);
    const longer = "Over 3 days live, the owner's paste of the readout is quoted on the ticket";
    const t = await c.ticket({
      systemState: "watching",
      mergeCommit: "b".repeat(40),
      mergedAt: live,
      liveAt: live,
      acceptanceCriteria: [{ text: READING, after: "merge" }, { text: longer, after: "merge" }],
      stateNote: null,
    });
    // Ends at day 7 (reading) and day 14 (duration reading); no watchUntil set.
    await sweepAt(c, new Date(live.getTime() + 13 * DAY));
    c.woken.length = 0;
    const alertAtDate = new Date(live.getTime() + 14 * DAY + HOUR);
    await sweepAt(c, alertAtDate);
    expect(c.woken).toEqual([{ agentId: c.dev.id, reason: WATCH_NEEDS_READING_REASON, ticketId: t.id }]);
    c.woken.length = 0;
    await c.db.update(tickets).set({ stateNote: "2 pass: quoted the readout" }).where(eq(tickets.id, t.id));
    await sweepAt(c, new Date(alertAtDate.getTime() + 2 * HOUR));
    expect(c.woken).toEqual([]);
    await sweepAt(c, new Date(alertAtDate.getTime() + 11 * HOUR));
    expect((await c.row(t.id)).systemState).toBe("watching");
    await sweepAt(c, new Date(alertAtDate.getTime() + 13 * HOUR));
    const after = await c.row(t.id);
    expect([after.systemState, after.outcome]).toEqual(["done", "completed"]);
    expect(readVerdicts(after.acceptanceCriteria as never, after.stateNote).map((r) => r.verdict)).toEqual([null, "pass"]);
  });
});
