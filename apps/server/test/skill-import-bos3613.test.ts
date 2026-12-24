// BOS-3613: ~50 HolidayHours skills were stored with only their frontmatter ("No instructions"). Cause: Paperclip's
// company export writes every bundled skill, and every GitHub / skills.sh / URL skill unless "expand referenced skills"
// is ticked, as a "referenced" stub: frontmatter plus metadata.sources and an empty body (its buildReferencedSkillMarkdown
// calls buildMarkdown(frontmatter, "")). The Agent Companies adapter copied the stub and the import stored it as an upload.
// These tests cover each way a skill enters a library: the stub is read from its pinned source or left out by name,
// every other import refuses a SKILL.md with no instructions, and the owner is told what a skill leans on outside it.
import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { strToU8, zipSync } from "fflate";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agentSkills, agents, skillProposals, skills } from "../src/db/schema.js";
import { and, eq } from "drizzle-orm";
import { SKILL_ADD } from "../src/services/decisions.js";
import { fetchPointedSkills, previewPackage, readPackage } from "../src/services/company-import.js";
import { LIMITS, needsLine, noInstructionsReason, normalise, parseSkillMd, skillInstructions, skillNeeds, skillPointer, SkillError, skillsService, type SkillFile } from "../src/services/skills.js";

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

let activeFetch: typeof fetch = fakeFetch;
const dispatchFetch = ((input: string | URL | Request, init?: RequestInit) => activeFetch(input, init)) as typeof fetch;

let shared: Awaited<ReturnType<typeof createShared>>;
async function createShared() {
  const { db, close } = await openPglite(undefined, { fresh: true });
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, fetch: dispatchFetch });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  return { db, req, built, close: async () => (await built.app.close(), await close()) };
}

beforeAll(async () => {
  shared = await createShared();
});
afterAll(async () => shared?.close());
afterEach(() => {
  activeFetch = fakeFetch;
  asked.length = 0;
});

function useFetch(fetchImpl: typeof fetch = fakeFetch) {
  activeFetch = fetchImpl;
  return shared;
}

