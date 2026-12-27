import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { ServerCompanyForm, type ServerCompanyView } from "../src/pages/settings/ServerCompany";

// A rendering check of Settings → Server and runner → This server → "Company that looks after this server" (BOS-3461).
// It renders the real section with the real styles.css in a headless browser at the owner's two devices (Safari 1550
// wide, the Brave foldable 1667×724) and a phone width, once as the owner first sees it (the oldest company is the
// default) and once with a fallback in force (the chosen company was paused). It checks every company is offered,
// the default is named as such, the fallback line is on screen, and nothing runs off the card, even with a long
// company name in the list.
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

// Opt-in proof: with BOSSMAN_SCRATCH set, a full-page screenshot per device and state. Never a repo file.
const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `server-company-${name}.png`) : null);

const FIRST = "aaaaaaaa-1111-4111-8111-111111111111";
const TECH = "bbbbbbbb-2222-4222-8222-222222222222";
const LONG = "cccccccc-3333-4333-8333-333333333333";
const companies = [
  { id: FIRST, name: "Fernleaf Documents", paused: false },
  { id: TECH, name: "Tech Co", paused: false },
  { id: LONG, name: "The Very Long Named Holiday Hours And Rota Planning Company Limited", paused: false },
];
const fresh: ServerCompanyView = { companies, chosen: null, oldestId: FIRST, inUse: FIRST, fallback: null };
const words = "Tech Co is paused, so server cards and alerts go to Fernleaf Documents's CEO. Choose again in Settings → Server and runner → This server.";
const fallen: ServerCompanyView = {
  companies: companies.map((c) => (c.id === TECH ? { ...c, paused: true } : c)),
  chosen: TECH,
  oldestId: FIRST,
  inUse: FIRST,
  fallback: { why: "paused", usedName: "Fernleaf Documents", words },
};

const page = (v: ServerCompanyView) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(<ServerCompanyForm v={v} busy={false} onPick={() => undefined} />)}</main></body></html>`;

/** What the owner sees, read from the rendered page. */
const read = () => {
  const card = document.querySelector("section.card") as HTMLElement;
  const select = document.getElementById("server-company-pick") as HTMLSelectElement;
  const label = document.querySelector('label[for="server-company-pick"]') as HTMLElement;
  const fallback = document.querySelector('[data-testid="server-company-fallback"]') as HTMLElement | null;
  const box = card.getBoundingClientRect();
  const s = select.getBoundingClientRect();
  const inside = (r: DOMRect) => r.left >= box.left - 0.5 && r.right <= box.right + 0.5;
  return {
    heading: (document.getElementById("server-company-h") as HTMLElement).innerText,
    options: [...select.options].map((o) => o.text),
    selected: select.options[select.selectedIndex]?.text ?? null,
    labelVisible: label.getBoundingClientRect().width > 0,
    selectVisible: s.width > 0 && s.height > 0,
    selectInside: inside(s),
    fallbackText: fallback?.innerText ?? null,
    fallbackInside: !fallback || inside(fallback.getBoundingClientRect()),
    overflow: card.scrollWidth - card.clientWidth,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("company that looks after this server, in a real browser (BOS-3461)", () => {
  for (const d of devices) {
    it(`${d.name}: every company is offered with the oldest as the default, and nothing runs off the card`, async () => {
      const p = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await p.setContent(page(fresh), { waitUntil: "load" });
        const got = await p.evaluate(read);
        expect(got.heading).toBe("Company that looks after this server");
        expect(got.options).toEqual(["Fernleaf Documents (oldest, the default)", "Tech Co", "The Very Long Named Holiday Hours And Rota Planning Company Limited"]);
        expect(got.selected).toBe("Fernleaf Documents (oldest, the default)");
        expect(got.fallbackText).toBeNull();
        expect(got.labelVisible).toBe(true);
        expect(got.selectVisible).toBe(true);
        expect(got.selectInside).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(1);
        expect(got.pageOverflow).toBeLessThanOrEqual(1);
        const path = await shotPath(`${d.name}-default`);
        if (path) await p.screenshot({ path, fullPage: true });
      } finally {
        await p.close();
      }
    });

    it(`${d.name}: a paused choice shows the fallback line and stays selected, marked paused`, async () => {
      const p = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await p.setContent(page(fallen), { waitUntil: "load" });
        const got = await p.evaluate(read);
        expect(got.selected).toBe("Tech Co (paused)");
        expect(got.fallbackText).toBe(words);
        expect(got.fallbackInside).toBe(true);
        expect(got.selectInside).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(1);
        expect(got.pageOverflow).toBeLessThanOrEqual(1);
        const path = await shotPath(`${d.name}-fallback`);
        if (path) await p.screenshot({ path, fullPage: true });
      } finally {
        await p.close();
      }
    });
  }
});
