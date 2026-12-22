// BOS-3613: real upstream skills (test/fixtures/upstream-skills, MIT, copied unchanged) through every way a skill enters
// a library. Each stored SKILL.md, and each file of the skill's folder, must be the upstream bytes exactly. Before the
// fix the "Paperclip export (default)" path stored only the frontmatter: that is how ~50 HolidayHours skills lost their text.
// GitHub is answered from the fixture folders, so nothing here uses the network.
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { strToU8, unzipSync, zipSync } from "fflate";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { skillProposals, skills } from "../src/db/schema.js";
import { eq } from "drizzle-orm";
import { SKILL_ADD } from "../src/services/decisions.js";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "upstream-skills");
const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));
// Each fixture folder is one repository: "owner-repo" → owner/repo, its files at their repository paths.
const REPOS = Object.fromEntries(
  readdirSync(FIX)
    .filter((n) => statSync(join(FIX, n)).isDirectory())
    .map((n) => {
      const [owner, ...rest] = n.split("-");
      return [`${owner}/${rest.join("-")}`, Object.fromEntries(walk(join(FIX, n)).map((f) => [relative(join(FIX, n), f), readFileSync(f)]))] as const;
    }),
) as Record<string, Record<string, Buffer>>;
const CASES = [
  { name: "writing-plans", repo: "obra/superpowers", dir: "skills/writing-plans" },
  { name: "seo-geo", repo: "AgriciDaniel/claude-seo", dir: "skills/seo-geo" },
  { name: "create-prd", repo: "phuryn/pm-skills", dir: "pm-execution/skills/create-prd" },
  { name: "humanizer", repo: "blader/humanizer", dir: "" },
];
/** The skill's own folder, as upstream has it: path inside the folder → bytes. */
const folderOf = (c: (typeof CASES)[number]) =>
  Object.fromEntries(Object.entries(REPOS[c.repo]!).filter(([p]) => !c.dir || p.startsWith(`${c.dir}/`)).map(([p, b]) => [c.dir ? p.slice(c.dir.length + 1) : p, b]));

const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
const fakeGitHub = (async (input: string | URL) => {
  const url = String(input);
  for (const [repo, files] of Object.entries(REPOS)) {
    const api = `https://api.github.com/repos/${repo}`;
    if (url === api) return json({ default_branch: "main" });
    if (url === `${api}/commits/main`) return json({ sha: SHA });
    if (url === `${api}/git/trees/${SHA}?recursive=1`) return json({ tree: Object.keys(files).map((p) => ({ path: p, type: "blob", size: files[p]!.length })) });
    const raw = `https://raw.githubusercontent.com/${repo}/${SHA}/`;
    const hit = url.startsWith(raw) ? files[decodeURIComponent(url.slice(raw.length))] : undefined;
    if (hit) return new Response(new Uint8Array(hit));
  }
  return new Response("not found", { status: 404 });
}) as typeof fetch;

let ctx: Awaited<ReturnType<typeof setup>>;
async function setup() {
  const { db, close } = await openPglite(undefined, { fresh: true });
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, fetch: fakeGitHub });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  let n = 0;
  const company = async () => (await req("POST", "/api/companies", { name: `Co ${++n}` })).json() as { company: { id: string }; ceo: { id: string } };
  return { db, built, req, company, next: () => ++n, close: async () => (await built.app.close(), await close()) };
}
beforeAll(async () => {
  ctx = await setup();
});
afterAll(async () => ctx?.close());

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
/** The stored files of one company's skill, path → bytes. */
async function stored(companyId: string, name: string) {
  const [row] = (await ctx.db.select().from(skills).where(eq(skills.companyId, companyId))).filter((r) => r.name === name);
  expect(row, `${name} stored`).toBeTruthy();
  return { row: row!, files: Object.fromEntries(row!.files.map((f) => [f.path, Buffer.from(f.content, "base64")])) };
}
/** Every upstream file is stored with the same bytes, SKILL.md included. */
function sameAsUpstream(files: Record<string, Buffer>, c: (typeof CASES)[number], only?: string[]) {
  const up = folderOf(c);
  for (const p of only ?? Object.keys(up)) expect(files[p]?.equals(up[p]!), `${c.name}: ${p} byte for byte`).toBe(true);
  expect(Object.keys(files).sort()).toEqual((only ?? Object.keys(up)).sort());
}
const link = (c: (typeof CASES)[number]) => `https://github.com/${c.repo}/tree/main${c.dir ? `/${c.dir}` : ""}`;

