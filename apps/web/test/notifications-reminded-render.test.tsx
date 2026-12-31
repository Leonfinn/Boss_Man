import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

// BOS-3724: the real Notifications page in a real browser, with a card's own row that Boss Man reminded the owner about.
// The "Reminded 2 times." line sits in the row's evidence line beside "Mark read", inside the row, with no overflow and no
// overlap at the phone width and at the desktop width. Made-up fixtures through Vite (real-page.ts); every wait is on an
// element. Skipped where no browser is installed. Playwright drives Chromium; Vite serves the page with the real
// src/styles.css, and the first check below proves that stylesheet is the one applied (a card row has padding from it).

const browser = await launch();
const server = browser ? await startVite() : null;
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const notice = (id: string, over: Record<string, unknown> = {}) => ({
  id, companyId: "c1", company: "Boss Man Co", agentId: null, requested: "ask", level: "ask", demotedBy: null,
  title: `Notice ${id}`, body: null, link: "#/decisions", pushedAt: null, pushError: null, readAt: null,
  createdAt: new Date().toISOString(), ...over,
});
const items = [
  notice("card", {
    title: "Boss Man Co needs a decision",
    body: "Add the Penpot secrets to the host file, then say Done. It can't move until you answer.",
    link: "#/tickets/t1",
    requested: "page",
    level: "flag",
    demotedBy: "quiet hours",
    remindedCount: 2,
    remindedAt: new Date().toISOString(),
  }),
  notice("plain", { title: "A card never reminded" }),
  notice("answered", {
    title: "Boss Man Co needs a decision",
    body: "Answered: Done. The ticket moves on.",
    link: "#/tickets/t2",
    readAt: new Date().toISOString(),
    createdAt: new Date(Date.now() - 3_600_000).toISOString(),
  }),
];
const api = { ...API, "/api/notifications": { items, unread: 2 } };

const SIZES = [
  { name: "1550", width: 1550, height: 900, touch: false },
  { name: "390", width: 390, height: 844, touch: true },
  { name: "380", width: 380, height: 844, touch: true },
];

describe.skipIf(!browser || !server)("BOS-3724 a reminded card's row in a real browser", () => {
  for (const s of SIZES) {
    it(`${s.name}: the reminder count shows on the card's row, inside it, without overflow or overlap`, async () => {
      // The fixture is a state the server can produce: a page lowered to a flag in quiet hours, reminded twice (feed and browser only).
      const page = await browser!.newPage({ viewport: { width: s.width, height: s.height }, hasTouch: s.touch, isMobile: s.touch });
      try {
        await stubApi(page, api);
        await page.goto(`${server!.resolvedUrls.local[0]}#/notifications`, { waitUntil: "networkidle" });
        const reminded = page.getByText("Reminded 2 times.", { exact: true });
        await reminded.waitFor({ timeout: 15_000 });
        // Only the reminded row says it.
        expect(await page.getByText(/^Reminded/).count()).toBe(1);
        const o = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
        expect(o.sw, JSON.stringify(o)).toBeLessThanOrEqual(o.cw);
        const row = page.locator("li.card", { has: reminded });
        // styles.css is applied: its `.card` rule gives the row padding (an unstyled page would measure 0).
        const pad = await row.evaluate((el: Element) => parseFloat(getComputedStyle(el).paddingLeft));
        expect(pad, "the .card rule from styles.css is applied").toBeGreaterThan(0);
        const [r, t, b] = [await row.boundingBox(), await reminded.boundingBox(), await row.getByRole("button", { name: "Mark read", exact: true }).boundingBox()];
        expect(r && t && b).toBeTruthy();
        // Inside the row, and not on top of the Mark read button.
        expect(t!.x).toBeGreaterThanOrEqual(r!.x - 0.5);
        expect(t!.x + t!.width).toBeLessThanOrEqual(r!.x + r!.width + 0.5);
        expect(t!.y).toBeGreaterThanOrEqual(r!.y - 0.5);
        expect(t!.y + t!.height).toBeLessThanOrEqual(r!.y + r!.height + 0.5);
        const apart = t!.x + t!.width <= b!.x + 0.5 || b!.x + b!.width <= t!.x + 0.5 || t!.y + t!.height <= b!.y + 0.5 || b!.y + b!.height <= t!.y + 0.5;
        expect(apart, JSON.stringify({ t, b })).toBe(true);
        const dir = process.env.BOSSMAN_SCRATCH;
        if (dir) await page.screenshot({ path: `${dir}/notifications-reminded-${s.name}.png` });
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
