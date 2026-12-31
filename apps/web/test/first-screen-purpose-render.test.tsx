import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { PURPOSES, starterRolesFor } from "@boss-man/shared";
import type { Company } from "../src/api";
import { FirstScreenSetup, StarterRolesPanel } from "../src/pages/Setup";
import { contentEdgeProblems } from "./content-edge";

// BOS-3864: a company made from the company list lands on its board before any project exists. When its purpose was
// skipped, its first screen offers the purpose ("Pick what this company is for") with the four cards and a one-line
// description each, instead of asking for a project name first and burying the purpose in Settings. This renders the
// real first screen with the real styles.css in a headless browser and saves screenshots to BOSSMAN_SCRATCH.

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

const company: Company = { id: "c1", name: "Fernleaf Studio", mission: null, paused: false, purpose: null, agents: [], projects: [] };
const body = renderToStaticMarkup(<FirstScreenSetup company={company} onChanged={() => {}} onDone={() => {}} />);
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="setup-frame" style="padding:24px">${body}</main></body></html>`;

const teamBody = renderToStaticMarkup(
  <div style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 720 }}>
    <h1 style={{ margin: 0 }}>Approve your starter team</h1>
    <StarterRolesPanel roles={starterRolesFor("code")} unticked={new Set()} onToggle={() => {}} busy={false} onHire={() => {}} note={null} />
    <button type="button" className="linkish" style={{ alignSelf: "flex-start" }}>
      Do this later
    </button>
  </div>,
);
const teamHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="setup-frame" style="padding:24px">${teamBody}</main></body></html>`;

const hiredBody = renderToStaticMarkup(
  <div style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 720 }}>
    <h1 style={{ margin: 0 }}>Approve your starter team</h1>
    <StarterRolesPanel
      roles={starterRolesFor("code")}
      unticked={new Set()}
      onToggle={() => {}}
      busy={false}
      onHire={() => {}}
      note={{ ok: true, text: "Hired Scrum Master, Product Manager, Wiki Maintainer, Senior Developer, Security Reviewer." }}
    />
    <button type="button" className="btn primary" style={{ alignSelf: "flex-start" }}>
      Continue to create your first project
    </button>
  </div>,
);
const hiredHtml = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="setup-frame" style="padding:24px">${hiredBody}</main></body></html>`;

const read = () => {
  const h1 = document.querySelector("h1")?.textContent?.trim() ?? "";
  const options = [...document.querySelectorAll("input[type='radio']")].map((r) => r.closest("label")?.textContent?.trim() ?? "");
  return { h1, options, hasSkip: !![...document.querySelectorAll("a.linkish, button.linkish")].find((el) => (el.textContent ?? "").includes("Skip")) };
};

describe.skipIf(!browser)("a new company with no purpose shows the purpose prompt first (BOS-3864)", () => {
  const devices = [
    { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
    { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
    { name: "phone-390", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  ];
  for (const d of devices) {
    it(`${d.name}: the heading, the four purposes with a line each, and Skip`, async () => {
      const p = await browser!.newPage({ viewport: d.viewport, hasTouch: d.hasTouch, isMobile: d.isMobile, deviceScaleFactor: d.deviceScaleFactor });
      try {
        await p.setContent(html, { waitUntil: "load" });
        const r = await p.evaluate(read);
        if (process.env.BOSSMAN_SCRATCH) await p.screenshot({ path: `${process.env.BOSSMAN_SCRATCH}/first-screen-${d.name}.png` });
        expect(r.h1).toBe("Pick what this company is for");
        expect(r.options.length).toBe(PURPOSES.length);
        for (const info of PURPOSES) expect(r.options.some((o) => o.includes(info.label) && o.includes(info.summary))).toBe(true);
        expect(r.hasSkip).toBe(true);
      } finally {
        await p.close();
      }
    });

    it(`${d.name}: a purpose already chosen opens on the starter team, not the project prompt`, async () => {
      const p = await browser!.newPage({ viewport: d.viewport, hasTouch: d.hasTouch, isMobile: d.isMobile, deviceScaleFactor: d.deviceScaleFactor });
      try {
        await p.setContent(teamHtml, { waitUntil: "load" });
        const r = await p.evaluate(() => ({
          h1: document.querySelector("h1")?.textContent?.trim() ?? "",
          roles: [...document.querySelectorAll(".starter-team-card li[data-role]")].map((el) => el.querySelector("strong")?.textContent ?? ""),
          hire: [...document.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Hire the starter team"),
        }));
        if (process.env.BOSSMAN_SCRATCH) await p.screenshot({ path: `${process.env.BOSSMAN_SCRATCH}/first-screen-team-${d.name}.png` });
        expect(r.h1).toBe("Approve your starter team");
        expect(r.roles).toContain("Senior Developer");
        expect(r.hire).toBe(true);
      } finally {
        await p.close();
      }
    });

    it(`${d.name}: after Hire the team-hired note and Continue fit without crossing the card edge (BOS-4646)`, async () => {
      const p = await browser!.newPage({ viewport: d.viewport, hasTouch: d.hasTouch, isMobile: d.isMobile, deviceScaleFactor: d.deviceScaleFactor });
      try {
        await p.setContent(hiredHtml, { waitUntil: "load" });
        const r = await p.evaluate(() => ({
          h1: document.querySelector("h1")?.textContent?.trim() ?? "",
          note: document.querySelector(".starter-team-card [role='status']")?.textContent?.trim() ?? "",
          next: [...document.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Continue to create your first project"),
        }));
        const edges = await p.evaluate(contentEdgeProblems, { boxSelector: ".card" });
        const geom = await p.evaluate(() => {
          const card = document.querySelector(".starter-team-card") as HTMLElement;
          const button = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Continue to create your first project") as HTMLElement;
          const frame = document.querySelector(".setup-frame") as HTMLElement;
          const c = card.getBoundingClientRect();
          const b = button.getBoundingClientRect();
          const f = frame.getBoundingClientRect();
          return {
            cardOverflow: card.scrollWidth - card.clientWidth,
            pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            buttonVisible: b.width > 0 && b.height > 0,
            buttonBelowCard: b.top >= c.bottom - 0.5,
            insideFrame: c.left >= f.left - 0.5 && c.right <= f.right + 0.5 && b.left >= f.left - 0.5 && b.right <= f.right + 0.5,
          };
        });
        if (process.env.BOSSMAN_SCRATCH) await p.screenshot({ path: `${process.env.BOSSMAN_SCRATCH}/first-screen-hired-${d.name}.png` });
        expect(r.h1).toBe("Approve your starter team");
        expect(r.note).toContain("Hired Scrum Master");
        expect(r.next).toBe(true);
        expect(edges).toEqual([]);
        expect(geom.cardOverflow).toBeLessThanOrEqual(1);
        expect(geom.pageOverflow).toBeLessThanOrEqual(0);
        expect(geom.buttonVisible).toBe(true);
        expect(geom.buttonBelowCard).toBe(true);
        expect(geom.insideFrame).toBe(true);
      } finally {
        await p.close();
      }
    });
  }
});
