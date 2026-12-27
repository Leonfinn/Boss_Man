// @vitest-environment node
// BOS-4967: clicking "Attach file" in a card's answer box must add the chosen file to THAT card,
// even when other cards on the Decisions page also have Attach file buttons, on a card from another
// company, and when the page redraws while the file picker is open. Also checks that when a file
// can't be added, a plain error shows next to that card's button.
//
// Runs the real React app through Vite in real Chromium (Android phone size) and WebKit (Safari's
// engine), using Playwright's native `filechooser` event rather than synthetic paste events.
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, type Browser } from "./real-page";

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const IMAGE_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const FILE_NAME = "phone-screenshot.png";
const DONE_SHOT = "Done, screenshot of the result attached";

const chromium = await launch();
const webkit = await launch({ engine: "webkit" });
const server = chromium || webkit ? await startVite() : null;
afterAll(async () => {
  await chromium?.close();
  await webkit?.close();
  await server?.close();
});

const company1 = {
  id: "c1",
  name: "Boss Man Co",
  mission: null,
  paused: false,
  ticketPrefix: "BOS",
  agents: [],
};
const company2 = {
  id: "c2",
  name: "Other Co",
  mission: null,
  paused: false,
  ticketPrefix: "OTH",
  agents: [],
};

const otherCard1 = {
  id: "d-other-1",
  companyId: "c2",
  kind: "question",
  question: "Please open Account Settings and attach a screenshot.",
  options: [DONE_SHOT, "It failed"],
  recommendedOption: DONE_SHOT,
  tier: "owner",
  createdAt: new Date().toISOString(),
  companyName: "Other Co",
  agentName: "Engineer",
  blocks: [{ ticketId: "t-other-1", title: "Check account settings", ref: "OTH-11" }],
  about: [{ ticketId: "t-other-1", title: "Check account settings", ref: "OTH-11" }],
  projects: [{ id: "p-other", name: "Ops" }],
  score: 20,
  parts: { blocking: 10, urgency: 0, age: 10, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
  context: { type: "question", attachOptions: [DONE_SHOT] },
};

const otherCard2 = {
  ...otherCard1,
  id: "d-other-2",
  question: "Second card that also needs a screenshot.",
  blocks: [{ ticketId: "t-other-2", title: "Check backup status", ref: "OTH-12" }],
  about: [{ ticketId: "t-other-2", title: "Check backup status", ref: "OTH-12" }],
  score: 10,
};

const ownCard = {
  ...otherCard1,
  id: "d-bos-1",
  companyId: "c1",
  companyName: "Boss Man Co",
  agentName: "Engineer",
  question: "Check Boss Man Co settings.",
  options: ["Yes", "No"],
  recommendedOption: "Yes",
  blocks: [{ ticketId: "t-bos-1", title: "Check settings", ref: "BOS-1001" }],
  about: [{ ticketId: "t-bos-1", title: "Check settings", ref: "BOS-1001" }],
  projects: [{ id: "p1", name: "Development" }],
  context: { type: "question" },
};

async function runScenario(
  browser: Browser,
  engine: "chromium" | "webkit",
  opts: { failUpload?: string; redrawWhileOpen?: boolean; mode?: "card" | "own-words" } = {},
) {
  const uploads: Array<{ path: string; body: Record<string, unknown> }> = [];
  const answers: Array<{ path: string; body: Record<string, unknown> }> = [];
  let decisionPollCount = 0;

  // WebKit does not accept Playwright's isMobile option; Chromium does (Android phone emulation).
  const page = await browser.newPage(
    engine === "chromium"
      ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true }
      : { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true },
  );
  try {
    // Select Other Co ("another company", not companies[0]) before the app boots.
    await page.addInitScript(() => {
      try {
        localStorage.setItem("bm-company", "c2");
      } catch {
        // storage unavailable
      }
    });

    const cardsForMode =
      opts.mode === "own-words"
        ? [{ ...otherCard1, options: ["Option A", "Option B"], recommendedOption: "Option A", context: { type: "question" } }, otherCard2]
        : [otherCard1, otherCard2, ownCard];

    await page.route("**/api/**", async (route: any) => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const method = req.method();
      const fulfill = (status: number, body: unknown) =>
        route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) }).catch((e: unknown) => {
          if (!/has been closed|closed/i.test(String((e as Error)?.message ?? e))) throw e;
        });

      if (path === `/api/ticket-images/${IMAGE_ID}`) {
        return route.fulfill({ status: 200, contentType: "image/png", body: PNG_BYTES }).catch(() => undefined);
      }
      if (method === "POST" && /^\/api\/companies\/[^/]+\/images$/.test(path)) {
        const body = JSON.parse(req.postData() ?? "{}") as Record<string, unknown>;
        uploads.push({ path, body });
        if (opts.failUpload) {
          return fulfill(422, { error: "rejected", message: opts.failUpload });
        }
        return fulfill(201, { id: IMAGE_ID, name: body.name ?? FILE_NAME, markdown: `![${body.name ?? FILE_NAME}](/api/ticket-images/${IMAGE_ID})` });
      }
      if (method === "POST" && /^\/api\/decisions\/[^/]+\/answer$/.test(path)) {
        answers.push({ path, body: JSON.parse(req.postData() ?? "{}") as Record<string, unknown> });
        return fulfill(200, { id: "d-other-1" });
      }
      if (path === "/api/companies") return fulfill(200, [company1, company2]);
      if (path === "/api/decisions") {
        decisionPollCount += 1;
        // On a redraw while the picker is open, also swap out card 2 for a new card so the test proves
        // card 1's file input isn't affected when another attachable card leaves or arrives mid-pick.
        const list =
          opts.redrawWhileOpen && decisionPollCount >= 2
            ? [
                cardsForMode[0]!,
                { ...otherCard2, id: "d-other-3", question: "New card that arrived while the file picker was open." },
              ]
            : cardsForMode;
        const fresh = list.map((c) => ({ ...c, createdAt: new Date(Date.now() - decisionPollCount * 1000).toISOString() }));
        return fulfill(200, fresh);
      }
      if (path === "/api/decisions/tally") return fulfill(200, { open: 2, waiting: 0 });
      if (path === "/api/companies/c2/projects") return fulfill(200, [{ id: "p-other", companyId: "c2", name: "Ops", repoUrl: null }]);
      if (path === "/api/companies/c2/merge-queue") return fulfill(200, { waitingCount: 0, stuckCount: 0 });
      return fulfill(200, API[path] ?? {});
    });

    await page.goto(`${server!.resolvedUrls.local[0]}#/decisions`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForSelector("#decision-d-other-1", { timeout: 20_000 });
    await page.waitForSelector("#decision-d-other-2", { timeout: 20_000 });

    const card1 = page.locator("#decision-d-other-1");
    const card2 = page.locator("#decision-d-other-2");

    if (opts.mode === "own-words") {
      await card1.getByRole("button", { name: "Write my own answer" }).click();
      await card1.locator("textarea").waitFor({ state: "visible" });
    }

    const attachBtn = card1.getByRole("button", { name: "Attach file" });
    await attachBtn.waitFor({ state: "visible" });

    // Click the real Attach file button on card 1 and wait for the native file chooser.
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), attachBtn.click()]);

    if (opts.redrawWhileOpen) {
      // Simulate the tab coming back from Android's file picker: visibilitychange triggers a real
      // /api/decisions poll that updates card 1 and replaces card 2 with a new card while card 1's picker is open.
      const beforePolls = decisionPollCount;
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await page.waitForSelector("#decision-d-other-3", { timeout: 10_000 });
      expect(decisionPollCount).toBeGreaterThan(beforePolls);
    }

    await chooser.setFiles({ name: FILE_NAME, mimeType: "image/png", buffer: PNG_BYTES });

    if (opts.failUpload) {
      const alert = card1.locator('[role="alert"]');
      await alert.waitFor({ state: "visible", timeout: 10_000 });
      expect(await alert.textContent()).toContain(opts.failUpload);
      expect(await card2.locator('[role="alert"]').count()).toBe(0);
      // The error sits right above/next to the Attach file button inside card 1, with no sideways overflow.
      const geo = await page.evaluate(() => {
        const card = document.querySelector("#decision-d-other-1")!;
        const err = card.querySelector('[role="alert"]')!.getBoundingClientRect();
        const btn = [...card.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Attach file")!.getBoundingClientRect();
        return {
          gap: btn.top - err.bottom,
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      expect(geo.gap).toBeGreaterThanOrEqual(-1);
      expect(geo.gap).toBeLessThanOrEqual(40);
      expect(geo.overflow).toBeLessThanOrEqual(1);
      return { uploads, answers };
    }

    // Preview must show inside Card 1 before sending, and NOT inside any other card.
    const preview = card1.locator(`img[alt="${FILE_NAME}"]`);
    await preview.waitFor({ state: "visible", timeout: 10_000 });
    expect(await page.locator(`li.decision:not(#decision-d-other-1) img`).count()).toBe(0);

    // Upload must have targeted the asking company (c2) and card 1's ticket (t-other-1).
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.path).toBe("/api/companies/c2/images");
    expect(uploads[0]!.body).toMatchObject({ ticketId: "t-other-1", name: FILE_NAME });

    // Now send the answer and verify it reaches the asking company with the attachment link.
    if (opts.mode === "own-words") {
      await card1.getByRole("button", { name: "Send my answer" }).click();
    } else {
      await card1.getByRole("button", { name: new RegExp(`^${DONE_SHOT}`) }).click();
    }
    await page.waitForFunction(() => document.querySelector("#decision-d-other-1")?.textContent?.includes("Answered:"), undefined, { timeout: 10_000 });
    expect(answers).toHaveLength(1);
    expect(answers[0]!.path).toBe("/api/decisions/d-other-1/answer");
    const sent = opts.mode === "own-words" ? String(answers[0]!.body.answer) : String(answers[0]!.body.note);
    expect(sent).toContain(`![${FILE_NAME}](/api/ticket-images/${IMAGE_ID})`);
    return { uploads, answers };
  } finally {
    await page.close();
  }
}

const engines: Array<["chromium" | "webkit", Browser | null]> = [
  ["chromium", chromium],
  ["webkit", webkit],
];

for (const [name, browser] of engines) {
  describe.skipIf(!browser || !server)(`BOS-4967 Attach file button on Decisions cards in ${name} (390px phone)`, () => {
    it("attaches to card 1 (another company) even with another attachable card below it, and sends it with the answer", async () => {
      await runScenario(browser!, name, { redrawWhileOpen: true, mode: "card" });
    }, 60_000);

    it("attaches in 'Write my own answer' on card 1 with another attachable card below it", async () => {
      await runScenario(browser!, name, { mode: "own-words" });
    }, 60_000);

    it("shows a plain error next to card 1's Attach file button when upload is rejected", async () => {
      await runScenario(browser!, name, { failUpload: "The file must be 10 MB or smaller." });
    }, 60_000);
  });
}
