// BOS-4260: ollama.com's own balance and spend are the Ollama card's headline, with Boss Man's per-run estimate as a
// secondary line, while OpenCode 1.x makes that estimate read low. This fails on the old code, which showed only
// "spent through Boss Man on Ollama Cloud". With no reading the card shows the estimate alone and never a "left" figure.
// The DOM checks render the card to markup; the browser checks render it in Chrome and WebKit at the owner's devices.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { SourceCard } from "../src/pages/Funding";
import { FundingKeyField } from "../src/pages/settings/Funding";
import type { FundingStatus } from "../src/api";

const status = (over: Partial<FundingStatus>) =>
  ({
    credit: null,
    quota: [],
    windowsSeen: [],
    forecasts: {},
    daily: [
      { day: "2026-12-08", runs: 17, tokens: { total: 1_795_315, input: 81_400, output: 4_800, cacheRead: 1_709_000, cacheWrite: 0 }, inputTokens: 81_400, outputTokens: 4_800, costMicros: 1_460_000 },
    ],
    byCompany: [],
    coverage: "boss_man_runs_only",
    source: { id: "s1", name: "Ollama Cloud", kind: "subscription", provider: "ollama" },
    totalSpentMicros: 1_460_000,
    unpricedRuns: { runs: 0, models: [], tokens: 0 },
    whoUsedIt: { days: 7, totalTokens: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, totalMicros: 0, agents: [], projects: [], bossCalls: [] },
    ...over,
  }) as unknown as FundingStatus;

// The Owner's 12 Dec figures: Ollama's card read "$56.77 of $60.00 left, $3.23 spent" while Boss Man's own estimate was
// about $1.46 for the 7 days against Ollama's own $26.99 for the same 1–4 Dec, the low side of the 20x gap (BOS-3540).
const withAccount: Partial<FundingStatus> = {
  providerAccount: {
    remainingMicros: 56_770_000,
    allowanceMicros: 60_000_000,
    spentMicros: 3_230_000,
    periodStart: "2026-11-15T09:30:00Z",
    periodEnd: "2026-12-15T09:30:00Z",
    purchasedMicros: 0,
    windowSpentMicros: 26_990_000,
    windowRequests: 540,
    ageSeconds: 30,
  },
};

// The owner's card was an API-credit source whose own $56.77-left figure was Boss Man's undercount; Ollama says the
// account is used up ($0.00 of $60.00 left). Ollama's figure must win for every source kind.
const usedUpAccount: Partial<FundingStatus> = {
  providerAccount: {
    remainingMicros: 0,
    allowanceMicros: 60_000_000,
    spentMicros: 60_000_000,
    periodStart: "2026-11-15T09:30:00Z",
    periodEnd: "2026-12-15T09:30:00Z",
    purchasedMicros: 0,
    windowSpentMicros: 26_990_000,
    windowRequests: 540,
    ageSeconds: 30,
  },
};
const bossCredit = {
  grantMicros: 60_000_000,
  spentMicros: 3_230_000,
  remainingMicros: 56_770_000,
  fractionUsed: 3_230_000 / 60_000_000,
  cycleStart: "2026-11-15T09:30:00Z",
  cycleEnd: "2026-12-15T09:30:00Z",
};

