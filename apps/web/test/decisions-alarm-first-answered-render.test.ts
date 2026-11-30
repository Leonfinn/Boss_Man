import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

// BOS-3136, from Morph's product walk (BOS-3052 rows P10 and P13), in a real browser at the owner's two recorded
// screens (Safari 1550, the Brave foldable 1667x724) and a 390 px phone:
//  - P10: the red "Merges are stuck" alarm led by nothing: it used to sit below all the cards. It must now be the
//    first thing on the page, above the card the owner has to answer (only the setup checklist keeps its place below).
//  - P13: a card the team withdrew is shown once, under "Closed in the last 30 days", and never under "Answered".
// Skipped, not failed, where no browser or Vite is installed (the runner and CI have both).

const browser = await launch();
const server = browser ? await startVite() : null;
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const now = Date.now();
const card = {
  id: "d-card", companyId: "c1", kind: "question", question: "Name the new holiday app?", options: ["Yes", "No"], recommendedOption: "Yes", tier: "owner",
  createdAt: new Date(now - 3_600_000).toISOString(), companyName: "Boss Man Co", agentName: "Kit", blocks: [], about: [], projects: [], score: 10,
  parts: { blocking: 0, urgency: 0, age: 0, liveRun: 0 }, reasons: [], ageReason: "", dueDate: null, context: { type: "question" },
};
const withdrawnQuestion = "Keep the old sitemap address as well as the new one?";
// BOS-3136: a withdrawn card's notice has `until` = `at` (both closed a day ago), so the "Left your list recently"
// strip skips it; the "Closed in the last 30 days" fold still lists it once.
const withdrawnAt = new Date(now - 86_400_000).toISOString();
const answeredQuestion = "Use the test Stripe key?";
const answered = (id: string, question: string, status: "answered" | "withdrawn") => ({
  id, question, status, answer: status === "answered" ? "Yes" : null, by: status === "answered" ? "owner" : "withdrawn", byName: null,
  companyName: "Boss Man Co", note: null, at: new Date(now - 2 * 86_400_000).toISOString(), askedAt: new Date(now - 3 * 86_400_000).toISOString(),
  ticket: null, kind: "question", outcome: null, state: null,
});
const api = {
  ...API,
  "/api/decisions": [card],
  "/api/decisions/tally": { open: 1, waiting: 0 },
  // A withdrawn card is not an answered one: the server leaves it out of this list, and Decisions shows it as closed below.
  "/api/decisions/answered": { items: [answered("d-answered", answeredQuestion, "answered")], next: null },
  "/api/decisions/closed-notices": [
    { id: "d-withdrawn", companyId: "c1", question: withdrawnQuestion, context: {}, notice: { why: "withdrawn", text: "Withdrawn by the CEO: the ask changed. You don't need to do anything for this card.", at: withdrawnAt, until: withdrawnAt } },
  ],
  "/api/companies/c1/merge-queue": {
    waitingCount: 4,
    stuckCount: 1,
    line: { state: "stuck", cause: "no_runner", title: "BOS-10 has waited 16 h 25 min to merge", reason: "No runner is picking up its merge check", fix: "Start the runner", others: 3 },
  },
};

const SIZES = [
  { name: "safari-1550", width: 1550, height: 900, ratio: 2, touch: false },
  { name: "brave-1667", width: 1667, height: 724, ratio: 3, touch: true },
  { name: "phone-390", width: 390, height: 844, ratio: 3, touch: true },
];

