// BOS-3613: ~50 HolidayHours skills were stored with only their frontmatter ("No instructions"). Cause: Paperclip's
// company export writes every bundled skill, and every GitHub / skills.sh / URL skill unless "expand referenced skills"
// is ticked, as a "referenced" stub: frontmatter plus metadata.sources and an empty body (its buildReferencedSkillMarkdown
// calls buildMarkdown(frontmatter, "")). The Agent Companies adapter copied the stub and the import stored it as an upload.
// These tests cover each way a skill enters a library: the stub is read from its pinned source or left out by name,
// every other import refuses a SKILL.md with no instructions, and the owner is told what a skill leans on outside it.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { strToU8, zipSync } from "fflate";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { skills } from "../src/db/schema.js";
import { eq } from "drizzle-orm";
import { fetchPointedSkills, previewPackage, readPackage } from "../src/services/company-import.js";
import { LIMITS, needsLine, noInstructionsReason, normalise, parseSkillMd, skillInstructions, skillNeeds, skillPointer, SkillError, type SkillFile } from "../src/services/skills.js";

vi.mock("node:dns/promises", () => ({
  lookup: async () => {
    throw new Error("ENOTFOUND");
  },
}));

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const file = (path: string, text: string): SkillFile => ({ path, content: b64(text) });

const PIN = "e4a2375c4f1f4ab1b2c3d4e5f60718293a4b5c6d";
// Exactly the shape Paperclip writes for a referenced skill (made-up names): frontmatter, a closing line, nothing after.
const stub = (name: string, repo: string, path: string, commit: string | null = PIN) =>
  [
    "---",
    `key: "github/${repo}/${name}"`,
    `slug: "${name}"`,
    `name: "${name}"`,
    `description: "Use when you need ${name}: the long description lives here."`,
    "metadata:",
    "  sources:",
    '    - kind: "github-dir"',
    `      repo: "${repo}"`,
    `      path: "${path}"`,
    ...(commit ? [`      commit: "${commit}"`] : []),
    '      trackingRef: "main"',
    `      url: "https://github.com/${repo}/tree/main/${path}"`,
    "---",
    "",
  ].join("\n");

// Upstream shapes that must keep their body (folded and quoted descriptions, a horizontal rule and a YAML-looking block
// in the body, CRLF line ends, a byte-order mark), written for this test after the skills named in the ticket.
const SHAPES: Record<string, string> = {
  folded: "---\nname: writing-plans\ndescription: >-\n  Use when you have a spec\n  for a multi-step task.\n---\n\n# Writing plans\n\nStep one.\n\n---\n\nStep two after a rule.\n",
  quoted: '---\nname: "seo-geo"\ndescription: "Optimise for AI search: citations, llms.txt."\nallowed-tools:\n  - Read\n---\n# GEO\nRun `scripts/geo_check.py`.\n',
  innerFrontmatter: "---\nname: humanizer\ndescription: Rewrites text.\n---\nExample input:\n\n```\n---\ntitle: x\n---\n```\nKeep it plain.\n",
  crlf: "---\r\nname: create-prd\r\ndescription: Writes a PRD.\r\n---\r\n\r\nAsk for the problem first.\r\n",
  bom: "﻿---\nname: wrangler\ndescription: Deploys a worker.\n---\nUse wrangler deploy.\n",
};

describe("SKILL.md bodies survive every upstream shape (BOS-3613)", () => {
  for (const [shape, text] of Object.entries(SHAPES))
    it(`keeps the body of a ${shape} SKILL.md`, () => {
      const md = parseSkillMd(text);
      expect(md.description).toBeTruthy();
      const ins = skillInstructions([file("SKILL.md", text)]);
      expect(ins.empty).toBe(false);
      expect(noInstructionsReason([file("SKILL.md", text)])).toBeNull();
    });

  it("keeps the text after a rule line inside the body", () => {
    expect(parseSkillMd(SHAPES.folded!).body).toContain("Step two after a rule.");
    expect(parseSkillMd(SHAPES.innerFrontmatter!).body).toContain("Keep it plain.");
  });
});

