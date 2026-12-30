// @vitest-environment jsdom
// jsdom only so the component's first render can read `window.location`; nothing is fetched (effects don't run in a static render).
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { TicketActivity } from "../src/components/TicketActivity";

// A rendering check of the ticket page's Activity card heading (BOS-3594). The Find button put the heading in a row of its own,
// so the old `.activity > h2` padding stopped matching and "Activity" sat 1 px inside the card's border while every other card's
// heading starts about 20 px in. It renders the real component with the real styles.css beside an ordinary `.card` heading
// ("Description"), in a headless browser at the owner's three widths, and checks the Activity heading and its Find button are
// inset like the other card, and the page doesn't scroll sideways. Skipped, not failed, where no browser is installed (the
// web-browser job runs it in CI).

const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  close: () => Promise<void>;
};
type Browser = { newPage: (opts?: { viewport?: { width: number; height: number }; deviceScaleFactor?: number }) => Promise<Page>; close: () => Promise<void> };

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

const activity = renderToStaticMarkup(<TicketActivity ticketId="t1" assignee="Engineer" />);
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div class="ticket-layout"><main class="main ticket-main"><h1>${"A made-up two-hundred-character ticket title ".repeat(5).slice(0, 200)}</h1><section class="card" id="desc"><h2>Description</h2><p>Made-up text.</p></section>${activity}</main></div></body></html>`;

const read = () => {
  const inset = (card: Element, el: Element) => {
    const c = card.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    return { left: r.left - c.left, right: c.right - r.right };
  };
  const desc = document.getElementById("desc") as HTMLElement;
  const act = document.querySelector("section.activity") as HTMLElement;
  const h2 = document.getElementById("activity-h") as HTMLElement;
  const find = act.querySelector("button[aria-expanded]") as HTMLElement;
  return {
    descLeft: inset(desc, desc.querySelector("h2")!).left,
    actLeft: inset(act, h2).left,
    actTop: h2.getBoundingClientRect().top - act.getBoundingClientRect().top,
    findRight: inset(act, find).right,
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

const devices = [
  { name: "brave-1667", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3 },
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 },
];

describe.skipIf(!browser)("Activity card heading is inset like the other cards (BOS-3594)", () => {
  for (const d of devices) {
    it(`${d.name}: "Activity" and Find sit inside the card's padding, no sideways scroll`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        // The ordinary card's heading is the yardstick (about 21 px: 1 px border + 20 px padding).
        expect(got.descLeft).toBeGreaterThanOrEqual(15);
        // Before the fix this was 1 px; now at least as far in as Description's (the ticket's criterion).
        expect(got.actLeft).toBeGreaterThanOrEqual(got.descLeft - 0.5);
        expect(got.actTop).toBeGreaterThanOrEqual(12);
        expect(got.findRight).toBeGreaterThanOrEqual(15);
        expect(got.docOverflow).toBeLessThanOrEqual(1);
      } finally {
        await page.close();
      }
    });
  }
});
