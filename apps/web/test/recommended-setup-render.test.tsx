import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { duplicatedRuleTitle, type RecommendedSetup } from "@boss-man/shared";
import { RecommendedRows } from "../src/pages/settings/RecommendedSetup";

// A rendering check of Settings → Company → Recommended setup (BOS-3265): every kind of row, a blocked row, the
// "undo" half and the empty list, in a real browser with the real styles.css at the owner's two devices and a phone
// width. It reads that each row's button sits inside its row, no row runs off the side, and the words the owner
// needs are on screen. Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `recommended-setup-${name}.png`) : null);

const item = (over: Partial<RecommendedSetup["items"][number]> & { key: string; kind: RecommendedSetup["items"][number]["kind"]; title: string }): RecommendedSetup["items"][number] => ({ what: "", lines: [], status: "todo", canApply: true, ...over });

const setup: RecommendedSetup = {
  purpose: "code",
  items: [
    item({ key: "team", kind: "team", title: "Hire the starter team", what: "Hires the roles below on the model your CEO already runs on, starts the Wiki Maintainer, and names the second reviewer for medium-risk work. No extra model or provider is switched on.", lines: ["Scrum Master: Posts short updates and spots work that is stuck.", "Product Manager: Turns ideas into well-formed tickets in priority order."] }),
    item({ key: "lines:a1", kind: "lines", title: "Add the new Senior Developer lines to Maple", what: "Adds these lines to the end of Maple's own instructions. Nothing else in them changes.", lines: ["- Reviews come first: when a review wakes you, do it before any other work in your queue, so a finished change doesn't wait behind it."] }),
    item({ key: "lessons:p1", kind: "lessons", title: "Add the 4 starter lessons to Fernleaf Store", what: "Adds the process lessons below to the Lessons section of Fernleaf Store's project brief, so the team doesn't relearn them.", lines: ["Before review, list every screen, card, command and message the change touches and check each one, not only the one you were asked about."] }),
    item({ key: "job:feature-review", kind: "job", title: "Start the regular job: Feature review (every 48 hours)", what: "Starts a ticket that reopens itself on a schedule and is given to the Product Manager, and makes the wiki page \"Feature review log\".", canApply: false, blockedBy: "Needs a Product Manager first. Hire the starter team above." }),
    item({ key: "toggle:codeRules", kind: "toggle", title: "Starter rules: the code rules: recommended On", what: "Now Off. Starter rules cover scratch copies, branches, gate faults and checks. Apply sets it to On." }),
    item({ key: "rule:abc", kind: "rule", title: duplicatedRuleTitle("In progress is only for work you are doing right now. If your ticket waits on another ticket, add a waits-on link."), what: "Built-in guidance every agent reads already says this. Remove takes the line out of your company rules; Undo puts it back.", lines: ["In progress is only for work you are doing right now. If your ticket waits on another ticket, add a waits-on link.", "Built-in: In progress is only for work you are doing right now."] }),
    item({ key: "toggle:mergeTrain", kind: "toggle", title: "Merge approved work in order and wait for GitHub CI: recommended Off", what: "Now On. Apply sets it to Off.", status: "applied" }),
  ],
};
const none: RecommendedSetup = { purpose: "code", items: [] };
const html = (s: RecommendedSetup) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><section class="card" style="display:flex;flex-direction:column;gap:14px"><h2>Recommended setup</h2>${renderToStaticMarkup(<RecommendedRows setup={s} busy={false} working={null} onPress={() => {}} />)}</section></main></body></html>`;

const read = () => {
  const rows = [...document.querySelectorAll("li.rec-row")] as HTMLElement[];
  return {
    text: document.body.innerText,
    rows: rows.map((el) => {
      const box = el.getBoundingClientRect();
      const btn = el.querySelector(".btn") as HTMLElement | null;
      const b = btn?.getBoundingClientRect();
      return {
        label: btn?.textContent ?? "",
        disabled: (btn as HTMLButtonElement | null)?.disabled ?? false,
        btnInside: !b || (b.left >= box.left - 0.5 && b.right <= box.right + 0.5 && b.width > 0),
        overflow: el.scrollWidth - el.clientWidth,
      };
    }),
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-380", viewport: { width: 380, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("recommended setup rows in a real browser (BOS-3265)", () => {
  for (const d of devices) {
    it(`${d.name}: each row names what it changes, keeps its button inside it, and blocked and applied rows read right`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html(setup), { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.rows).toHaveLength(7);
        // Buttons by row: Apply, Apply, Apply, Apply (disabled: no Product Manager yet), Apply, Remove, then Undo for the applied one.
        expect(got.rows.map((r) => r.label)).toEqual(["Apply", "Apply", "Apply", "Apply", "Apply", "Remove", "Undo"]);
        expect(got.rows[3]!.disabled).toBe(true);
        expect(got.text).toContain("Needs a Product Manager first.");
        expect(got.text).toContain("Remove the company rule");
        expect(got.text).toContain("built-in guidance now repeats it");
        expect(got.text).toContain("Applied from this list");
        expect(got.text).toContain("No extra model or provider is switched on.");
        for (const r of got.rows) {
          expect(r.btnInside).toBe(true);
          expect(r.overflow).toBeLessThanOrEqual(1);
        }
        expect(got.pageOverflow).toBeLessThanOrEqual(1);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }

  it("an empty list says there is nothing to apply", async () => {
    const page = await browser!.newPage({ viewport: { width: 380, height: 700 } });
    try {
      await page.setContent(html(none), { waitUntil: "load" });
      const got = await page.evaluate(read);
      expect(got.rows).toHaveLength(0);
      expect(got.text).toContain("Matches the recommended setup.");
      const path = await shotPath("empty-380");
      if (path) await page.screenshot({ path, fullPage: true });
    } finally {
      await page.close();
    }
  });
});
