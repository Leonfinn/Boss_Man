// BOS-3715: the ticket page's whole wait chain, shown on "Passed, held" and Blocked tickets, and the approval line on a
// held ticket whose reviews have passed. This mounts the real app for each state and writes proof shots at the owner's two
// devices (Brave 1667, Safari 1550) and a 380 px phone. The assertions always run; the screenshots are written only when
// BOSSMAN_SCRATCH is set. Skipped, not failed, where no browser or Vite is installed.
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

// The held fixture, with its dates taken from the clock. Blocked has no hold; approved has a passed review on the same deeper chain.
const raw = JSON.parse(readFileSync(new URL("../../../scripts/fixtures/wait-chain-held.json", import.meta.url), "utf8")) as Record<string, any>;
const now = new Date();
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();
const base: Record<string, any> = {
  ...raw,
  "/api/tickets/t1": { ...raw["/api/tickets/t1"], createdAt: ago(24 * 60), lastActivityAt: ago(30) },
};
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
const held: Record<string, any> = { ...API, ...base };
const approvedReview = [{ id: "r1", kind: "code", round: 1, seq: 1, status: "approved", reviewer: "Bella", notes: null, overruleReason: null, createdAt: ago(90), decidedAt: ago(60) }];
const approved: Record<string, any> = {
  ...held,
  "/api/tickets/t1/reviews": approvedReview,
};
// A Blocked ticket can still carry an approved review from an earlier round: it is NOT approved and will need a new
// review, so the page must show its chain without saying the approval is waiting to merge.
const blockedOldApproval: Record<string, any> = {
  ...blocked,
  "/api/tickets/t1/reviews": approvedReview,
};

const devices = [
  { name: "brave-foldable-1667x724", width: 1667, height: 724, touch: true, pixelRatio: 3 },
  { name: "safari-1550x1611", width: 1550, height: 1611, touch: false, pixelRatio: 2 },
  { name: "phone-380", width: 380, height: 844, touch: true, pixelRatio: 2 },
] as const;

const states = [
  { name: "held", fixture: held, words: ["What it is waiting on, to the end", "APP-50", "APP-51", "APP-52", "APP-53"], absent: [] },
  {
    name: "approved",
    fixture: approved,
    words: ["This approval did not put the work live", "approved; merges after APP-50 (in progress, assigned to Bartholomew Featherstonehaugh)", "the list ends at APP-53 (ready, assigned to Dana)"],
    absent: [],
  },
  { name: "blocked", fixture: blocked, words: ["What it is waiting on, to the end", "APP-50", "APP-51", "APP-52", "APP-53"], absent: [] },
  {
    name: "blocked-old-approval",
    fixture: blockedOldApproval,
    words: ["What it is waiting on, to the end", "APP-50", "APP-51", "APP-52", "APP-53"],
    absent: ["This approval did not put the work live", "approved; merges after"],
  },
] as const;

describe.skipIf(!can)("ticket wait chain states (BOS-3715)", () => {
  it("waits for reviews before showing a held ticket's wait chain (BOS-5241)", async () => {
    const page = (await browser!.newPage({ viewport: { width: 1550, height: 1611 } })) as any;
    let releaseReviews!: () => void;
    const reviewsGate = new Promise<void>((r) => (releaseReviews = r));
    try {
      await stubApi(page, approved);
      // Hold the reviews response until the ticket and its links have loaded: the card must not appear before it.
      await page.route("**/api/tickets/t1/reviews", async (route: any) => {
        await reviewsGate;
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(approvedReview) }).catch((e: unknown) => {
          if (!/has been closed|closed/i.test(String((e as Error)?.message ?? e))) throw e;
        });
      });
      await page.goto(`${server!.resolvedUrls.local[0]}#tickets/t1`, { waitUntil: "domcontentloaded" });
      // Links loaded shows as the "Roadmap and dependencies" count "none" (the fixture has no waitsOn).
      const roadmap = page.locator("details.detail-row", { hasText: "Roadmap and dependencies" });
      await roadmap.locator(".detail-count", { hasText: "none" }).waitFor({ timeout: 15_000 });
      const card = page.locator('[data-ticket-wait-chain="true"]');
      expect(await card.count()).toBe(0);
      releaseReviews();
      await card.waitFor({ timeout: 15_000 });
      expect(await card.innerText()).toContain("This approval did not put the work live");
    } finally {
      releaseReviews();
      await page.close();
    }
  });

  for (const d of devices) {
    it(`${d.name}: held, approved-on-held and Blocked each show their whole chain with no overflow`, async () => {
      for (const s of states) {
        const page = (await browser!.newPage({ viewport: { width: d.width, height: d.height }, deviceScaleFactor: d.pixelRatio, hasTouch: d.touch, isMobile: d.touch })) as any;
        try {
          await stubApi(page, s.fixture);
          await page.addInitScript(() => localStorage.setItem("bm-side-collapsed", "1"));
          await page.goto(`${server!.resolvedUrls.local[0]}#tickets/t1`, { waitUntil: "domcontentloaded" });
          const card = page.locator('[data-ticket-wait-chain="true"]');
          await card.waitFor({ timeout: 15_000 });
          const text = (await card.innerText()) as string;
          for (const word of s.words) expect(text).toContain(word);
          for (const word of s.absent) expect(text).not.toContain(word);
          const over = await card.evaluate((el: HTMLElement) => el.scrollWidth - el.clientWidth);
          expect(over).toBeLessThanOrEqual(1);
          if (out) {
            mkdirSync(out, { recursive: true });
            // Start from the top so the proof shot always shows the wait-chain card, not a scrolled view.
            await page.evaluate(() => window.scrollTo(0, 0));
            await page.screenshot({ path: path.join(out, `bos3715-${s.name}-${d.name}.png`), fullPage: true });
          }
        } finally {
          await page.close();
        }
      }
    });
  }
});
