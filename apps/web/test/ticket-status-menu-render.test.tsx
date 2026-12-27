import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { StatusMovesMenu } from "../src/pages/Ticket";

// A rendering check of the Status menu's new line (BOS-3158): a move the server would refuse is greyed with the reason, and a
// refused move shows beside the menu. It renders the real component into the real `.ticket-props` panel with the real
// styles.css, in a headless browser at the owner's two device widths (Safari 1550, a phone at 390), and checks the note and the
// refusal stay inside the panel and the page doesn't scroll sideways. Skipped, not failed, where no browser is installed (the
// web-browser job runs it in CI).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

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

const merged = { systemState: "blocked", mergeCommit: "abc1234",acceptanceCriteria: [{ text: "A week of real use", after: "merge" as const }], stateNote: null };
const refusal = "Watching is only for merged work with after-merge checks still to report, or a check of a merged build; this ticket is neither.";
const body = renderToStaticMarkup(<StatusMovesMenu t={merged} refusal={refusal} onMove={() => {}} />);
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div class="ticket-layout"><main class="main"></main><aside class="card ticket-props" aria-label="Properties"><div id="ticket-props-body"><dl><dt>Status</dt><dd id="status-dd">${body}</dd></dl></div></aside></div></body></html>`;

const read = () => {
  const dd = document.getElementById("status-dd") as HTMLElement;
  const box = dd.getBoundingClientRect();
  const note = dd.querySelector('[data-testid="refused-moves"]') as HTMLElement | null;
  const line = dd.querySelector('[data-testid="move-refusal"]') as HTMLElement | null;
  const inside = (r: DOMRect | undefined) => !r || (r.left >= box.left - 0.5 && r.right <= box.right + 0.5);
  return {
    noteText: note?.textContent ?? null,
    noteInside: inside(note?.getBoundingClientRect()),
    lineText: line?.textContent ?? null,
    lineInside: inside(line?.getBoundingClientRect()),
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 },
];

describe.skipIf(!browser)("Status menu line stays inside the panel (BOS-3158)", () => {
  for (const d of devices) {
    it(`${d.name}: the greyed-move note and the refusal sit in the Status row, no sideways scroll`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.noteText).toContain("Blocked is greyed out");
        expect(got.lineText).toContain("Watching is only for merged work");
        expect(got.noteInside).toBe(true);
        expect(got.lineInside).toBe(true);
        expect(got.docOverflow).toBeLessThanOrEqual(1);
      } finally {
        await page.close();
      }
    });
  }
});
