import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { GuideLink } from "../src/guide-links";
import { ReleaseNoticeBody, type ReleaseWatchView, type UpdaterProgress } from "../src/pages/settings/ReleaseNotice";
import { updatesImageLine } from "../src/pages/settings/System";

// BOS-2821 (F27): on an image install (the updater is present, no host deployer) the Updates panel shows the release notice
// and one plain line, with no host-deployer or scripts/update-runner.sh text. This renders that no-deployer block with the real
// styles.css in headless Chromium at the owner's two desktop widths and a 390 px phone, and checks the line is there, wraps
// inside the panel, causes no sideways scroll, and the guide link keeps its 44 px touch row. Skipped, not failed, where no
// browser is installed (same pattern as updates-failure-hold-render.test.tsx).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = { newPage: (opts?: { viewport?: { width: number; height: number }; hasTouch?: boolean; isMobile?: boolean }) => Promise<Page>; close: () => Promise<void> };

async function launch(): Promise<Browser | null> {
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
}

const browser = await launch();
afterAll(async () => {
  await browser?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;

const available = { version: "202611291200", url: "https://example.com/releases/tag/v202611291200", summary: "Faster checks and a clearer board.", publishedAt: "2026-11-29T12:00:00.000Z", prerelease: false };
const finishedText =
  'Updated to 202611291200. The 15-minute watch is over, and there is no switch back in the app. The previous version is kept stopped until the next update removes it. Returning to it means restoring a backup, which loses everything recorded since: see "Go back to an earlier version" in "Updating and backups".';
const failedText = "The database backup failed, so nothing was changed. Check the disk has free space, then try again.";

// The live states this ticket names: nothing new, a newer release on offer, the 15-minute watch, a failed update, and a finished
// update whose message no longer promises "ready to go back to".
const view = (availableRelease: boolean, updater: UpdaterProgress | null): Extract<ReleaseWatchView, { active: true }> => ({
  active: true,
  current: "202611280514",
  channel: "stable",
  enabled: true,
  ntfy: false,
  checkedAt: "2026-11-28T05:14:00.000Z",
  couldntCheck: false,
  available: availableRelease ? available : null,
  install: { linked: true, updater },
});

const states: Array<{ name: string; v: Extract<ReleaseWatchView, { active: true }> }> = [
  { name: "nothing-new", v: view(false, null) },
  { name: "release-available", v: view(true, null) },
  { name: "update-watch", v: view(false, { stage: "soaking", version: "202611291200", error: null, report: null }) },
  { name: "update-failed", v: view(false, { stage: "failed", version: "202611291200", error: { code: "backup_failed", message: failedText }, report: { level: "problem", text: failedText, acknowledged: false } }) },
  { name: "update-finished", v: view(false, { stage: "done", version: "202611291200", error: null, report: { level: "info", text: finishedText, acknowledged: false } }) },
];

// The same markup SelfDeploy renders for an image install with no host deployer (System.tsx), so geometry matches the app.
const pageHtml = (v: Extract<ReleaseWatchView, { active: true }>, opts: { runnerDrainKind?: "update" | "settings" | null; outdatedRunners?: number } = {}) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><section class="panel" id="deploy-h"><h3>Updates</h3>${renderToStaticMarkup(<ReleaseNoticeBody v={v} busy={false} set={() => {}} install={() => {}} dismiss={() => {}} />)}<p class="muted" style="font-size:14px" data-testid="updates-image-line">${updatesImageLine(v, opts)}</p>${!opts.runnerDrainKind && (opts.outdatedRunners ?? 0) > 0 ? `<div style="margin:8px 0"><button type="button" class="btn" data-testid="image-update-runners">Update runners</button></div>` : ""}<p style="font-size:14px">${renderToStaticMarkup(<GuideLink slug="how-updates-work">What happens in an update?</GuideLink>)}</p></section></main></body></html>`;

type Reading = { line: string | null; deployerWord: boolean; runnerScript: boolean; sideways: number; linkHref: string | null; text: string };

const read = () =>
  ({
    line: document.querySelector('[data-testid="updates-image-line"]')?.textContent ?? null,
    deployerWord: /host deployer|update-runner\.sh|finish runs first/.test(document.body.textContent ?? ""),
    runnerScript: /scripts\/update-runner\.sh/.test(document.body.textContent ?? ""),
    sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    linkHref: document.querySelector("a.guide-link")?.getAttribute("href") ?? null,
    text: document.body.textContent ?? "",
  }) as Reading;

const linkRow = () => document.querySelector("a.guide-link")!.getBoundingClientRect().height;

describe("Settings → Updates on an image install (BOS-2821, BOS-4811)", () => {
  for (const width of [1667, 1550, 380]) {
    for (const state of states) {
      it(`shows the plain line, no deployer words, and no sideways scroll at ${width} px (${state.name})`, async () => {
        if (!browser) return;
        const page = await browser.newPage({ viewport: { width, height: 900 } });
        await page.setContent(pageHtml(state.v), { waitUntil: "load" });
        const r = await page.evaluate(read);
        const asks = state.name !== "nothing-new" && state.name !== "update-finished";
        expect(r.line).toBe(`You run 202611280514. New releases appear here; ${asks ? "see the notice above for what to do now." : "nothing to do now."}`);
        expect(r.line).not.toContain("ready to go back to");
        if (state.name === "update-finished") expect(r.text).toContain("The 15-minute watch is over");
        if (state.name === "update-failed") {
          expect(r.text).toContain(failedText);
        }
        if (state.name === "update-watch") expect(r.text).toContain("It goes back to the old one by itself if anything looks wrong (about 15 minutes)");
        expect(r.deployerWord).toBe(false);
        expect(r.runnerScript).toBe(false);
        expect(r.sideways).toBeLessThanOrEqual(0);
        expect(r.linkHref).toMatch(/\/guides\/how-updates-work$/);
        if (scratch) await page.screenshot({ path: `${scratch}/bos4811-updates-${state.name}-${width}.png`, fullPage: true });
        await page.close();
      });
    }
  }

  it("keeps the guide link a 44 px row on a coarse pointer (phone)", async () => {
    if (!browser) return;
    const page = await browser.newPage({ viewport: { width: 380, height: 844 }, hasTouch: true, isMobile: true });
    await page.setContent(pageHtml(states[0]!.v), { waitUntil: "load" });
    const h = await page.evaluate(linkRow);
    expect(h).toBeGreaterThanOrEqual(44);
    await page.close();
  });

  it("never says 'nothing to do now' when runners are updating or still on an older version (BOS-5186)", async () => {
    const v = view(false, null);
    expect(updatesImageLine(v, { runnerDrainKind: "update", outdatedRunners: 1 })).toBe("You run 202611280514. Updating runners to the new version now.");
    expect(updatesImageLine(v, { runnerDrainKind: "settings", outdatedRunners: 0 })).toBe("You run 202611280514. Restarting runners with your new settings now.");
    expect(updatesImageLine(v, { runnerDrainKind: null, outdatedRunners: 1 })).toBe("You run 202611280514, but 1 runner is still on an older version.");
    expect(updatesImageLine(v, { runnerDrainKind: null, outdatedRunners: 2 })).toBe("You run 202611280514, but 2 runners are still on an older version.");
    expect(updatesImageLine(v, { runnerDrainKind: null, outdatedRunners: 0 })).toBe("You run 202611280514. New releases appear here; nothing to do now.");
    if (!browser) return;
    for (const width of [1667, 1550, 380]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await page.setContent(pageHtml(v, { outdatedRunners: 1 }), { waitUntil: "load" });
      const r = await page.evaluate(read);
      expect(r.line).toBe("You run 202611280514, but 1 runner is still on an older version.");
      expect(r.text).toContain("Update runners");
      expect(r.deployerWord).toBe(false);
      expect(r.sideways).toBeLessThanOrEqual(0);
      if (scratch) await page.screenshot({ path: `${scratch}/bos5186-updates-outdated-${width}.png`, fullPage: true });
      await page.close();
    }
  });
});
