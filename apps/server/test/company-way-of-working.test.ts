// BOS-3464: a company package carries each agent's lasting notes and the watchdog's limits, and an import puts them back.
// Each test here fails on the code before it: the export had no notes file and only the watchdog's switch.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { DEFAULT_WATCHDOG } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agentNotes, agents, companies } from "../src/db/schema.js";
import { screenNotes, screenWatchdog } from "../src/services/company-way-of-working.js";
import { daysFromToday } from "./helpers/today.js";

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const exportOf = async (companyId: string) => unzipSync(new Uint8Array((await req("GET", `/api/companies/${companyId}/export`)).rawPayload));
  const importZip = async (files: Record<string, Uint8Array>, name: string) => {
    const co = JSON.parse(strFromU8(files["company.json"]!));
    const zip = zipSync({ ...files, "company.json": strToU8(JSON.stringify({ ...co, name })) });
    const res = await req("POST", "/api/companies/import", { zip: Buffer.from(zip).toString("base64") });
    return { res, body: res.json() as { companyId: string; checklist: string[]; notesCame: number; notesSkipped: string[] } };
  };
  const notesOf = async (companyId: string) => {
    const rows = await db.select({ agent: agents.name, title: agentNotes.title, text: agentNotes.text, why: agentNotes.why, source: agentNotes.source, reviewBy: agentNotes.reviewBy, ticketId: agentNotes.ticketId, requestedBy: agentNotes.requestedByAgentId }).from(agentNotes).innerJoin(agents, eq(agents.id, agentNotes.agentId)).where(eq(agentNotes.companyId, companyId));
    return rows.sort((a, b) => `${a.agent}${a.title}`.localeCompare(`${b.agent}${b.title}`));
  };
  return { req, db, exportOf, importZip, notesOf };
}

const note = (title: string, extra: Record<string, unknown> = {}) => ({ title, text: `Always ${title.toLowerCase()}.`, why: `The owner said: "please ${title.toLowerCase()} every time"`, source: "chat", ...extra });

