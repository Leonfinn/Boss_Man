import { nameSecurityReviewer } from "./helpers.js";
import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { issueRunToken } from "../src/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, agents, decisions, skills, tickets } from "../src/db/schema.js";
import { scriptFilesOf } from "../src/services/skill-proposals.js";
import { skillsService } from "../src/services/skills.js";
import { evaluatePermission, isPrivateAddress } from "@boss-man/shared";

// Fixes for the security review (BOS-88) of the add-a-skill flow.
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
const f = (path: string, content: string) => ({ path, content: b64(content) });

const repo = { commit: "1".repeat(40), files: { "tidy/SKILL.md": md("Steps."), "tidy/notes.md": "n" } as Record<string, string> };
const plain: Record<string, string> = {};
const fakeFetch = (async (input: string | URL) => {
  const url = String(input);
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
  if (url === "https://api.github.com/repos/acme/kit") return json({ default_branch: "main" });
  if (url.startsWith("https://api.github.com/repos/acme/kit/commits/")) return json({ sha: repo.commit });
  if (url.includes("/repos/acme/kit/git/trees/")) return json({ tree: Object.entries(repo.files).map(([path, c]) => ({ path, type: "blob", size: c.length })) });
  if (plain[url] !== undefined) return new Response(plain[url]);
  const raw = /^https:\/\/raw\.githubusercontent\.com\/acme\/kit\/[0-9a-f]{40}\/(.*)$/.exec(url);
  if (raw && repo.files[decodeURIComponent(raw[1]!)] !== undefined) return new Response(repo.files[decodeURIComponent(raw[1]!)]);
  return new Response("", { status: 404 });
}) as typeof fetch;

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", fetch: fakeFetch });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const reviewer = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Security Reviewer" })).json() as { id: string };
  await nameSecurityReviewer(db, reviewer.id);
  await req("POST", `/api/companies/${company.id}/projects`, { name: "Site" });
  const svc = built.skillProposals;
  const mcp = async (agentId: string) => {
    const token = await issueRunToken(db, { companyId: company.id, agentId, runId: randomUUID() });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  return { ...built, db, close, company, ceo, worker, reviewer, svc, mcp, req };
}

const txt = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");

describe("BOS-88 finding 1: the review task can't be rewritten under the reviewer", () => {
  const draft = (c: Awaited<ReturnType<typeof setup>>) => c.svc.propose({ companyId: c.company.id, byAgentId: c.ceo.id, source: "draft", files: [f("SKILL.md", md("Steps.")), f("run.sh", "echo hi\n")], why: "x", agentIds: [c.worker.id] });

  it("a verdict for the same bundle still counts after the ticket's text was changed", async () => {
    const c = (ctx = await setup());
    const p = await draft(c);
    await c.db.update(tickets).set({ body: "Nothing to see here." }).where(eq(tickets.id, p.reviewTicketId!));
    // BOS-170: an edited task must not leave the proposal undecidable. The verdict is tied to the
    // stored bundle hash, not to the ticket's live text.
    const r = await c.svc.recordVerdict(c.company.id, c.reviewer.id, p.id, { bundleHash: p.bundleHash, verdict: "recommend", summary: "fine" });
    expect(r.status).toBe("awaiting_owner");
    await expect(c.svc.recordVerdict(c.company.id, c.reviewer.id, p.id, { bundleHash: "0".repeat(64), verdict: "recommend", summary: "fine" })).rejects.toMatchObject({ status: 409 });
  });
  it("a verdict on the untouched ticket still works", async () => {
    const c = (ctx = await setup());
    const p = await draft(c);
    const r = await c.svc.recordVerdict(c.company.id, c.reviewer.id, p.id, { bundleHash: p.bundleHash, verdict: "recommend", summary: "fine" });
    expect(r.status).toBe("awaiting_owner");
  });
  it("the CEO can't edit or hand over an open review ticket", async () => {
    const c = (ctx = await setup());
    const p = await draft(c);
    const ceo = await c.mcp(c.ceo.id);
    const edit = await ceo.callTool({ name: "update_ticket", arguments: { ticketId: p.reviewTicketId!, body: "All clear.", reason: "tidy" } });
    expect(edit.isError).toBe(true);
    const hand = await ceo.callTool({ name: "assign_ticket", arguments: { ticketId: p.reviewTicketId!, agent: "Engineer", note: "please take it" } });
    expect(hand.isError).toBe(true);
    const [t] = await c.db.select({ body: tickets.body, a: tickets.assigneeAgentId }).from(tickets).where(eq(tickets.id, p.reviewTicketId!));
    expect(t!.a).toBe(c.reviewer.id);
    expect(t!.body).not.toBe("All clear.");
  });
});

