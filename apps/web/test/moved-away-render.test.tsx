import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { RoleFact, ServerCopies } from "../src/pages/settings/ThisHost";

// BOS-4041: Settings → Server shows when this copy is held back on purpose because it was moved to another machine,
// and how to lift it. The real RoleFact is rendered with the real styles.css in a headless browser at the owner's two
// devices and a phone width: the words must be on screen and nothing may run off the box.
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>;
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

const scratch = process.env.BOSSMAN_SCRATCH;
const reason =
  'this copy was moved away on 2026-12-09 and stays on standby on purpose, so no agents, merges or runners start from it. Only if you are rolling the move back to this machine: run the "Clearing the mark" command in the move guide (docs/21-move-to-new-host.md) on this machine';
const page = (inner: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><section class="card"><dl class="facts" data-testid="server-role">${inner}</dl></section></main></body></html>`;
const held = page(renderToStaticMarkup(<RoleFact role="standby" standbyReason={reason} />));
const plainStandby = page(renderToStaticMarkup(<RoleFact role="standby" standbyReason={null} />));

const read = () => {
  const dl = document.querySelector('[data-testid="server-role"]') as HTMLElement;
  const note = document.querySelector('[data-testid="moved-away-note"]') as HTMLElement | null;
  const dd = dl.querySelector("dd") as HTMLElement;
  const r = (e: Element) => e.getBoundingClientRect();
  return {
    text: dl.innerText,
    note: note?.innerText ?? null,
    ddOverflow: dd.scrollWidth - dd.clientWidth,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    noteInsideBox: note ? r(note).left >= r(dd).left - 0.5 && r(note).right <= r(dd).right + 0.5 && r(note).bottom <= r(dd).bottom + 0.5 : null,
    noteHeight: note ? r(note).height : 0,
  };
};

describe.skipIf(!browser)("Settings → Server: a copy held back after a move, in a real browser (BOS-4041)", () => {
  for (const dev of [
    { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
    { name: "brave-1667", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3 },
    { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 },
  ]) {
    it(`${dev.name}: says it is held on purpose and how to lift it, inside the box`, async () => {
      const p = await browser!.newPage({ viewport: dev.viewport, deviceScaleFactor: dev.deviceScaleFactor });
      try {
        await p.setContent(held, { waitUntil: "load" });
        const got = await p.evaluate(read);
        expect(got.text).toContain("Held back on purpose: this copy was moved to another machine");
        expect(got.text).not.toContain("another copy is in charge");
        expect(got.note).toContain("This copy was moved away on 2026-12-09");
        expect(got.note).toContain('"Clearing the mark" command in the move guide');
        expect(got.noteHeight).toBeGreaterThan(0);
        expect(got.noteInsideBox).toBe(true);
        expect(got.ddOverflow).toBeLessThanOrEqual(1);
        expect(got.pageOverflow).toBeLessThanOrEqual(1);
        if (scratch) await p.screenshot({ path: `${scratch}/moved-away-${dev.name}.png`, fullPage: true });
      } finally {
        await p.close();
      }
    });
  }

  // Two server copies (blue/green): the rows and the note must agree with the Role row, not call the held copy a spare.
  const colours = (self: "blue" | "green") => [
    { colour: "blue" as const, up: self === "blue", role: self === "blue" ? "standby" : null, commit: self === "blue" ? "abcdef0123" : null, startedAt: self === "blue" ? "2026-12-09T10:00:00Z" : null },
    { colour: "green" as const, up: self === "green", role: self === "green" ? "standby" : null, commit: self === "green" ? "abcdef0123" : null, startedAt: self === "green" ? "2026-12-09T10:00:00Z" : null },
  ];
  const copies = (movedAway: boolean) => page(renderToStaticMarkup(<><RoleFact role="standby" standbyReason={movedAway ? reason : null} /><ServerCopies b={{ enabled: true, self: "green", colours: colours("green") }} movedAway={movedAway} /></>));
  const readCopies = () => {
    const dl = document.querySelector('[data-testid="server-role"]') as HTMLElement;
    const note = document.querySelector('[data-testid="copy-down-note"]') as HTMLElement;
    const r = (e: Element) => e.getBoundingClientRect();
    return { text: dl.innerText, note: note.innerText, noteInside: r(note).right <= r(dl).right + 0.5 && r(note).height > 0, pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  };

  for (const dev of [
    { name: "safari-1550", viewport: { width: 1550, height: 1611 } },
    { name: "brave-1667", viewport: { width: 1667, height: 724 } },
    { name: "phone-390", viewport: { width: 390, height: 844 } },
  ]) {
    it(`${dev.name}: with two copies, a held copy is not called a spare and the note agrees with the Role row`, async () => {
      const p = await browser!.newPage({ viewport: dev.viewport, deviceScaleFactor: 2 });
      try {
        await p.setContent(copies(true), { waitUntil: "load" });
        const got = await p.evaluate(readCopies);
        expect(got.text).toContain("Held back on purpose: this copy was moved to another machine");
        expect(got.text).toContain("Moved-away copy");
        expect(got.text).not.toContain("Spare copy");
        expect(got.text).not.toContain("ready for an update");
        expect(got.text).toContain("This page comes from the moved-away copy");
        expect(got.text).not.toContain("from the live copy");
        expect(got.note).toContain("held back on purpose");
        expect(got.note).toContain('"Clearing the mark" in the move guide');
        expect(got.note).not.toContain("Start the live copy on the host");
        expect(got.noteInside).toBe(true);
        expect(got.pageOverflow).toBeLessThanOrEqual(1);
        if (scratch) {
          await p.screenshot({ path: `${scratch}/moved-away-two-copies-${dev.name}.png`, fullPage: true });
          // "Before" for the ticket: the Role row held, the copy rows not told (what the panel showed without the movedAway prop).
          const before = page(renderToStaticMarkup(<><RoleFact role="standby" standbyReason={reason} /><ServerCopies b={{ enabled: true, self: "green", colours: colours("green") }} movedAway={false} /></>));
          await p.setContent(before, { waitUntil: "load" });
          await p.screenshot({ path: `${scratch}/moved-away-two-copies-before-${dev.name}.png`, fullPage: true });
        }
      } finally {
        await p.close();
      }
    });
  }

  it("with two copies, an ordinary standby copy keeps the spare-copy rows and the old note", async () => {
    const p = await browser!.newPage({ viewport: { width: 1550, height: 900 } });
    try {
      await p.setContent(copies(false), { waitUntil: "load" });
      const got = await p.evaluate(readCopies);
      expect(got.text).toContain("Spare copy");
      expect(got.text).not.toContain("Moved-away copy");
      expect(got.text).toContain("This page comes from the live copy");
      expect(got.note).toContain("Start the live copy on the host");
    } finally {
      await p.close();
    }
  });

  it("an ordinary standby copy keeps the old wording and shows no note", async () => {
    const p = await browser!.newPage({ viewport: { width: 1550, height: 900 } });
    try {
      await p.setContent(plainStandby, { waitUntil: "load" });
      const got = await p.evaluate(read);
      expect(got.text).toContain("Standing by: another copy is in charge");
      expect(got.note).toBeNull();
    } finally {
      await p.close();
    }
  });
});

// BOS-4811: after a finished update the old copy is stopped. The note must not contradict the finished message by saying there is
// "nothing to switch back to"; it says what is true and where the way back is.
describe.skipIf(!browser)("Settings → Server: one copy stopped after a finished update (BOS-4811)", () => {
  const readNote = () => {
    const dl = document.querySelector('[data-testid="server-role"]') as HTMLElement;
    const note = document.querySelector('[data-testid="copy-down-note"]') as HTMLElement;
    const link = note.querySelector("a") as HTMLAnchorElement | null;
    const r = (e: Element) => e.getBoundingClientRect();
    return { text: dl.innerText, note: note.innerText, linkHref: link?.getAttribute("href") ?? null, noteInside: r(note).right <= r(dl).right + 0.5 && r(note).height > 0, pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  };
  const afterUpdate = page(
    renderToStaticMarkup(
      <>
        <RoleFact role="leader" />
        <ServerCopies
          b={{
            enabled: true,
            self: "blue",
            colours: [
              { colour: "blue", up: true, role: "leader", commit: "abcdef0123", startedAt: "2026-12-25T10:00:00Z" },
              { colour: "green", up: false, role: "standby", commit: null, startedAt: null },
            ],
          }}
          movedAway={false}
        />
      </>,
    ),
  );
  for (const dev of [
    { name: "safari-1550", viewport: { width: 1550, height: 1611 } },
    { name: "brave-1667", viewport: { width: 1667, height: 724 } },
    { name: "phone-380", viewport: { width: 380, height: 844 } },
  ]) {
    it(`${dev.name}: the note agrees with the finished message and the public guide, inside the box`, async () => {
      const p = await browser!.newPage({ viewport: dev.viewport, deviceScaleFactor: 2 });
      try {
        await p.setContent(afterUpdate, { waitUntil: "load" });
        const got = await p.evaluate(readNote);
        expect(got.note).toMatch(/^One of the two server copies is not running/);
        expect(got.note).toContain("previous version is stopped on purpose and replaced at the next update");
        expect(got.note).toContain("15-minute watch");
        expect(got.note).toContain("no switch back in the app");
        expect(got.note).toContain("To return to an earlier version, see Go back to an earlier version");
        expect(got.note).toContain("in Updating and backups.");
        expect(got.linkHref).toMatch(/\/guides\/updates-and-backups#go-back-to-an-earlier-version$/);
        expect(got.note).not.toContain("install guide you followed");
        expect(got.note).not.toContain("nothing to switch back to");
        expect(got.note).not.toContain("ready to go back to");
        expect(got.noteInside).toBe(true);
        expect(got.pageOverflow).toBeLessThanOrEqual(1);
        if (scratch) await p.screenshot({ path: `${scratch}/bos4811-server-note-${dev.name}.png`, fullPage: true });
      } finally {
        await p.close();
      }
    });
  }
});
