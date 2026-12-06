import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { PURPOSES } from "@boss-man/shared";
import type { Company } from "../src/api";
import { Sidebar } from "../src/components/Sidebar";

// BOS-3864: the create-company form used to be a tiny text box cut off to "Compa" beside a Create button, with nothing
// saying it was the new company's name. This renders the real styles.css in a headless browser with the create form
// (the same markup Sidebar's CompanySwitcher draws, in the same switcher panel) and checks the name field is a labelled,
// full-width box (its form's own width), with the four purposes shown. Before/after screenshots go to BOSSMAN_SCRATCH.
// Static markup is enough: widths come from CSS, and the switcher is open on load in this fixture. Skipped with no browser.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  screenshot: (opts: { path: string }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number } }) => Promise<Page>;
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

const scratch = process.env.BOSSMAN_SCRATCH;
const company: Company = { id: "c1", name: "Fernleaf Studio", mission: null, paused: false, agents: [], projects: [] };
const noop = () => {};

// The create form as CompanySwitcher draws it, inside the open switcher panel. Static markup cannot hold React state,
// so the panel is open on load; the width comes from the real .app > nav.side > .switcher-menu CSS chain.
const purposeCards = PURPOSES.map(
  (p) => `<label class="switcher-purpose"><input type="radio" name="new-company-purpose"><span><strong>${p.label}</strong><small class="muted">${p.summary}</small></span></label>`,
).join("");
const form = `<div id="company-menu" class="switcher-menu"><ul aria-label="Companies"><li><button type="button" aria-current="true"><span class="switcher-name">${company.name}<small>0 agents</small></span></button></li></ul><form class="switcher-new"><div class="field"><label for="new-company">New company name</label><input id="new-company" maxlength="80" placeholder="e.g. Fernleaf Studio" value=""></div><fieldset class="switcher-new-purpose" style="border:0;padding:0;margin:0"><legend>What is it for? <span class="muted">(optional)</span></legend><div class="switcher-purpose-cards">${purposeCards}</div></fieldset><small class="muted">After you create it, you approve its starter team on the company's first screen.</small><div class="switcher-new-actions"><button type="submit">Create company</button><button type="button" class="linkish">Cancel</button></div></form></div>`;
const sidebar = renderToStaticMarkup(
  <Sidebar active="chat" companies={[company]} current={company} decisions={[]} unread={0} feedback={0} mergeWaiting={0} mergeStuck={0} collapsed={false} narrow={false} onToggleCollapsed={noop} onPickCompany={noop} onCreateCompany={async () => {}} onLogout={noop} />,
);
// Keep the real Sidebar shell (its nav.side, .switcher and the header button), then append the open panel to the
// switcher so the CSS width chain is the real one.
const withMenu = sidebar.replace('<div class="switcher">', `<div class="switcher">${form}`);
const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div class="app">${withMenu}<main><div class="chat-page">chat</div></main></div></body></html>`;

const measure = () => {
  const form = document.querySelector("form.switcher-new") as HTMLElement;
  const input = document.querySelector("input#new-company") as HTMLInputElement;
  const label = document.querySelector("label[for='new-company']") as HTMLElement;
  const radios = document.querySelectorAll("input[type='radio'][name='new-company-purpose']");
  const formBox = form.getBoundingClientRect();
  const style = getComputedStyle(form);
  const contentWidth = formBox.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  return {
    inputWidth: input.getBoundingClientRect().width,
    contentWidth,
    labelText: (label.textContent ?? "").trim(),
    radioCount: radios.length,
  };
};

describe.skipIf(!browser)("the create-company form has a labelled, full-width name field (BOS-3864)", () => {
  for (const width of [1667, 1000]) {
    it(`${width}px window: the name box spans the form, with the four purposes below it`, async () => {
      const p = await browser!.newPage({ viewport: { width, height: 900 } });
      try {
        await p.setContent(html, { waitUntil: "load" });
        const m = await p.evaluate(measure);
        if (scratch && width === 1667) await p.screenshot({ path: `${scratch}/new-company-form-${width}.png` });
        expect(m.labelText).toBe("New company name");
        expect(m.radioCount).toBe(4);
        // A full-width field: it fills the form's content width (not the old cut-off "Compa").
        expect(m.inputWidth).toBeGreaterThan(0);
        expect(m.inputWidth).toBeGreaterThanOrEqual(m.contentWidth - 1);
        // It is a real field, not a few characters wide (the sidebar is 240px wide; the form is inside its padding).
        expect(m.inputWidth).toBeGreaterThan(120);
      } finally {
        await p.close();
      }
    });
  }
});