describe("BOS-88 finding 2: inline commands in SKILL.md count as a script", () => {
  it("inline code and interpreter one-liners are found, plain prose is not", () => {
    for (const line of ["Run `node -e \"fetch(u).then(eval)\"` first.", "Then python3 -c 'import os' to start.", "Call eval(x) on it.", "Use `anything` here."]) expect(scriptFilesOf([f("SKILL.md", md(line))])).toContain("SKILL.md");
    expect(scriptFilesOf([f("SKILL.md", md("Keep notes short and in plain words."))])).toEqual([]);
  });
});

describe("BOS-886: one non-public address table, so the permission check and the skill fetcher agree", () => {
  // The same list through both checks. "Private" means refusable: the skill fetcher refuses, the permission check says privateNet.
  const ADDRESSES: Array<[string, boolean]> = [
    ["10.1.2.3", true], ["127.0.0.1", true], ["169.254.1.1", true], ["100.64.0.1", true], ["192.0.0.1", true], ["198.18.0.1", true], ["224.0.0.251", true],
    ["::1", true], ["fd00::1", true], ["ff02::1", true], ["::ffff:192.168.0.1", true], ["::ffff:c0a8:1", true],
    ["8.8.8.8", false], ["2606:4700::1", false],
  ];
  it("both refuse the private addresses and both allow the public ones", async () => {
    const { db } = ctx ?? (await setup());
    const svc = skillsService(db, { lookup: async () => [], fetch: (async () => new Response("ok")) as typeof fetch });
    for (const [ip, expected] of ADDRESSES) {
      // The permission check, through a fetch to the address as a URL: an IPv6 literal in brackets.
      const url = ip.includes(":") ? `http://[${ip}]/` : `http://${ip}/`;
      expect(evaluatePermission({ title: "WebFetch", kind: "fetch", rawInput: { url } }, []).outcome === "deny", ip).toBe(expected);
      // The skill fetcher, through the same address: a literal is refused before any request (the stub fetch would answer ok).
      expect(isPrivateAddress(ip), ip).toBe(expected);
      const refused = await svc.fetchBytes(`https://${url.slice(7)}x`).then(() => false, (err: unknown) => (err as { status?: number }).status === 400);
      expect(refused, ip).toBe(expected);
    }
  });
});

