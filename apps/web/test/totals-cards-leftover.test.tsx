// @vitest-environment jsdom
// BOS-3472 point 3: the totals cards that keep their own rows show what their parts don't cover as a "Not itemised" line
// (and "Most of this is not itemised" over 25%), built by the card's TOTALS_CARDS builder. Made-up figures.
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SourceCard } from "../src/pages/Funding";
import { SpendTable, type SpendData, type SpendRow } from "../src/pages/SpendReport";
import { LeftoverLine } from "../src/components/Breakdown";
import { breakdown, TOTALS_CARDS } from "@boss-man/shared";
import type { FundingStatus } from "../src/api";

afterEach(cleanup);

const tk = (input: number, output: number, cacheRead = 0, cacheWrite = 0, total = input + output + cacheRead + cacheWrite) => ({ total, input, output, cacheRead, cacheWrite });
const ZERO = tk(0, 0);
const status = (over: Partial<FundingStatus>) =>
  ({
    credit: null,
    quota: [],
    windowsSeen: [],
    forecasts: {},
    daily: [{ day: "2026-12-01", runs: 3, tokens: tk(1_000, 500), inputTokens: 1_000, outputTokens: 500, costMicros: 1_000_000 }],
    byCompany: [],
    coverage: "boss_man_runs_only",
    source: { id: "s1", name: "Example API", kind: "api_key", provider: "anthropic" },
    totalSpentMicros: 1_000_000,
    unpricedRuns: { runs: 0, models: [], tokens: 0 },
    whoUsedIt: { days: 7, totalTokens: ZERO, totalMicros: 0, agents: [], projects: [], bossCalls: [] },
    ...over,
  }) as unknown as FundingStatus;

describe("Funding: Who used it", () => {
  it("shows the spend no agent holds (a cost row with no run) as Not itemised, with its share, and says most is not itemised", () => {
    render(
      <SourceCard
        s={status({
          whoUsedIt: { days: 7, totalTokens: tk(1_000, 500), totalMicros: 1_000_000, agents: [{ id: "a", name: "Ada", tokens: tk(1_000, 500), costMicros: 600_000, share: 0.6, engagement: false }], projects: [{ id: "p", name: "Website", company: null, tokens: tk(1_000, 500), costMicros: 1_000_000, share: 1, engagement: false }], bossCalls: [] } as unknown as FundingStatus["whoUsedIt"],
        })}
      />,
    );
    const line = screen.getByTestId("who-used-agents-remainder");
    expect(line.textContent).toContain("Not itemised");
    expect(screen.getByTestId("who-used-agents-remainder-value").textContent).toBe("$0.40 · 40%");
    expect(screen.getByTestId("who-used-agents-mostly").textContent).toContain("Most of this is not itemised");
    // The project split covers the whole total: no line.
    expect(screen.queryByTestId("who-used-projects-remainder")).toBeNull();
  });
});

describe("Funding: by company", () => {
  const who = (total: number) => ({ days: 7, totalTokens: tk(total, 0), totalMicros: 0, agents: [], projects: [], bossCalls: [{ caller: "judge", label: "Permission judge", tokens: tk(100, 0), costMicros: 0, share: 0.1 }] }) as unknown as FundingStatus["whoUsedIt"];
  const sub = (total: number) =>
    status({ source: { id: "s1", name: "Example plan", kind: "subscription", provider: "anthropic" } as FundingStatus["source"], totalSpentMicros: 0, byCompany: [{ companyId: "c", name: "Fernleaf", runs: 3, tokens: tk(900, 0), costMicros: 0 }], whoUsedIt: who(total) });

  it("lists Boss Man's own calls as a part, so the rows add up to the source's tokens with no leftover line", () => {
    render(<SourceCard s={sub(1_000)} />);
    expect(screen.getByTestId("funding-by-company-boss").textContent).toContain("Boss Man itself");
    expect(screen.queryByTestId("funding-by-company-remainder")).toBeNull();
  });

  it("shows a gap between the rows and the source's tokens as Not itemised", () => {
    render(<SourceCard s={sub(1_200)} />);
    expect(screen.getByTestId("funding-by-company-remainder-value").textContent).toBe("200 tokens");
  });
});

describe("Funding: the card's token figure", () => {
  it("says Not itemised when the server's total is more than the four kinds", () => {
    render(<SourceCard s={status({ daily: [{ day: "2026-12-01", runs: 3, tokens: tk(1_000, 500, 0, 0, 1_700), inputTokens: 1_000, outputTokens: 500, costMicros: 0 }] as FundingStatus["daily"] })} />);
    expect(screen.getByTestId("funding-tokens-remainder-value").textContent).toBe("200");
  });

  it("adds no line when the kinds make up the total", () => {
    render(<SourceCard s={status({})} />);
    expect(screen.queryByTestId("funding-tokens-remainder")).toBeNull();
  });
});

describe("Spend page table", () => {
  const row = (agentId: string, agent: string, micros: number): SpendRow => ({ date: "2026-12-01", agentId, agent, featureId: null, feature: "No feature", projectId: null, project: "No project", micros, planMicros: 0, payMicros: micros, runs: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }) as unknown as SpendRow;
  const data = (totalMicros: number): SpendData => ({ timeZone: "UTC", days: ["2026-12-01"], rows: [row("a", "Ada", 3_000_000), row("b", "Bo", 1_000_000)], totalMicros });

  it("adds a Not itemised row when the rows come to less than the total", () => {
    render(<SpendTable data={data(5_000_000)} by="agent" />);
    const tr = screen.getByTestId("spend-table-remainder");
    expect(within(tr).getByText("Not itemised")).toBeTruthy();
    expect(screen.getByTestId("spend-table-remainder-value").textContent).toBe("$1.00");
  });

  it("adds nothing when the rows are the total", () => {
    render(<SpendTable data={data(4_000_000)} by="agent" />);
    expect(screen.queryByTestId("spend-table-remainder")).toBeNull();
  });
});

describe("LeftoverLine on every register card's fixture", () => {
  for (const c of TOTALS_CARDS) {
    it(`${c.key}: a leftover line exactly when the parts don't cover the total`, () => {
      const b = c.fixture();
      render(<ul><LeftoverLine id={c.key} breakdown={b} format={String} as="li" /></ul>);
      const shown = screen.queryByTestId(`${c.key}-remainder`) ?? screen.queryByTestId(`${c.key}-overlap`);
      expect(!!shown).toBe(Math.abs(b.remainder) >= 1);
    });
  }

  it("says Overlap, with its note, when the parts come to more than the total", () => {
    render(<LeftoverLine id="x" breakdown={breakdown(100, [{ key: "a", label: "a", value: 130 }])} format={String} />);
    expect(screen.getByTestId("x-overlap").textContent).toContain("Overlap");
    expect(screen.getByTestId("x-overlap-value").textContent).toBe("30");
  });
});
