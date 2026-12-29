import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import type { Company, Decision } from "../src/api";
import { Decisions } from "../src/pages/Decisions";
import { DeployWaiting } from "../src/pages/settings/System";
import { contentEdgeProblems } from "./content-edge";

// BOS-3850: real Decisions cards (Deploy; Deploy, then update runners; Leave it for now) and the Settings -> Updates
// waiting block, with the real styles.css in a headless browser at the owner's devices (1550 Safari, 1667x724 Brave)
// and a 390 px phone. Checks geometry, content edges and wrapping, not class names.
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = { newPage: (opts?: { viewport?: { width: number; height: number }; deviceScaleFactor?: number; hasTouch?: boolean; isMobile?: boolean }) => Promise<Page>; close: () => Promise<void> };

async function launch(): Promise<Browser | null> {
  let chromium: { launch: (opts?: { executablePath?: string }) => Promise<Browser> };
  try {
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    return null;
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch(executablePath ? { executablePath } : {});
    } catch {
      // try the next one
    }
  }
  return null;
}

const browser = await launch();
afterAll(async () => {
  await browser?.close();
});

const now = "2026-12-05T10:00:00.000Z";
const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const facts = { now, oldestMergedAt: "2026-12-05T09:00:00.000Z", changeCount: 1, mergeLineCount: 4, runnerNeed: "not_needed" as const, variant: "deploy" as const };
const ASKS = "Boss Man will ask you when 3 or fewer tickets are in the merge queue, as soon as an urgent fix is merged, or by 5 Dec, 17:00 UTC at the latest.";
const WHY_DEPLOY = "Only 2 tickets are in the merge queue, so this is a good time to update.";
const WHY_COMBINED = "Only 2 tickets are in the merge queue, so this is a good time to update. The runners need updating too (BOS-3850).";
const WHY_LEAVE = "Nothing in it is urgent (1 change) and 4 tickets are in the merge queue. Updating now would hold them up for at least 15 minutes.";

const base = {
  companyId: "c1",
  kind: "approval" as const,
  tier: "owner" as const,
  createdAt: now,
  companyName: "App Co",
  agentName: "CEO",
  blocks: [],
  about: [],
  projects: [],
  score: 70,
  parts: { blocking: 60, urgency: 10, age: 0, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
  question: "Update Boss Man now? 1 change is ready. The database is backed up first, then Boss Man restarts (a minute or two).",
};
const cards: Array<{ name: string; card: Decision }> = [
  { name: "deploy", card: { ...base, id: "d1", options: ["Deploy", "Leave it for now"], recommendedOption: "Deploy", recommendedWhy: WHY_DEPLOY, context: { type: "self_deploy", target: "server", ruleFacts: { ...facts, mergeLineCount: 2 } } } as Decision },
  { name: "combined", card: { ...base, id: "d2", options: ["Deploy, then update runners after the trial", "Deploy", "Leave it for now"], recommendedOption: "Deploy, then update runners after the trial", recommendedWhy: WHY_COMBINED, context: { type: "self_deploy", target: "server", ruleFacts: { ...facts, mergeLineCount: 2, runnerNeed: "needed", runnerNeedRefs: ["BOS-3850"] } } } as Decision },
  { name: "leave", card: { ...base, id: "d3", options: ["Deploy", "Leave it for now"], recommendedOption: "Leave it for now", recommendedWhy: WHY_LEAVE, context: { type: "self_deploy", target: "server", ruleFacts: facts } } as Decision },
];
const waiting = { say: "Boss Man recommends leaving it for now.", why: `Why: ${WHY_LEAVE}`, asksAgain: ASKS };

const head = `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style>`;
const cardHtml = (d: Decision) => `<!doctype html><html><head>${head}</head><body><main class="main">${renderToStaticMarkup(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => undefined} />)}</main></body></html>`;
const waitingHtml = `<!doctype html><html><head>${head}</head><body><main class="main"><div class="upd-status blue"><div class="upd-status-body">${renderToStaticMarkup(<DeployWaiting w={waiting} />)}</div></div></main></body></html>`;

const readCard = () => {
  const box = (el: Element | null) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  };
  const card = document.querySelector("li.decision") as HTMLElement;
  const why = card.querySelector(".rec-why") as HTMLElement | null;
  const again = card.querySelector(".rec-again") as HTMLElement | null;
  const buttons = [...card.querySelectorAll('[role="group"] button')] as HTMLElement[];
  const rec = buttons.find((b) => b.classList.contains("primary")) ?? null;
  return {
    card: box(card)!,
    why: box(why),
    again: box(again),
    rec: box(rec),
    buttons: buttons.map((b) => box(b)!),
    whyText: why?.textContent ?? null,
    againText: again?.textContent ?? null,
    whyOverflow: why ? why.scrollWidth - why.clientWidth : 0,
    againOverflow: again ? again.scrollWidth - again.clientWidth : 0,
    cardOverflow: card.scrollWidth - card.clientWidth,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    describedBy: rec?.getAttribute("aria-describedby") ?? "",
    whyId: why?.id ?? null,
    againId: again?.id ?? null,
  };
};
const overlaps = (a: { left: number; right: number; top: number; bottom: number }, b: { left: number; right: number; top: number; bottom: number }) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;

