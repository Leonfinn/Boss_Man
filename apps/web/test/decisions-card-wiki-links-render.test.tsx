// A rendering check of the page links on decision cards (BOS-4167). The owner's "is done" report card
// printed the page it wrote as plain text, and the ticket-reference linker then turned the "bos-3455"
// inside the page's own address into a link to ticket BOS-3455, so the only clickable bit went to the
// wrong place. The fix is at the one renderer every card kind uses (Decisions' Linked, over links.ts),
// so this renders the real card text at the owner's two devices plus a phone width, in a headless
// browser with the real styles.css, and reads the page:
//  - the report card's page opens by its stored, folder-qualified address;
//  - an old report card's plain "(page <slug>)" opens the same page in one click (BOS-4494);
//  - an agent's [[slug]] page and its #/wiki/... link both open the page;
//  - a ticket number inside a page address is never a ticket link, while a standalone one still is;
//  - every link stays visible and nothing runs off the card, at every width.
//
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { Linked } from "../src/pages/Decisions";
import type { Decision } from "../src/api";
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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `decisions-card-wiki-links-${name}.png`) : null);

const COMPANY = "8e2f2a54-1f4e-4c9d-8a8b-2b0d1f2e3a4b";
const SLUG = "engineering/bos-3455-where-the-253-gb-on-the-data-disk-goes";
const ARCH = "engineering/architecture/cock-ups-answer-3-dec-2026";

const refs: Decision["refs"] = {
  "BOS-3455": { ticketId: "t3455", ref: "BOS-3455", title: "Where the 253 GB on the data disk goes" },
};

// What the server writes for a done ticket's report card: each page's title is the link to its stored page address.
const report = `BOS-3455 "Where the 253 GB on the data disk goes" is done. The report: [Where the 253 GB on the data disk goes](#/wiki/${COMPANY}/${SLUG}), [Cock-ups answer, 3 Dec 2026](#/wiki/${COMPANY}/${ARCH}).`;
// What cards raised before BOS-4167 carry: the page title and its plain "(page <slug>)" address. The title's
// "bos-3455" number is not a ticket, and the standalone BOS-3455 reference must still link its ticket (BOS-4494).
const legacy = `BOS-3455 "Where the 253 GB on the data disk goes" is done. The report: "Where the 253 GB on the data disk goes" (page ${SLUG}).`;
// An agent's card, naming pages both ways, plus a standalone ticket reference that must still link.
const agent = `Please read [[${SLUG}]] and the plan at #/wiki/${COMPANY}/${ARCH} before you answer. The work is BOS-3455.`;

const card = (id: string, question: string) => (
  <article className="card" data-card={id} style={{ maxWidth: 720, margin: 12 }}>
    <h2 style={{ whiteSpace: "break-spaces", margin: 0 }}>
      <Linked text={question} refs={refs} companyId={COMPANY} />
    </h2>
  </article>
);
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(<>{card("report", report)}{card("legacy", legacy)}{card("agent", agent)}</>)}</main></body></html>`;

/** What the owner sees in each card, read from the rendered page. */
const read = () =>
  [...document.querySelectorAll("article.card")].map((a) => {
    const el = a as HTMLElement;
    const links = [...el.querySelectorAll("a")].map((x) => {
      const r = x.getBoundingClientRect();
      return { href: x.getAttribute("href") ?? "", text: (x as HTMLElement).innerText, visible: r.width > 0 && r.height > 0 };
    });
    return {
      id: el.getAttribute("data-card"),
      text: el.innerText,
      links,
      overflow: el.scrollWidth - el.clientWidth,
    };
  });

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-380", viewport: { width: 380, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("wiki page links on decision cards in a real browser (BOS-4167)", () => {
  for (const d of devices) {
    it(`${d.name}: each page opens by its address; a ticket number inside it stays plain`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got).toHaveLength(3);
        const [rep, old, ag] = got;
        if (!rep || !old || !ag) throw new Error("expected three cards");

        // 1. The report card: both pages open by their title, at their stored, folder-qualified addresses.
        expect(rep.links.map((l) => l.href)).toContain(`#/wiki/${COMPANY}/${SLUG}`);
        expect(rep.links.map((l) => l.href)).toContain(`#/wiki/${COMPANY}/${ARCH}`);
        expect(rep.links.find((l) => l.text === "Where the 253 GB on the data disk goes")?.href).toBe(`#/wiki/${COMPANY}/${SLUG}`);
        expect(rep.links.find((l) => l.text === "Cock-ups answer, 3 Dec 2026")?.href).toBe(`#/wiki/${COMPANY}/${ARCH}`);
        expect(rep.text).not.toContain(SLUG);
        // The one ticket link on the report card is the real BOS-3455; "bos-3455" read out of the page address is not.
        expect(rep.links.filter((l) => l.href.startsWith("#/tickets/")).map((l) => l.href)).toEqual([`#/tickets/t3455`]);
        expect(rep.links.map((l) => l.href)).not.toContain("#/wiki/engineering/t3455");
        expect(rep.text).not.toMatch(/\[\[|\]\]|\(\#\/wiki\//);

        // 2. An old report card's plain "(page <slug>)" opens the page in one click; the slug's number is not a ticket.
        expect(old.links.find((l) => l.text === `(page ${SLUG})`)?.href).toBe(`#/wiki/${COMPANY}/${SLUG}`);
        expect(old.links.filter((l) => l.href.startsWith("#/tickets/")).map((l) => l.href)).toEqual([`#/tickets/t3455`]);
        expect(old.text).toContain("(page " + SLUG + ")");
        expect(old.text).not.toMatch(/\[\[|\]\]|\(\#\/wiki\//);

        // 3. An agent's card: [[slug]] and the written-out #/wiki/... address both open the page.
        expect(ag.links.map((l) => l.href)).toContain(`#/wiki/${COMPANY}/${SLUG}`);
        expect(ag.links.map((l) => l.href)).toContain(`#/wiki/${COMPANY}/${ARCH}`);
        expect(ag.links.filter((l) => l.href.startsWith("#/tickets/")).map((l) => l.href)).toEqual([`#/tickets/t3455`]);

        for (const c of got) {
          expect(c.overflow).toBeLessThanOrEqual(1);
          for (const l of c.links) expect(l.visible).toBe(true);
        }
        // The text stays inside the card's padding, not just its border (BOS-3552; docs/28).
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: "article.card" })).toEqual([]);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