describe("Ollama card: ollama.com's own figure (BOS-4260)", () => {
  // The headline is split across <strong>/<small> nodes, so read the card's own text, not one element's.
  const textOf = (html: string) => html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");

  it("shows Ollama's own left-of-allowance and spend as the headline, with Boss Man's estimate under it", () => {
    // totalSpentMicros is all time; the estimate must use the 7-day daily sum ($1.46), not all time ($50).
    const text = textOf(renderToStaticMarkup(<SourceCard s={status({ ...withAccount, incompleteSince: "2026-12-08T09:00:00Z", totalSpentMicros: 50_000_000 })} />));
    // The headline is Ollama's own balance, not Boss Man's 7-day estimate.
    expect(text).toContain("$56.77 of $60.00 left");
    expect(text).toContain("read from Ollama");
    // Ollama's own 7-day spend and Boss Man's estimate both appear, the estimate named as the low secondary figure.
    expect(text).toContain("Ollama says the account spent $26.99 in these 7 days");
    expect(text).toContain("Boss Man counts its own runs at $1.46 in the last 7 days");
    expect(text).toContain("reads low while OpenCode 1.x is in use");
    expect(text).toContain("at least $1.46");
    expect(text).not.toContain("$50.00");
  });

  it("does not claim Boss Man reads low when no OpenCode 1.x run is in the window", () => {
    const text = textOf(renderToStaticMarkup(<SourceCard s={status(withAccount)} />));
    expect(text).toContain("Boss Man counts its own runs at $1.46 in the last 7 days");
    expect(text).not.toContain("reads low");
    expect(text).not.toContain("at least");
  });

  it("shows Ollama's figure ahead of Boss Man's credit on an API-credit Ollama card (the owner's case)", () => {
    const text = textOf(
      renderToStaticMarkup(<SourceCard s={status({ ...usedUpAccount, credit: bossCredit, source: { id: "s2", name: "Ollama credits", kind: "api_credit", provider: "ollama", monthlyGrantMicros: null } })} />),
    );
    expect(text).toContain("$0.00 of $60.00 left");
    expect(text).toContain("$60.00 spent this period");
    expect(text).toContain("read from Ollama");
    expect(text).not.toContain("$56.77 of $60.00 left");
    expect(text).not.toContain("$3.23 spent this cycle");
  });

  it("shows Ollama's figure on an api_payg Ollama source too", () => {
    const text = textOf(renderToStaticMarkup(<SourceCard s={status({ ...withAccount, source: { id: "s3", name: "Ollama payg", kind: "api_payg", provider: "ollama", monthlyGrantMicros: null } })} />));
    expect(text).toContain("$56.77 of $60.00 left");
    expect(text).toContain("read from Ollama");
  });

  it("shows the estimate alone, with no 'left' figure, when Ollama's balance can't be read", () => {
    const text = textOf(renderToStaticMarkup(<SourceCard s={status({ providerAccount: null })} />));
    expect(text).toContain("spent through Boss Man on Ollama Cloud");
    expect(text).toContain("be read here"); // apostrophes are HTML-escaped
    expect(text).toContain("OLLAMA_API_KEY");
    expect(text).toContain("Settings → Secrets");
    expect(text).toContain("attach the one this source uses).");
    expect(text).not.toContain("preset signs in");
    expect(text).toContain("ollama.com");
    expect(text).not.toContain("left");
  });

  it("hides Hold settings on an Ollama plan card, while a Claude plan keeps them (BOS-4796)", () => {
    const ollama = textOf(renderToStaticMarkup(<SourceCard s={status(withAccount)} />));
    expect(ollama).not.toContain("Hold settings");
    expect(ollama).not.toContain("Hold routine work at");
    const claude = textOf(renderToStaticMarkup(<SourceCard s={status({ source: { id: "s9", name: "Claude Max", kind: "subscription", provider: "anthropic", monthlyGrantMicros: null } })} />));
    expect(claude).toContain("Hold settings");
    expect(claude).toContain("Hold routine work at");
  });

  it("prices every Ollama token including included credit, not pay-as-you-go only (BOS-4796)", () => {
    const text = textOf(renderToStaticMarkup(<SourceCard s={status(withAccount)} />));
    expect(text).toContain("The estimate prices every token, including any your plan");
    expect(text).toContain("s included credit covers.");
    expect(text).toContain("Cached input has its own per-model price, and there is no separate cache-write price.");
    expect(text).not.toContain("bills every token as pay-as-you-go");
  });

  it("with an API-credit source, no reading and no 1.x runs, keeps Boss Man's credit figure", () => {
    const text = textOf(
      renderToStaticMarkup(
        <SourceCard
          s={status({
            providerAccount: null,
            credit: bossCredit,
            source: { id: "s2", name: "Ollama credits", kind: "api_credit", provider: "ollama", monthlyGrantMicros: 60_000_000, cycleAnchor: "2026-11-15" },
          })}
        />,
      ),
    );
    expect(text).toContain("$56.77 of $60.00 left");
    expect(text).toContain("$3.23 spent this cycle");
    expect(text).not.toContain("spent through Boss Man on Ollama Cloud");
    expect(text).not.toContain("at least");
    expect(text).toContain("attach a key to this funding source in Settings → Funding");
    expect(text).toContain("ollama.com");
  });

  it("with an API-credit source and 1.x runs, shows 'at least' spent and no left figure or credit balance", () => {
    const text = textOf(
      renderToStaticMarkup(<SourceCard s={status({ providerAccount: null, credit: bossCredit, incompleteSince: "2026-12-08T09:00:00Z", source: { id: "s2", name: "Ollama credits", kind: "api_credit", provider: "ollama", monthlyGrantMicros: null } })} />),
    );
    expect(text).toContain("at least $1.46 spent (Boss Man counts low)");
    expect(text).toContain("Boss Man counts low while OpenCode 1.x is in use");
    expect(text).toContain("ollama.com");
    expect(text).not.toContain("left");
    expect(text).not.toContain("$56.77");
  });

  it("with a fallback-only week, the estimate says it reads low and is a lower bound (BOS-4618)", () => {
    const text = textOf(renderToStaticMarkup(<SourceCard s={status({ ...withAccount, fallbackLowSince: "2026-12-08T09:00:00Z" })} />));
    expect(text).toContain("Boss Man counts its own runs at $1.46 in the last 7 days");
    expect(text).toContain("reads low while OpenCode 1.x is in use");
    expect(text).toContain("at least $1.46");
  });

  it("with an API-credit source, no reading and only fallback runs, shows 'at least' spent and no credit balance (BOS-4618)", () => {
    const text = textOf(
      renderToStaticMarkup(
        <SourceCard
          s={status({
            providerAccount: null,
            credit: bossCredit,
            fallbackLowSince: "2026-12-08T09:00:00Z",
            source: { id: "s2", name: "Ollama credits", kind: "api_credit", provider: "ollama", monthlyGrantMicros: null },
          })}
        />,
      ),
    );
    expect(text).toContain("at least $1.46 spent (Boss Man counts low)");
    expect(text).toContain("Boss Man counts low while OpenCode 1.x is in use");
    expect(text).not.toContain("left");
    expect(text).not.toContain("$56.77");
  });

  it("does not claim a figure is above when the reading has no headline", () => {
    const text = textOf(
      renderToStaticMarkup(
        <SourceCard
          s={status({
            providerAccount: {
              remainingMicros: null,
              allowanceMicros: 60_000_000,
              spentMicros: null,
              periodStart: null,
              periodEnd: null,
              purchasedMicros: null,
              windowSpentMicros: null,
              windowRequests: null,
              ageSeconds: 30,
            },
          })}
        />,
      ),
    );
    expect(text).not.toContain("The figure above is Ollama's own");
    expect(text).toContain("Boss Man counts its own runs at $1.46 in the last 7 days");
  });
});

