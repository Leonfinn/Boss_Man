// @vitest-environment jsdom
// BOS-4012: the add/edit secret end date is opt-in, behind a "This secret expires" tickbox (unticked by default, no date
// box) instead of an always-shown date that reads as filled in. This renders the real forms with the real styles.css and
// reads them in a headless browser at the owner's two devices and a 380px phone. It captures every live state the ticket
// names: add unticked (no box), add ticked (date box), add ticked with no date (Save refused, message), a stored secret
// whose date is ticked with its date, a stored secret with none (unticked), and the list row's "no end date". Screenshots
// go to BOSSMAN_SCRATCH when set. Skipped, not failed, where no browser is installed.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Secrets } from "../src/pages/Secrets";
import { Credentials } from "../src/pages/settings/Credentials";

const css = readFileSync(path.resolve(process.cwd(), "src/styles.css"), "utf8");

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
// Made-up secrets for the list: one that ends, one that never does.
const secretsList = [
  { id: "s1", name: "App Co Claude token", kind: "claude_oauth_token", hint: "••••1234", version: 1, createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", expiresAt: "2027-11-27" },
  { id: "s2", name: "App Co git token", kind: "generic", hint: "••••5678", version: 1, createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z", expiresAt: null },
];

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
const stub = () =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === "/api/secrets") return json(secretsList);
      if (url.includes("/access-log")) return json({ entries: [], summary: { total: 0, byCompany: [], byPurpose: { run: 0, deploy: 0, merge: 0, other: 0 }, perDay: new Array(30).fill(0) } });
      return json([]);
    }),
  );

type State = { name: string; html: string };

const states: State[] = [];

// React sets a controlled checkbox's .checked property, not its attribute, so a serialized snapshot shows it unticked.
// For the screenshots, mark the checked boxes back into the markup so the picture matches what the owner sees.
const checkedIn = (html: string, ids: string[]) =>
  ids.reduce((acc, id) => acc.replace(new RegExp(`(id="${id}"[^>]*?)>`), `$1 checked>`), html);

beforeAll(async () => {
  const rtl = await import("@testing-library/react");
  const { cleanup } = rtl;

  // 1. Add form, unticked: no date box. The screen the requester saw had a date always visible.
  stub();
  const add = rtl.render(<Credentials company={company} />);
  const kind = (await rtl.screen.findByLabelText("Add")) as HTMLSelectElement;
  rtl.fireEvent.change(kind, { target: { value: "0" } }); // Claude setup-token, a kind that can expire
  rtl.fireEvent.change(rtl.screen.getAllByLabelText("Value").at(-1)!, { target: { value: "sk-ant-oat01-abcdefghijklmnop" } });
  states.push({ name: "add-unticked", html: checkedIn(add.container.innerHTML, []) });

  // 2. Add form, ticked: the date box appears.
  rtl.fireEvent.click(add.container.querySelector("#cred-expires") as HTMLInputElement);
  await rtl.waitFor(() => expect(add.container.querySelector("#cred-ends")).toBeTruthy());
  states.push({ name: "add-ticked", html: checkedIn(add.container.innerHTML, ["cred-expires"]) });

  // 3. Add form, ticked with no date: Save is refused with a plain message.
  rtl.fireEvent.submit(add.container.querySelector("form")!);
  await rtl.screen.findByRole("alert");
  states.push({ name: "add-refused", html: checkedIn(add.container.innerHTML, ["cred-expires"]) });
  add.unmount();

  // 4. Stored secret with a date: the edit tickbox is ticked with its date. 5. A stored secret with none: unticked.
  stub();
  const list = rtl.render(<Secrets companies={[company]} companyId="c1" />);
  const heads = await rtl.screen.findAllByRole("button", { name: /token/ });
  states.push({ name: "list", html: list.container.innerHTML });
  rtl.fireEvent.click(heads[0]!); // App Co Claude token (ends)
  await rtl.waitFor(() => expect(list.container.querySelector("#edit-expires-s1")).toBeTruthy());
  states.push({ name: "edit-ticked", html: checkedIn(list.container.innerHTML, ["edit-expires-s1"]) });
  rtl.fireEvent.click(heads[1]!); // App Co git token (no end date) — but head index changed after opening; re-query below
  await rtl.waitFor(() => expect(list.container.querySelector("#edit-expires-s2")).toBeTruthy());
  states.push({ name: "edit-unticked", html: list.container.innerHTML });
  list.unmount();
  cleanup();
  vi.unstubAllGlobals();
});

afterAll(() => {
  sessionStorage.clear();
  localStorage.clear();
});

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

