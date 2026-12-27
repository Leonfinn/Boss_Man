import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { FundingField } from "../src/pages/Agents";

// A rendering check of "Paid from" following the model on the agent settings form (BOS-3335). The form's field is
// rendered with the real styles.css and read in a headless browser at the owner's devices (Safari 1550, the Brave
// foldable 1667×724) and a phone width, for the three states: one fitting source (a read-only line), several
// (a short list), and none (a plain refusal). It checks geometry — the line and the list sit inside the field, a
// long source name doesn't push the field past its container, and the field doesn't scroll sideways — not that
// classes exist. A screenshot per device goes to BOSSMAN_SCRATCH when set. Skipped, not failed, without a browser.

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
      /* try the next one */
    }
  }
  return null;
}

const browser = await launch();
afterAll(async () => {
  await browser?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = (name: string) => (scratch ? path.join(scratch, `agents-funding-pick-${name}.png`) : null);

const source = (id: string, name: string, provider: string, extra: object = {}) => ({ id, name, kind: "subscription", provider, monthlyGrantMicros: null, fallbackRank: null, ...extra });

const one = [source("s", "Synthetic", "synthetic"), source("c", "Claude Max", "anthropic")];
const several = [source("c2", "Claude Max 2", "anthropic", { fallbackRank: 2 }), source("c", "Claude Max", "anthropic", { fallbackRank: 1 })];
const longName = [source("c", "Claude Max — the team’s long-named primary account for all the work", "anthropic", { fallbackRank: 1 })];

const noop = () => {};
const field = (props: Parameters<typeof FundingField>[0]) => renderToStaticMarkup(<FundingField {...props} />);
const boxes = [
  `<div class="field" id="one">${field({ id: "f1", model: "synthetic/model-x", agentKind: "opencode", value: "", onChange: noop, sources: one, lists: null, before: "c" })}</div>`,
  `<div class="field" id="several">${field({ id: "f2", model: "claude-opus-4-5", agentKind: "claude", value: "", onChange: noop, sources: several, lists: null })}</div>`,
  `<div class="field" id="none">${field({ id: "f3", model: "synthetic/model-x", agentKind: "opencode", value: "", onChange: noop, sources: [source("c", "Claude Max", "anthropic")], lists: null })}</div>`,
  `<div class="field" id="long">${field({ id: "f4", model: "claude-opus-4-5", agentKind: "claude", value: "", onChange: noop, sources: longName, lists: null })}</div>`,
  // BOS-3586: a blank model (the harness's default) reads the account that can run the harness, not a refusal.
  `<div class="field" id="blank">${field({ id: "f5", model: "", agentKind: "claude", value: "", onChange: noop, sources: several, lists: null })}</div>`,
];
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><form style="max-width:520px;display:flex;flex-direction:column;gap:12px">${boxes.join("")}</form></main></body></html>`;

/** What the owner sees in each field, measured from the rendered page. */
const read = () =>
  ["one", "several", "none", "long", "blank"].map((id) => {
    const el = document.getElementById(id) as HTMLElement;
    const p = el.querySelector("p") as HTMLElement | null;
    const select = el.querySelector("select") as HTMLSelectElement | null;
    const small = el.querySelector("small") as HTMLElement | null;
    const box = el.getBoundingClientRect();
    const inside = (n: HTMLElement | null) => !n || (n.getBoundingClientRect().left >= box.left - 0.5 && n.getBoundingClientRect().right <= box.right + 0.5);
    return {
      id,
      text: el.innerText,
      readOnly: !!p && !select,
      isSelect: !!select,
      options: select ? [...select.options].map((o) => o.textContent) : [],
      smallLine: small?.innerText ?? null,
      inside: inside(p) && inside(select) && inside(small),
      overflow: el.scrollWidth - el.clientWidth,
    };
  });

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("paid from follows the model in a real browser (BOS-3335)", () => {
  for (const d of devices) {
    it(`${d.name}: one source is a line, several a short list, none a refusal; none runs off the field`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        const [oneGot, severalGot, noneGot, longGot, blankGot] = got;

        // One source can pay: a read-only line naming it, with the changed-from line.
        expect(oneGot!.readOnly).toBe(true);
        expect(oneGot!.isSelect).toBe(false);
        expect(oneGot!.text).toContain("Paid from changed: Claude Max → Synthetic.");

        // Several: a short list of only the fitting ones, in account order.
        expect(severalGot!.isSelect).toBe(true);
        expect(severalGot!.options).toEqual(["Claude Max", "Claude Max 2"]);

        // None: a plain refusal naming Settings → Funding.
        expect(noneGot!.text).toContain("No funding source can pay for this model");
        expect(noneGot!.text).toContain("Settings → Funding");

        // A blank model is the harness's default: it is a short list of the accounts that can run it, never a refusal.
        expect(blankGot!.isSelect).toBe(true);
        expect(blankGot!.options).toEqual(["Claude Max", "Claude Max 2"]);

        // A long source name stays a field that fits its container and doesn't scroll sideways.
        for (const g of got) {
          expect(g.inside, `${g.id} sits inside its field`).toBe(true);
          expect(g.overflow, `${g.id} doesn't scroll sideways`).toBeLessThanOrEqual(1);
        }
        const out = shotPath(d.name);
        if (out) await page.screenshot({ path: out, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