describe("a company package carries the way of working (BOS-3464)", () => {
  it("round trips each agent's lasting notes and the watchdog's limits onto the matching agents", async () => {
    const { req, db, exportOf, importZip, notesOf } = await setup();
    const { company } = (await req("POST", "/api/companies", { name: "Moving Co" })).json() as { company: { id: string } };
    const cid = company.id;
    // A new company starts with its CEO; the CEO holds 3 notes and a second agent holds 1.
    const [ceo] = await db.select({ id: agents.id, name: agents.name }).from(agents).where(and(eq(agents.companyId, cid), eq(agents.role, "ceo")));
    const eng = (await req("POST", `/api/companies/${cid}/agents`, { name: "Rhoda", template: "engineer" })).json() as { id: string };
    // BOS-3564: a review date near today is a year out, so it is never already past when the real clock reads it.
    const reviewBy = daysFromToday(365);
    await db.insert(agentNotes).values([
      { companyId: cid, agentId: ceo!.id, ...note("Keep replies short"), reviewBy },
      { companyId: cid, agentId: ceo!.id, ...note("Name the ticket", { source: "owner" }) },
      { companyId: cid, agentId: ceo!.id, ...note("Ask before spending") },
      { companyId: cid, agentId: eng.id, ...note("Run the quick check", { source: "ticket" }) },
    ]);
    expect((await req("PATCH", `/api/companies/${cid}/watchdog`, { inProgressHours: 5, alertMinutes: 45, maxNudgesPerHour: 20, recordOnly: true })).statusCode).toBe(200);

    const files = await exportOf(cid);
    const written = JSON.parse(strFromU8(files["agent-notes.json"]!)) as Array<{ agent: string; name: string; role: string; title: string }>;
    expect(written.map((n) => `${n.name}/${n.role}/${n.agent}/${n.title}`).sort()).toEqual([`${ceo!.name}/ceo/ceo/Ask before spending`, `${ceo!.name}/ceo/ceo/Keep replies short`, `${ceo!.name}/ceo/ceo/Name the ticket`, "Rhoda/worker/rhoda/Run the quick check"]);
    expect(JSON.parse(strFromU8(files["company.json"]!)).watchdog).toMatchObject({ inProgressHours: 5, alertMinutes: 45, maxNudgesPerHour: 20 });

    const { res, body } = await importZip(files, "Arrived Co");
    expect(res.statusCode).toBe(201);
    expect(body.notesCame).toBe(4);
    expect(body.notesSkipped).toEqual([]);
    expect(body.checklist.some((l) => l.startsWith("4 lasting notes came in for 2 agents."))).toBe(true);

    // Each note is on the agent of the same name, with its words, its source and its review day.
    const who = ceo!.name;
    expect((await notesOf(body.companyId)).map((n) => ({ ...n, ticketId: undefined, requestedBy: undefined }))).toEqual([
      { agent: who, title: "Ask before spending", text: "Always ask before spending.", why: 'The owner said: "please ask before spending every time"', source: "chat", reviewBy: null, ticketId: undefined, requestedBy: undefined },
      { agent: who, title: "Keep replies short", text: "Always keep replies short.", why: 'The owner said: "please keep replies short every time"', source: "chat", reviewBy, ticketId: undefined, requestedBy: undefined },
      { agent: who, title: "Name the ticket", text: "Always name the ticket.", why: 'The owner said: "please name the ticket every time"', source: "owner", reviewBy: null, ticketId: undefined, requestedBy: undefined },
      { agent: "Rhoda", title: "Run the quick check", text: "Always run the quick check.", why: 'The owner said: "please run the quick check every time"', source: "ticket", reviewBy: null, ticketId: undefined, requestedBy: undefined },
    ]);
    // Nothing points at a ticket or agent of the old server.
    expect((await notesOf(body.companyId)).every((n) => n.ticketId === null && n.requestedBy === null)).toBe(true);
    // The old company's notes are untouched.
    expect(await notesOf(cid)).toHaveLength(4);

    // The limits came in; the rehearsal switch is a safeguard and stayed at its default.
    const [made] = await db.select({ w: companies.watchdog }).from(companies).where(eq(companies.id, body.companyId));
    expect(made!.w).toMatchObject({ ...DEFAULT_WATCHDOG, inProgressHours: 5, alertMinutes: 45, maxNudgesPerHour: 20, recordOnly: false, enabled: true });
    expect(body.checklist).toContain("Scrum Master watchdog limits: 3 came in from the package (inProgressHours, maxNudgesPerHour, alertMinutes). Check them in Settings → Watchdog.");
    expect(body.checklist).toContain("Kept off: the Scrum Master watchdog's rehearsal mode, where it only writes down what it would do. The package had it on. To change it, use Settings → Watchdog.");
  });

  it("lists a note whose agent isn't in the package as skipped, and never gives it to another agent", async () => {
    const { req, db, exportOf, importZip, notesOf } = await setup();
    const { company } = (await req("POST", "/api/companies", { name: "Gap Co" })).json() as { company: { id: string } };
    const cid = company.id;
    const eng = (await req("POST", `/api/companies/${cid}/agents`, { name: "Rhoda", template: "engineer" })).json() as { id: string };
    await db.insert(agentNotes).values({ companyId: cid, agentId: eng.id, ...note("Run the quick check") });
    const files = await exportOf(cid);
    const list = JSON.parse(strFromU8(files["agent-notes.json"]!)) as Array<Record<string, unknown>>;
    // Three hand-edited entries: an agent the package doesn't hold, a name held with another role, and a folder name of another agent.
    const edited = [...list, { ...list[0], agent: "ghost", name: "Ghost", title: "From a ghost" }, { ...list[0], role: "manager", title: "Wrong role" }, { ...list[0], name: "Maple", agent: "rhoda", title: "Wrong name" }];
    const { res, body } = await importZip({ ...files, "agent-notes.json": strToU8(JSON.stringify(edited)) }, "Gap Arrived");
    expect(res.statusCode).toBe(201);
    expect(body.notesCame).toBe(1);
    expect(body.notesSkipped).toEqual([
      'Lasting note "From a ghost" for Ghost was skipped: the package has no worker called Ghost.',
      'Lasting note "Wrong role" for Rhoda was skipped: the package has no manager called Rhoda.',
      'Lasting note "Wrong name" for Maple was skipped: the package has no worker called Maple.',
    ]);
    for (const line of body.notesSkipped) expect(body.checklist).toContain(line);
    expect((await notesOf(body.companyId)).map((n) => `${n.agent}/${n.title}`)).toEqual(["Rhoda/Run the quick check"]);
  });

  it("exports a company with no notes and default limits as before, apart from the two new fields named here", async () => {
    const { req, exportOf } = await setup();
    const { company } = (await req("POST", "/api/companies", { name: "Plain Co" })).json() as { company: { id: string } };
    const files = await exportOf(company.id);
    // The one new file is empty, and the watchdog part of company.json is the defaults it always meant (only the switch was written before).
    expect(JSON.parse(strFromU8(files["agent-notes.json"]!))).toEqual([]);
    const { watchdog, ...rest } = JSON.parse(strFromU8(files["company.json"]!));
    expect(watchdog).toEqual(DEFAULT_WATCHDOG);
    expect(Object.keys(rest).sort()).toEqual(["goalCheckDays", "mission", "name", "ownerApprovesEngagements", "reviewPolicy", "ticketPrefix"]);
    // Every other file is one the export wrote before.
    expect(Object.keys(files).filter((f) => !["agent-notes.json", "company.json"].includes(f)).sort()).toEqual(
      ["agents/ceo/INSTRUCTIONS.md", "agents/ceo/agent.json", "agents/wiki-maintainer/agent.json", "deploy-targets.json", "manifest.json", "permission-rules.json", "plan.json", "secrets.json", "settings.json", "skills.json", "tool-servers.json"],
    );
  });

  it("still imports a package made before this change, with no notes file and only the watchdog's switch", async () => {
    const { req, db, exportOf, importZip, notesOf } = await setup();
    const { company } = (await req("POST", "/api/companies", { name: "Old Co" })).json() as { company: { id: string } };
    await req("POST", `/api/companies/${company.id}/agents`, { name: "Rhoda", template: "engineer" });
    const files = await exportOf(company.id);
    const { "agent-notes.json": _dropped, ...older } = files;
    const co = JSON.parse(strFromU8(older["company.json"]!));
    const { res, body } = await importZip({ ...older, "company.json": strToU8(JSON.stringify({ ...co, watchdog: { enabled: true } })) }, "Old Arrived");
    expect(res.statusCode).toBe(201);
    expect(body.notesCame).toBe(0);
    expect(await notesOf(body.companyId)).toEqual([]);
    const [made] = await db.select({ w: companies.watchdog }).from(companies).where(eq(companies.id, body.companyId));
    expect(made!.w).toEqual(DEFAULT_WATCHDOG);
  });
});

