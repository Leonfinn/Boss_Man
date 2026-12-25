// BOS-4370: the migration "fold_wait_for_ci_into_project" folds the company switch "Wait for GitHub CI before merging" (settings row wait_for_ci) into each
// project's GitHub CI setting. The test reads the data step straight out of the committed migration file and runs it against
// real rows: switch on, off and absent, the oldest company and another one, every stored value, and a project that is not on
// GitHub. The rule it must keep: a project behaves after the update as it did before.
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, companies, projects, settings } from "../src/db/schema.js";

// Found by its name, not its number: the merge gate renumbers a migration when main took the number first (docs/10-migrations.md).
const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../drizzle");
const migrationFile = readdirSync(drizzleDir).filter((f) => /^\d{4}_fold_wait_for_ci_into_project\.sql$/.test(f));
if (migrationFile.length !== 1) throw new Error(`expected one fold_wait_for_ci_into_project migration, found ${migrationFile.length}`);
const migrationPath = path.join(drizzleDir, migrationFile[0]!);

/** The data step (WITH ... UPDATE ... INSERT) from the migration file, on its own, ready to run. */
function dataStep(): string {
  const body = readFileSync(migrationPath, "utf8");
  const start = body.indexOf('WITH "converted"');
  if (start < 0) throw new Error("the migration has no data step");
  return body.slice(start).trim();
}

/** The statements before it, which change the column default. */
function defaultStep(): string {
  const body = readFileSync(migrationPath, "utf8");
  const start = body.indexOf("ALTER TABLE");
  const end = body.indexOf("--> statement-breakpoint", start);
  if (start < 0 || end < 0) throw new Error("the migration has no default step");
  return body.slice(start, end).trim();
}

let db: Awaited<ReturnType<typeof openPglite>>["db"];
let close: () => Promise<void>;
let home: string;
let other: string;

beforeEach(async () => {
  ({ db, close } = await openPglite());
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false });
  await built.app.close();
  // The oldest company is the home company (serverIsGoLive names it); dates are explicit so the order never depends on the clock.
  home = (await db.insert(companies).values({ name: "Home Co", createdAt: new Date("2026-01-01T00:00:00Z") }).returning())[0]!.id;
  other = (await db.insert(companies).values({ name: "Other Co", createdAt: new Date("2026-06-01T00:00:00Z") }).returning())[0]!.id;
});
afterEach(async () => {
  await close();
});

type Seed = { company: "home" | "other"; name: string; mode: string; host?: "github" | "gitea" | null };

/** Seeds the projects and the switch ("on", "off" or "absent"), runs the data step, and returns each project's stored value by name. */
async function run(switchState: "on" | "off" | "absent", seeds: Seed[]) {
  if (switchState !== "absent") await db.insert(settings).values({ key: "wait_for_ci", value: switchState === "on" });
  for (const s of seeds) {
    await db.insert(projects).values({ companyId: s.company === "home" ? home : other, name: s.name, githubCi: s.mode, gitHost: s.host === undefined ? "github" : s.host } as never);
  }
  await db.execute(sql.raw(dataStep()));
  const rows = await db.select({ name: projects.name, githubCi: projects.githubCi }).from(projects);
  return new Map(rows.map((r) => [r.name, r.githubCi]));
}

const ALL: Seed[] = [
  { company: "home", name: "home-every", mode: "every_merge" },
  { company: "home", name: "home-before", mode: "before_release" },
  { company: "home", name: "home-off", mode: "off" },
  { company: "home", name: "home-gitea", mode: "every_merge", host: "gitea" },
  { company: "home", name: "home-nohost", mode: "every_merge", host: null },
  { company: "other", name: "other-every", mode: "every_merge" },
  { company: "other", name: "other-before", mode: "before_release" },
  { company: "other", name: "other-off", mode: "off" },
];

describe("the fold migration carries the company switch into each project (BOS-4370)", () => {
  it("switch on: every project keeps exactly what it had", async () => {
    const out = await run("on", ALL);
    for (const s of ALL) expect(out.get(s.name)).toBe(s.mode);
    expect(await db.select().from(activity).where(eq(activity.kind, "settings"))).toEqual([]);
  });

  it.each(["off", "absent"] as const)("switch %s: a GitHub project on Every merge keeps only its run before review (home company) or none (any other); nothing else changes", async (state) => {
    const out = await run(state, ALL);
    expect(out.get("home-every")).toBe("review_only");
    expect(out.get("other-every")).toBe("off");
    // Never touched: other values, and projects whose host is not GitHub (or not known).
    expect(out.get("home-before")).toBe("before_release");
    expect(out.get("home-off")).toBe("off");
    expect(out.get("home-gitea")).toBe("every_merge");
    expect(out.get("home-nohost")).toBe("every_merge");
    expect(out.get("other-before")).toBe("before_release");
    expect(out.get("other-off")).toBe("off");
  });

  it("writes one plain activity line per converted project, in that project's company, and none for the others", async () => {
    await run("off", ALL);
    const rows = await db.select({ companyId: activity.companyId, summary: activity.summary }).from(activity).where(eq(activity.kind, "settings"));
    expect(rows).toHaveLength(2);
    const homeLine = rows.find((r) => r.companyId === home)!;
    const otherLine = rows.find((r) => r.companyId === other)!;
    expect(homeLine.summary).toContain('GitHub CI for project home-every was set to "Only before review of CI and image changes"');
    expect(otherLine.summary).toContain('GitHub CI for project other-every was set to "Off"');
    expect(homeLine.summary).toContain('"Wait for GitHub CI before merging" was folded into this setting');
  });

  it("leaves the settings row in place and is safe to run twice", async () => {
    await run("off", ALL);
    await db.execute(sql.raw(dataStep()));
    const rows = await db.select({ name: projects.name, githubCi: projects.githubCi }).from(projects);
    expect(new Map(rows.map((r) => [r.name, r.githubCi])).get("home-every")).toBe("review_only");
    expect(await db.select().from(settings).where(eq(settings.key, "wait_for_ci"))).toHaveLength(1);
    // The second run found nothing on Every merge that qualified, so it wrote no new line.
    expect(await db.select().from(activity).where(eq(activity.kind, "settings"))).toHaveLength(2);
  });

  it("new projects start on Off", async () => {
    await db.execute(sql.raw(defaultStep()));
    const [p] = await db.insert(projects).values({ companyId: home, name: "fresh" }).returning();
    expect(p!.githubCi).toBe("off");
  });
});