describe("a body-less SKILL.md is named, never stored", () => {
  it("reads Paperclip's pointer and says where the text is", () => {
    const text = stub("writing-plans", "example-org/superpowers", "skills/writing-plans");
    expect(parseSkillMd(text).body.trim()).toBe("");
    expect(skillPointer(text)).toEqual({ kind: "github", repo: "example-org/superpowers", dir: "skills/writing-plans", commit: PIN, branch: "main" });
    expect(noInstructionsReason([file("SKILL.md", text)], "writing-plans/SKILL.md")).toBe(
      `writing-plans/SKILL.md has only a name, a description and a pointer to https://github.com/example-org/superpowers/tree/${PIN}/skills/writing-plans: the export left the skill's text out. Add the skill from that link instead.`,
    );
  });

  it("names a frontmatter-only file with no pointer", () => {
    expect(noInstructionsReason([file("SKILL.md", "---\nname: a\ndescription: b\n---\n\n  \n")])).toMatch(/^SKILL\.md has a name and description but no instructions/);
  });

  it("ignores a pointer that isn't a safe GitHub folder", () => {
    expect(skillPointer(stub("x", "bad repo", "skills/x"))).toBeNull();
    expect(skillPointer(stub("x", "o/r", "../etc"))).toBeNull();
    expect(skillPointer(stub("x", "o/r", "skills/x", "not-a-sha"))).toMatchObject({ commit: null, branch: "main" });
  });
});

describe("what a skill leans on outside its folder (BOS-3613 step 4)", () => {
  it("flags files outside the folder and outside accounts", () => {
    const files = [file("SKILL.md", "---\nname: seo-geo\ndescription: d\n---\nRun `python ../../scripts/crawl_site.py` then scripts/geo_check.py.\nRead references/geo.md.\nSet DATAFORSEO_API_KEY first.\n"), file("references/geo.md", "x")];
    expect(skillNeeds(files)).toEqual({ outsideFiles: ["../../scripts/crawl_site.py", "scripts/geo_check.py"], accounts: ["DATAFORSEO_API_KEY"] });
    expect(needsLine("seo-geo", files)).toBe("Check seo-geo before agents use it: its steps use files that aren't in its folder (../../scripts/crawl_site.py, scripts/geo_check.py), so those steps will fail; it needs an outside account or key (DATAFORSEO_API_KEY).");
  });

  it("names four outside files, then counts the rest (claude-seo's plugin-root paths)", () => {
    const text = ["a", "b", "c", "d", "e", "f"].map((x) => `Read \${CLAUDE_PLUGIN_ROOT}/skills/seo/references/${x}.md.`).join("\n");
    expect(needsLine("seo-local", [file("SKILL.md", `---\nname: seo-local\ndescription: d\n---\n${text}\n`)])).toBe(
      "Check seo-local before agents use it: its steps use files that aren't in its folder (${CLAUDE_PLUGIN_ROOT}/skills/seo/references/a.md, ${CLAUDE_PLUGIN_ROOT}/skills/seo/references/b.md, ${CLAUDE_PLUGIN_ROOT}/skills/seo/references/c.md, ${CLAUDE_PLUGIN_ROOT}/skills/seo/references/d.md and 2 more), so those steps will fail.",
    );
  });

  it("names an MCP server, and is quiet for a self-contained skill", () => {
    expect(skillNeeds([file("SKILL.md", "---\nname: a\ndescription: b\n---\nUse the Search Console MCP server.\n")]).accounts).toEqual(["an MCP server"]);
    expect(needsLine("tidy", [file("SKILL.md", "---\nname: tidy\ndescription: d\n---\nRead templates/a.md.\n"), file("templates/a.md", "x")])).toBeNull();
  });
});

