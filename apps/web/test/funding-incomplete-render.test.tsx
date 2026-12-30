import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { SourceCard } from "../src/pages/Funding";
import type { FundingStatus } from "../src/api";

// BOS-3540: a rendering check of the small print the funding card adds when OpenCode runs read low. OpenCode 1.x records
// only the last model call's tokens, so those runs (tokens and, for a tokens-priced source, cost) were counted from part of
// what they used. The card says so, once, from the first such run, and that those runs can't be corrected; when the runner
// moves to OpenCode 2.x the readings stop and the line goes. This renders the real SourceCard with the real styles.css in a
// headless browser at the owner's two devices (Safari 1550 wide, the Brave foldable 1667x724) and a 390 px phone, and
// checks geometry, not class names: the line sits inside the card, wraps rather than running off it, and the card never
// scrolls sideways. With no low run the line is absent.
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

/**
 * A Chromium browser, or a WebKit one for `engine: "webkit"`. WebKit is the engine Safari runs the page in (the website
 * rules ask for both at laptop and phone size). Both are skipped, not failed, where the engine isn't installed.
 */
async function launch(engine: "chromium" | "webkit" = "chromium"): Promise<Browser | null> {
  let pw: { chromium: { launch: (opts?: { executablePath?: string }) => Promise<Browser> }; webkit: { launch: () => Promise<Browser> } };
  try {
    pw = createRequire(import.meta.url)("playwright");
  } catch {
    return null;
  }
  if (engine === "webkit") {
    try {
      return await pw.webkit.launch();
    } catch {
      return null;
    }
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await pw.chromium.launch(executablePath ? { executablePath } : {});
    } catch {
      // try the next one
    }
  }
  return null;
}

const browser = await launch("chromium");
const webkit = await launch("webkit");
afterAll(async () => {
  await browser?.close();
  await webkit?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `funding-incomplete-${name}.png`) : null);

const day = (d: string, runs: number) => ({
  day: d,
  runs,
  tokens: { total: 1_500_000, input: 1_300_000, output: 200_000, cacheRead: 0, cacheWrite: 0 },
  inputTokens: 1_300_000,
  outputTokens: 200_000,
  costMicros: 500_000,
});

const base = {
  credit: null,
  quota: [],
  windowsSeen: [],
  forecasts: {},
  providerQuota: null,
  totalSpentMicros: 8_900_000,
  coverage: "boss_man_runs_only",
  timeZone: "UTC",
  unpricedRuns: { runs: 0, models: [], tokens: 0 },
  daily: ["2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"].map((d, i) => day(d, i + 1)),
  byCompany: [],
} as const;

// The live shape: a 7-day Ollama card whose OpenCode runs on this 1.x runner started reading low on 1 Dec.
const incomplete: FundingStatus = {
  ...base,
  source: { id: "s1", name: "Ollama", kind: "subscription", provider: "ollama" },
  incompleteSince: "2026-12-01T08:00:00.000Z",
  incompleteUntil: "2026-12-02T08:00:00.000Z",
} as unknown as FundingStatus;

// A 2.x runner counts every call: no line at all.
const complete: FundingStatus = {
  ...base,
  source: { id: "s1", name: "Ollama", kind: "subscription", provider: "ollama" },
  incompleteSince: null,
  incompleteUntil: null,
  titleCallLowSince: null,
  titleCallLowUntil: null,
  fallbackLowSince: null,
  fallbackLowUntil: null,
} as unknown as FundingStatus;

// BOS-4508: 1.x runs counted from OpenCode's own store: every model call is counted, only the title call is missing.
const titleLow: FundingStatus = {
  ...base,
  source: { id: "s1", name: "Ollama", kind: "subscription", provider: "ollama" },
  incompleteSince: null,
  incompleteUntil: null,
  titleCallLowSince: "2026-12-04T08:00:00.000Z",
  titleCallLowUntil: "2026-12-05T08:00:00.000Z",
} as unknown as FundingStatus;

// BOS-4618: 1.x run on a store-counting runner whose store read failed or had no starting reading, so it fell back to
// the reply's last-call figure and read low by more than the title call.
const fallbackLow: FundingStatus = {
  ...base,
  source: { id: "s1", name: "Ollama", kind: "subscription", provider: "ollama" },
  incompleteSince: null,
  incompleteUntil: null,
  titleCallLowSince: null,
  titleCallLowUntil: null,
  fallbackLowSince: "2026-12-04T08:00:00.000Z",
  fallbackLowUntil: "2026-12-05T08:00:00.000Z",
} as unknown as FundingStatus;

