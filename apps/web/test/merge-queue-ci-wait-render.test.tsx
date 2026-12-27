import { readdirSync, readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { DeviceReport } from "@boss-man/shared";
import { Running } from "../src/pages/MergeQueue";
import { launch, type Browser, type Page } from "./real-page";

// A rendering check of the Merges tab "Running now" head line with merges waiting on GitHub CI (BOS-3116).
// With every slot waiting on GitHub CI the running figure is 0; the head now names the waits beside it, so a
// line that is busy on GitHub does not look idle. This renders the real Running component with the real
// styles.css in a headless browser at the owner's recorded device profiles (device-profiles/*.json) and a
// phone width, and checks the line reads the waits, stays inside its section and stays a single line tall at
// the wide widths.
//
// The browser comes from the shared harness (real-page.ts), which launches playwright's chromium, so one cold
// start is paid in browser-setup's beforeAll hook rather than inside a test body. Skipped, not failed, where no
// browser is installed (CI's web-browser job fails on a skip).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

const browser: Browser | null = await launch();
afterAll(async () => {
  await browser?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `merge-queue-ci-wait-${name}.png`) : null);

// No running checks, twelve merges waiting on GitHub CI: plenty of digits so the longest figure is covered.
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(<Running rows={[]} slots={5} ciWaiting={12} />)}</main></body></html>`;

/** Read what the head line says and where it sits, from the rendered page. */
const read = () =>
  (() => {
    const section = document.querySelector("section") as HTMLElement;
    const el = section.querySelector(".mq-sec-head .muted") as HTMLElement;
    const r = el?.getBoundingClientRect();
    const box = section.getBoundingClientRect();
    return {
      text: el?.innerText ?? "",
      lineHeight: el ? parseFloat(getComputedStyle(el).lineHeight) || el.getBoundingClientRect().height : 0,
      height: el?.getBoundingClientRect().height ?? 0,
      inside: !r || (r.left >= box.left - 0.5 && r.right <= box.right + 0.5),
      overflow: section.scrollWidth - section.clientWidth,
    };
  })();

// The owner's recorded profiles (the same files the other layout tests read), then a phone width of our own.
const profiles = (() => {
  const dir = new URL("./device-profiles/", import.meta.url);
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => DeviceReport.parse(JSON.parse(readFileSync(new URL(f, dir), "utf8"))))
      .map((report) => {
        const r = report.readings.find((x) => x.afterScroll) ?? report.readings[0]!;
        return { name: report.label.replace(/[^a-z0-9]+/gi, "-").toLowerCase(), width: r.width, height: r.units?.dvh ?? r.height, deviceScaleFactor: r.pixelRatio, hasTouch: r.coarsePointer, isMobile: r.coarsePointer };
      });
  } catch {
    return [];
  }
})();

const devices = [...profiles, { name: "phone-390", width: 390, height: 844, deviceScaleFactor: 2, hasTouch: true, isMobile: true }];

describe.skipIf(!browser)("merge queue running head names GitHub CI waits in a real browser (BOS-3116)", () => {
  for (const d of devices) {
    it(`${d.name}: the head says 0 running and 12 waiting for GitHub CI, inside its box`, async () => {
      const page: Page = await browser!.newPage({ viewport: { width: d.width, height: d.height }, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.text).toContain("0 merge checks running · 12 waiting for GitHub CI");
        expect(got.inside).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(1);
        // At the two wide device widths the fact line is a single line; a phone wraps it.
        if (d.width >= 1550) expect(got.height).toBeLessThanOrEqual(got.lineHeight * 1.5);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