// A company export in the Agent Companies layout with one vendored skill, two Paperclip pointers and one empty file.
function paperclipZip() {
  const files: Record<string, string> = {
    "COMPANY.md": '---\nname: "Holiday Test"\nschema: "agentcompanies/v1"\n---\nRent cottages.\n',
    "agents/boss/AGENTS.md": '---\nname: "Boss"\nskills:\n  - "company/HOL/ai-seo"\n  - "example-org/superpowers/writing-plans"\n---\nRun it.\n',
    "skills/company/HOL/ai-seo/SKILL.md": "---\nname: ai-seo\ndescription: Our own AI SEO notes.\n---\nCheck the llms.txt.\n",
    "skills/example-org/superpowers/writing-plans/SKILL.md": stub("writing-plans", "example-org/superpowers", "skills/writing-plans"),
    "skills/example-org/claude-seo/seo-geo/SKILL.md": stub("seo-geo", "example-org/claude-seo", "skills/seo-geo"),
    "skills/example-org/empty/blank/SKILL.md": "---\nname: blank\ndescription: Nothing here.\n---\n",
  };
  return zipSync(Object.fromEntries(Object.entries(files).map(([p, t]) => [p, strToU8(t)])));
}

// The pointed-at repositories on a fake GitHub: superpowers has the body, claude-seo's folder leans on root scripts.
const repos: Record<string, Record<string, string>> = {
  "example-org/superpowers": {
    "skills/writing-plans/SKILL.md": SHAPES.folded!,
    "skills/writing-plans/plan-template.md": "# Plan\n",
    "skills/other/SKILL.md": "---\nname: other\ndescription: x\n---\nOther.\n",
  },
  "example-org/claude-seo": {
    "skills/seo-geo/SKILL.md": "---\nname: seo-geo\ndescription: GEO.\n---\nRun `python scripts/crawl_site.py`.\n",
    "scripts/crawl_site.py": "print(1)\n",
  },
};
const asked: string[] = [];
const fakeFetch = (async (input: string | URL) => {
  const url = String(input);
  asked.push(url);
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } });
  for (const [repo, tree] of Object.entries(repos)) {
    if (url === `https://api.github.com/repos/${repo}/git/trees/${PIN}?recursive=1`) return json({ tree: Object.keys(tree).map((p) => ({ path: p, type: "blob", size: tree[p]!.length })) });
    const raw = `https://raw.githubusercontent.com/${repo}/${PIN}/`;
    if (url.startsWith(raw) && tree[url.slice(raw.length)] !== undefined) return new Response(tree[url.slice(raw.length)]);
  }
  return new Response("not found", { status: 404 });
}) as typeof fetch;

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
  asked.length = 0;
});

async function setup(fetchImpl: typeof fetch = fakeFetch) {
  const { db, close } = await openPglite(undefined, { fresh: true });
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, fetch: fetchImpl });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  return { db, req, built };
}

