// BOS-3850: the deploy rule on the real Decisions cards and Settings -> Updates in a real browser at phone and
// desktop widths. Checks the recommended button, the Why line, the "asks again" line (Leave it for now only), that
// all of it stays inside the card/panel and wraps without sideways scrolling, and saves screenshots to
// BOSSMAN_SCRATCH for every live state. Skipped, not failed, where no browser or Vite is installed.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Decision } from "../src/api";
import { API, launch, startVite, stubApi } from "./real-page";

const browser = await launch();
const server = browser ? await startVite() : null;
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const now = Date.now();
const tick = (over: Record<string, unknown> = {}): Decision => ({
  id: "d-deploy",
  companyId: "c1",
  kind: "approval",
  tier: "owner",
  createdAt: new Date(now - 60_000).toISOString(),
  companyName: "Boss Man Co",
  agentName: "CEO",
  blocks: [],
  about: [],
  projects: [],
  score: 70,
  parts: { blocking: 60, urgency: 10, age: 0, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
  ...over,
}) as unknown as Decision;

const FACTS = {
  now: "2026-12-05T10:00:00.000Z",
  oldestMergedAt: "2026-12-05T09:00:00.000Z",
  changeCount: 1,
  mergeLineCount: 2,
  runnerNeed: "not_needed",
  variant: "deploy",
};

const deploy = tick({
  id: "d-deploy",
  question: "Update Boss Man now? 1 change is ready. The database is backed up first, then Boss Man restarts (a minute or two).\n\nRunners don't need updating for this one.",
  options: ["Deploy", "Leave it for now"],
  recommendedOption: "Deploy",
  recommendedWhy: "Only 2 tickets are in the merge queue, so this is a good time to update.",
  context: { type: "self_deploy", target: "server", commit: "b".repeat(40), fromCommit: "a".repeat(40), ruleFacts: FACTS },
});

const combined = tick({
  id: "d-combined",
  question: 'Update Boss Man now? 1 change is ready. The database is backed up first, then Boss Man restarts (a minute or two).\n\nAfter this, update the runners: the merge gate keeps running the old code until you do. Choose "Deploy, then update runners after the trial" to have Boss Man start that by itself once this update\'s trial is over, so you don\'t have to come back for it.',
  options: ["Deploy, then update runners after the trial", "Deploy", "Leave it for now"],
  recommendedOption: "Deploy, then update runners after the trial",
  recommendedWhy: "Only 2 tickets are in the merge queue, so this is a good time to update. The runners need updating too (BOS-3850).",
  context: {
    type: "self_deploy",
    target: "server",
    commit: "b".repeat(40),
    fromCommit: "a".repeat(40),
    ruleFacts: { ...FACTS, runnerNeed: "needed", runnerNeedRefs: ["BOS-3850"] },
  },
});

const leave = tick({
  id: "d-leave",
  question: "Update Boss Man now? 1 change is ready. The database is backed up first, then Boss Man restarts (a minute or two).\n\nRunners don't need updating for this one.",
  options: ["Deploy", "Leave it for now"],
  recommendedOption: "Leave it for now",
  recommendedWhy: "Nothing in it is urgent (1 change) and 4 tickets are in the merge queue. Updating now would hold them up for at least 15 minutes.",
  context: {
    type: "self_deploy",
    target: "server",
    commit: "b".repeat(40),
    fromCommit: "a".repeat(40),
    ruleFacts: { ...FACTS, mergeLineCount: 4 },
  },
});

const ASKS_AGAIN = "Boss Man will ask you when 3 or fewer tickets are in the merge queue, as soon as an urgent fix is merged, or by 5 Dec, 17:00 UTC at the latest.";

const apiFor = (d: unknown) => ({ ...API, "/api/decisions": [d], "/api/decisions/tally": { open: 1, waiting: 0 } });

const sizes = [
  { name: "phone-390", width: 390, height: 844, ratio: 2, touch: true },
  { name: "desktop-1550", width: 1550, height: 1000, ratio: 1, touch: false },
];
const shots = process.env.BOSSMAN_SCRATCH;
const shot = async (page: any, name: string) => {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: path.join(shots, `${name}.png`), fullPage: true });
};

