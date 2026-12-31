// A rendering check of the notes the server adds after the steps of a go-live "Ready to use" card (BOS-4615):
// raiseOwnerSetup writes the unknown-folders note and the CEO's override note after the numbered steps, but the
// Decisions page's owner_setup branch drew only the heading, the opening lines and the steps list. This renders the
// real Decisions page with the real styles.css in Chromium and WebKit (Safari's engine) at the owner's two devices
// and a 390 px phone, for a single-ticket card and a shared card, and checks the notes show once, below the steps,
// wrap instead of widening the card, and stay inside its padding.
//
// Skipped, not failed, where an engine is not installed (CI's web-browser job installs both and fails on a skip).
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

async function launch(engine: "chromium" | "webkit"): Promise<Browser | null> {
  let pw: { chromium: { launch: (opts?: { executablePath?: string }) => Promise<Browser> }; webkit: { launch: () => Promise<Browser> } };
  try {
    pw = createRequire(import.meta.url)("playwright");
  } catch {
    return null;
  }
  if (engine === "webkit") {
    try {
      return await pw.webkit.launch();
    } catch {
      return null;
    }
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await pw.chromium.launch(executablePath ? { executablePath } : {});
    } catch {
      // try the next one
    }
  }
  return null;
}

const chrome = await launch("chromium");
const webkit = await launch("webkit");
afterAll(async () => {
  await chrome?.close();
  await webkit?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `decisions-owner-setup-after-${name}.png`) : null);

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };

const UNKNOWN = "Boss Man doesn't know this server's folders yet, so where a step needs one it says where to look it up (Settings → Server and runner → This server).";
const OVERRIDE = "The CEO let these steps past Boss Man's card check:\nStep 1 (R19): the vendor's docs were checked on 20 December and the screen matches.";
const LONG_WHY =
  "Lets you open Penpot from your laptop on any network without starting a tunnel by hand each time you want to draw, even when the machine stays locked in another room overnight (" +
  "x".repeat(60) +
  ").";
const LONG_SKIP = "Nothing breaks; Penpot stays reachable only from the server, so you cannot open it from your laptop until you start a tunnel by hand each time, which is easy to forget.";

const singleSteps = ["Open Settings → Server and runner and press Save.", "Restart Boss Man on the server host."];

const single = (note: string): Decision => ({
  id: "d1",
  companyId: "c1",
  kind: "question",
  question: `"Penpot over the network" is live.\n\nWhy: ${LONG_WHY}\nIf you skip it: ${LONG_SKIP}\nWhere: Step 1: Boss Man, in Settings;\nStep 2: The machine that runs Boss Man\n\nSteps:\n\n${singleSteps.map((s, i) => `${i + 1}. ${s}`).join("\n")}\n\n${note}`,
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
  ...single(""),
  id: "d2",
  question: `"Backup rotation" and "Backup pruning" are live.\n\n"Backup rotation"\nWhy: Backups are written to the new folder and old ones are kept for a week.\nIf you skip it: Backups stay where they are and nothing about them changes.\n\n"Backup pruning"\nWhy: Old backup files are removed after the week is up, keeping the disk from filling.\nIf you skip it: Old backups stay on the disk until you remove them by hand.\n\nSteps for them all:\n\n1. ${sharedSteps[0]}\n\n${UNKNOWN}\n\n${OVERRIDE}`,
  context: { type: "owner_setup", ticketId: "t2", steps: sharedSteps },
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
  const block = card.querySelector("[data-owner-setup-after-steps]") as HTMLElement | null;
  const notes = [...card.querySelectorAll("[data-owner-setup-after-steps] p")].map((el) => el as HTMLElement);
  const steps = card.querySelector("[data-steps]") as HTMLElement | null;
  const boxes = notes.map((el) => el.getBoundingClientRect());
  const sb = steps?.getBoundingClientRect();
  const left = bodyBox.left + parseFloat(getComputedStyle(body).paddingLeft);
  const right = bodyBox.right - parseFloat(getComputedStyle(body).paddingRight);
  return {
    count: notes.length,
    blockText: block?.innerText ?? "",
    text: notes.map((el) => el.innerText).join("\n"),
    visible: blocksVisible(block, notes),
    inside: !!block && boxes.every((b) => b.left >= left - 0.5 && b.right <= right + 0.5),
    belowSteps: !!sb && boxes.every((b) => b.top >= sb.bottom - 0.5),
    notesOverflow: notes.reduce((n, el) => Math.max(n, el.scrollWidth - el.clientWidth), 0),
    cardText: card.innerText,
    overflow: card.scrollWidth - card.clientWidth,
  };
  function blocksVisible(b: HTMLElement | null, els: HTMLElement[]) {
    if (!b) return false;
    const bb = b.getBoundingClientRect();
    return bb.width > 0 && bb.height > 0 && els.every((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
  }
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

const engines: Array<{ name: "chrome" | "webkit"; browser: Browser | null }> = [
  { name: "chrome", browser: chrome },
  { name: "webkit", browser: webkit },
];

const states: Array<{ name: string; card: () => Decision; count: number; contains: string[]; absent?: string[] }> = [
  { name: "unknown-folders", card: () => single(UNKNOWN), count: 1, contains: ["Boss Man doesn't know this server's folders yet", "Settings → Server and runner → This server"] },
  { name: "ceo-override", card: () => single(OVERRIDE), count: 1, contains: ["The CEO let these steps past Boss Man's card check", "Step 1 (R19): the vendor's docs were checked"] },
  { name: "shared-both", card: shared, count: 2, contains: ["Boss Man doesn't know this server's folders yet", "The CEO let these steps past Boss Man's card check"] },
];

// Chrome and Safari's engine (WebKit), each at the owner's laptop widths and a 390 px phone. Screenshots are named by
// engine, so the before/after shots attached to the ticket are told apart.
for (const { name: engine, browser: b } of engines) {
  describe.skipIf(!b)(`go-live setup card notes after the steps in ${engine} (BOS-4615)`, () => {
    for (const state of states) {
      for (const d of devices) {
        it(`${state.name} · ${d.name}: the notes show once below the steps, inside the card`, async () => {
          const p = await b!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
          try {
            await p.setContent(html(state.card()), { waitUntil: "load" });
            const g = await p.evaluate(read);
            expect(g).not.toBeNull();
            expect(g!.count).toBe(state.count);
            expect(g!.visible).toBe(true);
            expect(g!.belowSteps).toBe(true);
            expect(g!.inside).toBe(true);
            expect(g!.notesOverflow).toBeLessThanOrEqual(1);
            expect(g!.overflow).toBeLessThanOrEqual(1);
            for (const text of state.contains) {
              expect(g!.text).toContain(text);
              expect(g!.cardText.split(text).length - 1).toBe(1);
            }
            expect(await p.evaluate(contentEdgeProblems, { boxSelector: "li.decision" })).toEqual([]);
            const path = await shotPath(`${engine}-${state.name}-${d.name}`);
            if (path) await p.screenshot({ path, fullPage: true });
          } finally {
            await p.close();
          }
        });
      }
    }
  });
}