describe("real upstream skills keep their text on every way in (BOS-3613)", () => {
  for (const c of CASES) {
    it(`${c.name}: Settings upload of the SKILL.md alone, a folder and a zip`, async () => {
      const up = folderOf(c);
      const alone = await ctx.company();
      expect((await ctx.req("POST", `/api/companies/${alone.company.id}/skills`, { from: "upload", files: [{ path: "SKILL.md", content: b64(up["SKILL.md"]!) }] })).statusCode).toBe(201);
      sameAsUpstream((await stored(alone.company.id, c.name)).files, c, ["SKILL.md"]);

      const folder = await ctx.company();
      const picked = Object.entries(up).map(([p, b]) => ({ path: `${c.name}/${p}`, content: b64(b) }));
      expect((await ctx.req("POST", `/api/companies/${folder.company.id}/skills`, { from: "upload", files: picked })).statusCode).toBe(201);
      sameAsUpstream((await stored(folder.company.id, c.name)).files, c);

      // Zipped, then unzipped the way the page does (apps/web Skills.tsx readUpload).
      const zipCo = await ctx.company();
      const unzipped = Object.entries(unzipSync(zipSync(Object.fromEntries(Object.entries(up).map(([p, b]) => [`${c.name}/${p}`, new Uint8Array(b)])))))
        .filter(([p]) => !p.endsWith("/") && !p.startsWith("__MACOSX/"))
        .map(([path, d]) => ({ path, content: b64(d) }));
      expect((await ctx.req("POST", `/api/companies/${zipCo.company.id}/skills`, { from: "upload", files: unzipped })).statusCode).toBe(201);
      sameAsUpstream((await stored(zipCo.company.id, c.name)).files, c);
    });

    it(`${c.name}: from a link, an agent's proposal, a Boss Man export and import, and a copy`, async () => {
      const co = await ctx.company();
      expect((await ctx.req("POST", `/api/companies/${co.company.id}/skills`, { from: "link", url: link(c) })).statusCode).toBe(201);
      sameAsUpstream((await stored(co.company.id, c.name)).files, c);

      const pco = await ctx.company();
      const p = await ctx.built.skillProposals.propose({ companyId: pco.company.id, byAgentId: pco.ceo.id, source: "link", url: link(c), why: "test", agentIds: [pco.ceo.id] });
      const [prow] = await ctx.db.select().from(skillProposals).where(eq(skillProposals.id, p.id));
      sameAsUpstream(Object.fromEntries(prow!.files.map((f) => [f.path, Buffer.from(f.content, "base64")])), c);

      const exp = await ctx.req("GET", `/api/companies/${co.company.id}/export`);
      const imp = await ctx.req("POST", "/api/companies/import", { zip: exp.rawPayload.toString("base64"), name: `Imported ${ctx.next()}` });
      expect(imp.statusCode).toBe(201);
      sameAsUpstream((await stored(imp.json().companyId, c.name)).files, c);

      const other = await ctx.company();
      const src = await stored(co.company.id, c.name);
      expect((await ctx.req("POST", `/api/companies/${other.company.id}/skills/copy`, { skillId: src.row.id })).statusCode).toBe(201);
      sameAsUpstream((await stored(other.company.id, c.name)).files, c);
    });

    it(`${c.name}: a Paperclip export, as a pointer (its default) and with the files vendored`, async () => {
      const up = folderOf(c);
      // What Paperclip's buildReferencedSkillMarkdown writes for a GitHub skill: frontmatter and a pointer, no body.
      const pointer = ["---", `slug: "${c.name}"`, `name: "${c.name}"`, `description: "From ${c.repo}."`, "metadata:", "  sources:", '    - kind: "github-dir"', `      repo: "${c.repo}"`, `      path: "${c.dir}"`, `      commit: "${SHA}"`, '      trackingRef: "main"', "---", ""].join("\n");
      const base = { "COMPANY.md": '---\nname: "PC"\nschema: "agentcompanies/v1"\n---\nX.\n', "agents/boss/AGENTS.md": `---\nname: "Boss"\nskills:\n  - "${c.repo}/${c.name}"\n---\nRun it.\n` };
      // Pointer (default): held in skillProposals until approved, then installed byte-for-byte.
      const ptrZip = zipSync({ ...Object.fromEntries(Object.entries(base).map(([k, v]) => [k, strToU8(v)])), [`skills/${c.repo}/${c.name}/SKILL.md`]: strToU8(pointer) });
      const ptrRes = await ctx.req("POST", "/api/companies/import", { zip: Buffer.from(ptrZip).toString("base64"), name: `PC ${ctx.next()}` });
      expect(ptrRes.statusCode).toBe(201);
      const ptrCompanyId = ptrRes.json().companyId as string;
      expect((await ctx.db.select().from(skills).where(eq(skills.companyId, ptrCompanyId))).filter((r) => r.name === c.name)).toEqual([]);
      const [prop] = (await ctx.db.select().from(skillProposals).where(eq(skillProposals.companyId, ptrCompanyId))).filter((p) => p.name === c.name);
      expect(prop).toBeTruthy();
      sameAsUpstream(Object.fromEntries(prop!.files.map((f) => [f.path, Buffer.from(f.content, "base64")])), c);
      await ctx.built.skillProposals.decide(ptrCompanyId, prop!.id, SKILL_ADD, "owner");
      sameAsUpstream((await stored(ptrCompanyId, c.name)).files, c);

      // Vendored (--expand-referenced-skills): stored directly, byte-for-byte.
      const venZip = zipSync({ ...Object.fromEntries(Object.entries(base).map(([k, v]) => [k, strToU8(v)])), ...Object.fromEntries(Object.entries(up).map(([p, b]) => [`skills/${c.repo}/${c.name}/${p}`, new Uint8Array(b)])) });
      const venRes = await ctx.req("POST", "/api/companies/import", { zip: Buffer.from(venZip).toString("base64"), name: `PC ${ctx.next()}` });
      expect(venRes.statusCode).toBe(201);
      sameAsUpstream((await stored(venRes.json().companyId, c.name)).files, c);
    });
  }
});

