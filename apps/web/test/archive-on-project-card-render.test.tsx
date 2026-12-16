// BOS-4302: Settings → Projects now carries the Archive section on each active card's "Edit settings" panel, so a
// finished project can be closed where the owner looks, not only at the bottom of the board's Config tab. This drives
// the real app (real components and styles.css via Vite) in headless Chromium at the owner's laptop size and at
// 380px phone width, and takes a screenshot of every state the ticket names: the Archive section on an active card,
// the server's inline refusal while tasks are open, and an archived project in the Archived fold with Unarchive.
// The website rules ask for Safari's engine (WebKit) as well as Chrome. Our runners' Chromium is the Playwright package;
// WebKit is a separate download, so this suite runs twice when PLAYWRIGHT_WEBKIT=1 is set (with
// PLAYWRIGHT_BROWSERS_PATH pointing at the downloaded build), and says so rather than silently checking Chrome only.
// Skipped, not failed, where no browser or Vite is installed.
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

const poseAsWebkit = process.env.PLAYWRIGHT_WEBKIT === "1";
const browser = await launch(poseAsWebkit ? { engine: "webkit" } : {});
const server = browser ? await startVite() : null;
const can = !!(browser && server);
const engine = poseAsWebkit ? "webkit" : "chromium";
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const out = process.env.BOSSMAN_SCRATCH ?? "";
const shot = (name: string) => path.join(out, `${name}-${engine}.png`);
const mk = (id: string, name: string, extra: object = {}) => ({ id, companyId: "c1", name, repoUrl: null, defaultBranch: "main", verifyCommand: null, deepVerifyCommand: null, landing: "merge", gitHost: null, gitApiBase: null, starred: false, ticketCostCapMicros: null, monthlyCapMicros: null, archivedAt: null, ...extra });
const projects = [mk("p1", "Development"), mk("p2", "Website"), mk("p3", "Old site", { archivedAt: "2026-12-01T10:00:00.000Z" })];
const presets = { detected: [], standard: [], none: { id: "none", label: "Nothing", command: null, plain: "No check.", needs: [] }, tools: null, error: null };
const readout = { report: { dryRun: false, months: [], runsChanged: 0, rowsChanged: 0 }, audit: { duplicateRowCount: 0, orphanRowCount: 0, mismatchedRowCount: 0 }, figuresAt: null, held: null };
const api = {
  ...API,
  "/api/companies/c1/projects": projects,
  "/api/companies/c1/projects-summary": { projects: [] },
  ...Object.fromEntries(projects.map((p) => [`/api/projects/${p.id}/check-presets`, presets])),
  ...Object.fromEntries(projects.map((p) => [`/api/projects/${p.id}/cost-repair`, readout])),
};

async function openCard(page: any, name: string) {
  await page.waitForSelector(`text=${name}`, { timeout: 30_000 });
  const card = page.locator(`text=${name}`).first().locator("xpath=ancestor::div[1]");
  await card.getByRole("button", { name: "Edit settings" }).click();
}

describe.skipIf(!can)("Archive on Settings → Projects cards (BOS-4302)", () => {
  it("shows the Archive section on an active card at laptop and phone width", async () => {
    for (const [label, width, height] of [["laptop", 1550, 1611], ["phone", 380, 780]] as const) {
      const page = await browser!.newPage({ viewport: { width, height }, deviceScaleFactor: label === "phone" ? 3 : 2, hasTouch: label === "phone", isMobile: label === "phone" });
      try {
        await stubApi(page, api);
        await page.goto(`${server!.resolvedUrls.local[0]}#projects`, { waitUntil: "domcontentloaded", timeout: 60_000 });
        await openCard(page, "Website");
        const heading = page.getByRole("heading", { name: "Archive this project" });
        await heading.waitFor({ state: "visible", timeout: 15_000 });
        await page.getByRole("button", { name: "Archive Website" }).waitFor({ state: "visible", timeout: 10_000 });
        const box = await heading.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        // The section sits inside the page, not off its right edge.
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(overflow).toBeLessThanOrEqual(1);
        if (out) await page.screenshot({ path: shot(`archive-card-${label}`), fullPage: true });
      } finally {
        await page.close();
      }
    }
  }, 120_000);

  it("shows the server's refusal inline while the project has open tasks", async () => {
    const page = await browser!.newPage({ viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 });
    try {
      await stubApi(page, api);
      // Playwright answers routes newest first, so this refusal takes the archive request before the fixtures' generic 200.
      await page.route("**/api/projects/*", (route: any) =>
        route.request().method() === "PATCH"
          ? route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "open_tickets", message: "This project has 2 open tasks. Finish or cancel them before archiving." }) })
          : route.fallback(),
      );
      await page.goto(`${server!.resolvedUrls.local[0]}#projects`, { waitUntil: "domcontentloaded", timeout: 60_000 });
      await openCard(page, "Website");
      const button = page.getByRole("button", { name: "Archive Website" });
      await button.waitFor({ state: "visible", timeout: 15_000 });
      await button.click();
      const refusal = page.getByRole("alert").filter({ hasText: "2 open tasks" });
      await refusal.waitFor({ state: "visible", timeout: 10_000 });
      if (out) await page.screenshot({ path: shot("archive-card-refused"), fullPage: true });
    } finally {
      await page.close();
    }
  }, 60_000);

  it("keeps an archived project in the Archived fold with Unarchive", async () => {
    const page = await browser!.newPage({ viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 });
    try {
      await stubApi(page, api);
      await page.goto(`${server!.resolvedUrls.local[0]}#projects`, { waitUntil: "domcontentloaded", timeout: 60_000 });
      const fold = page.locator("summary", { hasText: "Archived (1)" });
      await fold.waitFor({ state: "visible", timeout: 30_000 });
      await fold.click();
      await page.getByRole("button", { name: "Unarchive" }).waitFor({ state: "visible", timeout: 10_000 });
      // An archived project is not drawn as an active card, so the Archive button never shows for it.
      expect(await page.getByRole("button", { name: "Archive Old site" }).count()).toBe(0);
      if (out) await page.screenshot({ path: shot("archive-card-archived-fold"), fullPage: true });
    } finally {
      await page.close();
    }
  }, 60_000);
});