const readCard = (wantAgain: boolean) => {
  const box = (el: Element | null) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  };
  const card = document.querySelector("li.decision") as HTMLElement | null;
  const why = document.querySelector(".rec-why") as HTMLElement | null;
  const again = document.querySelector(".rec-again") as HTMLElement | null;
  const buttons = [...((card?.querySelectorAll('[role="group"] button') ?? []) as unknown as HTMLElement[])];
  const recommended = buttons.find((b) => b.classList.contains("primary")) ?? null;
  const channels = (c: string) => (c.match(/[\d.]+/g) ?? []).map(Number);
  const solid = (el: HTMLElement | null): number[] => {
    for (let e = el; e; e = e.parentElement) {
      const c = channels(getComputedStyle(e).backgroundColor);
      if (c.length >= 3 && (c[3] ?? 1) > 0.99) return c;
    }
    return [0, 0, 0];
  };
  const lum = (c: number[]) => {
    const [r, g, b] = c.slice(0, 3).map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const contrastOf = (el: HTMLElement | null) => {
    if (!el) return 0;
    const fg = channels(getComputedStyle(el).color);
    const [hi, lo] = [lum(fg), lum(solid(el))].sort((a, b) => b - a);
    return (hi! + 0.05) / (lo! + 0.05);
  };
  const overflowOf = (el: HTMLElement | null) => (el ? el.scrollWidth - el.clientWidth : 0);
  return {
    card: box(card),
    why: box(why),
    again: box(again),
    recommended: box(recommended),
    buttons: buttons.map((b) => box(b)),
    whyText: why?.textContent ?? null,
    againText: again?.textContent ?? null,
    whyId: why?.id ?? null,
    againId: again?.id ?? null,
    describedBy: recommended?.getAttribute("aria-describedby") ?? "",
    whyContrast: contrastOf(why),
    againContrast: contrastOf(again),
    whyOverflow: overflowOf(why),
    againOverflow: overflowOf(again),
    cardOverflow: overflowOf(card),
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    viewportWidth: window.innerWidth,
    wantAgain,
  };
};

type Box = { left: number; right: number; top: number; bottom: number; width: number; height: number };
const overlaps = (a: Box, b: Box) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;