describe("imports keep the security review and the owner's decision (BOS-3613 step 5)", () => {
  it("vendored skills are listed as added by the owner, pointed skills wait for review/decision, and an agent's proposal still goes to review", async () => {
    const c = CASES[0]!;
    const pointer = ["---", `name: "${c.name}"`, `description: "x"`, "metadata:", "  sources:", '    - kind: "github-dir"', `      repo: "${c.repo}"`, `      path: "${c.dir}"`, `      commit: "${SHA}"`, "---", ""].join("\n");
    // A package can't claim a skill is built in or reviewed: vendored skills come in as owner uploads; pointed skills go through skillProposals.
    const zip = zipSync({
      "COMPANY.md": strToU8('---\nname: "PC"\n---\nX.\n'),
      "agents/boss/AGENTS.md": strToU8(`---\nname: "Boss"\nskills:\n  - "${c.repo}/${c.name}"\n---\nRun it.\n`),
      [`skills/${c.repo}/${c.name}/SKILL.md`]: strToU8(pointer),
      "skills/company/X/own/SKILL.md": strToU8("---\nname: own\ndescription: Ours.\n---\nDo our thing.\n"),
    });
    const res = await ctx.req("POST", "/api/companies/import", { zip: Buffer.from(zip).toString("base64"), name: `Review ${ctx.next()}` });
    expect(res.statusCode).toBe(201);
    const companyId = res.json().companyId as string;
    const list = (await ctx.req("GET", `/api/companies/${companyId}/skills`)).json() as Array<{ name: string; source: string; addedByOwner: boolean; hasInstructions: boolean }>;
    const imported = list.filter((s) => s.source !== "builtin");
    expect(imported.map((s) => s.name)).toEqual(["own"]);
    expect(imported[0]).toMatchObject({ addedByOwner: true, hasInstructions: true });
    // Pointed skill is held in skillProposals until approved; not in skills yet.
    const [ptrProp] = await ctx.db.select().from(skillProposals).where(eq(skillProposals.companyId, companyId));
    expect(ptrProp).toMatchObject({ name: "writing-plans", reviewRequired: true, status: "awaiting_owner" });
    // The agent path is unchanged: a proposal is held for the owner's decision (this company names no Security Reviewer,
    // so it goes straight to the owner, BOS-3260) and nothing is installed until they decide.
    const pco = await ctx.company();
    const p = await ctx.built.skillProposals.propose({ companyId: pco.company.id, byAgentId: pco.ceo.id, source: "link", url: link(c), why: "test", agentIds: [pco.ceo.id] });
    expect(p).toMatchObject({ reviewRequired: true, status: "awaiting_owner" });
    expect((await ctx.db.select().from(skills).where(eq(skills.companyId, pco.company.id))).filter((s) => s.source !== "builtin")).toEqual([]);
  });
});
