import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

// BOS-5187: a queued wake with a reason (here, no AI account connected yet) says why in the Runs page's
// "Waiting to start" list. This mounts the real Runs page in Chromium at the owner's screens, checks the
// Held line is visible and sits inside its cell without sideways page overflow, and saves before/after
// screenshots in BOSSMAN_SCRATCH. Skipped, not failed, where no browser or Vite is installed.

const browser = await launch();
const server = browser ? await startVite() : null;
const can = !!(browser && server);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const out = process.env.BOSSMAN_SCRATCH;
const NO_PLAN = "waiting for an AI account to be connected";
const wake = {
  id: "w1",
  agentId: "a1",
  agent: "CEO",
  ticketId: null,
  ticket: null,
  ticketRef: null,
  reason: "host warning",
  status: "queued",
  statusReason: NO_PLAN,
  notBefore: null,
  createdAt: new Date(Date.now() - 5 * 60_000).toISOString(),
};
const api = {
  ...API,
  "/api/runs": [],
  "/api/runs/recent": [],
  "/api/runs/reasons": [],
  "/api/companies/c1/wakes/waiting": [wake],
};

const PROFILES = [
  { name: "phone-390", width: 390, height: 844, touch: true, ratio: 2 },
  { name: "brave-1667", width: 1667, height: 724, touch: true, ratio: 3 },
  { name: "safari-1550", width: 1550, height: 1611, touch: false, ratio: 2 },
];

const read = () => {
  const wrap = document.querySelector('.table-wrap[aria-label="Waiting run starts"]') as HTMLElement | null;
  const held = [...document.querySelectorAll('.table-wrap[aria-label="Waiting run starts"] div')].find((d) => (d.textContent ?? "").startsWith("Held:")) as HTMLElement | undefined;
  const td = held?.closest("td") as HTMLElement | null;
  const hb = held?.getBoundingClientRect();
  const tb = td?.getBoundingClientRect();
  return {
    wrapPresent: !!wrap,
    heldText: held?.textContent ?? null,
    visible: !!hb && hb.width > 0 && hb.height > 0,
    insideCell: !!hb && !!tb && hb.left >= tb.left - 0.5 && hb.right <= tb.right + 0.5 && hb.top >= tb.top - 0.5 && hb.bottom <= tb.bottom + 0.5,
    cellOverflow: td ? td.scrollWidth - td.clientWidth : null,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

describe.skipIf(!can)("Runs waiting list shows why a queued wake is held (BOS-5187, real page)", () => {
  for (const p of PROFILES) {
    it(`${p.name}: shows the held reason inside the waiting table without sideways page overflow`, async () => {
      const page = await browser!.newPage({ viewport: { width: p.width, height: p.height }, deviceScaleFactor: p.ratio, hasTouch: p.touch, isMobile: p.touch });
      try {
        await stubApi(page, api);
        await page.goto(`${server!.resolvedUrls.local[0]}#/runs`, { waitUntil: "domcontentloaded", timeout: 60_000 });
        await page.getByText(`Held: ${NO_PLAN}`).waitFor({ timeout: 30_000 });
        const got = await page.evaluate(read);
        expect(got.wrapPresent).toBe(true);
        expect(got.heldText).toBe(`Held: ${NO_PLAN}`);
        expect(got.visible).toBe(true);
        expect(got.insideCell).toBe(true);
        expect(got.cellOverflow).toBeLessThanOrEqual(1);
        expect(got.overflow).toBeLessThanOrEqual(1);
        if (out) {
          mkdirSync(out, { recursive: true });
          const section = page.locator('section[aria-labelledby="waiting-h"]');
          await section.screenshot({ path: path.join(out, `runs-waiting-held-after-${p.name}.png`) });
          // The old page hid the reason for a queued wake: hide the line to capture that before state.
          await page.evaluate(() => {
            const el = [...document.querySelectorAll('.table-wrap[aria-label="Waiting run starts"] div')].find((d) => (d.textContent ?? "").startsWith("Held:")) as HTMLElement | undefined;
            if (el) el.style.display = "none";
          });
          await section.screenshot({ path: path.join(out, `runs-waiting-held-before-${p.name}.png`) });
        }
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
