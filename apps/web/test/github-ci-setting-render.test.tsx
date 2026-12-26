import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { GITHUB_CI_LABELS, GITHUB_CI_MODES } from "@boss-man/shared";
import type { Project } from "../src/api";
import { ProjectRow } from "../src/pages/Settings";
import { GithubCiPerProjectNote } from "../src/pages/settings/System";
import { contentEdgeProblems } from "./content-edge";

// A rendering check of the "GitHub CI" choice on a project's settings (BOS-4243). It renders the real ProjectRow to markup
// with the real styles.css, one row per value, and reads the page in a headless browser at the owner's two devices (Safari
// 1550 wide, the Brave foldable 1667×724) and a phone width. It checks the label sits above its select, the select shows
// the chosen value in full, the plain-words help under it is on screen, inside its box, and nothing runs sideways.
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

// Opt-in proof: with BOSSMAN_SCRATCH set, a full-page screenshot per device. Never a repo file.
const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `github-ci-setting-${name}.png`) : null);

const project = (id: string, name: string, githubCi: Project["githubCi"]): Project => ({
  id,
  companyId: "c1",
  name,
  repoUrl: "https://github.com/example-org/site.git",
  defaultBranch: "main",
  landing: "merge",
  gitHost: "github",
  gitApiBase: "https://api.github.com",
  verifyCommand: null,
  deepVerifyCommand: null,
  starred: false,
  ticketCostCapMicros: null,
  monthlyCapMicros: null,
  githubCi,
});

const rows = GITHUB_CI_MODES.map((m, i) => project(`p${i}`, `Project ${i + 1}`, m));
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><section class="card">${renderToStaticMarkup(
  <>
    {rows.map((p) => (
      <ProjectRow key={p.id} p={{ ...p, verifyCommand: "pnpm test", deepVerifyCommand: "pnpm test:full" }} only="checks" />
    ))}
  </>,
)}</section></main></body></html>`;

/** What the owner sees for each project's GitHub CI choice, read from the rendered page. */
const read = () =>
  [...document.querySelectorAll<HTMLElement>('[data-testid^="github-ci-"]')].map((box) => {
    const label = box.querySelector("label") as HTMLElement;
    const select = box.querySelector("select") as HTMLSelectElement;
    const help = box.querySelector("small") as HTMLElement;
    const b = box.getBoundingClientRect();
    const l = label.getBoundingClientRect();
    const s = select.getBoundingClientRect();
    const h = help.getBoundingClientRect();
    const shown = select.options[select.selectedIndex]!;
    // A text probe the width of the chosen option's words at the select's font, to see it is not clipped.
    const probe = document.createElement("span");
    probe.style.cssText = `position:absolute;visibility:hidden;white-space:nowrap;font:${getComputedStyle(select).font}`;
    probe.textContent = shown.text;
    document.body.appendChild(probe);
    const textWidth = probe.getBoundingClientRect().width;
    probe.remove();
    return {
      label: label.innerText,
      value: select.value,
      shown: shown.text,
      help: help.innerText,
      labelAboveSelect: l.bottom <= s.top + 0.5,
      selectAboveHelp: s.bottom <= h.top + 0.5,
      selectWidth: s.width,
      textFits: textWidth <= s.width,
      helpFontPx: parseFloat(getComputedStyle(help).fontSize),
      helpVisible: h.width > 0 && h.height > 0,
      inside: s.left >= b.left - 0.5 && s.right <= b.right + 0.5 && h.left >= b.left - 0.5 && h.right <= b.right + 0.5,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });

// BOS-4370: Settings → Limits and checks no longer has the company-wide tick box; one line says where the choice moved.
// The same real styles.css, the real component, inside the page's card.
const noteHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><section class="card">${renderToStaticMarkup(
  <GithubCiPerProjectNote />,
)}</section></main></body></html>`;

/** What the owner sees where the tick box used to be: one note, a link to Projects, no control. */
const readNote = () => {
  const note = document.querySelector<HTMLElement>('[data-testid="github-ci-per-project"]')!;
  const card = note.closest(".card") as HTMLElement;
  const n = note.getBoundingClientRect();
  const c = card.getBoundingClientRect();
  const link = note.querySelector("a") as HTMLAnchorElement;
  const lb = link.getBoundingClientRect();
  return {
    text: note.innerText,
    linkHref: link.getAttribute("href"),
    linkText: link.innerText,
    controls: document.querySelectorAll("input, select, button, textarea").length,
    fontPx: parseFloat(getComputedStyle(note).fontSize),
    visible: n.width > 0 && n.height > 0 && lb.width > 0 && lb.height > 0,
    inside: n.left >= c.left - 0.5 && n.right <= c.right + 0.5 && lb.left >= c.left - 0.5 && lb.right <= c.right + 0.5,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("the note that replaced the company-wide GitHub CI tick box, in a real browser (BOS-4370)", () => {
  for (const d of devices) {
    it(`${d.name}: one note with a link to Projects, no control, on screen and inside its card`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(noteHtml, { waitUntil: "load" });
        const got = await page.evaluate(readNote);
        expect(got.text).toContain("set for each project");
        expect(got.text).not.toContain("Wait for GitHub CI before merging");
        expect(got.linkHref).toBe("#/projects");
        expect(got.linkText).toBe("Projects page");
        expect(got.controls).toBe(0);
        expect(got.fontPx).toBeGreaterThanOrEqual(12);
        expect(got.visible).toBe(true);
        expect(got.inside).toBe(true);
        expect(got.pageOverflow).toBeLessThanOrEqual(1);
      } finally {
        await page.close();
      }
    });
  }
});

describe.skipIf(!browser)("GitHub CI choice on a project in a real browser (BOS-4243, four values since BOS-4370)", () => {
  for (const d of devices) {
    it(`${d.name}: the label, the chosen value and its help are all on screen and inside their box`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got).toHaveLength(GITHUB_CI_MODES.length);
        got.forEach((row, i) => {
          const mode = GITHUB_CI_MODES[i]!;
          expect(row.label).toBe("GitHub CI");
          expect(row.value).toBe(mode);
          expect(row.shown).toBe(GITHUB_CI_LABELS[mode].label);
          expect(row.help).toBe(GITHUB_CI_LABELS[mode].help);
          expect(row.labelAboveSelect).toBe(true);
          expect(row.selectAboveHelp).toBe(true);
          expect(row.selectWidth).toBeGreaterThan(120);
          expect(row.textFits).toBe(true);
          expect(row.helpFontPx).toBeGreaterThanOrEqual(12);
          expect(row.helpVisible).toBe(true);
          expect(row.inside).toBe(true);
          expect(row.pageOverflow).toBeLessThanOrEqual(1);
        });
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: '[data-testid^="github-ci-"]' })).toEqual([]);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
