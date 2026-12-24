// BOS-4626: an ended watch must close or raise one alert, never write a pass for work nobody reported, and the Board,
// tickets tool and ticket page must show the same end date the sweep uses. A no-code ticket whose approved work landed
// (no commit) is in Watching too, and always has an end date.
import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { readVerdicts } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { checkTicketLinks, tickets } from "../src/db/schema.js";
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
  const endSweep = (at = new Date()) => watchEndSweeps(db, { now: () => at, notify: async (agentId, i) => void woken.push({ agentId, reason: i.reason, ticketId: i.ticketId }), close: (id, outcome) => built.work.updateTicket(id, { state: "done", outcome: outcome ?? "completed", overLimit: true }) });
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
    const live = new Date("2026-12-01T12:00:00.000Z");
    const eventText = "On the next real server update, the update card closes by itself";
    const durationText = "Over 3 days live, nothing fails";
    const event = await c.ticket({ systemState: "watching", mergeCommit: "a".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [{ text: eventText, after: "merge" }], stateNote: null });
    const duration = await c.ticket({ systemState: "watching", mergeCommit: "a".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [{ text: durationText, after: "merge" }], stateNote: null });
    const eventEnd = new Date(live.getTime() + 7 * DAY).toISOString();
    const durationEnd = new Date(live.getTime() + 14 * DAY).toISOString();
    expect((await c.card(event.id))?.watchEndsAt).toBe(eventEnd);
    expect((await c.card(event.id))?.watchEndDefault).toBe(false);
    expect((await c.card(event.id))?.watchStartedAt).toBe(live.toISOString());
    expect((await c.card(duration.id))?.watchEndsAt).toBe(durationEnd);
    expect((await c.card(duration.id))?.watchEndDefault).toBe(false);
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
    const live = new Date("2026-12-01T12:00:00.000Z");
    const t = await c.ticket({ systemState: "watching", mergeCommit: "a".repeat(40), mergedAt: live, liveAt: live, acceptanceCriteria: [] as never, stateNote: null });
    const end = new Date(live.getTime() + 14 * DAY).toISOString();
    expect((await c.card(t.id))?.watchEndsAt).toBe(end);
    expect((await c.card(t.id))?.watchEndDefault).toBe(true);
    const page = (await c.get(`/api/tickets/${t.id}`)).json() as { watchEndsAt: string | null; watchEndDefault: boolean };
    expect(page.watchEndsAt).toBe(end);
    expect(page.watchEndDefault).toBe(true);
  });
});
