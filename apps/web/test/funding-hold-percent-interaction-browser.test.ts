// @vitest-environment node
// BOS-3679: a real-browser interaction check of the "Hold routine work at __ %" box on a subscription's funding card,
// at the owner's recorded device profiles (Brave foldable 1667x724 touch; 380 px phone). This is the interaction the
// ticket asks for: clear the box and type a new value and save it (the box still shows it); and type over the existing
// value with 90 and save (no jump to 100); and type 65, which stays on screen but whose save is refused with the
// "80 to 100" message. The built web app is served to Chromium with a made-up subscription source. Before/after
// screenshots go to BOSSMAN_SCRATCH. Skipped, not failed, where the build or a browser is missing.
import { createReadStream, existsSync, mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const DIST = path.join(path.resolve(fileURLToPath(new URL("..", import.meta.url))), "dist");
const built = existsSync(path.join(DIST, "index.html"));

const now = () => new Date().toISOString();
const company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, ticketPrefix: "BOS", nextTicketNumber: 12, agents: [], projects: [], createdAt: "2026-11-01T00:00:00Z" };
// Mutable, so a save is visible on the next load (the reload check): the PATCH handler copies quotaHoldAt onto it.
const source: { id: string; name: string; kind: string; provider: string; monthlyGrantMicros: null; quotaHoldAt: number } = { id: "s1", name: "Claude Max", kind: "subscription", provider: "anthropic", monthlyGrantMicros: null, quotaHoldAt: 0.8 };
const status = () => ({
  source: { ...source },
  credit: null,
  quota: [{ window: "seven_day_overage_included", utilization: 0.33, resetsAt: null, status: null, overageInUse: false, observedAt: now() }],
  windowsSeen: ["seven_day_overage_included"],
  forecasts: {},
  daily: [],
  totalSpentMicros: 0,
  coverage: "all",
});

// Records the PATCHes the page sends, so a save's body can be checked.
const patches: Array<{ url: string; body: unknown }> = [];

function answer(p: string): unknown {
  if (p === "/api/setup") return { needsSetup: false };
  if (p === "/api/me") return { username: "owner" };
  if (p === "/api/setup-progress") return { dismissed: true };
  if (p === "/api/companies") return [company];
  if (p === "/api/notifications") return { items: [], unread: 0 };
  if (p === "/api/notifications/unseen") return { count: 0 };
  if (["/api/runs", "/api/decisions", "/api/decisions/advised", "/api/decisions/with-team", "/api/decisions/closed-notices", "/api/devices", "/api/secrets"].includes(p)) return [];
  if (p === "/api/funding-sources") return [source];
  if (p === "/api/funding-sources/s1/status") return status();
  if (p === "/api/budgets") return [];
  if (p === "/api/health") return { role: "leader", version: "1.2.0", commit: "aaaaaaaaaaaa", colour: null, startedAt: now() };
  if (p === "/api/bluegreen" || p === "/api/self-deploy") return { enabled: false };
  if (p === "/api/kill-switch") return { paused: false };
  if (p === "/api/maintenance") return { on: false, last: null };
  if (p === "/api/runner-report") return { live: [], update: null };
  if (p === "/api/release-watch") return { active: false };
  if (p === "/api/companies/c1/projects") return [];
  if (p.startsWith("/api/decisions/tally")) return { open: 0, waiting: 0 };
  return {};
}

let server: Server | undefined;
let base = "";
const typeOf = (f: string) => (f.endsWith(".js") ? "text/javascript" : f.endsWith(".css") ? "text/css" : f.endsWith(".html") ? "text/html" : "application/octet-stream");

beforeAll(async () => {
  server = createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    if (p.startsWith("/api/")) {
      let body: unknown;
      if (req.method === "PATCH") {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          try {
            body = JSON.parse(raw);
          } catch {
            body = raw;
          }
          patches.push({ url: p, body });
          // The save is now the source's stored value, so a reload shows it (the criterion 1 reload check).
          if (p === "/api/funding-sources/s1" && body && typeof (body as { quotaHoldAt?: number }).quotaHoldAt === "number") source.quotaHoldAt = (body as { quotaHoldAt: number }).quotaHoldAt;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ...source, ...(body as object) }));
        });
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer(p)));
      return;
    }
    const file = path.join(DIST, p === "/" ? "index.html" : p);
    const use = existsSync(file) && !file.endsWith(path.sep) ? file : path.join(DIST, "index.html");
    res.writeHead(200, { "content-type": typeOf(use) });
    createReadStream(use).pipe(res);
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
  const addr = server!.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});
