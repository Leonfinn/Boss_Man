// @vitest-environment node
// BOS-3843: in WebKit (Safari's engine) a date box's focus sits on its inner segment, so the field never matches
// :focus-visible and the focus-ring rule in styles.css did not apply: tabbing to Chat's "Go to date" or a Roadmap
// milestone date showed no outline, while Chromium and Firefox drew the 2px ring. This is a real-browser check of
// the real styles.css, not a CSS-text one: the focused date box's ring is read back from the screenshot's pixels,
// so a rule that matches but paints nothing would still fail. In Chromium, where it runs, the ring must be the
// one it already had, and the box's footprint must be unchanged. Skipped, not failed, where a browser is missing.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

// Where a browser is promised, a missing one must fail rather than skip: the merge gate (BOSSMAN_MERGE_CHECK, whose
// worker image installs WebKit and a Chromium) and the CI web-browser job (BOSSMAN_REQUIRE_BROWSER=1, whose "Playwright,
// a Chromium and WebKit" step installs both from the pinned PLAYWRIGHT_VERSION, BOS-3843) run it strictly. On a bare
// dev machine a missing browser skips instead. CI never installs Firefox, so a Firefox test registered there would
// skip and the job's "none skipped" step would fail (BOS-3843): Firefox is only registered where it launches.
const strict = Boolean(process.env.BOSSMAN_MERGE_CHECK || process.env.BOSSMAN_REQUIRE_BROWSER);

// The ring's colour in styles.css: --accent-dark (#4b67c9).
const RING = [75, 103, 201] as const;

// Chat's "Go to date" field inside its toolbar row, and a Roadmap milestone's Target date field. Each has a field
// just before it, so the check reaches the date box the way a keyboard user does: Tab from the one in front.
const CHAT = `<div class="chat-bar"><input aria-label="Find text" id="before-chat" style="width:60px"><label class="chat-date">Go to date <input type="date" id="chat-date" value="2026-12-06"></label></div>`;
const ROADMAP = `<div class="rm-detail"><div class="field"><label for="before-ms">Milestone</label><input id="before-ms" value="Ship the invoice page"></div><div class="field"><label for="ms-d-1">Target date</label><input id="ms-d-1" type="date" value="2026-12-06"></div></div>`;
const BEFORE = { "chat-date": "before-chat", "ms-d-1": "before-ms" } as const;

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  focus: (selector: string) => Promise<void>;
  keyboard: { press: (key: string) => Promise<void> };
  evaluate: <T, A>(fn: (a: A) => T, arg?: A) => Promise<T>;
  screenshot: (opts: { clip?: { x: number; y: number; width: number; height: number } }) => Promise<Buffer>;
  close: () => Promise<void>;
};
type Kind = { launch: (opts?: { executablePath?: string }) => Promise<Browser> };
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number }; deviceScaleFactor?: number }) => Promise<Page>;
  close: () => Promise<void>;
};

function requirePlaywright(): { webkit: Kind; chromium: Kind; firefox: Kind } | null {
  try {
    return createRequire(import.meta.url)("playwright");
  } catch {
    return null;
  }
}

const pw = requirePlaywright();

async function launch(kind: Kind | undefined, candidates: (string | undefined)[]): Promise<Browser | null> {
  if (!kind) return null;
  for (const executablePath of candidates) {
    try {
      return await kind.launch(executablePath ? { executablePath } : {});
    } catch {
      // try the next one
    }
  }
  return null;
}

