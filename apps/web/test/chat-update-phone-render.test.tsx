import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Browser, type Server } from "./real-page";

// BOS-3365: Chat on a phone with a runner update waiting. The owner saw about one line of messages: the
// site-wide banner had its link squeezed to one word per line, a second copy sat in the panel, the "Chat"
// heading and the find bar took more. This mounts the real app with an update pending (overdue and
// unknown, the longest wording) at a phone, 360x640 and the owner's screenshot width, and checks the banner
// is a short block with a single copy, the heading is gone, find sits behind the search button, and the
// message list gets most of the height. It loads the real styles.css through the dev server in playwright's
// chromium and measures box heights and overflow. Skipped, not failed, where no browser is installed.

const browser: Browser | null = await launch();
const server: Server | null = browser ? await startVite() : null;
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;
const agent = { id: "a1", name: "Radagast", role: "ceo", status: "idle", agentKind: "ceo", companyId: "c1", model: null, fundingSourceId: null, paused: false, starred: false, duty: null };
const company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, ticketPrefix: "BOS", agents: [agent] };
const items = Array.from({ length: 12 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? "agent" : "owner", agentId: "a1", text: `Message number ${i}`, createdAt: new Date(2026, 11, 2, 10, i).toISOString(), attachments: [] }));
const maintenance = { on: true, kind: "update", reason: "x", since: new Date().toISOString(), deadline: new Date().toISOString(), runs: 0, companies: 1, chatOpen: true, phase: "waiting", overdue: true, unknownWait: true, blocking: true };
const api = {
  ...API,
  "/api/companies": [company],
  "/api/maintenance": maintenance,
  "/api/companies/c1/chat/threads": [{ id: "a1", name: "Radagast", role: "ceo", duty: null, state: "idle", last: null }],
  "/api/companies/c1/chat": { agentId: "a1", state: "idle", items, hasMore: false },
};

const sizes = [
  { name: "phone-724", width: 724, height: 724, dpr: 3 },
  { name: "phone-360x640", width: 360, height: 640, dpr: 2 },
  { name: "phone-390", width: 390, height: 844, dpr: 2 },
];

describe.skipIf(!browser || !server)("chat on a phone while an update waits (BOS-3365)", () => {
  for (const s of sizes) {
    it(`${s.name}: one short banner, no heading, find folded, the list gets the height`, async () => {
      const page = await browser!.newPage({ viewport: { width: s.width, height: s.height }, deviceScaleFactor: s.dpr, hasTouch: true, isMobile: true });
      try {
        await stubApi(page, api);
        await page.goto(`${server!.resolvedUrls.local[0]}#/chat/c1/a1`, { waitUntil: "networkidle" });
        await page.waitForSelector(".chat-log", { timeout: 15_000 });
        const got = await page.evaluate(() => {
          const h = (sel: string) => (document.querySelector(sel) as HTMLElement | null)?.getBoundingClientRect().height ?? -1;
          const banners = Array.from(document.querySelectorAll(".banner")).filter((b) => /Update/.test((b as HTMLElement).innerText));
          const link = document.querySelector(".update-banner a") as HTMLElement;
          return {
            banners: banners.length,
            bannerHeight: h(".update-banner"),
            linkHeight: link?.getBoundingClientRect().height ?? 0,
            // BOS-3629: the page heading takes no visual room on a phone but its h1 stays in the tree, so it is
            // clipped to about a pixel (sr-only) rather than display:none. Either way it must not take height.
            heading: (() => { const el = document.querySelector(".chat-page > .page-head") as HTMLElement | null; return !!el && el.getBoundingClientRect().height > 2; })(),
            findShown: getComputedStyle(document.querySelector(".chat-find")!).display !== "none",
            toggleShown: getComputedStyle(document.querySelector(".chat-find-toggle")!).display !== "none",
            log: h(".chat-log"),
            parts: { nav: h(".app > nav"), banner: h(".update-banner"), page: h(".chat-page"), head: h(".messenger-head"), form: h(".chat-form"), chatTop: (document.querySelector(".messenger") as HTMLElement).getBoundingClientRect().top, bannerBottom: (document.querySelector(".update-banner") as HTMLElement).getBoundingClientRect().bottom },
            viewport: window.innerHeight,
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        if (scratch) await page.screenshot({ path: `${scratch}/chat-update-${s.name}-folded.png` });
        expect(got.banners).toBe(1);
        // Two clamped lines plus the More button, never the ~600px column of one word per line.
        expect(got.bannerHeight).toBeLessThan(got.viewport * 0.3);
        expect(got.linkHeight).toBeLessThan(80);
        expect(got.heading).toBe(false);
        expect(got.findShown).toBe(false);
        expect(got.toggleShown).toBe(true);
        expect(got.log, JSON.stringify(got.parts)).toBeGreaterThan(got.viewport * 0.5);
        expect(got.overflow).toBeLessThanOrEqual(1);
        await page.click(".chat-find-toggle");
        expect(await page.evaluate(() => getComputedStyle(document.querySelector(".chat-find")!).display !== "none")).toBe(true);
        if (scratch) await page.screenshot({ path: `${scratch}/chat-update-${s.name}.png` });
      } finally {
        await page.close();
      }
    });
  }
});