afterAll(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
});

/* eslint-disable @typescript-eslint/no-explicit-any */
async function launch(): Promise<any | null> {
  let chromium: any;
  try {
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    return null;
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch(executablePath ? { executablePath, args: ["--no-sandbox"] } : { args: ["--no-sandbox"] });
    } catch {
      /* try the next one */
    }
  }
  return null;
}

// BOS-4144 (design BOS-4131 4.2): the hold form now sits inside the "Hold settings" fold, closed by default. A real
// owner opens that fold first, so the interaction under test starts the same way: click its summary, then reach the box.
async function openHoldSettings(page: any): Promise<void> {
  await page.locator("details.funding-roll-up > summary", { hasText: "Hold settings" }).click();
}

const shots = process.env.BOSSMAN_SCRATCH;
const saveShot = async (name: string, page: any) => {
  if (!shots) return;
  try {
    mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: path.join(shots, name) });
  } catch {
    /* a screenshot is not the test */
  }
};

const SIZES = [
  // The owner's laptop/desktop (a mouse, like Safari at 1550 wide): the CEO's report says it snaps to 80/100 too, so
  // typing 90 here is checked as well.
  { name: "laptop-1550x900", width: 1550, height: 900, touch: false },
  { name: "brave-foldable-1667x724", width: 1667, height: 724, touch: true },
  { name: "phone-380", width: 380, height: 844, touch: true },
];

const browser = await launch();
afterAll(async () => {
  await browser?.close();
});