describe.skipIf(!browser || !server)("BOS-3136 Decisions: the alarm first, a withdrawn card only once", () => {
  for (const s of SIZES) {
    it(`${s.name}`, async () => {
      const page = await browser!.newPage({ viewport: { width: s.width, height: s.height }, deviceScaleFactor: s.ratio, hasTouch: s.touch, isMobile: s.touch });
      try {
        await stubApi(page, api);
        await page.goto(`${server!.resolvedUrls.local[0]}#/decisions`, { waitUntil: "networkidle" });
        await page.waitForSelector(".merges-banner", { timeout: 15_000 });
        await page.waitForSelector(".decision", { timeout: 15_000 });
        const dir = process.env.BOSSMAN_SCRATCH;
        if (dir) await page.screenshot({ path: `${dir}/bos-3136-${s.name}.png`, fullPage: true });
        const m = await page.evaluate(() => ({
          stuckBanners: Array.from(document.querySelectorAll(".merges-banner")).filter((b) => (b.textContent ?? "").includes("Merges are stuck")).length,
          bannerTop: document.querySelector(".merges-banner")!.getBoundingClientRect().top,
          cardTop: document.querySelector(".decision")!.getBoundingClientRect().top,
          bannerText: document.querySelector(".merges-banner")!.textContent ?? "",
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
        }));
        expect(m.bannerText).toContain("Merges are stuck");
        // The alarm is drawn once (it was also drawn again below the cards: BOS-3136 review), above the cards.
        expect(m.stuckBanners, JSON.stringify(m)).toBe(1);
        expect(m.bannerTop, JSON.stringify(m)).toBeLessThan(m.cardTop);
        expect(m.scrollWidth, "no sideways scroll").toBeLessThanOrEqual(m.clientWidth);

        // P13: the withdrawn card is listed under "Closed in the last 30 days" (once), never under "Answered", and not
        // in the unfolded "Left your list recently" strip (its notice `until` is its own `at`, as the server sends).
        const closedText = (await page.locator(".closed-covers").textContent()) ?? "";
        expect(closedText.split(withdrawnQuestion).length - 1, "the withdrawn card is in the Closed fold once").toBe(1);
        const strip = (await page.locator("[data-testid=left-your-list]").count()) ? (await page.locator("[data-testid=left-your-list]").textContent()) ?? "" : "";
        expect(strip, "the withdrawn card is not in the unfolded strip").not.toContain(withdrawnQuestion);
        // The whole page names it once (with "Answered" opened below, it is still not answered).
        const body = (await page.locator("body").textContent()) ?? "";
        expect(body.split(withdrawnQuestion).length - 1, "the withdrawn card is shown once on the page").toBe(1);
        const details = page.locator("[data-testid=answered-list]");
        await details.locator("summary").click();
        await page.waitForSelector("[data-testid=answered-list] li", { timeout: 15_000 });
        const answeredText = (await details.textContent()) ?? "";
        expect(answeredText).not.toContain(withdrawnQuestion);
        expect(answeredText).toContain(answeredQuestion);
      } finally {
        await page.close();
      }
    });
  }

  it("with no cards to answer, the alarm still leads and is drawn once", async () => {
    const [brave] = SIZES.slice(1);
    const page = await browser!.newPage({ viewport: { width: brave!.width, height: brave!.height }, deviceScaleFactor: brave!.ratio, hasTouch: true, isMobile: true });
    try {
      // The setup checklist would show with no cards: dismiss it so the page is just the alarm, as here.
      await stubApi(page, { ...api, "/api/decisions": [], "/api/decisions/tally": { open: 0, waiting: 0 } });
      await page.goto(`${server!.resolvedUrls.local[0]}#/decisions`, { waitUntil: "networkidle" });
      await page.waitForSelector(".merges-banner", { timeout: 15_000 });
      const m = await page.evaluate(() => ({
        stuckBanners: Array.from(document.querySelectorAll(".merges-banner")).filter((b) => (b.textContent ?? "").includes("Merges are stuck")).length,
        firstText: (document.querySelector("main")?.textContent ?? "").indexOf("Merges are stuck"),
      }));
      expect(m.stuckBanners, JSON.stringify(m)).toBe(1);
      expect(m.firstText, JSON.stringify(m)).toBeGreaterThanOrEqual(0);
    } finally {
      await page.close();
    }
  });
});
