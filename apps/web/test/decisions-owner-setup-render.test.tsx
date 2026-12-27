// A rendering check of the go-live "Ready to use" card's opening lines (BOS-4592). The server writes "Why:" and
// "If you skip it:" into the card's second paragraph (raiseOwnerSetup, BOS-1650), but the Decisions page's
// owner_setup branch drew only the first paragraph. This renders the real Decisions page with the real styles.css
// in a headless browser at the owner's two devices (Safari 1550, the Brave foldable 1667×724) and a 390 px phone,
// with a long why line and a shared two-ticket card, and measures that the lines sit above the steps inside the
// card, wrap instead of widening it, and stay inside the card's padding.
//
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import type { Company, Decision } from "../src/api";
import { Decisions } from "../src/pages/Decisions";
import { contentEdgeProblems } from "./content-edge";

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

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `decisions-owner-setup-${name}.png`) : null);

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };

const LONG_WHY =
  "Lets you open Penpot from your laptop on any network without starting a tunnel by hand each time you want to draw, even when the machine stays locked in another room overnight (" +
  "x".repeat(60) +
  ").";
const LONG_SKIP =
  "Nothing breaks; Penpot stays reachable only from the server, so you cannot open it from your laptop until you start a tunnel by hand each time, which is easy to forget.";

const singleSteps = ["Open Settings → Server and runner and press Save.", "Restart Boss Man on the server host."];
const single = (): Decision => ({
  id: "d1",
  companyId: "c1",
  kind: "question",
  question: `"Penpot over the network" is live.\n\nWhy: ${LONG_WHY}\nIf you skip it: ${LONG_SKIP}\nWhere: Step 1: Boss Man, in Settings;\nStep 2: The machine that runs Boss Man\n\nSteps:\n\n${singleSteps.map((s, i) => `${i + 1}. ${s}`).join("\n")}`,
  options: ["Done", "It partly worked"],
  recommendedOption: "Done",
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
  context: { type: "owner_setup", ticketId: "t1", steps: singleSteps },
});

const sharedSteps = ["Open Settings → Server and runner and press Save."];
const shared = (): Decision => ({
  ...single(),
  id: "d2",
  question: `"Backup rotation" and "Backup pruning" are live.\n\n"Backup rotation"\nWhy: Backups are written to the new folder and old ones are kept for a week.\nIf you skip it: Backups stay where they are and nothing about them changes.\n\n"Backup pruning"\nWhy: Old backup files are removed after the week is up, keeping the disk from filling.\nIf you skip it: Old backups stay on the disk until you remove them by hand.\n\nSteps for them all:\n\n1. ${sharedSteps[0]}`,
  context: { type: "owner_setup", ticketId: "t1", steps: sharedSteps },
});

const html = (d: Decision) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(
    <Decisions decisions={[d]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} />,
  )}</main></body></html>`;

/** What the owner sees in the card, measured from the rendered page. */
const read = () => {
  const card = document.querySelector("li.decision") as HTMLElement | null;
  if (!card) return null;
  const body = (card.querySelector(".body") as HTMLElement | null) ?? card;
  const bodyBox = body.getBoundingClientRect();
  const openings = [...card.querySelectorAll("[data-owner-setup-opening]")].map((el) => el as HTMLElement);
  const heading = card.querySelector("h2") as HTMLElement | null;
  const steps = card.querySelector("[data-steps]") as HTMLElement | null;
  const boxes = openings.map((el) => el.getBoundingClientRect());
  const hb = heading?.getBoundingClientRect();
  const sb = steps?.getBoundingClientRect();
  const left = bodyBox.left + parseFloat(getComputedStyle(body).paddingLeft);
  const right = bodyBox.right - parseFloat(getComputedStyle(body).paddingRight);
  return {
    count: openings.length,
    text: openings.map((el) => el.innerText).join("\n"),
    visible: boxes.length > 0 && boxes.every((b) => b.width > 0 && b.height > 0),
    inside: boxes.every((b) => b.left >= left - 0.5 && b.right <= right + 0.5),
    belowHeading: !!hb && boxes.every((b) => b.top >= hb.bottom - 0.5),
    aboveSteps: !!sb && boxes.every((b) => b.bottom <= sb.top + 0.5),
    openingOverflow: openings.reduce((n, el) => Math.max(n, el.scrollWidth - el.clientWidth), 0),
    overflow: card.scrollWidth - card.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("go-live setup card opening lines in a real browser (BOS-4592)", () => {
  for (const d of devices) {
    it(`${d.name}: Why and If you skip it show above the steps, inside the card, with nothing running off it`, async () => {
      const p = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await p.setContent(html(single()), { waitUntil: "load" });
        const g = await p.evaluate(read);
        expect(g).not.toBeNull();
        expect(g!.count).toBe(1);
        expect(g!.visible).toBe(true);
        expect(g!.text).toContain("Why: Lets you open Penpot from your laptop");
        expect(g!.text).toContain("If you skip it: Nothing breaks; Penpot stays reachable only from the server");
        expect(g!.text).toContain("Where: Step 1: Boss Man, in Settings;");
        expect(g!.belowHeading).toBe(true);
        expect(g!.aboveSteps).toBe(true);
        expect(g!.inside).toBe(true);
        expect(g!.openingOverflow).toBeLessThanOrEqual(1);
        expect(g!.overflow).toBeLessThanOrEqual(1);
        expect(await p.evaluate(contentEdgeProblems, { boxSelector: "li.decision" })).toEqual([]);
        const path = await shotPath(d.name);
        if (path) await p.screenshot({ path, fullPage: true });
      } finally {
        await p.close();
      }
    });
  }

  it("phone-390: each ticket's lines show on a shared card, inside the card", async () => {
    const p = await browser!.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    try {
      await p.setContent(html(shared()), { waitUntil: "load" });
      const g = await p.evaluate(read);
      expect(g).not.toBeNull();
      expect(g!.count).toBe(2);
      expect(g!.text).toContain('"Backup rotation"\nWhy: Backups are written to the new folder');
      expect(g!.text).toContain('"Backup pruning"\nWhy: Old backup files are removed');
      expect(g!.belowHeading).toBe(true);
      expect(g!.aboveSteps).toBe(true);
      expect(g!.inside).toBe(true);
      expect(g!.openingOverflow).toBeLessThanOrEqual(1);
      expect(g!.overflow).toBeLessThanOrEqual(1);
      expect(await p.evaluate(contentEdgeProblems, { boxSelector: "li.decision" })).toEqual([]);
      const path = await shotPath("shared-phone-390");
      if (path) await p.screenshot({ path, fullPage: true });
    } finally {
      await p.close();
    }
  });
});
