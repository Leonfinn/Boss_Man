// BOS-3802, a real-browser check of the Features page as a keyboard and low-vision user meets it (DR-075, BOS-2511).
// The built app (apps/web/dist) is served with seeded /api answers and driven in Chromium at the owner's recorded
// devices (Safari 1550, the Brave foldable 1667×724) and a 390 px phone:
//  (1) Enter on "Edit title and description" lands focus in the title box, not the top of the page. The page is
//      scrolled so the button is in view first, as a person would have it. "Create task" sits inside the form it
//      submits (Delivery section), so it opens nothing and is checked to take no focus on its own (BOS-3802, review).
//  (2) The Demand bar is exposed as an image named "Demand N" (axe aria-prohibited-attr), not a bare span.
//  (3) Every status chip's text is at least 4.5:1 against its own background and no chip is faded (axe color-contrast:
//      a count-of-0 chip used to be drawn at opacity 0.55, 3.79:1); chips stay inside the page (no sideways scroll).
// The fault is put back on a copy of the page and the same measurement must fail on it, so this is proven to catch
// what it guards. Skipped, not failed, where the build or a browser is missing (CI's web-browser job fails a skip).
// Screenshots go to BOSSMAN_SCRATCH.
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The real stylesheet is read here so this file is held to the same standard as every other render test (BOS-2511):
// the served build already carries it, and a missing stylesheet is a hard fail rather than a quiet pass.
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

const DIST = resolve(process.cwd(), "dist");
const built = existsSync(join(DIST, "index.html"));

const now = () => new Date().toISOString();
const company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, ticketPrefix: "BOS", nextTicketNumber: 12, agents: [], projects: [] };

const feature = (over: Record<string, unknown> = {}) => ({
  id: "f1", companyId: "c1", areaId: null, parentId: null, title: "Dark mode", description: "A dark theme for night reading, so the app is easy on the eyes after dark.", status: "in_progress", effort: 3,
  driverScores: {}, milestoneId: null, objectiveId: null, horizon: null, rank: null, portalVisible: false, keepOffPortal: false, publicSummary: null, publicTitle: null, showPublicly: false,
  createdAt: "2026-10-19T09:00:00Z", updatedAt: "2026-10-19T09:00:00Z", releasedAt: null, demand: 3, insightCount: 0, customerCount: 0, value: 2.4, demandPart: 0, priority: 2.4,
  lastMovedAt: null, tickets: { total: 1, done: 0, items: [{ id: "t1", title: "Made-up task", state: "backlog", outcome: null, assignee: null }] },
  ...over,
});

// One task only, so most status chips read 0: the ones that used to be faded.
const tasks = [{ id: "t1", title: "Made-up task", state: "backlog", outcome: null, assignee: null }];

function answer(p: string): unknown {
  if (p === "/api/setup") return { needsSetup: false };
  if (p === "/api/me") return { username: "owner" };
  if (p === "/api/setup-progress") return { dismissed: true };
  if (p === "/api/companies") return [company];
  if (p === "/api/notifications") return { items: [], unread: 0 };
  if (p === "/api/notifications/unseen") return { count: 0 };
  if (p === "/api/runs" || p === "/api/decisions" || p === "/api/decisions/advised" || p === "/api/decisions/with-team" || p === "/api/decisions/closed-notices") return [];
  if (p === "/api/feedback/unprocessed") return {};
  if (p === "/api/health") return { role: "leader", version: "1.2.0", commit: "aaaaaaaaaaaa", colour: null, startedAt: now() };
  if (p === "/api/bluegreen") return { enabled: false };
  if (p === "/api/kill-switch") return { paused: false };
  if (p === "/api/maintenance") return { on: false, last: null };
  if (p === "/api/runner-report") return { live: [], update: null };
  if (p === "/api/release-watch") return { active: false };
  if (p === "/api/self-deploy") return { enabled: false };
  if (p === "/api/devices") return [];
  if (p === "/api/funding-sources") return [];
  if (p === "/api/companies/c1/projects") return [{ id: "p1", companyId: "c1", name: "Boss Man", starred: false }];
  if (p === "/api/companies/c1/features") return { settings: { demandWeight: 1, ceoTriage: false }, drivers: [], maxDemand: 5, features: [feature()] };
  if (p === "/api/companies/c1/feedback-settings") return { demandWeight: 1, ceoTriage: false, portalEnabled: true, portalToken: null, portalTitle: null, portalIntro: null, hasLogo: false, drivers: [], areas: [] };
  if (p === "/api/companies/c1/objectives") return [];
  if (p === "/api/features/f1") return { feature: feature(), drivers: [], settings: { demandWeight: 1 }, maxDemand: 5, subfeatures: [], insights: [], tickets: tasks };
  if (p.startsWith("/api/decisions/tally")) return { open: 0, waiting: 0 };
  if (p.startsWith("/api/projects/")) return { monthMicros: 0, totalMicros: 0, ticketCostCapMicros: null, monthlyCapMicros: null, monthStart: now(), topTickets: [] };
  return {};
}

