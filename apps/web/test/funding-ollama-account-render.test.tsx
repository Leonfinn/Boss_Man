// BOS-4260: ollama.com's own balance and spend are the Ollama card's headline, with Boss Man's per-run estimate as a
// secondary line, while OpenCode 1.x makes that estimate read low. This fails on the old code, which showed only
// "spent through Boss Man on Ollama Cloud". With no reading the card shows the estimate alone and never a "left" figure.
// The DOM checks render the card to markup; the browser checks render it in Chrome and WebKit at the owner's devices.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { SourceCard } from "../src/pages/Funding";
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
    expect(text).toContain("Ollama Cloud plan");
    expect(text).toContain("ollama.com");
    expect(text).not.toContain("left");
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
