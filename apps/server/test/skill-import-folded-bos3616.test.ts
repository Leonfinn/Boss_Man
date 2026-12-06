// BOS-3616: a skill imported with a folded (>) or literal (|) YAML description is stored with the full text, never ">" or "|".
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  ctx = undefined;
});

async function setup() {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
  return { ...built, db, close, company, req };
}

const b64 = (s: string) => Buffer.from(s).toString("base64");

describe("BOS-3616: an imported skill's description", () => {
  it("is the full text for a folded (>) and a literal (|) YAML description", async () => {
    const c = (ctx = await setup());
    const folded = "---\nname: seo-folded\ndescription: >\n  Comprehensive SEO analysis for any site.\n  Triggers on: \"SEO\", \"audit\".\nallowed-tools:\n  - Read\n---\n\n# Steps\n\nDo it.\n";
    const literal = "---\nname: seo-literal\ndescription: |-\n  Writes release notes.\n  Use when shipping.\n---\n\n# Steps\n\nDo it.\n";
    for (const text of [folded, literal]) {
      const res = await c.req("POST", `/api/companies/${c.company.id}/skills`, { from: "upload", files: [{ path: "SKILL.md", content: b64(text) }] });
      expect(res.statusCode, res.body).toBe(201);
    }
    const list = (await c.req("GET", `/api/companies/${c.company.id}/skills`)).json() as Array<{ name: string; description: string }>;
    expect(list.find((s) => s.name === "seo-folded")?.description).toBe('Comprehensive SEO analysis for any site. Triggers on: "SEO", "audit".');
    expect(list.find((s) => s.name === "seo-literal")?.description).toBe("Writes release notes. Use when shipping.");
    expect(list.filter((s) => s.description === ">" || s.description === "|")).toEqual([]);
  });
});
