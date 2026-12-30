import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import type { Company, Decision } from "../src/api";
import { Decisions } from "../src/pages/Decisions";
import { UpdateImpactTable, type UpdateImpactDay } from "../src/pages/settings/System";
import { contentEdgeProblems } from "./content-edge";

// BOS-5213: the CI browser uses a wider fallback font than the bundled IBM Plex, so the phone limits on the
// recommended answer's "Why: …" line and the Updates and held starts table headings must hold with that wider
// font too. This renders the real components with the real styles.css, explicitly forcing a wide fallback stack,
// at a 390 px phone and the owner's laptop widths, and checks the line limits and content edges.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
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

const wideFallback = `:root { --sans: "DejaVu Sans", "Liberation Sans", sans-serif; --mono: "DejaVu Sans Mono", "Liberation Mono", monospace; }`;
const page = (inner: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style><style>${wideFallback}</style></head><body><main class="main" style="padding:16px;max-width:1100px">${inner}</main></body></html>`;

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const WHY_160 = "the merge queue is quiet with two in it, so this is the cheapest moment to update, and the runners do not need a rebuild for what is in this one, so say so now.";
const base: Decision = {
  id: "d1",
  companyId: "c1",
  kind: "question",
  question: "Update the server now?",
  options: ["Update now", "Wait for the merge queue to empty"],
  recommendedOption: "Update now",
  recommendedWhy: WHY_160,
  tier: "owner",
  createdAt: new Date(Date.now() - 9 * 3_600_000).toISOString(),
  companyName: "App Co",
  agentName: "Engineer",
  blocks: [],
  score: 10,
  parts: { blocking: 0, urgency: 0, age: 10, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
  context: { type: "question" },
};
const permission: Decision = {
  ...base,
  id: "d2",
  kind: "permission",
  question: "Let Engineer run a command?",
  options: ["Allow once", "Deny"],
  recommendedOption: "Deny",
  context: { type: "permission" },
};
const unbroken = "x".repeat(160);
const decisionsHtml = renderToStaticMarkup(
  <Decisions
    decisions={[
      base,
      { ...base, id: "d3", recommendedWhy: unbroken },
      permission,
      { ...permission, id: "d4", recommendedWhy: unbroken },
    ]}
    companies={[company]}
    loaded
    agentsWorking={0}
    onAnswered={() => undefined}
  />,
);

const days: UpdateImpactDay[] = Array.from({ length: 14 }, (_, i) => {
  const day = new Date(Date.now() - (13 - i) * 86_400_000).toISOString().slice(0, 10);
  return { day, serverUpdates: i % 3, runnerUpdates: i % 2, heldMinutes: i === 12 ? 125 : i === 13 ? 32 : 0, restartedMerges: i === 13 ? 4 : 0 };
});
const updatesHtml = renderToStaticMarkup(
  <section className="card" aria-labelledby="update-impact-h" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
    <h2 id="update-impact-h" style={{ fontSize: 17, fontWeight: 600 }}>Updates and held starts</h2>
    <UpdateImpactTable days={days} />
  </section>,
);

const devices = [
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, phone: true },
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2, hasTouch: false, isMobile: false, phone: false },
  { name: "brave-1667", viewport: { width: 1667, height: 1668 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true, phone: false },
];

describe.skipIf(!browser)("phone-width line limits with wide fallback fonts (BOS-5213)", () => {
  for (const d of devices) {
    it(`${d.name}: Why lines stay within 3 (words) and 4 (no spaces) lines and inside the card`, async () => {
      expect(WHY_160).toHaveLength(160);
      const pg = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await pg.setContent(page(decisionsHtml), { waitUntil: "load" });
        const got = await pg.evaluate(() => {
          const cards = [...document.querySelectorAll("li.decision")] as HTMLElement[];
          // The runner has no DejaVu Sans, so its fallback 'x' is narrower than GitHub's. Add the small
          // letter-spacing needed to reach DejaVu's 0.5918em 'x' advance on unbroken text, so this exercises
          // the same wide glyphs everywhere.
          for (const card of cards) {
            const why = card.querySelector(".rec-why") as HTMLElement;
            if (!why.textContent?.includes("x".repeat(20))) continue;
            const style = getComputedStyle(why);
            const probe = document.createElement("span");
            probe.style.position = "absolute";
            probe.style.visibility = "hidden";
            probe.style.whiteSpace = "nowrap";
            probe.style.fontFamily = style.fontFamily;
            probe.style.fontSize = style.fontSize;
            probe.textContent = "x".repeat(100);
            document.body.appendChild(probe);
            const advance = probe.getBoundingClientRect().width / 100;
            probe.remove();
            const target = (1212 / 2048) * parseFloat(style.fontSize);
            if (advance < target) why.style.letterSpacing = `${target - advance}px`;
          }
          return cards.map((card) => {
            const why = card.querySelector(".rec-why") as HTMLElement;
            const style = getComputedStyle(why);
            const line = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.4;
            const cb = card.getBoundingClientRect();
            const wb = why.getBoundingClientRect();
            return {
              text: why.innerText,
              lines: wb.height / line,
              inside: wb.left >= cb.left - 0.5 && wb.right <= cb.right + 0.5,
              overflow: why.scrollWidth - why.clientWidth,
              viewportWidth: window.innerWidth,
              pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            };
          });
        });
        expect(got).toHaveLength(4);
        for (const g of got) {
          const maxLines = g.text.includes("x".repeat(20)) ? (d.phone ? 4 : 3) : 3;
          expect(g.lines, `${g.text.slice(0, 30)} on ${d.name}`).toBeLessThanOrEqual(maxLines + 0.02);
          expect(g.inside).toBe(true);
          expect(g.overflow).toBeLessThanOrEqual(1);
          expect(g.viewportWidth).toBe(d.viewport.width);
          expect(g.pageOverflow).toBeLessThanOrEqual(1);
        }
        expect(await pg.evaluate(contentEdgeProblems, { boxSelector: ".decision .body" })).toEqual([]);
      } finally {
        await pg.close();
      }
    });

    it(`${d.name}: Updates and held starts headings stay on at most two lines and inside the card`, async () => {
      const pg = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await pg.setContent(page(updatesHtml), { waitUntil: "load" });
        const got = await pg.evaluate(() => {
          const table = document.querySelector("[data-testid='update-impact']") as HTMLElement;
          const box = table.getBoundingClientRect();
          const heads = [...table.querySelectorAll("thead th")] as HTMLElement[];
          const cells = [...table.querySelectorAll("th, td")] as HTMLElement[];
          return {
            headLines: heads.map((th) => {
              const range = document.createRange();
              range.selectNodeContents(th);
              return range.getClientRects().length;
            }),
            inside: box.left >= -0.5 && box.right <= window.innerWidth + 0.5,
            maxRight: cells.reduce((m, c) => Math.max(m, c.getBoundingClientRect().right), 0),
            pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            rows: table.querySelectorAll("tbody tr").length,
          };
        });
        expect(got.rows).toBe(14);
        expect(got.headLines[0]).toBe(1);
        for (const lines of got.headLines) expect(lines).toBeLessThanOrEqual(2);
        expect(got.inside).toBe(true);
        expect(got.maxRight).toBeLessThanOrEqual(d.viewport.width + 0.5);
        expect(got.pageOverflow).toBeLessThanOrEqual(1);
        expect(await pg.evaluate(contentEdgeProblems, { boxSelector: ".card" })).toEqual([]);
      } finally {
        await pg.close();
      }
    });
  }
});
