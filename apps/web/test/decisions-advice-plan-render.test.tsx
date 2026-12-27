import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import type { Company, Decision } from "../src/api";
import { Decisions } from "../src/pages/Decisions";

// BOS-3338: the CEO's saved advice shows on a plan card too (it has no Allow or Deny), not only on a permission card.
// This renders the real Decisions page with the real styles.css in a headless browser at the owner's two devices
// (Safari 1550 wide, the Brave foldable 1667×724) and a 390 px phone, and checks the advice words are on screen and
// inside the card, nothing scrolls sideways, and a card with no advice has no advice box.
//
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number }; deviceScaleFactor?: number; hasTouch?: boolean; isMobile?: boolean }) => Promise<Page>;
  close: () => Promise<void>;
};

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

// Opt-in proof: with BOSSMAN_SCRATCH set, a full-page screenshot per device. Never a repo file.
const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `decisions-advice-plan-${name}.png`) : null);

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const plan = (context: Decision["context"]): Decision => ({
  id: "d1",
  companyId: "c1",
  kind: "plan",
  question: "Approve the plan for the new settings page?",
  options: ["Approve plan", "Keep planning"],
  recommendedOption: "Approve plan",
  tier: "owner",
  createdAt: new Date().toISOString(),
  companyName: "App Co",
  agentName: "Engineer",
  blocks: [],
  score: 10,
  parts: { blocking: 0, urgency: 0, age: 10, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
  context,
});

const html = (d: Decision) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(<Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => undefined} />)}</main></body></html>`;

const advised = plan({
  advice: { state: "advised", what: "Adds a settings page for the team.", needed: "Yes, the ticket asks for it.", recommendation: "allow", why: "It only touches the web app and has tests." },
});
const unadvised = plan({});

/** The advice box, read from the rendered page. */
const read = () => {
  const box = document.querySelector(".ceo-advice") as HTMLElement | null;
  const card = document.querySelector("li.decision") as HTMLElement | null;
  const r = box?.getBoundingClientRect();
  const c = card?.getBoundingClientRect();
  return {
    present: !!box,
    text: box?.innerText ?? "",
    visible: !!r && r.width > 0 && r.height > 0,
    inside: !r || !c || (r.left >= c.left - 0.5 && r.right <= c.right + 0.5),
    boxOverflow: box ? box.scrollWidth - box.clientWidth : 0,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("the CEO's advice on a plan card in a real browser (BOS-3338)", () => {
  for (const d of devices) {
    it(`${d.name}: advice words are visible inside the card; no advice, no box`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html(advised), { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.present).toBe(true);
        expect(got.visible).toBe(true);
        expect(got.text).toContain("The CEO's advice");
        expect(got.text).toContain("Adds a settings page for the team.");
        expect(got.text).toContain("Yes, the ticket asks for it.");
        expect(got.text).toContain("It only touches the web app and has tests.");
        expect(got.inside).toBe(true);
        expect(got.boxOverflow).toBeLessThanOrEqual(1);
        expect(got.pageOverflow).toBeLessThanOrEqual(1);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });

        await page.setContent(html(unadvised), { waitUntil: "load" });
        expect((await page.evaluate(read)).present).toBe(false);
      } finally {
        await page.close();
      }
    });
  }
});
