import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { openPglite } from "../src/db/client.js";
import { companies, features, tickets } from "../src/db/schema.js";
import { eq } from "drizzle-orm";

// BOS-3759: the made-up Fernleaf seed (used by every product, accessibility and layout walk, and the promo
// video) must run to the end against current server rules, so it keeps filling a throwaway server. Small
// changes to server rules (e.g. a released feature refusing a new ticket, BOS-3620) broke it silently
// before; this keeps it working.
const here = dirname(fileURLToPath(import.meta.url));
const serverDir = join(here, "..");
const seedScript = join(serverDir, "../../docs/design/bos-779-website-v2/scripts/seed.mts");
const tsxBin = join(serverDir, "node_modules/.bin/tsx");

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("Fernleaf demo seed", () => {
  it("runs to the end against a fresh PGlite folder in a temp directory and fills the boards", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fernleaf-seed-"));
    dirs.push(dir);
    const dataDir = join(dir, "pglite");

    const out = execFileSync(tsxBin, [seedScript, dataDir], {
      cwd: serverDir,
      env: { ...process.env, DEMO_PASSWORD: "demo-seed-throwaway" },
      encoding: "utf8",
    });
    // The seed prints its ids as its last act, so reaching it means every insert above it ran.
    expect(out).toMatch(/^seeded company .+ project .+ pm .+$/m);
    expect(existsSync(dataDir)).toBe(true);

    const { db, close } = await openPglite(dataDir);
    try {
      const [co] = await db.select().from(companies).where(eq(companies.name, "Fernleaf"));
      expect(co).toBeTruthy();

      const fernTickets = await db.select().from(tickets).where(eq(tickets.companyId, co!.id));
      // The seed makes 14 tickets; fewer means it stopped partway through (the BOS-3620 breakage).
      expect(fernTickets).toHaveLength(14);
      // Every lane the walks look at is filled.
      expect(new Set(fernTickets.map((t) => t.systemState))).toEqual(
        new Set(["backlog", "ready", "in_progress", "blocked", "review", "done"]),
      );

      // A ticket never joins a released (baselined) feature: the seed gives such a ticket no feature.
      const released = await db.select({ id: features.id }).from(features).where(eq(features.status, "released"));
      const releasedIds = new Set(released.map((f) => f.id));
      expect(fernTickets.some((t) => t.featureId && releasedIds.has(t.featureId))).toBe(false);
    } finally {
      await close();
    }
  });
});
