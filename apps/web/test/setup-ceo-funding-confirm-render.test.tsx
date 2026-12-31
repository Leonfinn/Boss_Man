import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { PaygConfirm } from "../src/pages/Setup";
import { contentEdgeProblems } from "./content-edge";

// BOS-4861: the plan-to-pay-as-you-go confirmation drawn with the real styles.css in Chromium and Safari's engine
// (WebKit), at the owner's device widths (Safari 1550, Brave 1667) and a 390 px phone. It checks the plain words,
// both choices and a long account name stay inside the card's padding and the buttons inside the field, with no
// sideways scroll. A screenshot per engine and device goes to BOSSMAN_SCRATCH when set. Skipped, not failed, where
// an engine isn't installed.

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
type Launcher = { launch: (opts?: { executablePath?: string; args?: string[] }) => Promise<Browser> };

async function launch(name: "chromium" | "webkit"): Promise<Browser | null> {
  let launcher: Launcher;
  try {
    launcher = (createRequire(import.meta.url)("playwright") as Record<string, Launcher>)[name]!;
  } catch {
    return null;
  }
  const chromiumArgs = ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"];
  const paths: (string | undefined)[] = name === "chromium" ? ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined] : [undefined];
  for (const executablePath of paths) {
    try {
      return await launcher.launch(name === "chromium" ? { ...(executablePath ? { executablePath } : {}), args: chromiumArgs } : undefined);
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

const browsers = {
  chromium: await launch("chromium"),
  webkit: await launch("webkit"),
};
afterAll(async () => {
  await browsers.chromium?.close();
  await browsers.webkit?.close();
});

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const pageHtml = (toName: string, fromName: string | null) => {
  const confirm = renderToStaticMarkup(<PaygConfirm toName={toName} fromName={fromName} onConfirm={() => undefined} onLeave={() => undefined} />);
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div class="app"><main class="main"><section class="card" style="max-width:720px;display:flex;flex-direction:column;gap:14px"><div class="field" style="max-width:420px"><label for="pick">The CEO runs on</label><select id="pick"><option>${fromName ?? "Not set"}</option><option selected>${toName || "this account"}</option></select>${confirm}</div></section></main></div></body></html>`;
};

// Normal names, no plan name to show (after "Not set", BOS-4861 review), a missing account name, and a stated long free-text fixture.
const cases: Array<{ name: string; toName: string; fromName: string | null }> = [
  { name: "default", toName: "Anthropic API key", fromName: "Claude Max" },
  { name: "no-plan", toName: "Anthropic API key", fromName: null },
  { name: "no-name", toName: "", fromName: null },
  { name: "long", toName: `Paid per use account ${"x".repeat(60)} Ltd.`, fromName: "Claude Max plan shared across the whole team with a long descriptive name" },
];

const scratch = process.env.BOSSMAN_SCRATCH;
const devices = [
  { name: "safari-1550", width: 1550, height: 1611, ratio: 2, touch: false },
  { name: "brave-foldable-1667x724", width: 1667, height: 724, ratio: 3, touch: true },
  { name: "phone-390", width: 390, height: 844, ratio: 2, touch: true },
];

for (const engine of ["chromium", "webkit"] as const) {
  describe.skipIf(!browsers[engine])(`the plan-to-pay-as-you-go confirmation renders (BOS-4861, ${engine})`, () => {
    for (const d of devices) {
      it(`shows the plain words and both choices inside the page at ${d.width}px`, async () => {
        const page = await browsers[engine]!.newPage({ viewport: { width: d.width, height: d.height }, deviceScaleFactor: d.ratio, hasTouch: d.touch, isMobile: d.touch });
        try {
          for (const c of cases) {
            await page.setContent(pageHtml(c.toName, c.fromName), { waitUntil: "load" });
            expect(await page.evaluate(() => window.innerWidth)).toBe(d.width);
            const m = await page.evaluate(() => {
              const block = document.querySelector<HTMLElement>("[data-testid='setup-ceo-funding-confirm']")!;
              const field = block.closest<HTMLElement>(".field")!;
              const buttons = Array.from(block.querySelectorAll<HTMLButtonElement>("button"));
              const box = block.getBoundingClientRect();
              const fieldBox = field.getBoundingClientRect();
              return {
                text: block.innerText,
                label: block.getAttribute("aria-label"),
                buttons: buttons.map((b) => b.textContent ?? ""),
                buttonBoxes: buttons.map((b) => {
                  const r = b.getBoundingClientRect();
                  return { width: Math.round(r.width), height: Math.round(r.height), left: r.left, right: r.right, over: b.scrollWidth - b.clientWidth };
                }),
                left: box.left,
                right: box.right,
                fieldLeft: fieldBox.left,
                fieldRight: fieldBox.right,
                scrolls: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
              };
            });
            const name = c.toName.trim();
            const first = name
              ? `${name} is pay as you go, not a fixed monthly plan: the more your CEO works, the more you pay.`
              : "This account is pay as you go, not a fixed monthly plan: the more your CEO works, the more you pay.";
            const second = c.fromName ? `Your CEO stays on ${c.fromName} unless you confirm.` : "Nothing changes unless you confirm.";
            expect(m.text).toContain(first);
            expect(m.text).toContain(second);
            expect(m.label).toBe("Confirm a pay-as-you-go account");
            const confirmLabel = name ? `Confirm and use ${name}` : "Confirm and use this account";
            const leaveLabel = c.fromName ? `Leave the CEO on ${c.fromName}` : name ? `Don't use ${name}` : "Don't use this account";
            expect(m.buttons).toEqual([confirmLabel, leaveLabel]);
            expect(m.buttons).toHaveLength(2);
            // The block and both choices stay inside the field and the page, and no button is cut off.
            for (const b of m.buttonBoxes) {
              expect(b.width).toBeGreaterThan(0);
              expect(b.left).toBeGreaterThanOrEqual(Math.min(m.fieldLeft, m.left) - 1);
              expect(b.right).toBeLessThanOrEqual(Math.min(m.fieldRight, m.right) + 1);
              expect(b.over).toBeLessThanOrEqual(1);
            }
            expect(m.right).toBeLessThanOrEqual(d.width + 1);
            expect(m.scrolls).toBe(false);
            // The text also stays inside the card's padding, not just its border (BOS-3552; docs/28).
            expect(await page.evaluate(contentEdgeProblems, { boxSelector: ".card" })).toEqual([]);
            if (scratch && (c.name === "default" || c.name === "no-plan")) await page.screenshot({ path: path.join(scratch, `setup-ceo-funding-confirm-${c.name}-${engine}-${d.width}.png`), fullPage: true });
          }
        } finally {
          await page.close();
        }
      });
    }
  });
}
