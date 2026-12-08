// BOS-3715: the ticket page's whole wait chain, shown on a Blocked ticket as well as a "Passed, held" one. The scope
// names both states, and the held shots (ticket-wait-chain-render.test.tsx geometry, plus the before/after pairs) cover
// "Passed, held" and the after-approval line. This mounts the real app for the Blocked state and writes proof shots at
// the owner's two devices (Brave 1667, Safari 1550) and a 380 px phone. The assertions always run; the screenshots are
// written only when BOSSMAN_SCRATCH is set. Skipped, not failed, where no browser or Vite is installed.
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

const browser = await launch();
const server = browser ? await startVite() : null;
const can = !!(browser && server);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});
const out = process.env.BOSSMAN_SCRATCH;

// The held fixture, turned into a Blocked one: the ticket is Blocked (no reviewer hold) and waits on a four-link chain.
const base = JSON.parse(readFileSync(new URL("../../../scripts/fixtures/wait-chain-held.json", import.meta.url), "utf8")) as Record<string, any>;
const links = base["/api/tickets/t1/links"].chain.links as any[];
const blocked: Record<string, any> = {
  ...API,
  ...base,
  "/api/tickets/t1": { ...base["/api/tickets/t1"], systemState: "blocked", reviewStage: null, hold: null },
  "/api/tickets/t1/state-history": { state: "blocked", complete: true, transitions: [] },
  "/api/tickets/t1/links": {
    ...base["/api/tickets/t1/links"],
    waitsOn: links.slice(0, 1).map((l) => ({ dependencyId: "d1", kind: "ticket", id: l.id, number: 50, title: l.title, state: l.state, open: true, until: "merged", link: l.link })),
  },
};

const devices = [
  { name: "brave-foldable-1667x724", width: 1667, height: 724, touch: true, pixelRatio: 3 },
  { name: "safari-1550x1611", width: 1550, height: 1611, touch: false, pixelRatio: 2 },
  { name: "phone-380", width: 380, height: 844, touch: true, pixelRatio: 2 },
] as const;

describe.skipIf(!can)("ticket wait chain, Blocked state (BOS-3715)", () => {
  for (const d of devices) {
    it(`${d.name}: a Blocked ticket lists its whole chain to the end`, async () => {
      const page = (await browser!.newPage({ viewport: { width: d.width, height: d.height }, deviceScaleFactor: d.pixelRatio, hasTouch: d.touch, isMobile: d.touch })) as any;
      try {
        await stubApi(page, blocked);
        await page.addInitScript(() => localStorage.setItem("bm-side-collapsed", "1"));
        await page.goto(`${server!.resolvedUrls.local[0]}#tickets/t1`, { waitUntil: "networkidle" });
        const card = page.locator('[data-ticket-wait-chain="true"]');
        await card.waitFor({ timeout: 15_000 });
        const text = (await card.innerText()) as string;
        expect(text).toContain("What it is waiting on, to the end");
        expect(text).toContain("APP-50");
        expect(text).toContain("APP-53");
        const over = await card.evaluate((el: HTMLElement) => el.scrollWidth - el.clientWidth);
        expect(over).toBeLessThanOrEqual(1);
        if (out) {
          mkdirSync(out, { recursive: true });
          await page.screenshot({ path: path.join(out, `bos3715-blocked-${d.name}.png`), fullPage: true });
        }
      } finally {
        await page.close();
      }
    });
  }
});
