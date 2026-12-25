// @vitest-environment jsdom
// BOS-2825: the Credentials table's "Ends in" column now shows the token's real end date (or "No end date"), and the add
// form has an "Ends on" date field for a token kind (opt-in behind "This secret expires" since BOS-4012). Rendered to markup with the real styles.css and read in a headless
// browser at the owner's two devices and a phone: the date cell stays inside its column on one line, the form's date
// field sits inside its row, and nothing runs off the table. A real-browser check, not a CSS-text one. Skipped, not
// failed, where no browser is installed.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { endsOnDay, KEY_ACCESS_LINES, ownerTerm } from "@boss-man/shared";
import type { Company } from "../src/api";
import { Credentials } from "../src/pages/settings/Credentials";

const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const endsA = day(40);
const endsB = day(70);

// A long secret name and two dates, so the cell must fit a real date and "No end date" without pushing the row around.
const grants = [
  { id: "g1", envName: "CLAUDE_CODE_OAUTH_TOKEN", secretId: "s1", secretName: "App Co Claude setup-token for the whole team", hint: "••••1234", deployTargetId: null, agentIds: [], expiresAt: endsA, access: "commands" },
  { id: "g2", envName: "GIT_TOKEN", secretId: "s2", secretName: "App Co git token", hint: "••••5678", deployTargetId: null, agentIds: [], expiresAt: null, access: "runner" },
  { id: "g3", envName: "GITHUB_WATCH_TOKEN", secretId: "s3", secretName: "App Co GitHub watcher", hint: "••••9012", deployTargetId: null, agentIds: [], expiresAt: endsB, access: "server" },
];
const secretsList = [
  { id: "s1", name: "App Co Claude setup-token for the whole team", kind: "claude_oauth_token", hint: "••••1234", expiresAt: endsA },
  { id: "s2", name: "App Co git token", kind: "generic", hint: "••••5678", expiresAt: null },
  { id: "s3", name: "App Co GitHub watcher", kind: "generic", hint: "••••9012", expiresAt: endsB },
];

let html = "";
beforeAll(async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const body = url === "/api/companies/c1/grants" ? grants : url === "/api/secrets" ? secretsList : [];
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
  const { container, findByText } = (await import("@testing-library/react")).render(<Credentials company={company} />);
  await findByText("CLAUDE_CODE_OAUTH_TOKEN");
  // Pick the Claude kind, then tick "This secret expires" so the "Ends on" date field is drawn, as the owner would
  // (BOS-4012: the date is opt-in now, not shown until the box is ticked).
  const { fireEvent, waitFor } = await import("@testing-library/react");
  const select = container.querySelector("#cred-kind") as HTMLSelectElement;
  fireEvent.change(select, { target: { value: String([...select.options].findIndex((o) => o.textContent === "Claude setup-token")) } });
  fireEvent.click(container.querySelector("#cred-expires") as HTMLInputElement);
  await waitFor(() => expect(container.querySelector("#cred-ends")).toBeTruthy());
  // React sets .checked, not the attribute, so the serialized markup would show it unticked; mark it for the screenshot.
  expect((container.querySelector("#cred-expires") as HTMLInputElement).checked).toBe(true);
  html = container.innerHTML.replace(/(id="cred-expires"[^>]*?)>/, "$1 checked>");
});

afterAll(async () => {
  const { cleanup } = await import("@testing-library/react");
  cleanup();
  vi.unstubAllGlobals();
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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `credentials-ends-on-${name}.png`) : null);

