// @vitest-environment node
// BOS-4244: the Credentials help for the Merge gate token (second account) now says GitHub's machine-account rules:
// the owner creates it, accepts the Terms, uses an email they read, keeps it to this one account, and writes in the
// profile who runs it. Rendered on the real page (the app's own Vite server and components), with the help picked for
// GIT_CI_TOKEN, in Chromium and WebKit at the owner's two screens and a phone, and checked for the text and that it
// fits the screen. Skipped, not failed, where a browser or Vite is not installed.
import path from "node:path";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi, type Browser } from "./real-page";

const chromium = await launch();
const server = chromium ? await startVite() : null;
const out = process.env.BOSSMAN_SCRATCH;

/** WebKit is the owner's Safari engine; also skipped where it is not installed. */
async function launchWebkit(): Promise<Browser | null> {
  let webkit: Browser;
  try {
    webkit = (createRequire(import.meta.url)("playwright") as { webkit: Browser }).webkit;
  } catch {
    return null;
  }
  try {
    return await (webkit as unknown as { launch: () => Promise<Browser> }).launch();
  } catch {
    return null;
  }
}
const webkit = server ? await launchWebkit() : null;

afterAll(async () => {
  await chromium?.close();
  await webkit?.close();
  await server?.close();
});

const PROFILES = [
  { name: "brave-1667", width: 1667, height: 724, touch: true, ratio: 3 },
  { name: "safari-1550", width: 1550, height: 1611, touch: false, ratio: 2 },
  { name: "phone-390", width: 390, height: 844, touch: true, ratio: 2 },
];

async function check(browser: Browser, engine: string, p: (typeof PROFILES)[number]) {
  const page = await browser.newPage({ viewport: { width: p.width, height: p.height }, deviceScaleFactor: p.ratio, hasTouch: p.touch, isMobile: p.touch });
  try {
    await stubApi(page, { ...API, "/api/companies/c1/grants": [], "/api/secrets": [] });
    await page.goto(`${server!.resolvedUrls.local[0]}#settings/c1/secrets`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    const kind = page.locator("#cred-kind");
    await kind.waitFor({ timeout: 30_000 });
    // The Merge gate token is the third kind (Claude, Git token, Merge gate token).
    const value = await kind.locator("option", { hasText: "Merge gate token (second account)" }).getAttribute("value");
    await kind.selectOption(value!);
    const help = page.locator("p.muted", { hasText: "one machine account in addition to your own free account" });
    await help.waitFor({ timeout: 15_000 });
    const text = await help.innerText();
    expect(text).toContain("one machine account in addition to your own free account");
    expect(text).toContain("accept the Terms for it");
    expect(text).toContain("an email address you read");
    expect(text).toContain("keep it for automated tasks only");
    expect(text).toContain("write in its profile that it is a machine account for this project and who runs it");
    expect(text).toContain("keep to this one");
    // Criterion 1: the help carries GitHub's Terms page as a link (the URL is in the text).
    expect(text).toContain("https://docs.github.com/en/site-policy/github-terms/github-terms-of-service");
    // The help fits the owner's screen without running off the side.
    const b = await help.boundingBox();
    expect(b).not.toBeNull();
    expect(b!.x).toBeGreaterThanOrEqual(0);
    expect(b!.x + b!.width).toBeLessThanOrEqual(p.width + 1);
    const scroll = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(scroll).toBeLessThanOrEqual(1);
    if (out) {
      mkdirSync(out, { recursive: true });
      await page.screenshot({ path: path.join(out, `credentials-ci-help-${engine}-${p.name}.png`), fullPage: true });
    }
  } finally {
    await page.close();
  }
}

describe.skipIf(!chromium || !server)("Credentials help for the Merge gate token says GitHub's machine-account rules (BOS-4244)", () => {
  for (const p of PROFILES) it(`Chromium ${p.name}: the help text is there and fits`, async () => check(chromium!, "chromium", p), 90_000);
});

describe.skipIf(!webkit || !server)("Credentials help for the Merge gate token says GitHub's machine-account rules in WebKit (BOS-4244)", () => {
  for (const p of PROFILES) it(`WebKit ${p.name}: the help text is there and fits`, async () => check(webkit!, "webkit", p), 90_000);
});