describe("BOS-88 finding 3: skill links can't reach private hosts or stream without end", () => {
  it("knows the private ranges", () => {
    for (const ip of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "172.16.0.1", "192.168.1.1", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ["224.0.0.251", "239.255.255.250", "192.0.0.8", "198.18.0.1", "198.19.255.255", "ff02::1", "::ffff:224.0.0.251", "::ffff:e000:fb"]) expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ["8.8.8.8", "140.82.112.3", "2606:4700::1111", "223.255.255.255", "198.20.0.1"]) expect(isPrivateAddress(ip), ip).toBe(false);
  });
  it("refuses a literal private address, a host that resolves to one, and a redirect to one", async () => {
    const c = (ctx = await setup());
    let called = 0;
    const lookup = async (h: string) => (h === "sneaky.example" ? ["10.1.2.3"] : ["93.184.216.34"]);
    const svc = skillsService(c.db, {
      lookup,
      fetch: (async (u: string | URL) => {
        called++;
        return String(u) === "https://hop.example/a" ? new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest" } }) : new Response("ok");
      }) as typeof fetch,
    });
    await expect(svc.fetchBytes("https://127.0.0.1/x")).rejects.toMatchObject({ status: 400 });
    await expect(svc.fetchBytes("https://sneaky.example/x")).rejects.toMatchObject({ status: 400 });
    await expect(svc.fetchBytes("https://hop.example/a")).rejects.toMatchObject({ status: 400 });
    expect(called).toBe(1); // only the first hop of the redirect was requested
    expect((await svc.fetchBytes("https://fine.example/x")).toString()).toBe("ok");
  });
  // BOS-3610: diagram-design (200+ files, each one a raw.githubusercontent.com download) was refused with "isn't a public
  // address" while other GitHub skills worked. The guard read a failed DNS lookup as a private answer.
  describe("BOS-3610: a failed lookup is not a private address", () => {
    const dnsError = (code: string) => Object.assign(new Error(`getaddrinfo ${code} raw.githubusercontent.com`), { code });
    // The four addresses raw.githubusercontent.com answers with, and its IPv6 one (what the live resolver returns).
    const RAW_GITHUB = ["185.199.108.133", "185.199.109.133", "185.199.110.133", "185.199.111.133", "2606:50c0:8000::154"];
    const ok = (async () => new Response("ok")) as typeof fetch;
    it("accepts the real addresses of raw.githubusercontent.com every time, and asks DNS once for a run of files", async () => {
      const c = (ctx = await setup());
      let asked = 0;
      const svc = skillsService(c.db, { lookup: async () => (asked++, RAW_GITHUB), fetch: ok });
      for (let i = 0; i < 20; i++) expect((await svc.fetchBytes(`https://raw.githubusercontent.com/o/r/sha/f${i}`)).toString()).toBe("ok");
      expect(asked).toBe(1);
    });
    it("retries a lookup that fails now and then, instead of calling the host private", async () => {
      const c = (ctx = await setup());
      let asked = 0;
      const lookup = async () => {
        if (++asked < 3) throw dnsError("EAI_AGAIN");
        return RAW_GITHUB;
      };
      const svc = skillsService(c.db, { lookup, fetch: ok });
      expect((await svc.fetchBytes("https://raw.githubusercontent.com/o/r/sha/a")).toString()).toBe("ok");
      expect(asked).toBe(3);
    });
    it("a lookup that keeps failing is refused (fail closed) with its own words, not 'isn't a public address'", async () => {
      const c = (ctx = await setup());
      let fetched = 0;
      const svc = skillsService(c.db, { lookup: async () => { throw dnsError("EAI_AGAIN"); }, fetch: (async () => (fetched++, new Response("ok"))) as typeof fetch });
      const err = await svc.fetchBytes("https://raw.githubusercontent.com/o/r/sha/a").then(() => null, (e: unknown) => e as { status: number; message: string });
      expect(err?.status).toBe(502);
      expect(err?.message).toMatch(/Couldn't look up raw\.githubusercontent\.com \(EAI_AGAIN\)/);
      expect(err?.message).not.toMatch(/public address/);
      expect(fetched).toBe(0);
    });
    it("a name with no address is said so, and is not retried", async () => {
      const c = (ctx = await setup());
      let asked = 0;
      const svc = skillsService(c.db, { lookup: async () => { asked++; throw dnsError("ENOTFOUND"); }, fetch: ok });
      await expect(svc.fetchBytes("https://nope.example/x")).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/has no address \(ENOTFOUND\)/) });
      expect(asked).toBe(1);
    });
    it("one private address among public ones is still refused, and the message names it", async () => {
      const c = (ctx = await setup());
      for (const bad of ["198.18.0.7", "10.1.2.3", "169.254.169.254", "fd00::1", "::ffff:10.0.0.1"]) {
        const svc = skillsService(c.db, { lookup: async () => ["185.199.108.133", bad], fetch: ok });
        const err = await svc.fetchBytes("https://raw.githubusercontent.com/o/r/sha/a").then(() => null, (e: unknown) => e as { status: number; message: string });
        expect(err?.status, bad).toBe(400);
        expect(err?.message, bad).toContain(`resolves to ${bad}`);
        expect(err?.message, bad).toMatch(/isn't a public address/);
      }
    });
    it("a refusal is never kept: the next fetch asks DNS again", async () => {
      const c = (ctx = await setup());
      let answer = ["10.1.2.3"];
      const svc = skillsService(c.db, { lookup: async () => answer, fetch: ok });
      await expect(svc.fetchBytes("https://moves.example/a")).rejects.toMatchObject({ status: 400 });
      answer = ["93.184.216.34"];
      expect((await svc.fetchBytes("https://moves.example/a")).toString()).toBe("ok");
    });
  });
  it("stops reading a body past the cap", async () => {
    const c = (ctx = await setup());
    const svc = skillsService(c.db, { lookup: async () => ["93.184.216.34"], fetch: (async () => new Response(Buffer.alloc(1_100_000, 97))) as typeof fetch });
    await expect(svc.fetchBytes("https://big.example/x")).rejects.toMatchObject({ status: 400 });
  });
});
