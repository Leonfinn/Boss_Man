import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { Provenance } from "../src/pages/Wiki";
import { contentEdgeProblems } from "./content-edge";

// BOS-3684: under a wiki page's title the header says which ticket made the page ("Created by BOS-n Title", a link
// to the ticket) and which other tickets changed it ("Updated by BOS-x, BOS-y"); a page written in chat or by the owner
// says so; a page with nothing on record shows nothing. This renders the real component with the real styles.css and
// reads it in a headless browser at the owner's two devices and a phone width, with a very long ticket title, so the
// line wraps inside the header instead of running off it.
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

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `wiki-provenance-${name}.png`) : null);

const LONG = "Wiki: every page shows which ticket created it (and which tickets changed it), taken from the record, not left to the writer";
const made = { id: "11111111-1111-4111-8111-111111111111", ref: "BOS-3684", title: LONG };
const later = [
  { id: "22222222-2222-4222-8222-222222222222", ref: "BOS-3700", title: "Second" },
  { id: "33333333-3333-4333-8333-333333333333", ref: "BOS-3701", title: "Third" },
];

const section = (name: string, node: React.ReactNode) => `<section data-case="${name}" class="card" style="margin-bottom:12px"><h2>Guide</h2>${renderToStaticMarkup(<>{node}</>)}</section>`;
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${[
  section("ticket", <Provenance p={{ createdByTicket: made, createdIn: null, updatedByTickets: later, updatedByMore: 3 }} />),
  section("created-only", <Provenance p={{ createdByTicket: made, createdIn: null, updatedByTickets: [], updatedByMore: 0 }} />),
  section("chat", <Provenance p={{ createdByTicket: null, createdIn: { kind: "chat", by: "Florence" }, updatedByTickets: later, updatedByMore: 0 }} />),
  section("owner", <Provenance p={{ createdByTicket: null, createdIn: { kind: "owner", by: null }, updatedByTickets: [], updatedByMore: 0 }} />),
  section("nothing", <Provenance p={{ createdByTicket: null, createdIn: null, updatedByTickets: [], updatedByMore: 0 }} />),
].join("")}</main></body></html>`;

const read = () =>
  [...document.querySelectorAll("section[data-case]")].map((s) => {
    const el = s as HTMLElement;
    const line = el.querySelector("p") as HTMLElement | null;
    const box = el.getBoundingClientRect();
    const r = line?.getBoundingClientRect();
    return {
      name: el.getAttribute("data-case"),
      text: line?.innerText ?? null,
      hrefs: [...(line?.querySelectorAll("a") ?? [])].map((a) => a.getAttribute("href")),
      inside: !r || (r.left >= box.left - 0.5 && r.right <= box.right + 0.5),
    };
  });

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("wiki page header names its tickets, in a real browser (BOS-3684)", () => {
  for (const d of devices) {
    it(`${d.name}: created-by and updated-by lines read right, link to the ticket and stay inside the header`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        const byName = Object.fromEntries(got.map((g) => [g.name, g]));
        expect(byName.ticket!.text).toBe(`Created by BOS-3684 ${LONG} · Updated by BOS-3700, BOS-3701 and 3 more`);
        expect(byName.ticket!.hrefs).toEqual([`#/tickets/${made.id}`, `#/tickets/${later[0]!.id}`, `#/tickets/${later[1]!.id}`]);
        expect(byName["created-only"]!.text).toBe(`Created by BOS-3684 ${LONG}`);
        expect(byName.chat!.text).toBe("Created in chat by Florence · Updated by BOS-3700, BOS-3701");
        expect(byName.owner!.text).toBe("Created by you, not on a ticket");
        // A page with nothing on record shows no line at all, never a guess.
        expect(byName.nothing!.text).toBeNull();
        for (const g of got) expect(g.inside, g.name ?? "").toBe(true);
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: "section[data-case]" })).toEqual([]);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