const webkit = await launch(pw?.webkit, [undefined]);
const chromium = await launch(pw?.chromium, ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]);
const firefox = await launch(pw?.firefox, [undefined]);
afterAll(async () => {
  await webkit?.close();
  await chromium?.close();
  await firefox?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = (name: string) => (scratch ? join(scratch, `date-focus-${name}.png`) : null);

const doc = (body: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css} body { margin: 0; padding: 24px; }</style></head><body>${body}</body></html>`;

/**
 * Reach the field with Tab from the field in front of it (as a keyboard user does), screenshot the area around it
 * at 2x and read the ring back from those pixels. The outline sits 1 CSS px outside the border and is 2 CSS px wide,
 * so at 2x it covers the 1-2 device px just outside the border's outer edge along every side. Returns which sides
 * show it.
 */
async function drawn(page: Page, name: string, id: keyof typeof BEFORE) {
  await page.focus("#" + BEFORE[id]);
  await page.keyboard.press("Tab");
  const focused = await page.evaluate((i) => document.activeElement === document.getElementById(i), id);
  const box = await page.evaluate((i) => {
    const r = (document.getElementById(i) as HTMLElement).getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }, id);
  const clip = { x: Math.floor(box.x - 6), y: Math.floor(box.y - 6), width: Math.ceil(box.width + 12), height: Math.ceil(box.height + 12) };
  const buffer = await page.screenshot({ clip });
  const path = shotPath(name);
  if (path) (await import("node:fs")).writeFileSync(path, buffer);
  const sides = await page.evaluate(
    async ({ png, clipX, clipY, boxX, boxY, boxW, boxH, ring }) => {
      const img = new Image();
      img.src = "data:image/png;base64," + png;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const g = c.getContext("2d")!;
      g.drawImage(img, 0, 0);
      const data = g.getImageData(0, 0, c.width, c.height).data;
      const px = (x: number, y: number) => {
        const i = (Math.round(y) * c.width + Math.round(x)) * 4;
        return [data[i]!, data[i + 1]!, data[i + 2]!];
      };
      const near = (a: number[]) => a.every((v, i) => Math.abs(v - ring[i]!) <= 28);
      // Page coordinates to pixels in the clip: the screenshot is at the page's device scale (2x here).
      const scale = c.width / (boxW + 12);
      const X = (x: number) => (x - clipX) * scale;
      const Y = (y: number) => (y - clipY) * scale;
      const band = (from: number, to: number) => {
        const out: number[] = [];
        for (let v = from; v <= to; v += 0.5) out.push(v);
        return out;
      };
      // A 2 px band of ring colour, 1 px outside the box's edge.
      const left = band(boxX - 3, boxX - 0.5).some((x) => band(boxY + 4, boxY + boxH - 4).some((y) => near(px(X(x), Y(y)))));
      const right = band(boxX + boxW + 0.5, boxX + boxW + 3).some((x) => band(boxY + 4, boxY + boxH - 4).some((y) => near(px(X(x), Y(y)))));
      const top = band(boxY - 3, boxY - 0.5).some((y) => band(boxX + 4, boxX + boxW - 4).some((x) => near(px(X(x), Y(y)))));
      const bottom = band(boxY + boxH + 0.5, boxY + boxH + 3).some((y) => band(boxX + 4, boxX + boxW - 4).some((x) => near(px(X(x), Y(y)))));
      return { left, right, top, bottom, scale };
    },
    { png: buffer.toString("base64"), clipX: clip.x, clipY: clip.y, boxX: box.x, boxY: box.y, boxW: box.width, boxH: box.height, ring: RING },
  );
  const style = await page.evaluate((i) => {
    const s = getComputedStyle(document.getElementById(i) as HTMLElement);
    return { outlineStyle: s.outlineStyle, outlineWidth: s.outlineWidth, outlineColor: s.outlineColor };
  }, id);
  return { focused, box, sides, style };
}

const ringSides = [{ name: "left", key: "left" }, { name: "right", key: "right" }, { name: "top", key: "top" }, { name: "bottom", key: "bottom" }] as const;

// WebKit is the engine the fix is for, and CI supplies it: a missing WebKit fails under the merge gate or CI, and
// only skips on a bare dev machine.
describe.skipIf(!webkit && !strict)("BOS-3843: a date box shows its keyboard focus ring in WebKit", () => {
  if (!webkit) {
    it("a WebKit is supplied where a browser is promised", () => {
      expect(strict, "no WebKit could be launched; the merge gate and CI must supply one").toBe(false);
    });
    return;
  }
  const cases = [
    { name: "chat-go-to-date", body: CHAT, id: "chat-date" as const },
    { name: "roadmap-milestone-date", body: ROADMAP, id: "ms-d-1" as const },
  ];
  for (const c of cases) {
    it(`${c.name}: focusing it paints the 2px accent ring`, async () => {
      const page = await webkit!.newPage({ viewport: { width: 900, height: 400 }, deviceScaleFactor: 2 });
      try {
        await page.setContent(doc(c.body), { waitUntil: "load" });
        const r = await drawn(page, `webkit-${c.name}`, c.id);
        expect(r.focused).toBe(true);
        // The rule that now applies to a date box, with the values the other fields already use.
        expect(r.style).toEqual({ outlineStyle: "solid", outlineWidth: "2px", outlineColor: "rgb(75, 103, 201)" });
        // And the ring is really painted on all four sides of the box (not just a matched rule).
        for (const s of ringSides) expect(r.sides[s.key], `${c.name}: ring on the ${s.name}`).toBe(true);
      } finally {
        await page.close();
      }
    }, 30_000);
  }
});

// Chromium is supplied in CI and shares the ring path the fix must not change: a missing Chromium fails under strict.
// Firefox is only registered where it actually launches, because CI never installs it and a registered Firefox test
// there would skip and fail the job's "none skipped" step (BOS-3843). Chromium alone proves the unchanged ring.
describe("BOS-3843: Chromium and Firefox date boxes are unchanged", () => {
  for (const [engine, b] of [["Chromium", chromium], ["Firefox", firefox]] as const) {
    // Firefox: register only if it launched. Chromium: register always, and fail under strict if it is missing.
    if (engine === "Firefox" && !b) continue;
    it(`${engine}: Chat's Go to date still paints the same ring, same style and values`, async () => {
      if (!b) {
        expect(strict, "no Chromium could be launched; the merge gate and CI must supply one").toBe(false);
        return;
      }
      const page = await b.newPage({ viewport: { width: 900, height: 400 }, deviceScaleFactor: 2 });
      try {
        await page.setContent(doc(CHAT), { waitUntil: "load" });
        const r = await drawn(page, `${engine}-chat-go-to-date`, "chat-date");
        expect(r.focused).toBe(true);
        expect(r.style).toEqual({ outlineStyle: "solid", outlineWidth: "2px", outlineColor: "rgb(75, 103, 201)" });
        for (const s of ringSides) expect(r.sides[s.key], `ring on the ${s.name}`).toBe(true);
      } finally {
        await page.close();
      }
    }, 30_000);
  }

  it("the outline adds no size: the box's layout is the same focused and unfocused", async () => {
    const engines: Browser[] = [chromium, firefox].filter((b): b is Browser => b !== null);
    if (!engines.length) {
      expect(strict, "no Chromium could be launched; the merge gate and CI must supply one").toBe(false);
      return;
    }
    for (const b of engines) {
      const page = await b.newPage({ viewport: { width: 900, height: 400 }, deviceScaleFactor: 2 });
      try {
        await page.setContent(doc(CHAT), { waitUntil: "load" });
        const sizes = await page.evaluate(() => {
          const el = document.getElementById("chat-date") as HTMLInputElement;
          const read = () => {
            const r = el.getBoundingClientRect();
            return { width: Math.round(r.width), height: Math.round(r.height) };
          };
          (document.body as HTMLElement).focus();
          el.blur();
          const unfocused = read();
          el.focus();
          const focused = read();
          return { unfocused, focused };
        });
        expect(sizes.focused).toEqual(sizes.unfocused);
      } finally {
        await page.close();
      }
    }
  }, 30_000);
});
