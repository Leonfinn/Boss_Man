import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { AGENT_TEMPLATES } from "@boss-man/shared";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { oldToolLines, resolveChoice, rewriteTicket, suggestTemplate } from "../src/services/import-role-templates.js";

// The project's git address must resolve public without a real lookup (see import-agent-companies.test.ts).
vi.mock("node:dns/promises", () => ({
  lookup: async (host: string) => {
    if (host === "github.com") return [{ address: "140.82.121.4", family: 4 }];
    throw new Error("ENOTFOUND");
  },
}));

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

describe("suggestTemplate and oldToolLines (BOS-3268)", () => {
  it("suggests from the old role, then the title, then the name; never for the CEO", () => {
    expect(suggestTemplate({ role: "worker", name: "X", title: "Anything", template: "qa" })).toBe("qa");
    expect(suggestTemplate({ role: "worker", name: "X", title: "Senior Backend Engineer" })).toBe("senior-dev");
    expect(suggestTemplate({ role: "worker", name: "X", title: "Product Manager" })).toBe("product-manager");
    expect(suggestTemplate({ role: "worker", name: "Dana the Designer", title: null })).toBe("designer");
    expect(suggestTemplate({ role: "worker", name: "Moony", title: "Mystic" })).toBeNull();
    expect(suggestTemplate({ role: "ceo", name: "Boss", title: "Engineer" })).toBeNull();
    for (const id of ["engineer", "qa", "senior-dev"]) expect(AGENT_TEMPLATES.some((t) => t.id === id)).toBe(true);
  });

  it("takes the owner's pick, keep, or the suggestion", () => {
    const a = { role: "worker", name: "X", title: "QA Tester" };
    expect(resolveChoice(a, undefined).templateId).toBe("qa");
    expect(resolveChoice(a, "writer").templateId).toBe("writer");
    expect(resolveChoice(a, "keep").templateId).toBeNull();
    expect(resolveChoice(a, "not-a-template").templateId).toBe("qa");
  });

  it("lists the lines that name the old tool, and says so in the ticket", () => {
    const lines = oldToolLines("Build things.\nCall the Paperclip API each heartbeat.\n\nUse the heartbeat skill.");
    expect(lines).toEqual(["Call the Paperclip API each heartbeat.", "Use the heartbeat skill."]);
    expect(rewriteTicket("Builder", lines)).toMatchObject({ title: "Rewrite Builder's instructions for Boss Man" });
    expect(rewriteTicket("Builder", lines).body).toContain("- Call the Paperclip API each heartbeat.");
  });
});

const FILES: Record<string, string> = {
  "COMPANY.md": '---\nname: "Acme"\nschema: "agentcompanies/v1"\n---\nSell widgets.\n',
  ".paperclip.yaml": ['schema: "paperclip/v1"', "agents:", "  boss:", '    role: "ceo"', "  builder:", '    role: "engineer"', "  mystic:", '    role: "general"', "projects:", "  site:", "    workspaces:", "      repo:", "        isPrimary: true", '        repoUrl: "https://github.com/acme/site.git"'].join("\n"),
  "agents/boss/AGENTS.md": '---\nname: "Boss"\n---\nRun the company.\n',
  "agents/builder/AGENTS.md": '---\nname: "Builder"\ntitle: "Web Engineer"\nreportsTo: "boss"\n---\nBuild the site. Call the Paperclip API every heartbeat.\n',
  "agents/mystic/AGENTS.md": '---\nname: "Mystic"\ntitle: "Seer"\nreportsTo: "boss"\n---\nForesee things. Post to /api/issues each heartbeat.\n',
  "projects/site/PROJECT.md": '---\nname: "Site"\n---\nThe website.\n',
};
const zip = Buffer.from(zipSync(Object.fromEntries(Object.entries(FILES).map(([p, t]) => [`acme/${p}`, strToU8(t)])))).toString("base64");

async function setup() {
  const { db, close } = await openPglite(undefined, { fresh: true });
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false });
  ctx = { close: async () => (await built.app.close(), await close()) };
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  return (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
}

describe("import offers a role template per imported agent (BOS-3268)", () => {
  it("previews a suggestion and the old-tool lines, and applies template, kept instructions and a CEO ticket", async () => {
    const req = await setup();
    const pre = (await req("POST", "/api/companies/import/preview", { zip })).json();
    const by = (n: string) => pre.agents.find((a: { name: string }) => a.name === n);
    expect(by("Builder")).toMatchObject({ imported: true, suggestedTemplate: "engineer", oldToolLines: ["Build the site. Call the Paperclip API every heartbeat."] });
    expect(by("Mystic")).toMatchObject({ imported: true, suggestedTemplate: null });
    expect(pre.templates.map((t: { id: string }) => t.id)).toContain("engineer");

    // Builder takes the suggestion (no pick sent); Mystic is kept as is.
    const res = await req("POST", "/api/companies/import", { zip, templates: { Mystic: "keep" } });
    expect(res.statusCode).toBe(201);
    const id = res.json().companyId as string;
    const team = (await req("GET", `/api/companies/${id}/agents`)).json() as Array<{ name: string; template: string | null; instructions: string | null; paused: boolean }>;
    const builder = team.find((a) => a.name === "Builder")!;
    expect(builder).toMatchObject({ template: "engineer", paused: true });
    expect(builder.instructions).toBe(AGENT_TEMPLATES.find((t) => t.id === "engineer")!.instructions);
    expect(team.find((a) => a.name === "Mystic")!.instructions).toContain("Foresee things.");
    expect(team.find((a) => a.name === "Boss")!.instructions).toContain("Run the company.");

    const out = unzipSync(new Uint8Array((await req("GET", `/api/companies/${id}/export?wiki=1&tickets=all`)).rawPayload));
    const page = Object.entries(out).find(([p]) => p.startsWith("wiki/imported/builder-imported-instructions"));
    expect(strFromU8(page![1])).toContain("Call the Paperclip API every heartbeat.");
    const rows = strFromU8(out["tickets.jsonl"]!).trim().split("\n").map((l) => JSON.parse(l) as { title: string; body: string; assignee: string | null; state: string });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: "Rewrite Mystic's instructions for Boss Man", assignee: "boss", state: "backlog" });
    expect(rows[0]!.body).toContain("/api/issues each heartbeat");
    // BOS-4987: Boss Man's own rewrite ticket is not the owner's first task.
    const checklist = (await req("GET", `/api/companies/${id}/setup-checklist`)).json() as Array<{ id: string; done: boolean }>;
    expect(checklist.find((i) => i.id === "ticket")!.done).toBe(false);
  });
});
