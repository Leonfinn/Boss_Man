import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Page } from "./real-page";

// A rendering check of the Merge history controls while new figures load (BOS-3840), on the real page (BOS-962).
// Before the fix, pressing "30 days" with the keyboard swapped the whole page for the loading text: the period
// buttons vanished and focus dropped to the top. Now the controls stay on screen and the last figures stay put
// while the new period's load, so a keyboard press keeps its focus on the pressed button. This mounts the real app
// in Chromium, presses "30 days" with Enter, and checks the button keeps focus, the buttons stay on screen one line
// tall inside the bar, the loader/updating mark sits below them, and it writes the before/after screenshot pair.
// Skipped, not failed, where no browser or Vite is installed (the runner and CI have both).

const browser = await launch();
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const stylesCss = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const dir = process.env.BOSSMAN_SCRATCH;

// Made-up merge history, like the page's own test data. The 30-day answer is held open so the loading state is
// visible when the check reads the page.
const row = (n: number, result: string, bounces: number) => ({
  ticketId: `t${n}`, ref: `APP-${900 + n}`, title: `Example ticket ${n}`, result, queuedAt: "2026-11-20T10:00:00.000Z",
  endedAt: "2026-11-20T10:30:00.000Z", totalMs: result === "landed" ? 1_800_000 : null, slotWaitMs: 300_000, checkMs: 600_000,
  ranOn: "worker-a", ciWaitMs: null, bounceReason: null, firstFailingLine: null, bounces,
});
const history = (days: number) => ({
  days,
  perDay: [{ day: "2026-11-20", landed: 3, bounced: 1, medianMs: 1_800_000 }],
  rows: [row(1, "landed", 0), row(2, "bounced", 2), row(3, "cancelled", 0)],
});

async function open(width: number, height: number, touch: boolean): Promise<Page> {
  const page = (await browser!.newPage({ viewport: { width, height }, deviceScaleFactor: touch ? 3 : 1, hasTouch: touch, isMobile: touch })) as Page;
  await stubApi(page, API);
  // Answer the 14-day figure at once; hold the 30-day answer until the test lets it go, so the loading state is readable.
  // Registered after stubApi so this route is tried first (Playwright runs the newest route first).
  await page.route("**/api/companies/c1/merge-history**", (route: any) => {
    const days = Number(new URL(route.request().url()).searchParams.get("days") ?? 14);
    if (days !== 30) return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(history(days)) });
    return (async () => {
      await new Promise((r) => setTimeout(r, 1500)); // test-lines-ok: this delay IS the loading state under test, not a wait for a result
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(history(30)) }).catch(() => {});
    })();
  });
  await page.goto(`${server!.resolvedUrls.local[0]}#merge-history/c1`, { waitUntil: "networkidle" });
  await page.waitForSelector("table td a", { timeout: 15_000 }).catch(async (e: Error) => {
    throw new Error(`${e.message}\nPage text: ${(await page.evaluate(() => document.body.innerText)).slice(0, 500)}`);
  });
  return page;
}

/** What the owner sees of the filter bar, read from the live page after pressing "30 days". */
const read = () => {
  const bar = document.querySelector(".filters") as HTMLElement | null;
  const group = bar?.querySelector('[role="group"][aria-label="Period"]') as HTMLElement | null;
  const buttons = [...(group?.querySelectorAll("button") ?? [])].map((b) => {
    const r = b.getBoundingClientRect();
    return { text: (b as HTMLElement).innerText, left: r.left, right: r.right, height: r.height, width: r.width };
  });
  const barRect = bar?.getBoundingClientRect();
  const mark = (document.querySelector('.loader, [role="status"]') as HTMLElement | null)?.getBoundingClientRect() ?? null;
  const active = document.activeElement as HTMLElement | null;
  return {
    buttons,
    focused: active?.innerText ?? "",
    pressed: active?.getAttribute("aria-pressed") ?? null,
    barOverflow: bar ? bar.scrollWidth - bar.clientWidth : 0,
    loaderBelow: !!barRect && !!mark ? mark.top >= barRect.bottom - 0.5 : false,
    viewWidth: document.documentElement.clientWidth,
    // The last figures are still on screen while the 30-day answer is out.
    rowsKept: !!document.querySelector("table td a"),
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, touch: false },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, touch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, touch: true },
];

describe.skipIf(!browser || !server)("merge history controls while the figures load (BOS-3840, real page)", () => {
  it("the stylesheet lets the filter bar wrap so it stays on screen on a phone", () => {
    expect(stylesCss).toMatch(/\.filters \{[^}]*flex-wrap: wrap/);
  });

  for (const d of devices) {
    it(`${d.name}: pressing "30 days" keeps focus on it, the buttons stay on screen above the loading mark`, async () => {
      const page = await open(d.viewport.width, d.viewport.height, d.touch);
      try {
        if (dir) {
          mkdirSync(dir, { recursive: true });
          await page.screenshot({ path: path.join(dir, `bos-3840-before-${d.name}.png`), fullPage: true });
        }
        // Focus and press "30 days" with the keyboard, as the person would.
        await page.getByRole("button", { name: "30 days" }).focus();
        await page.keyboard.press("Enter");
        // Wait for the pending state to paint (the 30-day answer is held 1.5 s, so the status is up while we read).
        await page.waitForFunction(() => {
          const s = document.querySelector('[role="status"]') as HTMLElement | null;
          return !!document.querySelector("table td a") && !!s && /Updating to the last 30 days/.test(s.innerText);
        }, undefined, { timeout: 15_000 });
        const got = await page.evaluate(read);

        expect(got.buttons.map((b: { text: string }) => b.text)).toEqual(["7 days", "14 days", "30 days"]);
        expect(got.focused).toBe("30 days");
        expect(got.pressed).toBe("true");
        expect(got.rowsKept, "the last figures stay on screen while the new period loads").toBe(true);
        for (const b of got.buttons) {
          expect(b.width).toBeGreaterThan(0);
          expect(b.height).toBeGreaterThan(0);
          expect(b.left).toBeGreaterThanOrEqual(0);
          expect(b.right).toBeLessThanOrEqual(got.viewWidth + 0.5);
        }
        expect(got.loaderBelow).toBe(true);
        expect(got.barOverflow).toBeLessThanOrEqual(1);
        if (dir) {
          mkdirSync(dir, { recursive: true });
          await page.screenshot({ path: path.join(dir, `bos-3840-after-${d.name}.png`), fullPage: true });
        }
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
