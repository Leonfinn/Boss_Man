import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import type { BoardTicket } from "../src/api";
import { TicketCard } from "../src/pages/Board";

// BOS-4626: the Board's Watching card shows the watch end, with "(14-day default)" only when it fell back to the
// default, and its past-end tooltip says "Past the watch end" rather than the old 14-day wording.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  screenshot: (opts: { path: string }) => Promise<unknown>;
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

const day = 86_400_000;
const eventEnd = new Date(Date.now() + 4 * day).toISOString();
const defaultEnd = new Date(Date.now() - 2 * day).toISOString();
const start = new Date(Date.now() - 3 * day).toISOString();
const ticket = (over: Partial<BoardTicket>): BoardTicket => ({
  id: "t1",
  number: 4626,
  title: "A week after go-live, the event watch closes itself",
  systemState: "watching",
  outcome: null,
  assigneeAgentId: "a1",
  assignedToOwner: false,
  dueDate: null,
  blockedBy: [],
  branch: "main",
  risk: "low",
  planFirst: false,
  planApprovedAt: null,
  hasPlan: false,
  featureId: null,
  featureTitle: null,
  working: [],
  ...over,
});
const card = (t: BoardTicket) => renderToStaticMarkup(<TicketCard t={t} mine={false} merging={false} who={undefined} name="George" prefix="BOS" companyId="c1" tiers={[]} numberOf={() => null} onRunNow={() => {}} />);

const event = card(ticket({ id: "w1", watchingFor: "the next real server update", watchEndsAt: eventEnd, watchStartedAt: start }));
const defaulted = card(ticket({ id: "w2", title: "Default watch past its end", watchingFor: null, watchEndsAt: defaultEnd, watchEndDefault: true, watchStartedAt: new Date(Date.now() - 16 * day).toISOString() }));

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="board-scroll"><div class="lane" style="width: 330px"><ul class="cards">${event}${defaulted}</ul></div></div></main></body></html>`;

describe("Board Watching card shows the watch end (BOS-4626)", () => {
  it("uses the default label only for a default date, and says Past the watch end on the card", () => {
    expect(event).toContain("until");
    expect(event).not.toContain("14-day default");
    expect(defaulted).toContain("(14-day default)");
    expect(defaulted).toContain("Past the watch end with no date from the agent.");
    expect(defaulted).not.toContain("Past 14 days with no date.");
  });

  for (const d of [
    { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
    { name: "brave-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  ]) {
    it.skipIf(!browser)(`fits the card at ${d.name}`, async () => {
      const page = await browser!.newPage(d);
      try {
        await page.setContent(html, { waitUntil: "load" });
        const boxes = await page.evaluate(() =>
          [...document.querySelectorAll(".ticket")].map((el) => {
            const r = el.getBoundingClientRect();
            return { overflow: el.scrollWidth - el.clientWidth, inside: r.left >= -0.5 && r.right <= window.innerWidth + 0.5 };
          }),
        );
        expect(boxes).toHaveLength(2);
        for (const b of boxes) {
          expect(b.overflow).toBeLessThanOrEqual(1);
          expect(b.inside).toBe(true);
        }
        if (scratch) await page.screenshot({ path: `${scratch}/bos4626-board-${d.name}.png` });
      } finally {
        await page.close();
      }
    });
  }
});
