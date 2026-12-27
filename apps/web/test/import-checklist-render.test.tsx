import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { ImportChecklistBody } from "../src/components/ImportChecklist";

// A rendering check of the "Finish moving in" list (BOS-3269). It renders the real component to markup with the real
// styles.css and reads it in a headless browser at the owner's two devices (Safari 1550 wide, the Brave foldable
// 1667×724) and a phone width, with the worst case: a long company name, a step whose line runs long, many secrets and
// parked tickets. It checks the words the owner reads are on screen and that nothing runs off the block, not that
// classes exist.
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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `import-checklist-${name}.png`) : null);

const list = {
  name: "Stainbeck Consulting and the Very Long Trading Company Name Limited",
  total: 5,
  done: 2,
  steps: [
    { id: "secrets", title: "Type in your secrets again", path: "Settings → Secrets", done: true, lines: ["A very long secret name that goes on and on and on to test wrapping (as A_VERY_LONG_ENVIRONMENT_NAME, for Builder and Fixer)", "Deploy key (as DEPLOY_KEY)", "Mail key (as MAIL_KEY)"] },
    { id: "funding", title: "Choose what pays for each agent", path: "Agents", done: true, lines: ["Builder", "Fixer"] },
    { id: "unpause", title: "Unpause the agents you want working", path: "Agents", done: false, lines: ["Builder", "Fixer"] },
    { id: "network", title: "Let the network reach its services", path: "Settings → This server → This host → Network guard", done: false, lines: ["Tool server at a private address (192.168.1.50:8080)"] },
    { id: "tickets", title: "Release the parked tickets", path: "Board", done: false, lines: ["OLD-1: Parked blocked", "OLD-2: Parked review", "OLD-3: Another one", "OLD-4: And another"] },
  ],
} as const as import("../src/components/ImportChecklist").ImportChecklistView;

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(<ImportChecklistBody list={list} onSkip={() => {}} onDismiss={() => {}} />)}</main></body></html>`;

/** What the owner sees in the block, read from the rendered page. */
const read = () => {
  const block = document.querySelector("[data-testid='import-checklist']") as HTMLElement;
  const box = block.getBoundingClientRect();
  const steps = [...block.querySelectorAll("li[data-testid^='import-step-']")].map((li) => {
    const el = li as HTMLElement;
    const r = el.getBoundingClientRect();
    return {
      id: el.getAttribute("data-testid"),
      done: el.getAttribute("data-done"),
      text: el.innerText,
      // The row sits inside the block, and the block doesn't scroll sideways.
      inside: r.left >= box.left - 0.5 && r.right <= box.right + 0.5,
      overflow: el.scrollWidth - el.clientWidth,
    };
  });
  return { text: block.innerText, steps, overflow: block.scrollWidth - block.clientWidth };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Finish moving in list in a real browser (BOS-3269)", () => {
  for (const d of devices) {
    it(`${d.name}: the five steps show in order with their paths and ticks, and nothing runs off`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);

        // The heading names the company and the progress (CSS uppercases the heading, so match without case).
        expect(got.text.toUpperCase()).toContain("FINISH MOVING IN: STAINBECK");
        expect(got.text).toContain("2 of 5 done");
        // The five steps, in order.
        expect(got.steps.map((s) => s.id)).toEqual(["import-step-secrets", "import-step-funding", "import-step-unpause", "import-step-network", "import-step-tickets"]);
        // The done ticks flip with the data, not the wording.
        expect(got.steps.map((s) => s.done)).toEqual(["true", "true", "false", "false", "false"]);
        // A path and a named line are on screen.
        expect(got.text).toContain("Settings → Secrets");
        expect(got.text).toContain("A very long secret name");
        expect(got.text).toContain("OLD-4: And another");
        // Each open step offers Skip, and the list offers a way to hide itself (BOS-3269 review).
        expect(got.text).toContain("Skip");
        expect(got.text).toContain("Hide this list");

        for (const s of got.steps) {
          expect(s.inside).toBe(true);
          expect(s.overflow).toBeLessThanOrEqual(1);
        }
        expect(got.overflow).toBeLessThanOrEqual(1);

        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
