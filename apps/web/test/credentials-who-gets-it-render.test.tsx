// @vitest-environment jsdom
// BOS-4444: the Add form under Settings → Secrets and the Penpot form ask which agents get a key. Rendered to markup
// with the real styles.css and read in a headless browser at the owner's two devices and a phone: the question sits
// inside the form, both choices and the every-agent warning are drawn and readable, the tick-boxes of a long agent name
// stay inside the form, and the page does not scroll sideways. A real-browser check, not a CSS-text one. Skipped, not
// failed, where no browser is installed.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Credentials } from "../src/pages/settings/Credentials";
import { PenpotSettings } from "../src/pages/settings/Tools";
import { stubFetchByUrl } from "./stub-fetch";

const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

const agent = (id: string, name: string) => ({ id, companyId: "c1", name, role: "worker" as const, agentKind: "claude", model: null, fundingSourceId: null, paused: false, starred: false, duty: null });
const company: Company = {
  id: "c1",
  name: "App Co",
  mission: null,
  paused: false,
  agents: [agent("a1", "Ada"), agent("a2", "Bo"), agent("a3", "A very long agent name for the head of infrastructure and incident response")],
};

// Each form as the owner sees it with nothing chosen, then with "Only the agents I tick" and the long name ticked.
let withNothing = "";
let withPicked = "";
let penpotNothing = "";
let penpotPicked = "";
let gitToken = "";
const unset = { set: false, hint: null, secretName: null };
beforeAll(async () => {
  const penpot = { configured: false, url: null, urlHint: null, guardAddress: null, guardTrustsPrivate: false, token: unset, email: unset, password: unset, agentIds: [], exportAgentIds: [] };
  stubFetchByUrl({ "/api/companies/c1/grants": [], "/api/companies/c1/deploy-targets": [], "/api/secrets": [], "/api/companies/c1/penpot": penpot });
  const { cleanup, fireEvent, render, screen } = await import("@testing-library/react");
  const first = render(<Credentials company={company} />);
  const kind = (await screen.findByLabelText("Add")) as HTMLSelectElement;
  // innerHTML drops a picked option unless it is marked in the markup.
  const markup = () => {
    const at = kind.selectedIndex;
    for (const o of kind.options) o.removeAttribute("selected");
    kind.options[at]!.setAttribute("selected", "");
    return first.container.innerHTML;
  };
  fireEvent.change(kind, { target: { value: String([...kind.options].findIndex((o) => o.textContent === "Other") - 1) } });
  withNothing = markup();
  fireEvent.click(screen.getByRole("radio", { name: "Only the agents I tick" }));
  fireEvent.click(screen.getByRole("checkbox", { name: /^A very long agent name/ }));
  withPicked = markup();
  fireEvent.change(kind, { target: { value: String([...kind.options].findIndex((o) => o.textContent === "Git token (GitHub or Gitea)") - 1) } });
  gitToken = markup();
  cleanup();
  const second = render(<PenpotSettings company={company} />);
  fireEvent.click(await screen.findByRole("button", { name: "Set up Penpot" }));
  // A typed export password brings up the second question.
  fireEvent.change(screen.getByLabelText("Export password (optional)"), { target: { value: "fake-password" } });
  penpotNothing = second.container.innerHTML;
  for (const radio of screen.getAllByRole("radio", { name: "Only the agents I tick" })) fireEvent.click(radio);
  for (const box of screen.getAllByRole("checkbox", { name: /^A very long agent name/ })) fireEvent.click(box);
  penpotPicked = second.container.innerHTML;
  cleanup();
});

afterAll(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.clear();
});

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg: A) => Promise<T>;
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