const doc = () => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
body { margin: 0; } main { padding: 16px; }
</style></head><body><main>${html}</main></body></html>`;

/** The "Ends in" cells and the date field, measured against their own row and the page. */
const read = () => {
  const txt = (el: Element | null) => (el?.textContent ?? "").trim();
  const headers = [...document.querySelectorAll("table thead th")].map(txt);
  const endsIdx = headers.findIndex((h) => h === "Ends in");
  // The full-width line under each key (BOS-4438) is a row of one cell; the key rows are the others.
  const wrap = (document.querySelector(".table-wrap") as HTMLElement).getBoundingClientRect();
  const accessLines = [...document.querySelectorAll('[data-testid^="grant-access-line-"]')].map((p) => {
    const r = p.getBoundingClientRect();
    return { width: r.width, wrapWidth: wrap.width, lines: Math.round(r.height / parseFloat(getComputedStyle(p).lineHeight)), inside: r.width > 0 && r.left >= 0 && r.right <= Math.min(window.innerWidth, wrap.right) + 0.5 };
  });
  const cells = [...document.querySelectorAll("table tbody tr")].filter((tr) => tr.children.length > 1).map((tr) => {
    const td = tr.querySelectorAll("td")[endsIdx] as HTMLElement | undefined;
    const row = tr.getBoundingClientRect();
    const r = td?.getBoundingClientRect();
    const range = td ? document.createRange() : null;
    if (td && range) range.selectNodeContents(td);
    const lineCount = range ? range.getClientRects().length : 0;
    return {
      text: txt(td ?? null),
      sh: r?.height ?? 0,
      inside: !!r && r.left >= row.left - 0.5 && r.right <= row.right + 0.5,
      oneLine: lineCount <= 1,
      overflow: td ? td.scrollWidth - td.clientWidth : 0,
    };
  });
  const figs = [...document.querySelectorAll("form .field")] as HTMLElement[];
  const dateField = figs.find((f) => f.querySelector("#cred-ends"));
  const form = dateField?.closest("form") as HTMLElement | null;
  const input = dateField?.querySelector("#cred-ends") as HTMLInputElement | null;
  const fb = form?.getBoundingClientRect();
  const ib = input?.getBoundingClientRect();
  const hint = document.querySelector("#cred-ends-hint") as HTMLElement | null;
  return {
    headers,
    cells,
    accessLines,
    looksLikeDate: cells.map((c) => /^\d{1,2} [A-Z][a-z]{2} \d{4}$/.test(c.text) || c.text === "No end date"),
    dateFieldShown: !!ib && ib.width > 0 && ib.height > 0,
    dateFieldLabel: txt(document.querySelector("label[for='cred-ends']") ?? null),
    dateFieldInsideForm: !!fb && !!ib && ib.left >= fb.left - 0.5 && ib.right <= fb.right + 0.5,
    dateFieldValue: input?.value ?? "",
    hintShown: !!hint && (hint.getBoundingClientRect().height > 0),
    pageScroll: document.documentElement.scrollWidth - window.innerWidth,
  };
};

const devices = [
  { name: "brave-1667", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Credentials end date renders on the real page (BOS-2825)", () => {
  it("built the table with the end-date column and the form's date field", () => {
    expect(html).toContain("Ends in");
    expect(html).toContain(endsOnDay(endsA));
    expect(html).toContain("No end date");
    expect(html).toContain("cred-ends");
    // BOS-4438: every key shows the shared line for who can really use it.
    expect(html).toContain(KEY_ACCESS_LINES.commands);
    expect(html).toContain(KEY_ACCESS_LINES.runner);
    expect(html).toContain(KEY_ACCESS_LINES.server);
    expect(html.match(/grant-access-line-/g)?.length).toBe(3);
    // The runner's line names the agent fence, so the screen says what that is.
    expect(html).toContain(ownerTerm("agent-fence")!.meaning);
  });

  for (const d of devices) {
    it(`${d.name}: the date cells and the Ends on field fit, one line, no overflow`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(doc(), { waitUntil: "load" });
        const m = (await page.evaluate(read)) as ReturnType<typeof read>;
        expect(m.headers).toContain("Ends in");
        expect(m.cells).toHaveLength(3);
        // Each cell is a real date or "No end date", inside its row, and the table doesn't scroll sideways.
        expect(m.looksLikeDate).toEqual([true, true, true]);
        for (const c of m.cells) {
          expect(c.inside).toBe(true);
          expect(c.sh).toBeGreaterThan(0);
          expect(c.overflow).toBeLessThanOrEqual(1);
        }
        // On the owner's desktop screens the date is one line per row; on a phone the table scrolls in its wrap, so a
        // short wrap of the date is allowed there, never an overlap or a cell running off the page.
        if (d.name !== "phone-390") for (const c of m.cells) expect(c.oneLine).toBe(true);
        // BOS-4438: the line under each key reads without scrolling the table sideways, and is a wide line or two on a
        // desktop, not the narrow nine-line column it first was.
        expect(m.accessLines).toHaveLength(3);
        for (const l of m.accessLines) {
          expect(l.inside).toBe(true);
          if (d.name !== "phone-390") expect(l.lines).toBeLessThanOrEqual(3);
          else expect(l.width).toBeGreaterThan(d.viewport.width * 0.6);
        }
        // The new date field is drawn, labelled, empty (the owner has not picked a kind's default here), and inside the form.
        expect(m.dateFieldShown).toBe(true);
        expect(m.dateFieldLabel).toBe("Ends on");
        expect(m.dateFieldInsideForm).toBe(true);
        expect(m.hintShown).toBe(true);
        expect(m.pageScroll).toBeLessThanOrEqual(1);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