describe("company import of a Paperclip export (the HolidayHours path)", () => {
  it("holds pointers apart instead of storing them empty, and leaves out an empty skill by name", () => {
    const pkg = readPackage(paperclipZip());
    expect(pkg.skills.map((s) => s.name)).toEqual(["ai-seo"]);
    expect(pkg.pointedSkills.map((s) => s.name).sort()).toEqual(["seo-geo", "writing-plans"]);
    expect(pkg.skillsLeftOut).toEqual(["The skill blank was left out: skills/blank/SKILL.md has a name and description but no instructions, so it would do nothing when loaded."]);
  });

  it("previews which skills will be read from their source", async () => {
    const { db } = await setup();
    const pre = await previewPackage(db, readPackage(paperclipZip()));
    expect(pre.counts.skills).toBe(3);
    expect(pre.skills.find((s) => s.name === "writing-plans")).toMatchObject({ fetchedFrom: `https://github.com/example-org/superpowers/tree/${PIN}/skills/writing-plans` });
    expect(pre.warnings).toEqual(expect.arrayContaining([expect.stringContaining("2 skills hold only a pointer to their source"), expect.stringContaining("The skill blank was left out")]));
  });

  it("reads each pointer at its pinned commit, one tree per repository, with every file of the folder", async () => {
    const pkg = readPackage(paperclipZip());
    const { built } = await setup();
    await fetchPointedSkills(pkg, built.skills);
    const wp = pkg.skills.find((s) => s.name === "writing-plans")!;
    expect(wp.files.map((f) => f.path)).toEqual(["SKILL.md", "plan-template.md"]);
    expect(skillInstructions(wp.files).body).toContain("Step two after a rule.");
    expect(wp.meta).toMatchObject({ source: "link", sourceUrl: "https://github.com/example-org/superpowers/tree/main/skills/writing-plans", sourceRef: PIN, agents: ["boss"] });
    // Pinned: no branch lookup, and one tree read per repository.
    expect(asked.filter((u) => u.includes("/commits/"))).toEqual([]);
    expect(asked.filter((u) => u.includes("/git/trees/"))).toHaveLength(2);
    expect(pkg.pointedSkills).toEqual([]);
  });

  it("leaves out a pointer it can't read, naming the link, and imports the rest", async () => {
    const pkg = readPackage(paperclipZip());
    const { built } = await setup((async () => new Response("down", { status: 404 })) as typeof fetch);
    await fetchPointedSkills(pkg, built.skills);
    expect(pkg.skills.map((s) => s.name)).toEqual(["ai-seo"]);
    expect(pkg.skillsLeftOut).toEqual(expect.arrayContaining([expect.stringMatching(new RegExp(`^The skill writing-plans was left out: skills/writing-plans/SKILL\\.md holds only a pointer to https://github\\.com/example-org/superpowers/tree/${PIN}/skills/writing-plans, and reading it failed: Nothing found at that link`))]));
  });

  it("leaves out a fetched skill that would take its holder over the skills allowance", async () => {
    const pkg = readPackage(paperclipZip());
    const { built } = await setup();
    const was = LIMITS.perAgentBytes;
    // ai-seo (vendored) is under 100 bytes; writing-plans read from its source is more, so with a 100-byte allowance it can't fit.
    LIMITS.perAgentBytes = 100;
    try {
      await fetchPointedSkills(pkg, built.skills);
    } finally {
      LIMITS.perAgentBytes = was;
    }
    expect(pkg.skills.map((s) => s.name).sort()).toEqual(["ai-seo", "seo-geo"]);
    expect(pkg.skillsLeftOut).toEqual(expect.arrayContaining([expect.stringMatching(/^The skill writing-plans was left out: .* with it Boss's skills would come to more than /)]));
  });

  it("imports through the route: every stored skill has instructions, and the checklist says what happened", async () => {
    const { db, req } = await setup();
    const res = await req("POST", "/api/companies/import", { zip: Buffer.from(paperclipZip()).toString("base64") });
    expect(res.statusCode).toBe(201);
    const { companyId, checklist } = res.json() as { companyId: string; checklist: string[] };
    const rows = await db.select().from(skills).where(eq(skills.companyId, companyId));
    expect(rows.map((r) => r.name).sort()).toEqual(["ai-seo", "seo-geo", "writing-plans"]);
    for (const r of rows) expect(skillInstructions(r.files).empty).toBe(false);
    expect(rows.find((r) => r.name === "writing-plans")).toMatchObject({ source: "link", sourceRef: PIN });
    expect(checklist).toEqual(
      expect.arrayContaining([
        expect.stringContaining("2 skills were read from their source, because the package held only a pointer: seo-geo, writing-plans"),
        expect.stringContaining("The skill blank was left out"),
        "Check seo-geo before agents use it: its steps use files that aren't in its folder (scripts/crawl_site.py), so those steps will fail.",
      ]),
    );
  });
});

describe("the other ways in refuse a SKILL.md with no instructions", () => {
  const empty = "---\nname: blank\ndescription: Nothing here.\n---\n";

  it("Settings upload: a file, a folder or a zip's folder is refused, naming the file", async () => {
    const { req } = await setup();
    const { company } = (await req("POST", "/api/companies", { name: "Up Co" })).json() as { company: { id: string } };
    const one = await req("POST", `/api/companies/${company.id}/skills`, { from: "upload", files: [{ path: "SKILL.md", content: b64(empty) }] });
    expect(one.statusCode).toBe(400);
    expect(one.json().message).toBe("SKILL.md has a name and description but no instructions after them, so the skill would do nothing when loaded.");
    const folder = await req("POST", `/api/companies/${company.id}/skills`, { from: "upload", files: [{ path: "blank/SKILL.md", content: b64(empty) }, { path: "blank/notes.md", content: b64("x") }] });
    expect(folder.json().message).toMatch(/^blank\/SKILL\.md has a name and description but no instructions/);
    const stubbed = await req("POST", `/api/companies/${company.id}/skills`, { from: "upload", files: [{ path: "SKILL.md", content: b64(stub("writing-plans", "example-org/superpowers", "skills/writing-plans")) }] });
    expect(stubbed.json().message).toContain("a pointer to https://github.com/example-org/superpowers/tree/");
  });

  it("Settings upload: a full skill is stored with its body and files, and its outside needs come back", async () => {
    const { req, db } = await setup();
    const { company } = (await req("POST", "/api/companies", { name: "Up Co" })).json() as { company: { id: string } };
    const res = await req("POST", `/api/companies/${company.id}/skills`, { from: "upload", files: [{ path: "geo/SKILL.md", content: b64(SHAPES.quoted!) }, { path: "geo/references/a.md", content: b64("ref") }] });
    expect(res.statusCode).toBe(201);
    expect(res.json()[0].notes).toEqual(["Check seo-geo before agents use it: its steps use files that aren't in its folder (scripts/geo_check.py), so those steps will fail."]);
    const [row] = await db.select().from(skills).where(eq(skills.name, "seo-geo"));
    expect(skillInstructions(row!.files).body).toContain("Run `scripts/geo_check.py`.");
    expect(row!.files.map((f) => f.path)).toEqual(["SKILL.md", "references/a.md"]);
  });

  it("the Write form still saves an empty body (its own confirm guards it)", async () => {
    const { req } = await setup();
    const { company } = (await req("POST", "/api/companies", { name: "W Co" })).json() as { company: { id: string } };
    expect((await req("POST", `/api/companies/${company.id}/skills`, { from: "written", name: "draft", description: "A draft.", body: "" })).statusCode).toBe(201);
  });

  it("a link whose only skill is empty is refused; a pack link leaves the empty one out and says so", async () => {
    repos["example-org/pack"] = { "skills/full/SKILL.md": "---\nname: full\ndescription: d\n---\nDo it.\n", "skills/again/SKILL.md": "---\nname: again\ndescription: d\n---\nAgain.\n", "skills/blank/SKILL.md": empty };
    const packFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url === "https://api.github.com/repos/example-org/pack/commits/main") return new Response(JSON.stringify({ sha: PIN }));
      return fakeFetch(input);
    }) as typeof fetch;
    const { req, db } = await setup(packFetch);
    const { company } = (await req("POST", "/api/companies", { name: "Link Co" })).json() as { company: { id: string } };
    const only = await req("POST", `/api/companies/${company.id}/skills`, { from: "link", url: "https://github.com/example-org/pack/tree/main/skills/blank" });
    expect(only.statusCode).toBe(400);
    expect(only.json().message).toMatch(/^blank\/SKILL\.md has a name and description but no instructions/);
    const pack = await req("POST", `/api/companies/${company.id}/skills`, { from: "link", url: "https://github.com/example-org/pack/tree/main/skills" });
    expect(pack.statusCode).toBe(201);
    expect(pack.json().map((s: { name: string }) => s.name).sort()).toEqual(["again", "full"]);
    expect(pack.json()[0].notes).toEqual([expect.stringMatching(/^Left out: blank\/SKILL\.md has a name and description but no instructions/)]);
    expect((await db.select().from(skills).where(eq(skills.name, "blank"))).length).toBe(0);
    delete repos["example-org/pack"];
  });

  it("an agent's proposal of an empty skill is refused before any review", async () => {
    const { req, built } = await setup();
    const { company, ceo } = (await req("POST", "/api/companies", { name: "P Co" })).json() as { company: { id: string }; ceo: { id: string } };
    await expect(built.skillProposals.propose({ companyId: company.id, byAgentId: ceo.id, source: "draft", files: [file("SKILL.md", empty)], why: "x", agentIds: [ceo.id] })).rejects.toThrow(SkillError);
  });

  it("a Boss Man export, import and copy keep the bytes they were given (no change in shape)", () => {
    const files = normalise([file("x/SKILL.md", SHAPES.crlf!), file("x/scripts/a.sh", "echo")]);
    expect(files.folder).toBe("x");
    expect(Buffer.from(files.files[0]!.content, "base64").toString("utf8")).toBe(SHAPES.crlf);
  });
});
