// BOS-3726: the "A cheaper model for look-only wakes" table renders inside its card at the owner's desktop width (1550 px)
// and a 390 px phone, before (every kind on the agent's own model, the default) and after (one kind stepped down to a
// cheaper model). It must not run off the side; the model picker stays inside the column; and the stepped-down row shows
// the cheaper model. Screenshots go to the runner's kept scratch when it is set.
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Company } from "../src/api";
import { payableModels, WakeModelsTable, type WakeModelsView } from "../src/pages/settings/WakeModels";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = { newPage: (opts?: { viewport?: { width: number; height: number } }) => Promise<Page>; close: () => Promise<void> };

const launch = async (): Promise<Browser | null> => {
  let chromium: { launch: (opts?: { executablePath?: string; args?: string[] }) => Promise<Browser> };
  try {
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    return null;
  }
  const args = ["--no-sandbox", "--disable-dev-shm-usage"];
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch(executablePath ? { executablePath, args } : { args });
    } catch {
      // try the next one
    }
  }
  return null;
};

const browser = await launch();
afterAll(async () => {
  await browser?.close();
});

const out = process.env.BOSSMAN_SCRATCH;
const company: Company = { id: "c1", name: "Co", mission: null, paused: false, agents: [] };
const source = { id: "s1", name: "Claude Max", kind: "subscription", provider: "anthropic", providerLabel: "Anthropic" };
const models = { runner: { claude: [{ value: "sonnet" }, { value: "haiku" }, { value: "opus" }] }, byFundingSource: [{ fundingSourceId: "s1", models: [] as { value: string }[] }] };

const view = (stepped: boolean): WakeModelsView => ({
  harnessesInUse: ["claude"],
  fundingSources: [source],
  models,
  kinds: [
    { reason: "check due", choice: stepped ? { model: "haiku", provider: "anthropic", fundingSourceId: "s1" } : null, runs: 58, lookOnly: 50, lookOnlyShare: 0.86, costMicros: 12_400_000, looksLikeLookOnly: true },
    { reason: "nudge", choice: null, runs: 30, lookOnly: 10, lookOnlyShare: 0.33, costMicros: 8_200_000, looksLikeLookOnly: false },
    { reason: "review requested", choice: null, runs: 12, lookOnly: 3, lookOnlyShare: 0.25, costMicros: 5_100_000, looksLikeLookOnly: false },
    { reason: "message", choice: null, runs: 8, lookOnly: 6, lookOnlyShare: 0.75, costMicros: 900_000, looksLikeLookOnly: false },
    { reason: "wiki upkeep", choice: null, runs: 0, lookOnly: 0, lookOnlyShare: null, costMicros: 0, looksLikeLookOnly: false },
  ],
});

const pausedView = (): WakeModelsView => {
  const base = view(true);
  return {
    ...base,
    kinds: [
      { ...base.kinds[0]!, choicePaused: "paused for Dev until 2026-12-26 14:30 UTC after the last stepped-down run on this model failed" },
      ...base.kinds.slice(1),
    ],
  };
};