describe("screenNotes and screenWatchdog, the pure rules behind the preview and the import (BOS-3464)", () => {
  const team = [
    { slug: "rhoda", name: "Rhoda", role: "worker" },
    { slug: "rhoda-2", name: "Rhoda", role: "worker" },
  ];
  const entry = (extra: Record<string, unknown> = {}) => ({ agent: "rhoda", name: "Rhoda", role: "worker", title: "Be brief", text: "Keep it short.", why: "The owner asked for it.", source: "chat", reviewBy: null, ...extra });

  it("sends a note to the agent in its own folder when two agents share a name and role, and to nobody when it can't tell", () => {
    expect(screenNotes([entry({ agent: "rhoda-2" })], team).keep.map((n) => n.slug)).toEqual(["rhoda-2"]);
    const lone = screenNotes([entry({ agent: "gone" })], [team[0]!]);
    expect(lone.keep.map((n) => n.slug)).toEqual(["rhoda"]); // only one agent has that name and role: it is that agent's
    const unsure = screenNotes([entry({ agent: "gone" })], team);
    expect(unsure.keep).toEqual([]);
    expect(unsure.skipped).toEqual(['Lasting note "Be brief" for Rhoda was skipped: the package has no worker called Rhoda.']);
  });

  it("holds a package's notes to the limits of the owner's own", () => {
    const key = ["sk-live", "MADEUPVALUE-zzqqxx-12345"].join("-"); // joined: no key-shaped line for the secret scans (BOS-1932)
    const r = screenNotes(
      [entry({ title: "x".repeat(81) }), entry({ title: "Long", text: "y".repeat(501) }), entry({ title: "Empty", why: "  " }), entry({ title: "Key", text: `use ${key}` }), entry({ title: "Be brief" }), entry({ title: " be  BRIEF " }), "not a note", entry({ title: "Bad day", reviewBy: "2027-02-31" })],
      [team[0]!],
    );
    expect(r.keep.map((n) => [n.title, n.reviewBy])).toEqual([["Be brief", null], ["Bad day", null]]);
    expect(r.skipped.map((l) => l.replace(/"[^"]*"/, '"…"'))).toEqual([
      'Lasting note "…" for Rhoda was skipped: its title is over 80 characters.',
      'Lasting note "…" for Rhoda was skipped: its text is over 500 characters.',
      'Lasting note "…" for Rhoda was skipped: its why is empty.',
      'Lasting note "…" for Rhoda was skipped: it looks like it holds a password or key.',
      'Lasting note "…" for Rhoda was skipped: Rhoda already has a note with that title.',
      "Lasting note 7 was skipped: it couldn't be read.",
    ]);
  });

  it("keeps at most the allowed notes per agent, and says so when the file isn't a list", () => {
    const many = Array.from({ length: 22 }, (_, i) => entry({ title: `Note ${i}` }));
    const r = screenNotes(many, [team[0]!]);
    expect(r.keep).toHaveLength(20);
    expect(r.skipped).toHaveLength(2);
    expect(screenNotes({ nope: 1 }, [team[0]!]).problem).toMatch(/isn't a list of notes/);
    expect(screenNotes(undefined, [team[0]!])).toEqual({ keep: [], skipped: [], problem: null });
  });

  it("takes watchdog limits within their ranges and never loosens a safeguard", () => {
    const r = screenWatchdog({ enabled: false, recordOnly: true, progressContract: false, inProgressHours: 6, alertMinutes: 1, reviewBounces: "many", unassignedMinutes: 15 });
    expect(r.settings).toEqual({ ...DEFAULT_WATCHDOG, inProgressHours: 6 });
    expect(r.lines.join("\n")).toContain("1 came in from the package (inProgressHours)");
    expect(r.lines.join("\n")).toContain("(reviewBounces, alertMinutes) kept their defaults");
    expect(r.lines.join("\n")).toContain("rehearsal mode");
    expect(r.lines.join("\n")).toContain("progress contract");
    expect(screenWatchdog(undefined)).toEqual({ settings: DEFAULT_WATCHDOG, lines: [] });
    expect(screenWatchdog({ enabled: true }).lines).toEqual([]);
  });
});