// The rendered check the website rules ask for: the real SourceCard with the real styles.css, in Chrome and Safari's
// engine (WebKit), at the owner's two devices and a 390 px phone, with screenshots kept for the ticket. It checks from
// geometry, not class names: the headline sits inside the card and the card never scrolls sideways.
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

async function launch(engine: "chromium" | "webkit" = "chromium"): Promise<Browser | null> {
  let pw: { chromium: { launch: (opts?: { executablePath?: string }) => Promise<Browser> }; webkit: { launch: () => Promise<Browser> } };
  try {
    pw = createRequire(import.meta.url)("playwright");
  } catch {
    return null;
  }
  if (engine === "webkit") {
    try {
      return await pw.webkit.launch();
    } catch {
      return null;
    }
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await pw.chromium.launch(executablePath ? { executablePath } : {});
    } catch {
      // try the next one
    }
  }
  return null;
}

const browser = await launch("chromium");
const webkit = await launch("webkit");
afterAll(async () => {
  await browser?.close();
  await webkit?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `funding-ollama-account-${name}.png`) : null);
const keyShotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `funding-ollama-key-${name}.png`) : null);

const page = (s: FundingStatus) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main style="max-width:1160px;margin:0 auto;padding:16px"><div data-card>${renderToStaticMarkup(<SourceCard s={s} />)}</div></main></body></html>`;

const read = () => {
  const card = document.querySelector("[data-card] section.source-card") as HTMLElement;
  const cardBox = card.getBoundingClientRect();
  const headline = [...card.querySelectorAll("span.big")].find((s) => (s.textContent ?? "").includes("left")) as HTMLElement | null;
  const r = headline?.getBoundingClientRect();
  return {
    text: card.innerText,
    headlineText: headline?.textContent ?? null,
    visible: !!headline && !!r && r.width > 0 && r.height > 0,
    inside: !!r && r.left >= cardBox.left - 0.5 && r.right <= cardBox.right + 0.5,
    overflow: card.scrollWidth - card.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

const scenes = [
  { name: "subscription", s: status({ ...withAccount, incompleteSince: "2026-12-08T09:00:00Z", totalSpentMicros: 50_000_000 }), headline: "$56.77 of $60.00 left" },
  { name: "fallback", s: status({ ...withAccount, fallbackLowSince: "2026-12-08T09:00:00Z", totalSpentMicros: 50_000_000 }), headline: "$56.77 of $60.00 left", atLeast: true },
  {
    name: "api-credit",
    s: status({ ...usedUpAccount, credit: bossCredit, source: { id: "s2", name: "Ollama credits", kind: "api_credit", provider: "ollama", monthlyGrantMicros: null } }),
    headline: "$0.00 of $60.00 left",
  },
  {
    name: "api-credit-no-reading",
    s: status({
      providerAccount: null,
      credit: bossCredit,
      source: { id: "s4", name: "Ollama credits", kind: "api_credit", provider: "ollama", monthlyGrantMicros: 60_000_000, cycleAnchor: "2026-11-15" },
    }),
    headline: "$56.77 of $60.00 left",
    estimate: false,
  },
];

const engines: Array<{ name: "chrome" | "webkit"; browser: Browser | null }> = [
  { name: "chrome", browser },
  { name: "webkit", browser: webkit },
];

for (const { name: engine, browser: b } of engines) {
  describe.skipIf(!b)(`Ollama card's own figure renders in ${engine} (BOS-4260)`, () => {
    for (const d of devices) {
      it(`${d.name}: Ollama's balance is the headline, inside the card, never off its edge`, async () => {
        const p = await b!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
        try {
          for (const scene of scenes) {
            await p.setContent(page(scene.s), { waitUntil: "load" });
            const got = await p.evaluate(read);
            expect(got.headlineText).toContain(scene.headline);
            expect(got.visible).toBe(true);
            expect(got.inside).toBe(true);
            expect(got.overflow).toBeLessThanOrEqual(1);
            if (scene.estimate !== false) expect(got.text).toContain("Boss Man counts its own runs at $1.46");
            if ("atLeast" in scene && scene.atLeast) expect(got.text).toContain("at least $1.46");
            const path = await shotPath(`${engine}-${d.name}${scene.name === "subscription" ? "" : `-${scene.name}`}`);
            if (path) await p.screenshot({ path, fullPage: true });
          }
        } finally {
          await p.close();
        }
      });
    }
  });
}