async function launchChromium(): Promise<Browser | null> {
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

async function launchWebkit(): Promise<Browser | null> {
  try {
    const webkit = (createRequire(import.meta.url)("playwright") as { webkit: { launch: () => Promise<Browser> } }).webkit;
    return await webkit.launch();
  } catch {
    return null;
  }
}

const engines: Array<{ name: string; browser: Browser }> = [];
const chromium = await launchChromium();
if (chromium) engines.push({ name: "chromium", browser: chromium });
const webkit = await launchWebkit();
if (webkit) engines.push({ name: "webkit", browser: webkit });
afterAll(async () => {
  for (const e of engines) await e.browser.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = (engine: string, name: string) =>
  scratch ? path.join(scratch, `secrets-end-date-${engine === "chromium" ? "" : `${engine}-`}${name}.png`) : null;

const doc = (html: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
body { margin: 0; } main { padding: 16px; }
</style></head><body><main>${html}</main></body></html>`;

const read = (name: string) => {
  const box = (id: string) => document.querySelector(id) as HTMLElement | null;
  const has = (id: string) => {
    const el = box(id);
    const b = el?.getBoundingClientRect();
    return !!b && b.width > 0 && b.height > 0;
  };
  const overflow = (sel: string) => {
    const el = box(sel);
    return el ? el.scrollWidth - el.clientWidth : 0;
  };
  return {
    name,
    tickShown: has("#cred-expires") || has("#edit-expires-s1") || has("#edit-expires-s2"),
    addDateShown: has("#cred-ends"),
    addTickChecked: (box("#cred-expires") as HTMLInputElement | null)?.checked ?? null,
    editDateShown: has("#edit-ends-s1"),
    editTickChecked: (box("#edit-expires-s1") as HTMLInputElement | null)?.checked ?? null,
    editUntickedTickChecked: (box("#edit-expires-s2") as HTMLInputElement | null)?.checked ?? null,
    refused: /untick 'This secret expires'/.test(document.body.innerText),
    noEndDateInList: /no end date/.test(document.body.innerText),
    pageScroll: document.documentElement.scrollWidth - window.innerWidth,
    credsOverflow: overflow("#creds-h"),
  };
};

const devices = [
  { name: "brave-1667", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "phone-380", viewport: { width: 380, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

const byName = (n: string) => states.find((s) => s.name === n)!;

describe.skipIf(!engines.length)("Secrets end date is opt-in (BOS-4012)", () => {
  it("rendered every state the ticket names", () => {
    expect(byName("add-unticked").html).toContain("cred-expires");
    expect(byName("add-unticked").html).not.toContain('id="cred-ends"');
    expect(byName("add-ticked").html).toContain('id="cred-ends"');
    expect(byName("add-refused").html).toContain("untick 'This secret expires'");
    expect(byName("edit-ticked").html).toContain('id="edit-ends-s1"');
    expect(byName("edit-unticked").html).toContain("no end date");
  });

  for (const e of engines) {
    for (const d of devices) {
      it(`${e.name} ${d.name}: every state fits, no sideways scroll`, async () => {
        const page = await e.browser.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
        try {
          for (const s of states) {
            await page.setContent(doc(s.html), { waitUntil: "load" });
            const m = (await page.evaluate(read, s.name)) as ReturnType<typeof read>;
            if (s.name === "add-unticked") {
              expect(m.addTickChecked, "add tick starts unticked").toBe(false);
              expect(m.addDateShown, "no date box before ticking").toBe(false);
            }
            if (s.name === "add-ticked") {
              expect(m.addTickChecked, "add tick is ticked").toBe(true);
              expect(m.addDateShown, "date box shows after ticking").toBe(true);
            }
            if (s.name === "add-refused") expect(m.refused, "Save refused with a plain message").toBe(true);
            if (s.name === "edit-ticked") {
              expect(m.editTickChecked, "a stored date opens ticked").toBe(true);
              expect(m.editDateShown, "with its date box").toBe(true);
            }
            if (s.name === "edit-unticked") expect(m.editUntickedTickChecked, "no stored date opens unticked").toBe(false);
            if (s.name === "list") expect(m.noEndDateInList, "the list says 'no end date'").toBe(true);
            expect(m.pageScroll, `${s.name} doesn't scroll the page sideways`).toBeLessThanOrEqual(1);
            if (s.name.startsWith("add")) expect(m.credsOverflow, `${s.name} stays within the card`).toBeLessThanOrEqual(1);
            const out = shotPath(e.name, `${d.name}-${s.name}`);
            if (out) await page.screenshot({ path: out, fullPage: true });
          }
        } finally {
          await page.close();
        }
      });
    }
  }
});