describe.skipIf(!browser || !server)("BOS-3850 deploy cards and Settings waiting line in a real browser", () => {
  for (const s of sizes) {
    for (const state of [
      { name: "deploy", card: deploy, again: false },
      { name: "combined-runners", card: combined, again: false },
      { name: "leave", card: leave, again: true },
    ] as const) {
      it(`${s.name}, ${state.name}: recommended button, Why${state.again ? " and asks-again" : ""} inside the card, readable, no sideways scroll`, async () => {
        const page = await browser!.newPage({ viewport: { width: s.width, height: s.height }, deviceScaleFactor: s.ratio, hasTouch: s.touch, isMobile: s.touch });
        try {
          await stubApi(page, apiFor(state.card));
          await page.goto(`${server!.resolvedUrls.local[0]}#/decisions`, { waitUntil: "domcontentloaded", timeout: 60_000 });
          await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
          const wanted = page.getByRole("button", { name: new RegExp(`^${state.card.recommendedOption}( Recommended)?$`) });
          await wanted.waitFor({ timeout: 20_000 });
          const g = await page.evaluate(readCard, state.again);
          expect(g.card).not.toBeNull();
          expect(g.why).not.toBeNull();
          expect(g.recommended).not.toBeNull();
          expect(g.whyText).toBe(`Why: ${state.card.recommendedWhy}`);
          if (state.again) {
            expect(g.again).not.toBeNull();
            expect(g.againText).toBe(ASKS_AGAIN);
          } else {
            expect(g.again).toBeNull();
          }
          // The recommended button is tagged, and its description names the lines under it.
          expect(g.describedBy.split(" ")).toContain(g.whyId);
          if (state.again) expect(g.describedBy.split(" ")).toContain(g.againId);
          // Why and asks-again wrap inside the card and the screen, with no clipping.
          for (const b of [g.why, ...(state.again ? [g.again] : [])]) {
            expect(b).not.toBeNull();
            expect(b!.width).toBeGreaterThan(80);
            expect(b!.height).toBeGreaterThan(10);
            expect(b!.left).toBeGreaterThanOrEqual(g.card!.left - 0.5);
            expect(b!.right).toBeLessThanOrEqual(g.card!.right + 0.5);
            expect(b!.bottom).toBeLessThanOrEqual(g.card!.bottom + 0.5);
          }
          expect(g.whyOverflow).toBeLessThanOrEqual(1);
          expect(g.againOverflow).toBeLessThanOrEqual(1);
          expect(g.cardOverflow).toBeLessThanOrEqual(1);
          expect(g.pageOverflow).toBeLessThanOrEqual(1);
          // Asks-again sits directly below the Why line.
          if (state.again) {
            expect(g.again!.top).toBeGreaterThanOrEqual(g.why!.bottom - 0.5);
            expect(g.again!.top - g.why!.bottom).toBeLessThanOrEqual(12);
          }
          // Every button stays inside the card and on screen, and none overlaps the text.
          expect(g.buttons.length).toBe(state.card.options.length);
          for (const b of g.buttons) {
            expect(b).not.toBeNull();
            expect(b!.width).toBeGreaterThan(40);
            expect(b!.height).toBeGreaterThan(20);
            expect(b!.left).toBeGreaterThanOrEqual(g.card!.left - 0.5);
            expect(b!.right).toBeLessThanOrEqual(g.card!.right + 0.5);
            expect(b!.right).toBeLessThanOrEqual(g.viewportWidth + 0.5);
            expect(overlaps(b!, g.why!)).toBe(false);
            if (state.again) expect(overlaps(b!, g.again!)).toBe(false);
          }
          expect(g.whyContrast).toBeGreaterThanOrEqual(4.5);
          if (state.again) expect(g.againContrast).toBeGreaterThanOrEqual(4.5);
          await shot(page, `bos-3850-decisions-${state.name}-${s.name}`);
        } finally {
          await page.close();
        }
      }, 90_000);
    }

    it(`${s.name}, Settings -> Updates: says what is waiting, Why and when Boss Man asks again, inside the panel with no sideways scroll`, async () => {
      const TIP = "bbbbbbb2";
      const DEPLOYED = "aaaaaaa1";
      const id = "00000000-0000-4000-8000-000000000001";
      const view = {
        enabled: true,
        pending: false,
        status: null,
        deployer: { reportedAt: "2026-12-05T09:59:00.000Z", late: false },
        runnerUpdate: { state: "not_needed", words: "Runners are up to date.", tickets: [] },
        available: { tip: TIP, deployed: DEPLOYED, checkedAt: "2026-12-05T09:59:00.000Z", commits: [{ sha: TIP, subject: `Merge "Only change" (${id})` }] },
        deployRule: {
          row: 8,
          action: "leave",
          button: "Leave it for now",
          why: leave.recommendedWhy,
          asksAgain: ASKS_AGAIN,
          changeCount: 1,
        },
      };
      const page = await browser!.newPage({ viewport: { width: s.width, height: s.height }, deviceScaleFactor: s.ratio, hasTouch: s.touch, isMobile: s.touch });
      try {
        await stubApi(page, { ...API, "/api/self-deploy": view, "/api/self-deploy/wait": {}, "/api/self-deploy/history": [] });
        await page.goto(`${server!.resolvedUrls.local[0]}#/settings/updates`, { waitUntil: "domcontentloaded", timeout: 60_000 });
        await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
        await page.getByTestId("deploy-waiting").waitFor({ timeout: 20_000 });
        expect(await page.getByTestId("deploy-waiting-say").textContent()).toBe("Boss Man recommends leaving it for now.");
        expect(await page.getByTestId("deploy-waiting-why").textContent()).toBe(`Why: ${leave.recommendedWhy}`);
        expect(await page.getByTestId("deploy-waiting-again").textContent()).toBe(ASKS_AGAIN);
        const g = await page.evaluate(() => {
          const box = (sel: string) => {
            const el = document.querySelector(sel) as HTMLElement | null;
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, overflow: el.scrollWidth - el.clientWidth, text: el.textContent };
          };
          const panel = document.querySelector('[data-testid="update-status"]') as HTMLElement | null;
          const panelBox = panel ? panel.getBoundingClientRect() : null;
          return {
            panel: panelBox ? { left: panelBox.left, right: panelBox.right, top: panelBox.top, bottom: panelBox.bottom, overflow: panel!.scrollWidth - panel!.clientWidth } : null,
            say: box('[data-testid="deploy-waiting-say"]'),
            why: box('[data-testid="deploy-waiting-why"]'),
            again: box('[data-testid="deploy-waiting-again"]'),
            pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            viewportWidth: window.innerWidth,
          };
        });
        expect(g.panel).not.toBeNull();
        for (const b of [g.say, g.why, g.again]) {
          expect(b).not.toBeNull();
          expect(b!.width).toBeGreaterThan(80);
          expect(b!.height).toBeGreaterThan(10);
          expect(b!.left).toBeGreaterThanOrEqual(g.panel!.left - 0.5);
          expect(b!.right).toBeLessThanOrEqual(g.panel!.right + 0.5);
          expect(b!.right).toBeLessThanOrEqual(g.viewportWidth + 0.5);
          expect(b!.bottom).toBeLessThanOrEqual(g.panel!.bottom + 0.5);
          expect(b!.overflow).toBeLessThanOrEqual(1);
        }
        expect(g.panel!.overflow).toBeLessThanOrEqual(1);
        expect(g.pageOverflow).toBeLessThanOrEqual(1);
        // The order says what, why, then when Boss Man asks again.
        expect(g.why!.top).toBeGreaterThanOrEqual(g.say!.top + g.say!.height - 0.5);
        expect(g.again!.top).toBeGreaterThanOrEqual(g.why!.top + g.why!.height - 0.5);
        await shot(page, `bos-3850-updates-waiting-${s.name}`);
      } finally {
        await page.close();
      }
    }, 90_000);
  }
});