describe.skipIf(!built || !browser)("BOS-3679 hold % box can be typed on phones (real browser)", () => {
  for (const s of SIZES) {
    // Criterion 1's own wording: clear the box, type 85, and saving stores 85.
    it(`${s.name}: clear, type 85, save stores 0.85`, async () => {
      patches.length = 0;
      source.quotaHoldAt = 0.8;
      const ctx = await browser!.newContext({ viewport: { width: s.width, height: s.height }, hasTouch: s.touch, deviceScaleFactor: 1 });
      try {
        const page = await ctx.newPage();
        await page.goto(`${base}/#/settings/c1/funding`, { waitUntil: "domcontentloaded" });
        await openHoldSettings(page);
        const box = page.getByLabel("Hold routine work at this percentage");
        await box.waitFor({ timeout: 15_000 });
        await box.scrollIntoViewIfNeeded();
        await box.fill("");
        expect(await box.inputValue()).toBe("");
        await box.fill("85");
        expect(await box.inputValue()).toBe("85");
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await page.waitForFunction(() => document.body.innerText.includes("Saved"), undefined, { timeout: 5000 });
        const patch = patches.find((p) => p.url === "/api/funding-sources/s1");
        expect(patch, "a PATCH was sent").toBeTruthy();
        expect((patch!.body as { quotaHoldAt: number }).quotaHoldAt).toBeCloseTo(0.85, 5);
        expect(await box.inputValue()).toBe("85");
      } finally {
        await ctx.close();
      }
    });

    it(`${s.name}: clear, type 90, save stores 0.9`, async () => {
      patches.length = 0;
      source.quotaHoldAt = 0.8;
      const ctx = await browser!.newContext({ viewport: { width: s.width, height: s.height }, hasTouch: s.touch, deviceScaleFactor: 1 });
      try {
        const page = await ctx.newPage();
        await page.goto(`${base}/#/settings/c1/funding`, { waitUntil: "domcontentloaded" });
        await openHoldSettings(page);
        const box = page.getByLabel("Hold routine work at this percentage");
        await box.waitFor({ timeout: 15_000 });
        await box.scrollIntoViewIfNeeded();
        // Shows the saved 80 to start.
        expect(await box.inputValue()).toBe("80");
        await saveShot(`bos-3679-before-${s.name}.png`, page);
        // Clear the box: it stays empty (no snap back to 80).
        await box.fill("");
        expect(await box.inputValue()).toBe("");
        // Type 90: it stays 90 (no jump to 100).
        await box.fill("90");
        expect(await box.inputValue()).toBe("90");
        await saveShot(`bos-3679-typed-${s.name}.png`, page);
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await page.waitForFunction(() => document.body.innerText.includes("Saved"), undefined, { timeout: 5000 });
        const patch = patches.find((p) => p.url === "/api/funding-sources/s1");
        expect(patch, "a PATCH was sent").toBeTruthy();
        expect((patch!.body as { quotaHoldAt: number }).quotaHoldAt).toBeCloseTo(0.9, 5);
        expect(await box.inputValue()).toBe("90");
        await saveShot(`bos-3679-after-${s.name}.png`, page);
        // Criterion 1: reload the page and the box still says 90 (the save really stored it).
        await page.reload({ waitUntil: "domcontentloaded" });
        const boxAfterReload = page.getByLabel("Hold routine work at this percentage");
        await boxAfterReload.waitFor({ timeout: 15_000 });
        await boxAfterReload.scrollIntoViewIfNeeded();
        expect(await boxAfterReload.inputValue()).toBe("90");
        await saveShot(`bos-3679-reloaded-${s.name}.png`, page);
      } finally {
        await ctx.close();
      }
    });

    // The workaround the owner tried: select the existing value, then type 90 over it. Before the fix this jumped to 100.
    it(`${s.name}: select the existing 80 and type 90 over it stays 90 and saves 0.9`, async () => {
      patches.length = 0;
      source.quotaHoldAt = 0.8;
      const ctx = await browser!.newContext({ viewport: { width: s.width, height: s.height }, hasTouch: s.touch, deviceScaleFactor: 1 });
      try {
        const page = await ctx.newPage();
        await page.goto(`${base}/#/settings/c1/funding`, { waitUntil: "domcontentloaded" });
        await openHoldSettings(page);
        const box = page.getByLabel("Hold routine work at this percentage");
        await box.waitFor({ timeout: 15_000 });
        await box.scrollIntoViewIfNeeded();
        expect(await box.inputValue()).toBe("80");
        // Select all the text, then type 90: the selection is replaced by what was typed, no step, no jump to 100.
        await box.selectText();
        await box.pressSequentially("90");
        expect(await box.inputValue()).toBe("90");
        await saveShot(`bos-3679-selected-type-${s.name}.png`, page);
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await page.waitForFunction(() => document.body.innerText.includes("Saved"), undefined, { timeout: 5000 });
        const patch = patches.find((p) => p.url === "/api/funding-sources/s1");
        expect(patch, "a PATCH was sent").toBeTruthy();
        expect((patch!.body as { quotaHoldAt: number }).quotaHoldAt).toBeCloseTo(0.9, 5);
        expect(await box.inputValue()).toBe("90");
      } finally {
        await ctx.close();
      }
    });

    it(`${s.name}: 65 stays on screen but its save is refused with the 80 to 100 message`, async () => {
      patches.length = 0;
      source.quotaHoldAt = 0.8;
      const ctx = await browser!.newContext({ viewport: { width: s.width, height: s.height }, hasTouch: s.touch, deviceScaleFactor: 1 });
      try {
        const page = await ctx.newPage();
        await page.goto(`${base}/#/settings/c1/funding`, { waitUntil: "domcontentloaded" });
        await openHoldSettings(page);
        const box = page.getByLabel("Hold routine work at this percentage");
        await box.waitFor({ timeout: 15_000 });
        await box.scrollIntoViewIfNeeded();
        await box.fill("65");
        expect(await box.inputValue()).toBe("65");
        await expect(page.getByRole("alert").filter({ hasText: "80 to 100" }).first().isVisible()).resolves.toBe(true);
        // Save is held disabled while the value reads wrong, so it can send no PATCH at all (no click to wait on).
        await expect(page.getByRole("button", { name: "Save", exact: true }).isDisabled()).resolves.toBe(true);
        expect(patches.find((p) => p.url === "/api/funding-sources/s1")).toBeUndefined();
        await saveShot(`bos-3679-refused-${s.name}.png`, page);
      } finally {
        await ctx.close();
      }
    });
  }
});