// BOS-4508 review: in the week of the switch both notes show, each bounded to the runs it is about.
const bothLow: FundingStatus = {
  ...base,
  source: { id: "s1", name: "Ollama", kind: "subscription", provider: "ollama" },
  incompleteSince: "2026-12-01T08:00:00.000Z",
  incompleteUntil: "2026-12-02T08:00:00.000Z",
  titleCallLowSince: "2026-12-04T08:00:00.000Z",
  titleCallLowUntil: "2026-12-05T08:00:00.000Z",
} as unknown as FundingStatus;

// BOS-4508 review: after a rollback the notes come in the other order: store-counted runs first, then last-call-only runs.
const bothLowRollback: FundingStatus = {
  ...base,
  source: { id: "s1", name: "Ollama", kind: "subscription", provider: "ollama" },
  titleCallLowSince: "2026-12-01T08:00:00.000Z",
  titleCallLowUntil: "2026-12-02T08:00:00.000Z",
  incompleteSince: "2026-12-04T08:00:00.000Z",
  incompleteUntil: "2026-12-05T08:00:00.000Z",
} as unknown as FundingStatus;

const page = (s: FundingStatus) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main style="max-width:1160px;margin:0 auto;padding:16px"><div data-card>${renderToStaticMarkup(<SourceCard s={s} />)}</div></main></body></html>`;

// Reads: the low-run line's text and where it sits, and any sideways scroll of the card.
const read = () => {
  const card = document.querySelector("[data-card] section.source-card") as HTMLElement;
  const cardBox = card.getBoundingClientRect();
  const line = [...card.querySelectorAll("span")].find((s) => (s.textContent ?? "").includes("read low")) as HTMLElement | null;
  const r = line?.getBoundingClientRect();
  const lowLines = [...card.querySelectorAll("span")]
    .filter((s) => (s.textContent ?? "").includes("read low"))
    .map((s) => {
      const box = s.getBoundingClientRect();
      return {
        text: s.textContent ?? "",
        visible: box.width > 0 && box.height > 0,
        inside: box.left >= cardBox.left - 0.5 && box.right <= cardBox.right + 0.5,
        height: box.height,
      };
    });
  return {
    text: card.innerText,
    lineText: line?.textContent ?? null,
    lineVisible: !!line && !!r && r.width > 0 && r.height > 0,
    inside: !!r && r.left >= cardBox.left - 0.5 && r.right <= cardBox.right + 0.5,
    height: r?.height ?? 0,
    lowLines,
    overflow: card.scrollWidth - card.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

// Chrome and Safari's engine (WebKit), each at the owner's laptop widths and a 390 px phone. Screenshots are named by
// engine, so the before/after shots attached to the ticket are told apart.
const engines: Array<{ name: "chrome" | "webkit"; browser: Browser | null }> = [
  { name: "chrome", browser },
  { name: "webkit", browser: webkit },
];

for (const { name: engine, browser: b } of engines) {
  describe.skipIf(!b)(`funding card's low-run small print in ${engine} (BOS-3540)`, () => {
    for (const d of devices) {
      it(`${d.name}: OpenCode runs on a 1.x runner say they read low, inside the card, never off its edge`, async () => {
        const p = await b!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
        try {
          await p.setContent(page(incomplete), { waitUntil: "load" });
          const got = await p.evaluate(read);
          expect(got.lineText).toContain("read low");
          expect(got.lineText).toMatch(/can't be corrected/);
          expect(got.lineVisible).toBe(true);
          expect(got.inside).toBe(true);
          expect(got.height).toBeGreaterThan(0);
          expect(got.overflow).toBeLessThanOrEqual(1);
          const path = await shotPath(`${engine}-${d.name}`);
          if (path) await p.screenshot({ path, fullPage: true });
        } finally {
          await p.close();
        }
      });

      it(`${d.name}: a store-counted 1.x run says it reads low only by one small title call per session`, async () => {
        const p = await b!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
        try {
          await p.setContent(page(titleLow), { waitUntil: "load" });
          const got = await p.evaluate(read);
          expect(got.lineText).toContain("title call");
          expect(got.lineText).toMatch(/normally read low only by that one small title call per session/);
          expect(got.lineText).toContain("are noted separately");
          expect(got.lineText).not.toContain("fell back to the last model call and reads lower still");
          expect(got.text).not.toContain("counts only the last model call");
          expect(got.lineVisible).toBe(true);
          expect(got.inside).toBe(true);
          expect(got.height).toBeGreaterThan(0);
          expect(got.overflow).toBeLessThanOrEqual(1);
          const path = await shotPath(`${engine}-${d.name}-title`);
          if (path) await p.screenshot({ path, fullPage: true });
        } finally {
          await p.close();
        }
      });

      it(`${d.name}: a fallback run says it read low by more than the one title call`, async () => {
        const p = await b!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
        try {
          await p.setContent(page(fallbackLow), { waitUntil: "load" });
          const got = await p.evaluate(read);
          expect(got.lineText).toContain("read low by more than the one title call");
          expect(got.lineText).toContain("fell back to the last model call");
          expect(got.lineText).toContain("cut off before its last turn was counted");
          expect(got.lineText).toContain("Their tokens and cost read low and");
          // BOS-4618: a fallback-only week makes the Ollama headline a lower bound, not an exact figure.
          expect(got.text).toContain("at least $8.90 spent (Boss Man counts low)");
          expect(got.text).not.toContain("$8.90 spent through Boss Man on Ollama Cloud");
          expect(got.text).not.toContain("recorded only the last model call");
          expect(got.lineVisible).toBe(true);
          expect(got.inside).toBe(true);
          expect(got.height).toBeGreaterThan(0);
          expect(got.overflow).toBeLessThanOrEqual(1);
          const path = await shotPath(`${engine}-${d.name}-fallback`);
          if (path) await p.screenshot({ path, fullPage: true });
        } finally {
          await p.close();
        }
      });

      for (const c of [
        { name: "week of the switch", s: bothLow, shot: "both" },
        { name: "rollback", s: bothLowRollback, shot: "both-rollback" },
      ]) {
        it(`${d.name}: ${c.name}: both notes show, each bounded to its own runs`, async () => {
          const p = await b!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
          try {
            await p.setContent(page(c.s), { waitUntil: "load" });
            const got = await p.evaluate(read);
            expect(got.lowLines).toHaveLength(2);
            expect(got.lowLines[0]!.text).toContain("the small call OpenCode makes to name a new session");
            expect(got.lowLines[0]!.text).toContain("recorded only the last model call");
            expect(got.lowLines[0]!.text).toContain("read low by more than the one title call");
            expect(got.lowLines[1]!.text).toContain("were counted from OpenCode's own session store");
            expect(got.lowLines[1]!.text).toContain("normally read low only by that one small title call per session");
            expect(got.lowLines[1]!.text).toContain("are noted separately");
            expect(got.text).not.toContain("counts only the last model call");
            const incompleteRange = /Some OpenCode 1\.x runs (.+?) recorded only the last model call/.exec(got.lowLines[0]!.text)?.[1] ?? "";
            const titleRange = /Some OpenCode 1\.x runs (.+?) were counted from OpenCode's own session store/.exec(got.lowLines[1]!.text)?.[1] ?? "";
            expect(incompleteRange, "the last-call note names a bounded range").toMatch(/^from .+ to .+$/);
            expect(titleRange, "the title-call note names a bounded range").toMatch(/^from .+ to .+$/);
            expect(incompleteRange, "the two notes cover different runs").not.toBe(titleRange);
            for (const line of got.lowLines) {
              expect(line.visible).toBe(true);
              expect(line.inside).toBe(true);
              expect(line.height).toBeGreaterThan(0);
            }
            expect(got.overflow).toBeLessThanOrEqual(1);
            const path = await shotPath(`${engine}-${d.name}-${c.shot}`);
            if (path) await p.screenshot({ path, fullPage: true });
          } finally {
            await p.close();
          }
        });
      }

      it(`${d.name}: on a 2.x runner the card says nothing about reading low`, async () => {
        const p = await b!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
        try {
          await p.setContent(page(complete), { waitUntil: "load" });
          const got = await p.evaluate(read);
          expect(got.lineText).toBeNull();
          expect(got.text).not.toContain("read low");
          expect(got.overflow).toBeLessThanOrEqual(1);
        } finally {
          await p.close();
        }
      });
    }
  });
}