const scratch = process.env.BOSSMAN_SCRATCH;
const doc = (inner: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
body { margin: 0; } main { padding: 16px; }
</style></head><body><main>${inner}</main></body></html>`;

/** Where a question's parts sit, against their own form and the page. */
const read = ({ legend, saveText }: { legend: string; saveText: string }) => {
  const form = document.querySelector("form") as HTMLElement;
  const fs = [...form.querySelectorAll("fieldset")].find((f) => f.querySelector("legend")?.textContent === legend) as HTMLElement;
  const fb = form.getBoundingClientRect();
  const sb = fs.getBoundingClientRect();
  const inside = (el: Element) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.left >= fb.left - 0.5 && r.right <= fb.right + 0.5;
  };
  const radios = [...fs.querySelectorAll('input[type="radio"]')] as HTMLInputElement[];
  const boxes = [...fs.querySelectorAll('input[type="checkbox"]')] as HTMLInputElement[];
  const warning = [...fs.querySelectorAll("p")].find((p) => p.textContent?.includes("Anything an agent holds")) as HTMLElement | undefined;
  const save = [...form.querySelectorAll("button")].find((b) => b.textContent?.trim() === saveText) as HTMLButtonElement | undefined;
  const saveBox = save?.getBoundingClientRect();
  return {
    fieldsetInside: inside(fs),
    fieldsetHeight: sb.height,
    radiosShown: radios.length === 2 && radios.every((r) => r.getBoundingClientRect().width > 0),
    radiosChecked: radios.map((r) => r.checked),
    boxesInside: boxes.map((b) => inside(b.closest("label")!)),
    boxCount: boxes.length,
    warningShown: !!warning && inside(warning),
    // The question comes before Save, and Save does not overlap it.
    saveBelowOrBeside: !!saveBox && (saveBox.top >= sb.bottom - 0.5 || saveBox.left >= sb.right - 0.5 || saveBox.right <= sb.left + 0.5),
    pageScroll: document.documentElement.scrollWidth - window.innerWidth,
  };
};

const devices = [
  { name: "brave-1667", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("the Add form asks which agents get a key, on the real page (BOS-4444)", () => {
  it("built the question with nothing chosen, then with the long name ticked", () => {
    expect(withNothing).toContain("Which agents get this key");
    // Agent names appear only as tick-boxes, so none here means no agent list yet.
    expect(withNothing).not.toContain("A very long agent name");
    expect(withPicked).toContain("A very long agent name");
  });

  for (const d of devices) {
    for (const state of ["nothing chosen", "named agents"] as const) {
      it(`${d.name}, ${state}: the question fits inside the form and the page does not scroll sideways`, async () => {
        const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
        try {
          await page.setContent(doc(state === "nothing chosen" ? withNothing : withPicked), { waitUntil: "load" });
          const m = await page.evaluate(read, { legend: "Which agents get this key", saveText: "Save" });
          expect(m.fieldsetInside).toBe(true);
          expect(m.radiosShown).toBe(true);
          expect(m.warningShown).toBe(true);
          expect(m.saveBelowOrBeside).toBe(true);
          expect(m.pageScroll).toBeLessThanOrEqual(1);
          if (state === "nothing chosen") {
            // Nothing is preselected: "every agent" is something the owner picks.
            expect(m.radiosChecked).toEqual([false, false]);
            expect(m.boxCount).toBe(0);
          } else {
            // The tick-boxes only show once "Only the agents I tick" is chosen (a checked state is not kept in markup).
            expect(m.boxCount).toBe(3);
            expect(m.boxesInside).toEqual([true, true, true]);
          }
          if (scratch) await page.screenshot({ path: join(scratch, `credentials-who-gets-it-${d.name}-${state.replace(" ", "-")}.png`), fullPage: true });
        } finally {
          await page.close();
        }
      });
    }
  }
});

describe.skipIf(!browser)("the Add form asks nothing for a key no agent is handed, on the real page (BOS-4444)", () => {
  for (const d of devices) {
    it(`${d.name}: the line that replaces the question fits inside the form and the page does not scroll sideways`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(doc(gitToken), { waitUntil: "load" });
        const m = await page.evaluate((_: null) => {
          const form = document.querySelector("form") as HTMLElement;
          const line = [...form.querySelectorAll("p")].find((p) => p.textContent?.includes("No agent is handed a key saved as GIT_TOKEN"))!.getBoundingClientRect();
          const save = [...form.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save")!.getBoundingClientRect();
          const fb = form.getBoundingClientRect();
          return {
            lineInside: line.height > 0 && line.left >= fb.left - 0.5 && line.right <= fb.right + 0.5,
            questions: form.querySelectorAll('input[type="radio"]').length,
            saveBelow: save.top >= line.bottom - 0.5,
            pageScroll: document.documentElement.scrollWidth - window.innerWidth,
          };
        }, null);
        expect(m.lineInside).toBe(true);
        expect(m.questions).toBe(0);
        expect(m.saveBelow).toBe(true);
        expect(m.pageScroll).toBeLessThanOrEqual(1);
        if (scratch) await page.screenshot({ path: join(scratch, `credentials-git-token-${d.name}.png`), fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});

describe.skipIf(!browser)("the Penpot form asks which agents get each login, on the real page (BOS-4444)", () => {
  for (const d of devices) {
    for (const state of ["nothing chosen", "named agents"] as const) {
      it(`${d.name}, ${state}: both questions fit inside the form, before Save, and the page does not scroll sideways`, async () => {
        const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
        try {
          await page.setContent(doc(state === "nothing chosen" ? penpotNothing : penpotPicked), { waitUntil: "load" });
          for (const legend of ["Which agents use Penpot", "Which agents export PNGs"]) {
            const m = await page.evaluate(read, { legend, saveText: "Save Penpot" });
            expect(m.fieldsetInside).toBe(true);
            expect(m.radiosShown).toBe(true);
            expect(m.warningShown).toBe(true);
            expect(m.saveBelowOrBeside).toBe(true);
            expect(m.pageScroll).toBeLessThanOrEqual(1);
            expect(m.boxesInside).toEqual(state === "nothing chosen" ? [] : [true, true, true]);
          }
          if (scratch) await page.screenshot({ path: join(scratch, `penpot-who-gets-it-${d.name}-${state.replace(" ", "-")}.png`), fullPage: true });
        } finally {
          await page.close();
        }
      });
    }
  }
});