const pageHtml = (v: WakeModelsView) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div class="app"><main><section class="card" id="wake-models-h"><h2>A cheaper model for look-only wakes</h2>${renderToStaticMarkup(createElement(WakeModelsTable, { company, view: v }))}</section></main></div></body></html>`;

const read = () => {
  const table = document.querySelector('[data-testid="wake-models-table"]')!;
  const scroll = document.querySelector('[data-testid="wake-models-scroll"]') as HTMLElement;
  const card = table.closest("section")!;
  const selects = [...table.querySelectorAll("select")];
  const cardBox = card.getBoundingClientRect();
  const scrollBox = scroll.getBoundingClientRect();
  const selectBoxes = selects.map((s) => s.getBoundingClientRect());
  return {
    selectCount: selects.length,
    firstValue: (selects[0] as HTMLSelectElement | undefined)?.value ?? null,
    firstText: (selects[0] as HTMLSelectElement | undefined)?.selectedOptions[0]?.textContent ?? null,
    // The scroll wrapper stays inside the card: on a narrow phone the wide table scrolls inside it, never pushing the page.
    wrapperInsideCard: scrollBox.left >= cardBox.left - 1 && scrollBox.right <= cardBox.right + 1,
    // The picker itself stays inside the card and is wide enough to read the chosen model and its paying account on a phone.
    minSelectWidth: Math.min(...selectBoxes.map((b) => b.width)),
    selectsInsideCard: selectBoxes.every((b) => b.left >= cardBox.left - 1 && b.right <= cardBox.right + 1),
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

describe("the wake model picker offers only payable models (BOS-3726)", () => {
  it("shows a saved choice that no longer applies as saved, not in use, and why", () => {
    const base = view(true);
    const bad: WakeModelsView = {
      ...base,
      kinds: [{ ...base.kinds[0]!, choice: { model: "haiku", provider: "anthropic", fundingSourceId: "s9" }, choiceProblem: "its funding source was removed" }, ...base.kinds.slice(1)],
    };
    const html = renderToStaticMarkup(createElement(WakeModelsTable, { company, view: bad }));
    expect(html).toContain("Saved, not in use: its funding source was removed.");
    expect(html).toContain("saved, not in use: its funding source was removed");
  });

  it("names which agents a cheap model is paused for and until when, without saying it is not in use", () => {
    const base = view(true);
    const paused: WakeModelsView = {
      ...base,
      kinds: [
        {
          ...base.kinds[0]!,
          choicePaused: "paused for Dev until 2026-12-26 14:30 UTC after the last stepped-down run on this model failed",
        },
        ...base.kinds.slice(1),
      ],
    };
    const html = renderToStaticMarkup(createElement(WakeModelsTable, { company, view: paused }));
    expect(html).toContain("Paused for Dev until 2026-12-26 14:30 UTC after the last stepped-down run on this model failed.");
    expect(html).not.toContain("Saved, not in use");
  });

  it("names a merge queue stall wake in plain words, not its stored reason (BOS-4118)", () => {
    const stalled: WakeModelsView = {
      ...view(false),
      kinds: [{ reason: "merge queue stalled", choice: null, runs: 2, lookOnly: 0, lookOnlyShare: 0, costMicros: 0, looksLikeLookOnly: false }],
    };
    const html = renderToStaticMarkup(createElement(WakeModelsTable, { company, view: stalled }));
    expect(html).toContain("Merging stalled");
    expect(html).toContain('aria-label="Model for Merging stalled"');
    expect(html).not.toContain("merge queue stalled");
  });

  it("does not offer a model on a funding source that can't pay for it", () => {
    const openai = { id: "s2", name: "OpenAI", kind: "api_payg", provider: "openai", providerLabel: "OpenAI" };
    const got = payableModels({
      harnessesInUse: ["claude"],
      fundingSources: [source, openai],
      models: {
        runner: { claude: [{ value: "haiku" }, { value: "gpt-5" }] },
        byFundingSource: [{ fundingSourceId: "s2", models: [{ value: "gpt-5" }] }],
      },
    });
    expect(got.map((p) => `${p.choice.fundingSourceId}|${p.choice.model}`)).toContain("s1|haiku");
    // Neither source can pay for the other's model, and Claude Code can't run on OpenAI at all.
    expect(got.some((p) => p.choice.model === "haiku" && p.choice.fundingSourceId === "s2")).toBe(false);
    expect(got.some((p) => p.choice.model === "gpt-5" && p.choice.fundingSourceId === "s1")).toBe(false);
    expect(got.some((p) => p.choice.model === "gpt-5" && p.choice.fundingSourceId === "s2")).toBe(false);
  });
});

describe.skipIf(!browser)("the look-only wake model table renders at the owner's widths (BOS-3726)", () => {
  for (const w of [
    { name: "desk-1550", width: 1550, height: 1200 },
    { name: "phone-390", width: 390, height: 844 },
  ]) {
    for (const stepped of [false, true]) {
      it(`${w.name} ${stepped ? "after: one kind stepped down to a cheaper model" : "before: every kind on the agent's own model"}`, async () => {
        const page = await browser!.newPage({ viewport: { width: w.width, height: w.height } });
        try {
          await page.setContent(pageHtml(view(stepped)), { waitUntil: "load" });
          const got = await page.evaluate(read);
          // Every wake kind gets its own model picker, and none runs off the side on either screen.
          expect(got.selectCount).toBe(5);
          expect(got.wrapperInsideCard).toBe(true);
          expect(got.selectsInsideCard).toBe(true);
          expect(got.minSelectWidth).toBeGreaterThanOrEqual(200);
          expect(got.pageOverflow).toBeLessThanOrEqual(0);
          if (stepped) {
            // The stepped-down kind shows the cheaper model; the rest keep the default (no model chosen).
            expect(got.firstValue).toBe("s1|haiku");
            expect(got.firstText).toContain("haiku");
          } else {
            expect(got.firstValue).toBe("");
          }
          if (out) {
            mkdirSync(out, { recursive: true });
            await page.screenshot({ path: path.join(out, `bos-3726-${w.name}-${stepped ? "after" : "before"}.png`), fullPage: true });
          }
        } finally {
          await page.close();
        }
      });
    }
    it(`${w.name} paused: a cheap model paused for one agent names it and when it is tried again`, async () => {
      const page = await browser!.newPage({ viewport: { width: w.width, height: w.height } });
      try {
        await page.setContent(pageHtml(pausedView()), { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.selectCount).toBe(5);
        expect(got.wrapperInsideCard).toBe(true);
        expect(got.selectsInsideCard).toBe(true);
        expect(got.pageOverflow).toBeLessThanOrEqual(0);
        expect(got.firstValue).toBe("s1|haiku");
        if (out) {
          mkdirSync(out, { recursive: true });
          await page.screenshot({ path: path.join(out, `bos-3726-${w.name}-paused.png`), fullPage: true });
        }
      } finally {
        await page.close();
      }
    });
  }
});