const readWaiting = () => {
  const box = (el: Element | null) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
  };
  const panel = document.querySelector(".upd-status") as HTMLElement;
  const block = panel.querySelector(".upd-deploy-waiting") as HTMLElement | null;
  const ps = [...((block?.querySelectorAll("p") ?? []) as unknown as HTMLElement[])];
  return {
    panel: box(panel)!,
    block: box(block),
    ps: ps.map((p) => ({ ...box(p)!, text: p.textContent, overflow: p.scrollWidth - p.clientWidth })),
    blockOverflow: block ? block.scrollWidth - block.clientWidth : 0,
    panelOverflow: panel.scrollWidth - panel.clientWidth,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("deploy rule cards and Settings waiting line, real styles (BOS-3850)", () => {
  for (const d of devices) {
    for (const c of cards) {
      it(`${d.name}, ${c.name}: Why${c.name === "leave" ? " and asks-again" : ""} wrap inside the card, inside padding, no overlap, tagged button recommended`, async () => {
        const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
        try {
          await page.setContent(cardHtml(c.card), { waitUntil: "load" });
          const g = await page.evaluate(readCard);
          expect(g.whyText).toBe(`Why: ${c.card.recommendedWhy}`);
          if (c.name === "leave") expect(g.againText).toBe(ASKS);
          else expect(g.again).toBeNull();
          expect(g.describedBy.split(" ")).toContain(g.whyId);
          if (c.name === "leave") expect(g.describedBy.split(" ")).toContain(g.againId);
          for (const b of [g.why, ...(c.name === "leave" ? [g.again] : [])]) {
            expect(b).not.toBeNull();
            expect(b!.width).toBeGreaterThan(80);
            expect(b!.height).toBeGreaterThan(10);
            expect(b!.left).toBeGreaterThanOrEqual(g.card.left - 0.5);
            expect(b!.right).toBeLessThanOrEqual(g.card.right + 0.5);
            expect(b!.bottom).toBeLessThanOrEqual(g.card.bottom + 0.5);
          }
          expect(g.whyOverflow).toBeLessThanOrEqual(1);
          expect(g.againOverflow).toBeLessThanOrEqual(1);
          expect(g.cardOverflow).toBeLessThanOrEqual(1);
          expect(g.pageOverflow).toBeLessThanOrEqual(1);
          if (c.name === "leave") expect(g.again!.top).toBeGreaterThanOrEqual(g.why!.bottom - 0.5);
          expect(g.rec).not.toBeNull();
          expect(g.buttons).toHaveLength(c.card.options.length);
          for (const b of g.buttons) {
            expect(b.width).toBeGreaterThan(40);
            expect(b.height).toBeGreaterThan(20);
            expect(b.left).toBeGreaterThanOrEqual(g.card.left - 0.5);
            expect(b.right).toBeLessThanOrEqual(g.card.right + 0.5);
            expect(b.right).toBeLessThanOrEqual(d.viewport.width + 0.5);
            expect(overlaps(b, g.why!)).toBe(false);
            if (c.name === "leave") expect(overlaps(b, g.again!)).toBe(false);
          }
          expect(await page.evaluate(contentEdgeProblems, { boxSelector: "li.decision" })).toEqual([]);
          const scratch = process.env.BOSSMAN_SCRATCH;
          if (scratch) await page.screenshot({ path: (await import("node:path")).join(scratch, `bos-3850-render-${c.name}-${d.name}.png`), fullPage: true });
        } finally {
          await page.close();
        }
      });
    }

    it(`${d.name}, Settings waiting block: say, Why and asks-again inside the panel padding, no sideways scroll`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(waitingHtml, { waitUntil: "load" });
        const g = await page.evaluate(readWaiting);
        expect(g.block).not.toBeNull();
        expect(g.ps.map((p) => p.text)).toEqual([waiting.say, waiting.why, waiting.asksAgain]);
        for (const p of g.ps) {
          expect(p.width).toBeGreaterThan(80);
          expect(p.height).toBeGreaterThan(10);
          expect(p.left).toBeGreaterThanOrEqual(g.panel.left - 0.5);
          expect(p.right).toBeLessThanOrEqual(g.panel.right + 0.5);
          expect(p.right).toBeLessThanOrEqual(d.viewport.width + 0.5);
          expect(p.bottom).toBeLessThanOrEqual(g.panel.bottom + 0.5);
          expect(p.overflow).toBeLessThanOrEqual(1);
        }
        expect(g.blockOverflow).toBeLessThanOrEqual(1);
        expect(g.panelOverflow).toBeLessThanOrEqual(1);
        expect(g.pageOverflow).toBeLessThanOrEqual(1);
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: ".upd-status" })).toEqual([]);
      } finally {
        await page.close();
      }
    });
  }
});
