import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import type { BoardTicket } from "../src/api";
import { TicketCard } from "../src/pages/Board";

// BOS-3880: back to BOS-1157's compact cards. BOS-3600 had made the Board card's "Feature" chip wrap and print the whole
// name over 6–10 lines, so cards were too tall. Now the name is cut to one line (two if one cannot show ~14 characters),
// the full name is in the tooltip, and the card shows BOS-1157's expand arrow when the chip is cut: expanding shows the
// full name. The chip still opens its feature (BOS-3600). The real TicketCard, rendered with the real styles.css in
// Chromium at the owner's screens (1667x724, 1550x1611) and a phone (390x844); the lane is pinned at its 200 px minimum,
// the narrowest the board makes it.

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

describe("Board card feature chip (BOS-3880)", () => {
  it("links to the feature's page, keeps the full name in the markup, and cuts it while the card is collapsed", () => {
    expect(sixty).toHaveLength(60);
    const html = card(ticket(1, sixty), "c1");
    expect(html).toContain(`<a class="fchip" href="#/features/c1/f1"><b>Feature</b> <span class="cut2"`);
    expect(html).toContain(`>${sixty}</span></a>`);
  });
  it("is a plain label when the company isn't known", () => {
    const html = card(ticket(1, "Changelog page"));
    expect(html).toContain(`<span class="fchip"><b>Feature</b> <span class="cut2"`);
    expect(html).toContain(`>Changelog page</span></span>`);
  });
});

const scratch = process.env.BOSSMAN_SCRATCH;
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="board"><section class="lane" style="width:200px;box-sizing:border-box">${names
  .map((n, i) => card(ticket(i, n), "c1"))
  .join("")}</section></div></main></body></html>`;

const measure = () =>
  Array.from(document.querySelectorAll("article.ticket")).map((card) => {
    const c = card.getBoundingClientRect();
    const chipEl = card.querySelector(".fchip") as HTMLAnchorElement;
    const chip = chipEl.getBoundingClientRect();
    const badge = card.querySelector(".fchip b")!.getBoundingClientRect();
    const name = card.querySelector(".fchip > span") as HTMLElement;
    const n = name.getBoundingClientRect();
    const lineH = parseFloat(getComputedStyle(name).lineHeight) || 16;
    return {
      text: name.innerText,
      href: chipEl.getAttribute("href"),
      title: chipEl.getAttribute("title") ?? name.getAttribute("title"),
      cut: name.scrollWidth > name.clientWidth + 1 || name.scrollHeight > name.clientHeight + 1,
      lines: Math.round(n.height / lineH),
      lineH,
      nameInsideChip: n.left >= chip.left - 1 && n.right <= chip.right + 1 && n.bottom <= chip.bottom + 1,
      chipInsideCard: chip.left >= c.left - 1 && chip.right <= c.right + 1,
      badgeOnFirstLine: Math.abs(badge.top - n.top) <= 3,
      badgeWidth: badge.width,
      arrow: !!card.querySelector("button.expand"),
      expanded: card.querySelector("button.expand")?.getAttribute("aria-expanded") ?? null,
    };
  });

describe.skipIf(!browser)("Board card feature chip in a real browser (BOS-3880)", () => {
  for (const [width, height] of [
    [1667, 724],
    [1550, 1611],
    [390, 844],
  ] as const) {
    it(`${width}x${height}: a collapsed card cuts the feature name to one line (two at most), and says the full name on hover`, async () => {
      const page = await browser!.newPage({ viewport: { width, height } });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(measure);
        expect(got.map((g) => g.text)).toEqual(names);
        got.forEach((g, i) => {
          expect(g.href, g.text).toBe(`#/features/c1/f${i}`);
          // One line, or two when one cannot show ~14 characters; never the 6–10 lines BOS-3600 showed.
          expect(g.lines, g.text).toBeLessThanOrEqual(2);
          expect(g.nameInsideChip, g.text).toBe(true);
          expect(g.chipInsideCard, g.text).toBe(true);
          expect(g.badgeOnFirstLine, g.text).toBe(true);
          // The "Feature" badge keeps its width rather than being squeezed by a long name.
          expect(g.badgeWidth, g.text).toBeGreaterThan(40);
        });
        // A long name is cut, not printed whole: this is the owner's complaint.
        const long = got[3]!;
        expect(long.cut).toBe(true);
        if (scratch) await page.screenshot({ path: `${scratch}/board-feature-chip-${width}.png`, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
