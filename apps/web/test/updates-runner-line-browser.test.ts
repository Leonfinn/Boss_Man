// @vitest-environment node
// BOS-3720: the Updates panel's "Update ready" line states the runner answer in the server's own words — needed or
// can't tell points at the card's combined "Deploy, then update runners after the trial" answer; not needed says
// "Runners don't need updating for this one." None of them says the old hedge "...may also need a runner update".
// Rendered in a real browser through Vite on a desktop and a 380px phone; screenshots go to BOSSMAN_SCRATCH.
// Skipped, not failed, where no browser or Vite is installed.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

const browser = await launch();
const server = browser ? await startVite() : null;
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const TIP = "bbbbbbb2";
const DEPLOYED = "aaaaaaa1";
const ticketId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const merge = (title: string, id: string) => ({ sha: id.slice(0, 8), subject: `Merge "${title}" (${id})` });

const view = (runnerUpdate: object | null) => ({
  enabled: true,
  pending: false,
  status: null,
  runnerUpdate,
  available: { tip: TIP, deployed: DEPLOYED, checkedAt: "2026-11-09T06:00:00.000Z", commits: [merge("Only change", ticketId(1))] },
  deployer: { reportedAt: "2026-11-09T06:00:00.000Z", late: false },
});

const STATES = {
  // BOS-3720: while a deploy is pending the server answers for the offered tip, so its words say "will run" (not "runs").
  needed: { state: "needed", words: "Runner update needed: BOS-1 changes what the runners are built from (they were built from aaaaaaa1; the server will run bbbbbbb2).", tickets: ["BOS-1"] },
  "not-needed": { state: "not_needed", words: "Runners are up to date: they were built from the version the server will run (bbbbbbb2).", tickets: [] },
  "can-tell-not": { state: "unknown", words: "Boss Man can't tell whether a runner update is needed, because the image is unknown.", tickets: [] },
} as const;

const shots = process.env.BOSSMAN_SCRATCH;

const readPanel = async (state: object, width: number, height: number, name: string) => {
  const page = await browser!.newPage({ viewport: { width, height } });
  try {
    await stubApi(page, {
      ...API,
      "/api/self-deploy": view(state),
      "/api/self-deploy/wait": {},
      "/api/self-deploy/history": [],
    });
    await page.goto(`${server!.resolvedUrls.local[0]}#/settings/updates`, { waitUntil: "networkidle" });
    // The status panel is the Updates card at the top of the page.
    await page.getByText(/Pages keep working while it goes in/).first().waitFor({ timeout: 15_000 });
    const text = ((await page.textContent("body")) ?? "").replace(/\s+/g, " ").trim();
    if (shots) {
      try {
        mkdirSync(shots, { recursive: true });
        await page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: true });
      } catch {
        /* a screenshot is not the test */
      }
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    return { text, overflow };
  } finally {
    await page.close();
  }
};

describe.skipIf(!browser || !server)("BOS-3720 Updates panel runner line", () => {
  for (const [w, h, n] of [
    [1667, 1000, "desktop-1667"],
    [380, 844, "phone-380"],
  ] as const) {
    it(`names the combined action when needed, and the plain no-update sentence when not, at ${n}`, async () => {
      const needed = await readPanel(STATES.needed, w, h, `bos-3720-updates-needed-${n}`);
      expect(needed.text).toContain("Runner update needed: BOS-1 changes what the runners are built from");
      expect(needed.text).toContain('Choose "Deploy, then update runners after the trial"');
      expect(needed.text).not.toMatch(/may also need a runner update/);
      expect(needed.overflow).toBeLessThanOrEqual(1);

      const not = await readPanel(STATES["not-needed"], w, h, `bos-3720-updates-not-needed-${n}`);
      expect(not.text).toContain("Runners don't need updating for this one.");
      expect(not.text).not.toMatch(/may also need a runner update/);
      expect(not.overflow).toBeLessThanOrEqual(1);

      const unknown = await readPanel(STATES["can-tell-not"], w, h, `bos-3720-updates-cant-tell-${n}`);
      expect(unknown.text).toContain("Boss Man can't tell whether a runner update is needed");
      expect(unknown.text).toContain('Choose "Deploy, then update runners after the trial"');
      expect(unknown.overflow).toBeLessThanOrEqual(1);
    }, 90_000); // three page loads per size
  }
});
