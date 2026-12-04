import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import type { BoardTicket } from "../src/api";
import { TicketCard } from "../src/pages/Board";

// BOS-3600: a Board card's "Feature" chip cut even a 14-character name ("Changelog page" → "Changelog p…") in the
// 200 px lane, and a touch screen has no tooltip. The name now wraps, and the chip opens its feature.
// The real TicketCard, rendered with the real styles.css in Chromium at the owner's screens (1667x724, 1550x1611)
// and a phone (390x844); the lane is pinned at its 200 px minimum, the narrowest the board makes it.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = { newPage: (opts?: { viewport?: { width: number; height: number } }) => Promise<Page>; close: () => Promise<void> };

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

const sixty = "Owner can export every report as a spreadsheet from Settings";
const names = ["Changelog page", "Faster home page", "Sign-up that works on phones", sixty, "Averyveryverylongfeaturenamewithnospacesatall"];

function ticket(i: number, featureTitle: string): BoardTicket {
  return { id: `t${i}`, title: "Add the export button", number: 10 + i, systemState: "ready", outcome: null, assigneeAgentId: null, assignedToOwner: false, dueDate: null, blockedBy: [], branch: null, risk: "low", planFirst: false, planApprovedAt: null, hasPlan: false, featureId: `f${i}`, featureTitle };
}

function card(t: BoardTicket, companyId?: string) {
  return renderToStaticMarkup(<TicketCard t={t} mine={false} merging={false} who={undefined} name="Penfold" prefix="BOS" companyId={companyId} tiers={[]} numberOf={() => null} onRunNow={() => {}} />);
}

describe("Board card feature chip (BOS-3600)", () => {
  it("links to the feature's page and carries the full name", () => {
    expect(sixty).toHaveLength(60);
    const html = card(ticket(1, sixty), "c1");
    expect(html).toContain(`<a class="fchip" href="#/features/c1/f1"><b>Feature</b> <span>${sixty}</span></a>`);
  });
  it("is a plain label when the company isn't known", () => {
    expect(card(ticket(1, "Changelog page"))).toContain(`<span class="fchip"><b>Feature</b> <span>Changelog page</span></span>`);
  });
});

const scratch = process.env.BOSSMAN_SCRATCH;
const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><main class="main"><div class="board"><section class="lane" style="width:200px;box-sizing:border-box">${names
  .map((n, i) => card(ticket(i, n), "c1"))
  .join("")}</section></div></main></body></html>`;

describe.skipIf(!browser)("Board card feature chip in a real browser (BOS-3600)", () => {
  for (const [width, height] of [
    [1667, 724],
    [1550, 1611],
    [390, 844],
  ] as const) {
    it(`${width}x${height}: every feature name shows in full inside its chip and card`, async () => {
      const page = await browser!.newPage({ viewport: { width, height } });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(() =>
          Array.from(document.querySelectorAll("article.ticket")).map((card) => {
            const c = card.getBoundingClientRect();
            const chipEl = card.querySelector(".fchip") as HTMLAnchorElement;
            const chip = chipEl.getBoundingClientRect();
            const badge = card.querySelector(".fchip b")!.getBoundingClientRect();
            const name = card.querySelector(".fchip > span") as HTMLElement;
            const n = name.getBoundingClientRect();
            return {
              text: name.innerText,
              href: chipEl.getAttribute("href"),
              cut: name.scrollWidth - name.clientWidth,
              nameInsideChip: n.left >= chip.left - 1 && n.right <= chip.right + 1 && n.bottom <= chip.bottom + 1,
              chipInsideCard: chip.left >= c.left - 1 && chip.right <= c.right + 1,
              badgeOnFirstLine: Math.abs(badge.top - n.top) <= 3,
              badgeWidth: badge.width,
            };
          }),
        );
        expect(got.map((g) => g.text)).toEqual(names);
        got.forEach((g, i) => {
          expect(g.href, g.text).toBe(`#/features/c1/f${i}`);
          expect(g.cut, g.text).toBeLessThanOrEqual(0);
          expect(g.nameInsideChip, g.text).toBe(true);
          expect(g.chipInsideCard, g.text).toBe(true);
          expect(g.badgeOnFirstLine, g.text).toBe(true);
          // The "Feature" badge keeps its width rather than being squeezed by a long name.
          expect(g.badgeWidth, g.text).toBeGreaterThan(40);
        });
        if (scratch) await page.screenshot({ path: `${scratch}/board-feature-chip-${width}.png`, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