// The account-key field added to Settings → Funding for Ollama and OpenRouter (BOS-4260 review): measured inside the
// form at the owner's laptop and phone width, and in a 180 px column (the form's narrowest), so the long option and
// the help line stay readable and inside the form.
type KeyProvider = "ollama" | "openrouter" | "synthetic";
const keyField = (provider: KeyProvider) =>
  renderToStaticMarkup(
    <form style={{ display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", alignItems: "end" }}>
      <FundingKeyField
        provider={provider}
        value=""
        secrets={[
          { id: "s1", name: "Ollama key A", kind: "generic" },
          { id: "s2", name: "Ollama key B", kind: "generic" },
        ]}
        onChange={() => {}}
      />
    </form>,
  );
const fieldPage = (provider: KeyProvider) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main style="max-width:1160px;margin:0 auto;padding:16px"><div id="wide">${keyField(provider)}</div><div id="narrow" style="width:180px;margin-top:16px">${keyField(provider)}</div></main></body></html>`;

const readKeyField = () =>
  ["wide", "narrow"].map((id) => {
    const wrap = document.getElementById(id) as HTMLElement;
    const form = wrap.querySelector("form") as HTMLElement;
    const field = form.querySelector(".field") as HTMLElement;
    const label = field.querySelector("label") as HTMLElement;
    const select = field.querySelector("select") as HTMLSelectElement;
    const help = field.querySelector("small") as HTMLElement;
    const formBox = form.getBoundingClientRect();
    const fieldBox = field.getBoundingClientRect();
    const insideForm = (n: HTMLElement) => {
      const r = n.getBoundingClientRect();
      return r.left >= formBox.left - 0.5 && r.right <= formBox.right + 0.5 && r.top >= formBox.top - 0.5 && r.bottom <= formBox.bottom + 0.5;
    };
    const insideField = (n: HTMLElement) => {
      const r = n.getBoundingClientRect();
      return r.left >= fieldBox.left - 0.5 && r.right <= fieldBox.right + 0.5;
    };
    const canvas = document.createElement("canvas").getContext("2d")!;
    const style = getComputedStyle(select);
    canvas.font = style.font;
    const longestOption = Math.max(...[...select.options].map((o) => canvas.measureText(o.textContent ?? "").width));
    const contentWidth = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    return {
      id,
      option: select.options[0]?.textContent ?? "",
      help: help.innerText,
      fieldInside: insideForm(field),
      labelInside: insideForm(label) && insideField(label),
      selectInside: insideForm(select) && insideField(select),
      helpInside: insideForm(help) && insideField(help),
      noOverflow: form.scrollWidth - form.clientWidth <= 1 && field.scrollWidth - field.clientWidth <= 1 && select.scrollWidth - select.clientWidth <= 1 && help.scrollWidth - help.clientWidth <= 1,
      optionFits: longestOption <= contentWidth + 1,
    };
  });

for (const { name: engine, browser: b } of engines) {
  describe.skipIf(!b)(`Funding account-key field renders in ${engine} (BOS-4260 review)`, () => {
    for (const d of devices.filter((x) => x.name === "safari-1550" || x.name === "phone-390")) {
      for (const provider of ["ollama", "openrouter", "synthetic"] as const) {
        it(`${d.name} ${provider}: the field, option and help line stay inside the form and readable`, async () => {
          const p = await b!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
          try {
            await p.setContent(fieldPage(provider), { waitUntil: "load" });
            const got = await p.evaluate(readKeyField);
            for (const g of got) {
              expect(g.fieldInside, `${g.id} field inside form`).toBe(true);
              expect(g.labelInside, `${g.id} label inside field`).toBe(true);
              expect(g.selectInside, `${g.id} select inside field`).toBe(true);
              expect(g.helpInside, `${g.id} help inside field`).toBe(true);
              expect(g.noOverflow, `${g.id} has no sideways overflow`).toBe(true);
              expect(g.optionFits, `${g.id} default option fits the select`).toBe(true);
              expect(g.option).toBe("None (company key)");
              expect(g.help).toContain(provider === "ollama" ? "OLLAMA_API_KEY" : provider === "openrouter" ? "OPENROUTER_API_KEY" : "SYNTHETIC_API_KEY");
              expect(g.help).toContain("Settings → Secrets");
            }
            const path = await keyShotPath(`${engine}-${d.name}-${provider}`);
            if (path) await p.screenshot({ path, fullPage: true });
          } finally {
            await p.close();
          }
        });
      }
    }
  });
}
