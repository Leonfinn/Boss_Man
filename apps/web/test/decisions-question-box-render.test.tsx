import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

// BOS-3865: on a finished-report card the second option is now a plain "Ask a question", and pressing it opens a
// "Your question" box that was hidden before, so the card never reads as a paste prompt. This mounts the real app
// (Vite in-process, real components and stylesheet) in a headless browser at the owner's two devices (Safari 1550
// wide, the Brave foldable 1667×724) and a 390 px phone, presses "Ask a question", and checks the box is on screen,
// inside the card, above the answer buttons and clear of them, and that nothing makes the page scroll sideways.
//
// Skipped, not failed, where no browser or Vite is installed (the runner and CI have both).

const browser = await launch();
const server = browser ? await startVite() : null;
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const reportCard = {
  id: "d-q",
  companyId: "c1",
  kind: "question",
  question: 'BOS-3750 "The finished report" is done. The report: "What I found" (page reports/found).',
  options: ["Got it", "Ask a question"],
  recommendedOption: "Got it",
  tier: "owner",
  createdAt: new Date().toISOString(),
  companyName: "Boss Man Co",
  agentName: null,
  blocks: [],
  about: [{ ticketId: "t1", title: "The finished report", ref: "BOS-3750" }],
  score: 10,
  parts: { blocking: 0, urgency: 0, age: 10, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
  context: { type: "report_ready", ticketId: "t1" },
};

const api = { ...API, "/api/decisions": [reportCard], "/api/decisions/tally": { open: 1, waiting: 0 } };

const SIZES = [
  { name: "safari-1550", width: 1550, height: 1611, ratio: 2, touch: false },
  { name: "brave-foldable-1667x724", width: 1667, height: 724, ratio: 3, touch: true },
  { name: "phone-390", width: 390, height: 844, ratio: 3, touch: true },
];

describe.skipIf(!browser || !server)("BOS-3865 the 'Your question' box on a finished-report card in a real browser", () => {
  for (const s of SIZES) {
    it(`${s.name}: hidden until Ask a question, then open above the answers, overlapping nothing`, async () => {
      const page = await browser!.newPage({ viewport: { width: s.width, height: s.height }, deviceScaleFactor: s.ratio, hasTouch: s.touch, isMobile: s.touch });
      try {
        await stubApi(page, api);
        await page.goto(`${server!.resolvedUrls.local[0]}#/decisions`, { waitUntil: "networkidle" });
        // The card is on screen; no question box and no paste prompt before pressing.
        await page.waitForSelector('[data-testid="card-question"], button:has-text("Ask a question")', { timeout: 15_000 });
        expect(await page.$('[data-testid="card-question"]')).toBeNull();
        expect(await page.evaluate(() => /Paste your output here/i.test(document.body.innerText))).toBe(false);
        // Press "Ask a question": the box opens.
        await page.click('button:has-text("Ask a question")');
        await page.waitForSelector('[data-testid="card-question"]', { timeout: 15_000 });
        const m = await page.evaluate(() => {
          const field = document.querySelector('[data-testid="card-question"]') as HTMLElement;
          const box = (el: Element | null) => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
          };
          const textarea = field.querySelector("textarea");
          const label = field.querySelector("label");
          const answers = [...document.querySelectorAll('[role="group"][data-shortcut-open] button')].map((b) => box(b));
          return {
            label: (label as HTMLElement | null)?.innerText ?? "",
            field: box(field)!,
            labelBox: box(label)!,
            textarea: box(textarea)!,
            answers: answers.filter(Boolean) as NonNullable<ReturnType<typeof box>>[],
            pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            fieldOverflow: field.scrollWidth - field.clientWidth,
          };
        });
        expect(m.label).toBe("Your question");
        const t = m.textarea;
        expect(t.width).toBeGreaterThan(200);
        expect(m.labelBox.bottom).toBeLessThanOrEqual(t.top + 0.5);
        expect(m.answers.length).toBe(reportCard.options.length);
        const overlaps = (a: typeof m.textarea, b: typeof m.textarea) =>
          a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
        for (const a of m.answers) {
          expect(a.top).toBeGreaterThanOrEqual(t.bottom - 0.5);
          expect(overlaps(a, t)).toBe(false);
        }
        for (const b of [t, m.labelBox]) {
          expect(b.left).toBeGreaterThanOrEqual(m.field.left - 0.5);
          expect(b.right).toBeLessThanOrEqual(m.field.right + 0.5);
        }
        expect(m.fieldOverflow).toBeLessThanOrEqual(1);
        expect(m.pageOverflow).toBeLessThanOrEqual(1);
        const dir = process.env.BOSSMAN_SCRATCH;
        if (dir) await page.screenshot({ path: `${dir}/bos-3865-question-${s.name}.png`, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