describe("company import of a Paperclip export (the HolidayHours path)", () => {
  it("holds pointers apart instead of storing them empty, and leaves out an empty skill by name", () => {
    const pkg = readPackage(paperclipZip());
    expect(pkg.skills.map((s) => s.name)).toEqual(["ai-seo"]);
    expect(pkg.pointedSkills.map((s) => s.name).sort()).toEqual(["seo-geo", "writing-plans"]);
    expect(pkg.skillsLeftOut).toEqual(["The skill blank was left out: skills/blank/SKILL.md has a name and description but no instructions, so it would do nothing when loaded."]);
  });

  it("previews which skills will be read from their source without claiming scripts: []", async () => {
    const { db } = useFetch();
    const pre = await previewPackage(db, readPackage(paperclipZip()));
    expect(pre.counts.skills).toBe(3);
    const wp = pre.skills.find((s) => s.name === "writing-plans");
    expect(wp).toMatchObject({ fetchedFrom: `https://github.com/example-org/superpowers/tree/${PIN}/skills/writing-plans` });
    expect(wp).not.toHaveProperty("scripts");
    expect(pre.warnings).toEqual(expect.arrayContaining([expect.stringContaining("2 skills hold only a pointer to their source"), expect.stringContaining("The skill blank was left out")]));
  });

  it("reads each pointer at its pinned commit into fetchedSkills (never directly into pkg.skills), one tree per repository", async () => {
    const pkg = readPackage(paperclipZip());
    const { built } = useFetch();
    await fetchPointedSkills(pkg, built.skills);
    expect(pkg.skills.map((s) => s.name)).toEqual(["ai-seo"]);
    const wp = pkg.fetchedSkills.find((s) => s.name === "writing-plans")!;
    expect(wp.files.map((f) => f.path)).toEqual(["SKILL.md", "plan-template.md"]);
    expect(skillInstructions(wp.files).body).toContain("Step two after a rule.");
    expect(wp).toMatchObject({ sourceUrl: "https://github.com/example-org/superpowers/tree/main/skills/writing-plans", sourceRef: PIN, agents: ["boss"] });
    // Pinned: no branch lookup, and one tree read per repository.
    expect(asked.filter((u) => u.includes("/commits/"))).toEqual([]);
    expect(asked.filter((u) => u.includes("/git/trees/"))).toHaveLength(2);
    expect(pkg.pointedSkills).toEqual([]);
  });

  it("leaves out a pointer it can't read, naming the link, and imports the rest", async () => {
    const pkg = readPackage(paperclipZip());
    const { built } = useFetch((async () => new Response("down", { status: 404 })) as typeof fetch);
    await fetchPointedSkills(pkg, built.skills);
    expect(pkg.skills.map((s) => s.name)).toEqual(["ai-seo"]);
    expect(pkg.fetchedSkills).toEqual([]);
    expect(pkg.skillsLeftOut).toEqual(expect.arrayContaining([expect.stringMatching(new RegExp(`^The skill writing-plans was left out: skills/writing-plans/SKILL\\.md holds only a pointer to https://github\\.com/example-org/superpowers/tree/${PIN}/skills/writing-plans, and reading it failed: Nothing found at that link`))]));
  });

  it("leaves out a fetched skill that would take its holder over the skills allowance", async () => {
    const pkg = readPackage(paperclipZip());
    const { built } = useFetch();
    const was = LIMITS.perAgentBytes;
    // ai-seo (vendored) is under 100 bytes; writing-plans read from its source is more, so with a 100-byte allowance it can't fit.
    LIMITS.perAgentBytes = 100;
    try {
      await fetchPointedSkills(pkg, built.skills);
    } finally {
      LIMITS.perAgentBytes = was;
    }
    expect(pkg.skills.map((s) => s.name)).toEqual(["ai-seo"]);
    expect(pkg.fetchedSkills.map((s) => s.name)).toEqual(["seo-geo"]);
    expect(pkg.skillsLeftOut).toEqual(expect.arrayContaining([expect.stringMatching(/^The skill writing-plans was left out: .* with it Boss's skills would come to more than /)]));
  });

  it("imports through the route: pointed skills wait for approval and no agent holds them until approved", async () => {
    const { db, req, built } = useFetch();
    const res = await req("POST", "/api/companies/import", { zip: Buffer.from(paperclipZip()).toString("base64") });
    expect(res.statusCode).toBe(201);
    const { companyId, checklist } = res.json() as { companyId: string; checklist: string[] };
    // Only vendored skills are stored immediately; pointed skills wait in skillProposals.
    const rows = await db.select().from(skills).where(eq(skills.companyId, companyId));
    expect(rows.map((r) => r.name)).toEqual(["ai-seo"]);
    const [boss] = await db.select().from(agents).where(eq(agents.companyId, companyId));
    const heldBefore = await db.select().from(agentSkills).where(eq(agentSkills.agentId, boss!.id));
    expect(heldBefore).toHaveLength(1); // only ai-seo
    const props = await db.select().from(skillProposals).where(eq(skillProposals.companyId, companyId));
    expect(props.map((p) => p.name).sort()).toEqual(["seo-geo", "writing-plans"]);
    expect(checklist).toEqual(
      expect.arrayContaining([
        expect.stringContaining("2 skills were fetched from their source pointers and are waiting for your decision before any agent gets them: seo-geo, writing-plans"),
        expect.stringContaining("The skill blank was left out"),
        "Check seo-geo before agents use it: its steps use files that aren't in its folder (scripts/crawl_site.py), so those steps will fail.",
      ]),
    );
    // Approving writing-plans installs it with its full body and gives it to Boss.
    const wpProp = props.find((p) => p.name === "writing-plans")!;
    await built.skillProposals.decide(companyId, wpProp.id, SKILL_ADD, "owner");
    const [installedWp] = await db.select().from(skills).where(and(eq(skills.companyId, companyId), eq(skills.name, "writing-plans")));
    expect(installedWp).toMatchObject({ source: "link", sourceRef: PIN });
    expect(skillInstructions(installedWp!.files).empty).toBe(false);
    const heldAfter = await db.select().from(agentSkills).where(eq(agentSkills.agentId, boss!.id));
    expect(heldAfter).toHaveLength(2);
  });

  it("routes pointed skills through security review when the imported company has a project and reviewer", async () => {
    // A Boss Man export package with a project, a CEO, and a pointed skill assigned to the CEO.
    const zip = zipSync(
      Object.fromEntries(
        Object.entries({
          "manifest.json": JSON.stringify({ format: "bossman-company/1" }),
          "company.json": JSON.stringify({ name: "Review Co" }),
          "agents/ceo/agent.json": JSON.stringify({ name: "Chief", role: "ceo", agentKind: "claude" }),
          "projects/main/project.json": JSON.stringify({ name: "Main", columns: [{ name: "Backlog", systemState: "backlog" }, { name: "Ready", systemState: "ready" }, { name: "In progress", systemState: "in_progress" }, { name: "Blocked", systemState: "blocked" }, { name: "Review", systemState: "review" }, { name: "Done", systemState: "done" }] }),
          "skills.json": JSON.stringify([{ name: "writing-plans", agents: ["ceo"] }]),
          "skills/writing-plans/SKILL.md": stub("writing-plans", "example-org/superpowers", "skills/writing-plans"),
        }).map(([p, t]) => [p, strToU8(t)]),
      ),
    );
    const { db, req, built } = useFetch();
    const res = await req("POST", "/api/companies/import", { zip: Buffer.from(zip).toString("base64") });
    expect(res.statusCode).toBe(201);
    const { companyId, checklist } = res.json() as { companyId: string; checklist: string[] };
    expect(checklist).toEqual(expect.arrayContaining([expect.stringContaining("1 skill was fetched from its source pointer and sent for security review before any agent gets it: writing-plans")]));
    // Not in skills table and not held by CEO while in review.
    expect(await db.select().from(skills).where(eq(skills.companyId, companyId))).toHaveLength(0);
    const [ceo] = await db.select().from(agents).where(eq(agents.companyId, companyId));
    expect(await db.select().from(agentSkills).where(eq(agentSkills.agentId, ceo!.id))).toHaveLength(0);
    const [prop] = await db.select().from(skillProposals).where(eq(skillProposals.companyId, companyId));
    expect(prop).toMatchObject({ name: "writing-plans", status: "in_review", reviewBy: "ceo", pinnedRef: PIN });
    expect(prop!.reviewTicketId).toBeTruthy();
    // Even after the review verdict, the skill is not held until the owner approves.
    await built.skillProposals.recordVerdict(companyId, ceo!.id, prop!.id, { bundleHash: prop!.bundleHash, verdict: "recommend", summary: "Safe instructions." });
    expect(await db.select().from(agentSkills).where(eq(agentSkills.agentId, ceo!.id))).toHaveLength(0);
    // Owner approves: now installed and given to CEO.
    await built.skillProposals.decide(companyId, prop!.id, SKILL_ADD, "owner");
    expect(await db.select().from(agentSkills).where(eq(agentSkills.agentId, ceo!.id))).toHaveLength(1);
  });

  it("checks cheap import preconditions (duplicate name, bad funding source) before making external GitHub fetches", async () => {
    const { req } = useFetch();
    await req("POST", "/api/companies", { name: "Dup Precheck Co" });
    asked.length = 0;
    const dup = await req("POST", "/api/companies/import", { zip: Buffer.from(paperclipZip()).toString("base64"), name: "Dup Precheck Co" });
    expect(dup.statusCode).toBe(409);
    expect(asked).toEqual([]);
    const badFund = await req("POST", "/api/companies/import", { zip: Buffer.from(paperclipZip()).toString("base64"), name: "Fresh Co", fundingSourceId: "00000000-0000-4000-8000-000000000001" });
    expect(badFund.statusCode).toBe(400);
    expect(asked).toEqual([]);
  });

  it("short-circuits remaining GitHub pointers on 429 rate limit", async () => {
    let ghCalls = 0;
    const { db } = useFetch();
    const reader = skillsService(db, {
      fetch: (async () => {
        ghCalls++;
        return new Response("rate limited", { status: 429 });
      }) as typeof fetch,
    });
    const pkg429 = readPackage(paperclipZip());
    await fetchPointedSkills(pkg429, reader, { concurrency: 1 });
    expect(ghCalls).toBe(1);
    expect(pkg429.skillsLeftOut.filter((l) => l.includes("rate-limiting"))).toHaveLength(2);
  });

  it("survives malformed JSON per pointer instead of failing the whole import", async () => {
    const { built } = useFetch((async () => new Response("not-json{{{", { status: 200 })) as typeof fetch);
    const pkgBad = readPackage(paperclipZip());
    await fetchPointedSkills(pkgBad, built.skills);
    expect(pkgBad.fetchedSkills).toEqual([]);
    expect(pkgBad.skillsLeftOut.filter((l) => l.includes("couldn't read"))).toHaveLength(2);
  });

  it("respects the overall time budget and moves leftover pointers into skillsLeftOut cleanly", async () => {
    const { built } = useFetch((async (_url: string | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      })) as typeof fetch);
    const pkgSlow = readPackage(paperclipZip());
    await fetchPointedSkills(pkgSlow, built.skills, { budgetMs: 30, concurrency: 2 });
    expect(pkgSlow.fetchedSkills).toEqual([]);
    expect(pkgSlow.skillsLeftOut.filter((l) => l.includes("timed out"))).toHaveLength(2);
  });

  it("repo-root pointer (dir === '') only downloads the root skill and does not over-fetch or hit the 50-skill cap", async () => {
    const rootRepo: Record<string, string> = { "SKILL.md": SHAPES.innerFrontmatter!, "notes.md": "root note" };
    for (let i = 0; i < 60; i++) rootRepo[`skills/nested-${i}/SKILL.md`] = `---\nname: nested-${i}\ndescription: d\n---\nNested.\n`;
    repos["example-org/root-many"] = rootRepo;
    try {
      const zip = zipSync(
        Object.fromEntries(
          Object.entries({
            "COMPANY.md": '---\nname: "Root Co"\nschema: "agentcompanies/v1"\n---\nTest.\n',
            "skills/example-org/root-many/humanizer/SKILL.md": stub("humanizer", "example-org/root-many", ""),
          }).map(([p, t]) => [p, strToU8(t)]),
        ),
      );
      const { built } = useFetch();
      const pkg = readPackage(zip);
      await fetchPointedSkills(pkg, built.skills);
      expect(pkg.fetchedSkills).toHaveLength(1);
      expect(pkg.fetchedSkills[0]!.files.map((f) => f.path)).toEqual(["SKILL.md", "notes.md"]);
      expect(asked.some((u) => u.includes("skills/nested-"))).toBe(false);
    } finally {
      delete repos["example-org/root-many"];
    }
  });
});

describe("the other ways in refuse a SKILL.md with no instructions", () => {
  const empty = "---\nname: blank\ndescription: Nothing here.\n---\n";

  it("Settings upload: a file, a folder or a zip's folder is refused, naming the file", async () => {
    const { req } = useFetch();
    const { company } = (await req("POST", "/api/companies", { name: "Up Empty Co" })).json() as { company: { id: string } };
    const one = await req("POST", `/api/companies/${company.id}/skills`, { from: "upload", files: [{ path: "SKILL.md", content: b64(empty) }] });
    expect(one.statusCode).toBe(400);
    expect(one.json().message).toBe("SKILL.md has a name and description but no instructions after them, so the skill would do nothing when loaded.");
    const folder = await req("POST", `/api/companies/${company.id}/skills`, { from: "upload", files: [{ path: "blank/SKILL.md", content: b64(empty) }, { path: "blank/notes.md", content: b64("x") }] });
    expect(folder.json().message).toMatch(/^blank\/SKILL\.md has a name and description but no instructions/);
    const stubbed = await req("POST", `/api/companies/${company.id}/skills`, { from: "upload", files: [{ path: "SKILL.md", content: b64(stub("writing-plans", "example-org/superpowers", "skills/writing-plans")) }] });
    expect(stubbed.json().message).toContain("a pointer to https://github.com/example-org/superpowers/tree/");
  });

  it("Settings upload: a full skill is stored with its body and files, and its outside needs come back", async () => {
    const { req, db } = useFetch();
    const { company } = (await req("POST", "/api/companies", { name: "Up Full Co" })).json() as { company: { id: string } };
    const res = await req("POST", `/api/companies/${company.id}/skills`, { from: "upload", files: [{ path: "geo/SKILL.md", content: b64(SHAPES.quoted!) }, { path: "geo/references/a.md", content: b64("ref") }] });
    expect(res.statusCode).toBe(201);
    expect(res.json()[0].notes).toEqual(["Check seo-geo before agents use it: its steps use files that aren't in its folder (scripts/geo_check.py), so those steps will fail."]);
    const [row] = await db.select().from(skills).where(and(eq(skills.companyId, company.id), eq(skills.name, "seo-geo")));
    expect(skillInstructions(row!.files).body).toContain("Run `scripts/geo_check.py`.");
    expect(row!.files.map((f) => f.path)).toEqual(["SKILL.md", "references/a.md"]);
  });

  it("the Write form still saves an empty body (its own confirm guards it)", async () => {
    const { req } = useFetch();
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
    const { req, db } = useFetch(packFetch);
    const { company } = (await req("POST", "/api/companies", { name: "Link Co" })).json() as { company: { id: string } };
    const only = await req("POST", `/api/companies/${company.id}/skills`, { from: "link", url: "https://github.com/example-org/pack/tree/main/skills/blank" });
    expect(only.statusCode).toBe(400);
    expect(only.json().message).toMatch(/^blank\/SKILL\.md has a name and description but no instructions/);
    const pack = await req("POST", `/api/companies/${company.id}/skills`, { from: "link", url: "https://github.com/example-org/pack/tree/main/skills" });
    expect(pack.statusCode).toBe(201);
    expect(pack.json().map((s: { name: string }) => s.name).sort()).toEqual(["again", "full"]);
    expect(pack.json()[0].notes).toEqual([expect.stringMatching(/^Left out: blank\/SKILL\.md has a name and description but no instructions/)]);
    expect((await db.select().from(skills).where(and(eq(skills.companyId, company.id), eq(skills.name, "blank")))).length).toBe(0);
    delete repos["example-org/pack"];
  });

  it("an agent's proposal of an empty skill is refused before any review", async () => {
    const { req, built } = useFetch();
    const { company, ceo } = (await req("POST", "/api/companies", { name: "P Co" })).json() as { company: { id: string }; ceo: { id: string } };
    await expect(built.skillProposals.propose({ companyId: company.id, byAgentId: ceo.id, source: "draft", files: [file("SKILL.md", empty)], why: "x", agentIds: [ceo.id] })).rejects.toThrow(SkillError);
  });

  it("copying a body-less skill from another company is refused, and copying a valid skill returns outside-needs notes", async () => {
    const { req, db } = useFetch();
    const { company: srcCo } = (await req("POST", "/api/companies", { name: "Src Co" })).json() as { company: { id: string } };
    const { company: dstCo } = (await req("POST", "/api/companies", { name: "Dst Co" })).json() as { company: { id: string } };
    // Simulate a legacy frontmatter-only row already in Postgres (e.g. HolidayHours).
    const [emptyRow] = await db
      .insert(skills)
      .values({ companyId: srcCo.id, name: "legacy-empty", description: "Old stub.", source: "upload", files: [file("SKILL.md", empty)], sizeBytes: empty.length })
      .returning();
    const badCopy = await req("POST", `/api/companies/${dstCo.id}/skills/copy`, { skillId: emptyRow!.id });
    expect(badCopy.statusCode).toBe(400);
    expect(badCopy.json().message).toMatch(/^legacy-empty\/SKILL\.md has a name and description but no instructions/);
    expect(await db.select().from(skills).where(and(eq(skills.companyId, dstCo.id), eq(skills.name, "legacy-empty")))).toHaveLength(0);

    // Valid skill with outside file need copies cleanly and returns notes.
    const up = await req("POST", `/api/companies/${srcCo.id}/skills`, { from: "upload", files: [{ path: "geo/SKILL.md", content: b64(SHAPES.quoted!) }] });
    expect(up.statusCode).toBe(201);
    const okCopy = await req("POST", `/api/companies/${dstCo.id}/skills/copy`, { skillId: up.json()[0].id });
    expect(okCopy.statusCode).toBe(201);
    expect(okCopy.json().notes).toEqual(["Check seo-geo before agents use it: its steps use files that aren't in its folder (scripts/geo_check.py), so those steps will fail."]);
  });

  it("a Boss Man export, import and copy keep the bytes they were given (no change in shape)", () => {
    const files = normalise([file("x/SKILL.md", SHAPES.crlf!), file("x/scripts/a.sh", "echo")]);
    expect(files.folder).toBe("x");
    expect(Buffer.from(files.files[0]!.content, "base64").toString("utf8")).toBe(SHAPES.crlf);
  });
});
