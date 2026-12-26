// BOS-4370: the GitHub CI value of a project nobody has chosen one for. The company switch "Wait for GitHub CI before merging"
// is gone but its row stays: a new or imported project gets what the switch would have given it, so a server that had it on
// keeps waiting on GitHub, and one that had it off does not start waiting when a repository is connected.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { projects, settings } from "../src/db/schema.js";
import { signedInOwner } from "./helpers/owner-session.js";

type Switch = "on" | "off" | "absent";

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

async function server(switchState: Switch) {
  const { db, close } = await openPglite();
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false });
  open.push(async () => {
    await built.app.close();
    await close();
  });
  if (switchState !== "absent") await db.insert(settings).values({ key: "wait_for_ci", value: switchState === "on" });
  const cookie = await signedInOwner(db);
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const company = async (name: string) => ((await req("POST", "/api/companies", { name })).json() as { company: { id: string } }).company.id;
  const project = async (companyId: string, name: string) => ((await req("POST", `/api/companies/${companyId}/projects`, { name })).json() as { id: string }).id;
  const stored = async (id: string) => (await db.select({ v: projects.githubCi }).from(projects).where(eq(projects.id, id)))[0]!.v;
  const storedIn = async (companyId: string) => (await db.select({ v: projects.githubCi }).from(projects).where(eq(projects.companyId, companyId))).map((r) => r.v);
  return { req, company, project, stored, storedIn };
}

const expected: Record<Switch, { home: string; other: string }> = {
  on: { home: "every_merge", other: "every_merge" },
  off: { home: "review_only", other: "off" },
  absent: { home: "review_only", other: "off" },
};
const GITHUB = { repoUrl: "https://github.com/example-org/site.git", gitHost: "github", gitApiBase: "https://api.github.com" };

describe("a project nobody has chosen a GitHub CI value for (BOS-4370)", () => {
  it.each(["on", "off", "absent"] as const)("switch %s: a new project starts on what the switch gave, and connecting it to GitHub keeps that", async (state) => {
    const s = await server(state);
    const home = await s.project(await s.company("Home Co"), "Site");
    const other = await s.project(await s.company("Other Co"), "Site");
    expect(await s.stored(home)).toBe(expected[state].home);
    expect(await s.stored(other)).toBe(expected[state].other);
    for (const id of [home, other]) expect((await s.req("PATCH", `/api/projects/${id}`, GITHUB)).statusCode).toBe(200);
    expect(await s.stored(home)).toBe(expected[state].home);
    expect(await s.stored(other)).toBe(expected[state].other);
  });

  it.each(["on", "off"] as const)("switch %s: an imported project gets the same, as the first company on a server and as a later one", async (state) => {
    const source = await server("absent");
    const from = await source.company("Home Co");
    await source.project(from, "Site");
    const zip = Buffer.from((await source.req("GET", `/api/companies/${from}/export`)).rawPayload).toString("base64");

    const target = await server(state);
    const importAs = async (name: string) => {
      const res = await target.req("POST", "/api/companies/import", { zip, name });
      expect(res.statusCode, res.body).toBeLessThan(300);
      const all = (await target.req("GET", "/api/companies")).json() as Array<{ id: string; name: string }>;
      return target.storedIn(all.find((c) => c.name === name)!.id);
    };
    expect(await importAs("First Co")).toEqual([expected[state].home]);
    expect(await importAs("Second Co")).toEqual([expected[state].other]);
  });
});