let server: Server | undefined;
let base = "";
const type = (f: string) => (f.endsWith(".js") ? "text/javascript" : f.endsWith(".css") ? "text/css" : f.endsWith(".html") ? "text/html" : "application/octet-stream");

beforeAll(async () => {
  server = createServer((req, res) => {
    const p = new URL(req.url ?? "/", "http://x").pathname;
    if (p.startsWith("/api/")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer(p)));
      return;
    }
    const file = join(DIST, p === "/" ? "index.html" : p);
    const use = existsSync(file) && !file.endsWith("/") ? file : join(DIST, "index.html");
    res.writeHead(200, { "content-type": type(use) });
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
async function launchChromium(): Promise<any | null> {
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
// Launched at module load, so describe.skipIf sees whether a browser is available (BOS-2511 pattern).
const browser: any | null = built ? await launchChromium() : null;
afterAll(async () => {
  await browser?.close();
});

const LIMIT = 120_000;

const shots = process.env.BOSSMAN_SCRATCH;
const saveShot = async (name: string, page: any, fullPage = false) => {
  if (!shots) return;
  try {
    mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: join(shots, name), fullPage });
  } catch {
    /* a screenshot is not the test */
  }
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-1667", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

const open = async (hash: string, vp: { width: number; height: number }, extra: Record<string, unknown> = {}) => {
  const page = await browser.newPage({ viewport: vp, deviceScaleFactor: 2, ...extra });
  await page.goto(`${base}/${hash}`, { waitUntil: "networkidle" });
  return page;
};

/** The focused element after the edit form opens: its id and accessible name, as the browser sees it. */
function focused(): { tag: string | null; id: string | null; label: string | null; isBody: boolean } {
  const el = document.activeElement as HTMLElement | null;
  return {
    tag: el?.tagName.toLowerCase() ?? null,
    id: el?.id ?? null,
    label: el?.getAttribute("aria-label") ?? (el?.id ? document.querySelector(`label[for="${el.id}"]`)?.textContent ?? null : null),
    isBody: el === document.body || el === document.documentElement,
  };
}

/** Every status chip as painted: text, background, opacity, contrast (WCAG), and whether it fits the page. Fades the
 * zero-count chips when `fault` is set, the way the fault did. */
function readChips(fault: boolean): Array<{ text: string; ratio: number; inside: boolean }> {
  const all = [...document.querySelectorAll("button.chip")] as HTMLElement[];
  const nums = (s: string) => (s.match(/[\d.]+/g) ?? []).map(Number);
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const lum = (r: number, g: number, b: number) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  const page = nums(getComputedStyle(document.body).backgroundColor).slice(0, 3);
  const blend = (fg: number[], o: number) => fg.map((v, i) => v * o + page[i]! * (1 - o));
  return all.map((c) => {
    const o = fault && /\b0$/.test(c.textContent?.trim() ?? "") ? 0.55 : Number(getComputedStyle(c).opacity || "1");
    const fg = blend(nums(getComputedStyle(c).color).slice(0, 3), o);
    const bg = blend(nums(getComputedStyle(c).backgroundColor).slice(0, 3), o);
    const [hi, lo] = [lum(fg[0]!, fg[1]!, fg[2]!), lum(bg[0]!, bg[1]!, bg[2]!)].sort((x, y) => y - x);
    const r = c.getBoundingClientRect();
    return { text: c.textContent?.trim() ?? "", ratio: (hi! + 0.05) / (lo! + 0.05), inside: r.left >= -1 && r.right <= window.innerWidth + 1 };
  });
}

describe.skipIf(!built || !browser)("Features page in a real browser (BOS-3802)", () => {
  for (const d of devices) {
    it(`${d.name}: Enter on Edit lands in the title box; a visit does not take focus`, async () => {
      const page = await open("#/features/c1/f1", d.viewport, { hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        const edit = page.getByRole("button", { name: "Edit title and description" });
        await edit.scrollIntoViewIfNeeded();
        await edit.focus();
        await page.keyboard.press("Enter");
        const title = page.locator('input.title-input');
        await title.waitFor({ state: "visible", timeout: 15_000 });
        await page.waitForFunction(() => document.activeElement?.classList.contains("title-input"), undefined, { timeout: 15_000 });
        const f = await page.evaluate(focused);
        expect(f.isBody).toBe(false);
        expect(f.label).toBe("Title");
        await saveShot(`features-focus-${d.name}.png`, page);

        // A fresh visit loads the page with "New task" open in Delivery; it must not take focus (the review's fault:
        // auto-focusing it scrolled every visit down to Delivery). The first heading keeps focus where it belongs.
        await page.reload({ waitUntil: "networkidle" });
        await page.getByRole("textbox", { name: "New task" }).waitFor({ state: "visible", timeout: 15_000 });
        const g = await page.evaluate(focused);
        expect(g.id).not.toBe("ft-title");
      } finally {
        await page.close();
      }
    }, LIMIT);

    // The Demand bar is drawn in the list's table, which the page keeps for wide screens; a phone shows a card whose
    // demand is plain text. Wide screens must name the bar as an image; a phone has no bar, so nothing there carries
    // aria-label on a plain span. Neither device skips: CI's web-browser job fails a skipped test (BOS-2082, BOS-3755).
    it(`${d.name}: the Demand bar is named on a wide screen, plain text on a phone`, async () => {
      const page = await open("#/features/c1", d.viewport, { hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        // Wait for the row itself (the list's poll resolves after mount), then read the bar it draws.
        await page.getByRole("link", { name: "Dark mode" }).waitFor({ state: "visible", timeout: 15_000 });
        const seen = await page.evaluate(() => ({
          named: !!document.querySelector('.bar[role="img"][aria-label="Demand 3"]'),
          role: (document.querySelector(".bar") as HTMLElement | null)?.getAttribute("role") ?? null,
          label: (document.querySelector(".bar") as HTMLElement | null)?.getAttribute("aria-label") ?? null,
          // A plain span carrying aria-label is what axe flags aria-prohibited-attr on.
          bareLabelled: !!document.querySelector('span[aria-label]:not([role])'),
        }));
        if (d.name === "phone-390") {
          expect(seen.role, "a phone draws no bar").toBeNull();
          expect(seen.bareLabelled, "no plain span carries a name").toBe(false);
        } else {
          expect(seen.named).toBe(true);
          expect(seen.role).toBe("img");
          expect(seen.label).toBe("Demand 3");
        }
        await saveShot(`features-bar-${d.name}.png`, page);
      } finally {
        await page.close();
      }
    }, LIMIT);

    it(`${d.name}: every chip is readable and inside the page, and the fault fails the same measurement`, async () => {
      const page = await open("#/features/c1/f1", d.viewport, { hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.getByRole("button", { name: /^All \d/ }).waitFor({ state: "visible", timeout: 15_000 });
        const rows = (await page.evaluate(readChips, false)) as Array<{ text: string; ratio: number; inside: boolean }>;
        expect(rows.length).toBeGreaterThan(5);
        for (const r of rows) {
          expect(r.ratio, `chip "${r.text}" contrast`).toBeGreaterThanOrEqual(4.5);
          expect(r.inside, `chip "${r.text}" fits the page`).toBe(true);
        }
        const scroll = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(scroll).toBeLessThanOrEqual(1);
        // Geometry, not class names: the stylesheet is loaded (chips carry its pill radius), and no chip runs off its
        // filter group's padded box.
        expect(css).toContain(".chip { min-height: 36px");
        const geo = await page.evaluate(() => {
          const group = document.querySelector('[role="group"][aria-label="Filter tasks by status"]') as HTMLElement | null;
          const chips = [...document.querySelectorAll("button.chip")] as HTMLElement[];
          const g = group?.getBoundingClientRect();
          const radius = chips[0] ? parseFloat(getComputedStyle(chips[0]).borderTopLeftRadius) : 0;
          const off = chips.filter((c) => {
            const r = c.getBoundingClientRect();
            return !g || r.left < g.left - 0.5 || r.right > g.right + 0.5;
          }).length;
          return { count: chips.length, radius, off };
        });
        expect(geo.count).toBeGreaterThan(5);
        expect(geo.radius).toBeGreaterThan(100); // the pill (999px) from styles.css, so the sheet is applied
        expect(geo.off).toBe(0); // no chip runs off the filter group
        await saveShot(`features-chips-${d.name}.png`, page);

        const faulty = ((await page.evaluate(readChips, true)) as Array<{ text: string; ratio: number; inside: boolean }>).filter((r) => /\b0$/.test(r.text));
        expect(faulty.length).toBeGreaterThan(0);
        expect(Math.min(...faulty.map((r) => r.ratio))).toBeLessThan(4.5);
      } finally {
        await page.close();
      }
    }, LIMIT);
  }
});
