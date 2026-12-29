// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { FundingSharesView, FundingStatus } from "../src/api";
import { SourceCard } from "../src/pages/Funding";

// BOS-4677 (DR-099 question 7, design BOS-4672): the "Shares between companies" block on a subscription's card. The
// first part reads the words and drives the controls; the second lays the real card out with the real styles.css in
// Chromium at the owner's screens and a phone. Skipped, not failed, where no browser is installed.
const css = readFileSync(resolve(process.cwd(), "src/styles.css"), "utf8");
const HOUR = 3_600_000;
const iso = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
const tokens = (output: number) => ({ input: 11_000, output, cacheRead: 3_800_000, cacheWrite: 205_000, total: 11_000 + output + 3_800_000 + 205_000 });

type Week = NonNullable<FundingStatus["weeklyShares"]>[number];
const week = (over: Partial<Week> = {}): Week => ({
  window: "seven_day",
  state: "read",
  readAt: iso(-0.1),
  resetsAt: iso(48),
  total: 750,
  parts: [
    { companyId: "a", name: "Acme", share: 600 },
    { companyId: "b", name: "Birch", share: 90 },
    { companyId: "c", name: "Cedar", share: 40 },
    { companyId: "d", name: "Dune", share: 20 },
  ],
  outside: 0,
  learning: false,
  steps: [{ weekLeft: 0.5, used: { a: 60, b: 9, c: 4, d: 2 }, outside: 0 }],
  weekLeft: 0.2,
  weekEndsAt: iso(48),
  ...over,
});

const sharesView = (over: Partial<FundingSharesView> = {}): FundingSharesView => ({
  lending: true,
  total: 90,
  shares: [
    { companyId: "a", name: "Acme", percent: 50 },
    { companyId: "b", name: "Birch", percent: 30 },
    { companyId: "c", name: "Cedar", percent: 10 },
  ],
  noShare: [
    { companyId: "d", name: "Dune" },
    { companyId: "e", name: "Elm" },
  ],
  ...over,
});

const baseSource = { id: "f1", name: "Claude Max", kind: "subscription", provider: "anthropic", monthlyGrantMicros: null, quotaHoldAt: 0.95, quotaDisabledWindows: [] as string[] };

function status(over: Partial<Omit<FundingStatus, "source">> & { source?: Partial<FundingStatus["source"]> } = {}): FundingStatus {
  const { source: sourceOver, ...rest } = over;
  const base = {
    source: { ...baseSource, ...(sourceOver ?? {}) },
    credit: null,
    quota: [{ window: "seven_day", utilization: 0.75, resetsAt: iso(48), status: null, overageInUse: false, observedAt: iso(-0.1) }],
    windowsSeen: ["seven_day"],
    forecasts: {},
    daily: [],
    byCompany: [],
    weeklyShares: [week()],
    shares: sharesView(),
    weeks: [],
    totalSpentMicros: 0,
    coverage: "boss_man_runs_only",
  } as FundingStatus;
  return { ...base, ...rest, source: base.source } as FundingStatus;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const block = (s: FundingStatus) => render(<SourceCard s={s} />).container.querySelector<HTMLElement>("[data-testid='funding-shares']");
const row = (container: HTMLElement, key: string) => container.querySelector<HTMLElement>(`[data-testid='share-row-${key}']`)!;
const changeShares = () => fireEvent.click(screen.getByRole("button", { name: "Change shares" }));
const input = (name: string) => screen.getByLabelText(name) as HTMLInputElement;

describe("the Shares between companies block (BOS-4677)", () => {
  it("shows for a Claude subscription with two or more companies, and not for other plans, kinds or one company", () => {
    expect(block(status())).not.toBeNull();
    cleanup();
    expect(block(status({ source: { provider: "openai" } }))).toBeNull();
    cleanup();
    expect(block(status({ source: { provider: "google" } }))).toBeNull();
    cleanup();
    expect(block(status({ source: { provider: "synthetic" } }))).toBeNull();
    cleanup();
    expect(block(status({ source: { kind: "api_payg" } }))).toBeNull();
    cleanup();
    expect(block(status({ shares: null }))).toBeNull();
    cleanup();
    expect(block(status({ shares: sharesView({ total: 0, shares: [], noShare: [{ companyId: "d", name: "Dune" }] }) }))).toBeNull();
  });

  it("still shows the block for one company that holds a saved share, so the owner can see or remove it", () => {
    const el = block(
      status({
        shares: sharesView({ total: 30, shares: [{ companyId: "a", name: "Acme", percent: 30 }], noShare: [] }),
        weeklyShares: [week({ total: 300, parts: [{ companyId: "a", name: "Acme", share: 300 }], steps: [{ weekLeft: 0.5, used: { a: 30 }, outside: 0 }] })],
      }),
    );
    expect(el).not.toBeNull();
    expect(row(el!, "a").textContent).toContain("Acme");
    expect(row(el!, "a").textContent).toContain("Share 30%");
    expect(screen.getByRole("button", { name: "Change shares" })).toBeTruthy();
  });

  it("state 1: says none are set, one line and Set shares", () => {
    const el = block(status({ shares: sharesView({ total: 0, shares: [], noShare: [{ companyId: "a", name: "Acme" }, { companyId: "b", name: "Birch" }] }) }))!;
    expect(el.textContent).toContain("Shares between companies: none set");
    expect(el.textContent).toContain("Every company uses this plan as it needs to.");
    expect(screen.getByRole("button", { name: "Set shares" })).toBeTruthy();
  });

  it("state 2: shows a % box for each company with a share, the no-share summary, the total and the two choices, and the undrawn no-share list can be opened to give a share", () => {
    block(status());
    changeShares();
    expect(input("Acme").value).toBe("50");
    expect(input("Birch").value).toBe("30");
    expect(input("Cedar").value).toBe("10");
    expect(screen.getByText("Companies with no share (2)")).toBeTruthy();
    expect(screen.getByText("10% between them")).toBeTruthy();
    expect(screen.getByText("Shares add up to 90%. The other 10% goes to companies with no share.")).toBeTruthy();
    expect(screen.getByText("When a company isn't using its share")).toBeTruthy();
    expect((screen.getByLabelText(/Lend it to the others/) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText(/Keep it until the reset/) as HTMLInputElement).checked).toBe(false);
    expect(screen.getByRole("button", { name: "Save shares" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove all shares" })).toBeTruthy();
    // A no-share company can be given a share in the fold (Dune is one of the two).
    fireEvent.change(input("Dune"), { target: { value: "5" } });
    expect(screen.getByText("Shares add up to 95%. The other 5% goes to companies with no share.")).toBeTruthy();
    fireEvent.change(input("Elm"), { target: { value: "5" } });
    expect(screen.getByText("Companies with no share (0)")).toBeTruthy();
    expect(screen.queryByText(/% between them/)).toBeNull();
    expect(screen.queryByText("nothing left")).toBeNull();
  });

  it("state 1 to editing: with no shares saved, every company has a % box", () => {
    block(status({ shares: sharesView({ total: 0, shares: [], noShare: [{ companyId: "a", name: "Acme" }, { companyId: "b", name: "Birch" }, { companyId: "c", name: "Cedar" }] }) }));
    fireEvent.click(screen.getByRole("button", { name: "Set shares" }));
    for (const name of ["Acme", "Birch", "Cedar"]) expect(input(name).value).toBe("");
    expect(screen.queryByRole("button", { name: "Remove all shares" })).toBeNull();
    fireEvent.change(input("Acme"), { target: { value: "60" } });
    fireEvent.change(input("Birch"), { target: { value: "40" } });
    expect(screen.getByText("Shares add up to 100%. Companies with no share can only borrow.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save shares" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shares at 100%: says what happens to companies with no share, and to a company added later, with lending on or off", () => {
    block(status({ shares: sharesView({ lending: false }) }));
    changeShares();
    fireEvent.change(input("Acme"), { target: { value: "60" } });
    expect(screen.getByText("Shares add up to 100%. Companies with no share can't start routine work on this plan.")).toBeTruthy();
    cleanup();
    block(status({ shares: sharesView({ lending: true }) }));
    changeShares();
    fireEvent.change(input("Acme"), { target: { value: "60" } });
    expect(screen.getByText("Shares add up to 100%. Companies with no share can only borrow.")).toBeTruthy();
    cleanup();
    const all = [{ companyId: "a", name: "Acme", percent: 50 }, { companyId: "b", name: "Birch", percent: 30 }, { companyId: "c", name: "Cedar", percent: 20 }];
    block(status({ shares: sharesView({ lending: false, total: 100, shares: all, noShare: [] }) }));
    changeShares();
    expect(screen.getByText("Shares add up to 100%. A company you add later can't start routine work on this plan until you give it a share.")).toBeTruthy();
    cleanup();
    block(status({ shares: sharesView({ lending: true, total: 100, shares: all, noShare: [] }) }));
    changeShares();
    expect(screen.getByText("Shares add up to 100%.")).toBeTruthy();
  });

  it("opens the no-share row and keeps it open while a box in it has an error", () => {
    block(status());
    changeShares();
    const details = document.querySelector<HTMLDetailsElement>("details.share-noshares")!;
    expect(details.open).toBe(false);
    fireEvent.change(input("Dune"), { target: { value: "12.5" } });
    expect(details.open).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe("Use a whole number from 0 to 100.");
  });

  it("before saving, names the no-share group once, leaves it out at 100%, and gives a waiter and a borrower their own lines across weekly limits", () => {
    const manyUse = week({ steps: [{ weekLeft: 0, used: { a: 5, b: 5, c: 2, d: 20 } }], weekLeft: 0 });
    block(status({ weeklyShares: [manyUse] }));
    changeShares();
    expect(screen.getByText("Companies with no share already used more than their new share this week and are borrowing from the others.")).toBeTruthy();
    expect(screen.queryByText(/Dune already/)).toBeNull();
    expect(screen.queryByText(/Elm already/)).toBeNull();
    cleanup();
    block(status({ weeklyShares: [manyUse] }));
    changeShares();
    fireEvent.change(input("Acme"), { target: { value: "60" } });
    expect(document.querySelectorAll(".share-warning")).toHaveLength(0);
    cleanup();
    const waitWeek = week({ window: "seven_day", total: 750, steps: [{ weekLeft: 0, used: { a: 48, b: 28.5, c: 9.5, d: 8 } }], weekLeft: 0 });
    const borrowWeek = week({ window: "seven_day_overage_included", total: 500, steps: [{ weekLeft: 0, used: { a: 47.5, b: 30, c: 9.5, d: 5 } }], weekLeft: 0 });
    block(status({ weeklyShares: [waitWeek, borrowWeek] }));
    changeShares();
    expect(screen.getByText(/^This week: Acme already used more than its new share, so its routine work will wait for spare allowance, or until /)).toBeTruthy();
    expect(screen.getByText("Fable (this week): Birch already used more than its new share and is borrowing from the others.")).toBeTruthy();
  });

  it("no-share row under 100% when held waits for the reset with lending off, and for spare allowance or the reset with lending on", () => {
    const held = week({ steps: [{ weekLeft: 0, used: { a: 40, b: 25, c: 9, d: 20 } }], weekLeft: 0 });
    const on = block(status({ weeklyShares: [held] }))!;
    expect(row(on, "no-share").textContent).toContain("Routine work held");
    expect(row(on, "no-share").textContent).toContain("Waiting for spare allowance. Starts by itself, or at ");
    cleanup();
    const off = block(status({ shares: sharesView({ lending: false }), weeklyShares: [held] }))!;
    expect(row(off, "no-share").textContent).toContain("Routine work held");
    expect(row(off, "no-share").textContent).toContain("None left. Routine work waits until ");
  });

  it("no-share row at 100% when held shows use of the plan and says it can only borrow or cannot start; a 0% saved share says the same of its own share", () => {
    const shares100 = sharesView({
      total: 100,
      shares: [
        { companyId: "a", name: "Acme", percent: 50 },
        { companyId: "b", name: "Birch", percent: 30 },
        { companyId: "c", name: "Cedar", percent: 20 },
      ],
      noShare: [{ companyId: "d", name: "Dune" }],
    });
    const held100 = week({ steps: [{ weekLeft: 0, used: { a: 45, b: 26, c: 21, d: 2.5 } }], weekLeft: 0 });
    const on = block(status({ shares: shares100, weeklyShares: [held100] }))!;
    expect(row(on, "no-share").textContent).toContain("Routine work held");
    expect(row(on, "no-share").textContent).toContain("Waiting for spare allowance. Starts by itself when there is some.");
    expect(row(on, "no-share").textContent).toContain("3% of plan used");
    expect(row(on, "no-share").textContent).not.toContain("0% used");
    cleanup();
    const off = block(status({ shares: sharesView({ ...shares100, lending: false }), weeklyShares: [held100] }))!;
    expect(row(off, "no-share").textContent).toContain("Routine work held");
    expect(row(off, "no-share").textContent).toContain("No share left for them. Routine work can't start on this plan.");
    cleanup();
    const idle = block(status({ shares: shares100, weeklyShares: [week({ steps: [{ weekLeft: 0, used: { a: 20, b: 10, c: 10 } }], weekLeft: 0 })] }))!;
    expect(row(idle, "no-share").textContent).not.toContain("Borrowing");
    expect(row(idle, "no-share").textContent).toContain("Can borrow what is spare");
    expect(row(idle, "no-share").textContent).toContain("0% of plan used");
    cleanup();
    const uses = block(status({ shares: shares100, weeklyShares: [week({ steps: [{ weekLeft: 0, used: { a: 20, b: 10, c: 10, d: 2 } }], weekLeft: 0 })] }))!;
    expect(row(uses, "no-share").textContent).toContain("Borrowing");
    expect(row(uses, "no-share").textContent).toContain("Borrowing from the others");
    expect(row(uses, "no-share").textContent).toContain("2% of plan used");
    cleanup();
    const zeroView = sharesView({
      total: 90,
      shares: [
        { companyId: "a", name: "Acme", percent: 0 },
        { companyId: "b", name: "Birch", percent: 50 },
        { companyId: "c", name: "Cedar", percent: 40 },
      ],
      noShare: [],
    });
    const zeroOff = block(status({ shares: sharesView({ ...zeroView, lending: false }), weeklyShares: [week({ steps: [{ weekLeft: 0, used: { a: 2, b: 30, c: 20 } }], weekLeft: 0 })] }))!;
    expect(row(zeroOff, "a").textContent).toContain("Routine work held");
    expect(row(zeroOff, "a").textContent).toContain("Its share is 0%. Routine work can't start on this plan.");
    expect(row(zeroOff, "a").textContent).toContain("2% of plan used");
    cleanup();
    const zeroOn = block(status({ shares: zeroView, weeklyShares: [week({ steps: [{ weekLeft: 0, used: { a: 2, b: 30, c: 20 } }], weekLeft: 0 })] }))!;
    expect(row(zeroOn, "a").textContent).toContain("Borrowing");
    expect(row(zeroOn, "a").textContent).toContain("Borrowing from the others");
  });

  it("with lending off and every company given a share under 100%, says routine work won't use the rest", () => {
    block(
      status({
        shares: sharesView({
          lending: false,
          total: 90,
          shares: [
            { companyId: "a", name: "Acme", percent: 50 },
            { companyId: "b", name: "Birch", percent: 30 },
            { companyId: "c", name: "Cedar", percent: 10 },
          ],
          noShare: [],
        }),
      }),
    );
    changeShares();
    expect(screen.getByText("Shares add up to 90%. Routine work won't use the other 10%, because nothing is lent.")).toBeTruthy();
  });

  it("leaves out weekly limits switched off in Hold settings from warnings and other weekly limits", () => {
    block(
      status({
        source: { quotaDisabledWindows: ["seven_day_overage_included"] },
        weeklyShares: [week(), week({ window: "seven_day_overage_included", total: 100, parts: [], steps: [{ weekLeft: 0.5, used: { a: 10 } }] })],
      }),
    );
    expect(screen.queryByText(/Other weekly limits/)).toBeNull();
    cleanup();
    const manyUse = week({ steps: [{ weekLeft: 0, used: { a: 60, b: 9, c: 4, d: 20 } }], weekLeft: 0 });
    block(status({ source: { quotaDisabledWindows: ["seven_day"] }, weeklyShares: [manyUse] }));
    changeShares();
    expect(document.querySelectorAll(".share-warning")).toHaveLength(0);
  });

  it("state 5: over 100% shows the red line, says how much to take off, switches Save off and says nothing is left for companies with no share", () => {
    block(status());
    changeShares();
    fireEvent.change(input("Acme"), { target: { value: "60" } });
    fireEvent.change(input("Birch"), { target: { value: "40" } });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe("Shares add up to 110%. Take off 10% to save.");
    expect((screen.getByRole("button", { name: "Save shares" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("nothing left")).toBeTruthy();
  });

  it("before saving, names any company already over its new share and says routine work will wait", () => {
    block(status({ shares: sharesView({ lending: false }) }));
    changeShares();
    fireEvent.change(input("Acme"), { target: { value: "10" } });
    expect(screen.getByText(/Acme already used more than its new share this week, so routine work will wait until/)).toBeTruthy();
  });

  it("refuses a box that isn't a whole percentage from 0 to 100, and switches Save off", () => {
    block(status());
    changeShares();
    fireEvent.change(input("Acme"), { target: { value: "12.5" } });
    expect(screen.getByRole("alert").textContent).toBe("Use a whole number from 0 to 100.");
    expect((screen.getByRole("button", { name: "Save shares" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("state 3: lending on shows Borrowing, used %, kept, Share %, the no-share row, the small print and an outside line", () => {
    const el = block(status({ weeklyShares: [week({ outside: 42 })] }))!;
    expect(el.textContent).toContain("Shares between companies");
    expect(el.textContent).toContain("This week, resets");
    expect(el.textContent).toContain("Whole plan 75% used.");
    const acme = row(el, "a");
    expect(acme.textContent).toContain("Acme");
    expect(acme.textContent).toContain("Borrowing");
    expect(acme.textContent).toContain("126% used");
    expect(acme.textContent).toContain("Used all of its share, and borrowing from the others");
    expect(acme.textContent).toContain("Share 50%");
    const birch = row(el, "b");
    expect(birch.textContent).toContain("32% used");
    expect(birch.textContent).toContain("18% still kept for it");
    expect(birch.textContent).toContain("Share 30%");
    const rest = row(el, "no-share");
    expect(rest.textContent).toContain("Companies with no share (2)");
    expect(rest.textContent).toContain("21% used");
    expect(rest.textContent).toContain("20% still kept for them");
    expect(rest.textContent).toContain("10% between them");
    expect(el.textContent).toContain("Each bar is that company's own share. Worked out from each company's runs, so these are close estimates.");
    expect(el.textContent).toContain("Outside Boss Man or not itemised: 4.2% of the plan.");
  });

  it("state 4: lending off marks the company at its share as held, with None left and % left on the others", () => {
    const el = block(status({ shares: sharesView({ lending: false }) }))!;
    const acme = row(el, "a");
    expect(acme.textContent).toContain("Routine work held");
    expect(acme.textContent).toContain("None left. Routine work waits until");
    expect(acme.textContent).not.toContain("Borrowing");
    expect(row(el, "b").textContent).toContain("68% left");
    expect(row(el, "c").textContent).toContain("58% left");
    expect(row(el, "no-share").textContent).toContain("79% left");
  });

  it("state 6: an old reading says when it was taken and that the figures are estimated", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(2026, 11, 23, 12, 0, 0));
      const at = new Date(2026, 11, 23, 7, 10, 0);
      const el = block(status({ weeklyShares: [week({ state: "estimated", readAt: at.toISOString() })] }))!;
      expect(el.textContent).toContain("No new reading from Claude since 07:10 today. These figures are estimated from the runs since then.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("says shares wait for the plan's first reading, and skips a limit switched off in Hold settings", () => {
    const waiting = block(status({ weeklyShares: [] }))!;
    expect(waiting.textContent).toContain("Waiting for this plan's first reading. Shares start to apply once it arrives; nothing is held by them until then.");
    cleanup();
    const off = block(status({ source: { quotaDisabledWindows: ["seven_day"] } }))!;
    expect(off.textContent).toContain("This limit is switched off in Hold settings, so shares don't hold routine work on it.");
    expect(row(off, "a").textContent).not.toContain("Routine work held");
  });

  it("folds other weekly limits and shows the fullest by name", () => {
    const el = block(
      status({
        weeklyShares: [week(), week({ window: "seven_day_overage_included", total: 100, parts: [], steps: [{ weekLeft: 0.5, used: { a: 10 } }] })],
      }),
    )!;
    expect(el.textContent).toContain("This week, resets");
    expect(el.textContent).toContain("Other weekly limits (1)");
    expect(el.textContent).toContain("Fable (this week)");
  });

  it("with more than five companies puts borrowing or held first, shows five and folds the rest", () => {
    const names = ["Acme", "Birch", "Cedar", "Dune", "Elm", "Fern", "Giselle", "Heather"];
    const shares = names.map((name, i) => ({ companyId: `c${i}`, name, percent: 10 }));
    const weekMany = week({
      total: 360,
      parts: shares.map((s, i) => ({ companyId: s.companyId, name: s.name, share: i === 7 ? 200 : i === 6 ? 100 : 10 })),
      steps: [{ weekLeft: 0.5, used: { c0: 1, c1: 1, c2: 1, c3: 1, c4: 1, c5: 1, c6: 10, c7: 20 }, outside: 0 }],
    });
    const container = render(<SourceCard s={status({ shares: sharesView({ total: 80, shares, noShare: [] }), weeklyShares: [weekMany] })} />).container;
    const el = container.querySelector<HTMLElement>("[data-testid='funding-shares']")!;
    const visible = [...el.querySelectorAll<HTMLElement>(".share-rows > .share-row")];
    expect(visible).toHaveLength(5);
    expect(visible[0]!.textContent).toContain("Giselle");
    expect(visible[1]!.textContent).toContain("Heather");
    expect(el.querySelectorAll(".share-row")).toHaveLength(8); // five shown + three inside the fold
    expect(el.textContent).toContain("3 more companies");
  });

  it("sends the whole list and lending choice on Save, goes back to the view and focuses Change shares", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === "/api/secrets") return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify(sharesView({ total: 85, shares: [{ companyId: "a", name: "Acme", percent: 45 }, { companyId: "b", name: "Birch", percent: 30 }, { companyId: "c", name: "Cedar", percent: 10 }], noShare: [{ companyId: "d", name: "Dune" }, { companyId: "e", name: "Elm" }] })), { status: init?.method === "PUT" ? 200 : 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    block(status());
    changeShares();
    fireEvent.change(input("Acme"), { target: { value: "45" } });
    fireEvent.click(screen.getByRole("button", { name: "Save shares" }));
    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit?]>;
    await waitFor(() => expect(calls.some(([, i]) => i?.method === "PUT")).toBe(true));
    const [url, init] = calls.find(([, i]) => i?.method === "PUT")!;
    expect(url).toBe("/api/funding-sources/f1/shares");
    expect(init!.method).toBe("PUT");
    expect(JSON.parse(String(init!.body))).toEqual({
      shares: [
        { companyId: "a", percent: 45 },
        { companyId: "b", percent: 30 },
        { companyId: "c", percent: 10 },
      ],
      lending: true,
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Change shares" }));
    }, { timeout: 5000 });
  });

  it("after Save uses the new shares' figures, not the server's standing for the old shares", async () => {
    const standing = {
      a: { mayStart: true, why: "in_share" as const, together: false, line: 47.5, used: 20, kept: 8, held: null, inside: true },
      b: { mayStart: true, why: "in_share" as const, together: false, line: 28.5, used: 10, kept: 10, held: null, inside: true },
      c: { mayStart: true, why: "in_share" as const, together: false, line: 9.5, used: 1, kept: 5, held: null, inside: true },
      d: { mayStart: true, why: "in_share" as const, together: true, line: 9.5, used: 2, kept: 3, held: null, inside: true },
    };
    const afterShares = sharesView({
      total: 50,
      shares: [
        { companyId: "a", name: "Acme", percent: 10 },
        { companyId: "b", name: "Birch", percent: 30 },
        { companyId: "c", name: "Cedar", percent: 10 },
      ],
      noShare: [{ companyId: "d", name: "Dune" }, { companyId: "e", name: "Elm" }],
    });
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url) === "/api/secrets") return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify(afterShares), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const el = block(status({ weeklyShares: [week({ standing })] }))!;
    expect(row(el, "a").textContent).toContain("42% used");
    changeShares();
    fireEvent.change(input("Acme"), { target: { value: "10" } });
    fireEvent.click(screen.getByRole("button", { name: "Save shares" }));
    await waitFor(() => {
      expect(row(el, "a").textContent).toContain("Share 10%");
      expect(row(el, "a").textContent).toContain("Borrowing");
      expect(row(el, "a").textContent).toContain("632% used");
    }, { timeout: 5000 });
    expect(row(el, "a").textContent).not.toContain("42% used");
    expect(row(el, "a").textContent).not.toContain("8% still kept for it");
  });

  it("Cancel returns to the view and focuses Change shares", () => {
    block(status());
    changeShares();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Change shares" })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Change shares" }));
  });

  it("Remove all shares asks once, clears them, returns to none set and focuses Set shares", async () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url) === "/api/secrets") return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify(sharesView({ total: 0, shares: [], noShare: [{ companyId: "a", name: "Acme" }, { companyId: "b", name: "Birch" }] })), { status: 200, headers: { "content-type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    block(status());
    changeShares();
    fireEvent.click(screen.getByRole("button", { name: "Remove all shares" }));
    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit?]>;
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("Remove all shares"));
    expect(calls.some(([, i]) => i?.method === "PUT")).toBe(false);
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Remove all shares" }));
    await waitFor(() => expect(calls.some(([, i]) => i?.method === "PUT")).toBe(true));
    const [url, init] = calls.find(([, i]) => i?.method === "PUT")!;
    expect(url).toBe("/api/funding-sources/f1/shares");
    expect(JSON.parse(String(init!.body))).toEqual({ shares: [] });
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Set shares" }));
    }, { timeout: 5000 });
    expect(document.querySelector("[data-testid='funding-shares']")!.textContent).toContain("Shares between companies: none set");
  });

  it("takes saved rows and the Routine work held pill from the server's standing, so the pill follows held and not the bar (BOS-4676)", () => {
    const standing = {
      a: { mayStart: true, why: "in_share" as const, together: false, line: 47.5, used: 20, kept: 8, held: "over_share" as const, inside: true },
      b: { mayStart: false, why: "over_share" as const, together: false, line: 28.5, used: 30, kept: 0, held: null, inside: false },
      d: { mayStart: true, why: "in_share" as const, together: true, line: 9.5, used: 2, kept: 3, held: null, inside: true },
    };
    const el = block(status({ weeklyShares: [week({ standing })] }))!;
    expect(row(el, "a").textContent).toContain("42% used");
    expect(row(el, "a").textContent).toContain("Routine work held");
    expect(row(el, "b").textContent).toContain("105% used");
    expect(row(el, "b").textContent).not.toContain("Routine work held");
  });
});

const uncovered = (companyId: string, name: string, agents: string[], canChoose = true) => ({ companyId, name, canChoose, agents: agents.map((a, i) => ({ id: `${companyId}-${i}`, name: a })) });

describe("agents the shares don't cover (BOS-4727)", () => {
  const part = () => screen.queryByTestId("shares-not-covered");

  it("names one company and its agents, what it means and how to bring them in, each name a link to that agent", () => {
    block(status({ outside: [uncovered("a", "Acme", ["Ada", "Bo"])] }));
    const text = part()!.textContent!;
    expect(text).toContain("Not covered by a share");
    expect(text).toContain("Acme: Ada, Bo");
    expect(text).toContain("An agent with no account saved runs on its company's own Claude login or API key, so shares don't count or hold its work.");
    expect(text).toContain("If that login is this plan's, the work still uses up this plan.");
    expect(text).toContain("open it, choose Claude Max under Paid from (it may already be showing), then press Save.");
    expect(text).not.toContain("can't be chosen");
    expect(screen.getByRole("link", { name: "Bo" }).getAttribute("href")).toBe("#/agents/a-1");
  });

  it("names several companies one by one and folds a long list", () => {
    block(status({ outside: ["Acme", "Birch", "Cedar", "Dune", "Elm"].map((n, i) => uncovered(`c${i}`, n, ["Ada"])) }));
    expect([...part()!.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["Acme: Ada", "Birch: Ada", "Cedar: Ada", "Dune: Ada", "Elm: Ada"]);
    expect(part()!.querySelectorAll("details li")).toHaveLength(2);
    expect(part()!.textContent).toContain("2 more companies");
  });

  it("says what to do first when a company can't use the plan yet, with a link to that company's secrets", () => {
    block(status({ outside: [uncovered("a", "Acme", ["Ada"], false), uncovered("b", "Birch", ["Bo"])] }));
    const [acme, birch] = [...part()!.querySelectorAll("li")];
    expect(acme!.textContent).toContain(
      "Claude Max can't be chosen for Acme yet. To allow it, give Acme the login Claude Max uses. Acme's agents then use Claude Max in place of the Claude login they have now. Open Acme's variables. If CLAUDE_CODE_OAUTH_TOKEN is listed, press Remove beside it. Under Add choose Claude setup-token, under Value choose the saved login Claude Max uses, choose Every agent in this company, then press Save.",
    );
    expect(birch!.textContent).toBe("Birch: Bo");
    expect(screen.getByRole("link", { name: "Acme's variables" }).getAttribute("href")).toBe("#/settings/a/secrets");
  });

  it("shows nothing when there are none, when no shares are set, or when the server doesn't say", () => {
    block(status({ outside: [] }));
    expect(part()).toBeNull();
    cleanup();
    block(status());
    expect(part()).toBeNull();
    cleanup();
    block(status({ shares: sharesView({ total: 0, shares: [] }), outside: [] }));
    expect(part()).toBeNull();
  });

  it("says so when it couldn't be checked, and shows the agents before the plan's first reading", () => {
    block(status({ outside: null }));
    expect(part()!.textContent).toContain("Boss Man couldn't check which agents the shares miss.");
    cleanup();
    const el = block(status({ weeklyShares: [], outside: [uncovered("a", "Acme", ["Ada"])] }))!;
    expect(el.textContent).toContain("Waiting for this plan's first reading.");
    expect(part()!.textContent).toContain("Acme: Ada");
  });
});

type Page = { setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>; evaluate: <T>(fn: () => T) => Promise<T>; screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>; close: () => Promise<void> };
type Browser = { newPage: (opts?: { viewport?: { width: number; height: number }; deviceScaleFactor?: number; hasTouch?: boolean; isMobile?: boolean }) => Promise<Page>; close: () => Promise<void> };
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

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2, hasTouch: false },
  { name: "brave-1667", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "foldable-724", viewport: { width: 724, height: 1667 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
  { name: "phone-380", viewport: { width: 380, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

/** Renders the real card in jsdom (clicking to the state if needed) and returns its HTML for the browser. */
function htmlFor(stateName: string, build: () => FundingStatus, act?: () => void): string {
  const { container } = render(<SourceCard s={build()} />);
  act?.();
  const html = container.innerHTML;
  cleanup();
  return html;
}

const manyShares = (count: number) =>
  sharesView({
    total: count * 10,
    shares: Array.from({ length: count }, (_, i) => ({ companyId: `c${i}`, name: `Company ${String.fromCharCode(65 + i)}`, percent: 10 })),
    noShare: [],
  });

const states: Array<{ name: string; build: () => FundingStatus; act?: () => void }> = [
  { name: "none-set", build: () => status({ shares: sharesView({ total: 0, shares: [], noShare: [{ companyId: "d", name: "Dune" }, { companyId: "e", name: "Elm" }] }) }) },
  {
    name: "editing",
    build: () => status(),
    act: () => fireEvent.click(screen.getByRole("button", { name: "Change shares" })),
  },
  {
    name: "editing-over-100",
    build: () => status(),
    act: () => {
      fireEvent.click(screen.getByRole("button", { name: "Change shares" }));
      fireEvent.change(input("Acme"), { target: { value: "60" } });
      fireEvent.change(input("Birch"), { target: { value: "40" } });
    },
  },
  { name: "in-use-lending-on", build: () => status({ weeklyShares: [week({ outside: 42 })] }) },
  { name: "in-use-lending-off", build: () => status({ shares: sharesView({ lending: false }) }) },
  {
    name: "no-recent-reading",
    build: () => status({ weeklyShares: [week({ state: "estimated", readAt: iso(-2) })] }),
  },
  {
    name: "other-weekly-limits",
    build: () => status({ weeklyShares: [week(), week({ window: "seven_day_overage_included", total: 100, parts: [], steps: [{ weekLeft: 0.5, used: { a: 10 } }] })] }),
  },
  {
    name: "many-companies",
    build: () =>
      status({
        shares: manyShares(12),
        weeklyShares: [
          week({
            total: 510,
            parts: [],
            steps: [{ weekLeft: 0.5, used: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`c${i}`, i === 11 ? 40 : 1])) }],
          }),
        ],
      }),
  },
  {
    name: "no-reading-yet",
    build: () => status({ weeklyShares: [] }),
  },
  { name: "uncovered-one", build: () => status({ outside: [uncovered("a", "Acme", ["Ada", "Bo"])] }) },
  { name: "uncovered-cant-choose", build: () => status({ outside: [uncovered("a", "Acme", ["Ada", "Bo"], false)] }) },
  {
    name: "uncovered-many",
    build: () =>
      status({
        outside: ["Acme", "Birch", "AVeryLongCompanyNameWithNoSpacesInItAtAllToWrapOn", "Dune", "Elm"].map((name, i) => uncovered(`c${i}`, name, Array.from({ length: 14 }, (_, n) => `Agent ${n + 1} - Senior Web Developer`), i % 2 === 0)),
      }),
    act: () => document.querySelectorAll<HTMLDetailsElement>("[data-testid='shares-not-covered'] details").forEach((d) => (d.open = true)),
  },
];

describe.skipIf(!browser)("its layout in a real browser (BOS-4677)", () => {
  for (const d of devices) {
    it(`${d.name}: every state stays inside its card and the page, with 44 px controls and non-overlapping rows`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        for (const state of states) {
          const card = htmlFor(state.name, state.build, state.act);
          await page.setContent(
            `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="grid-cards">${card}</div></main></body></html>`,
            { waitUntil: "load" },
          );
          const got = await page.evaluate(() => {
            const card = document.querySelector(".source-card") as HTMLElement;
            const block = card.querySelector("[data-testid='funding-shares']") as HTMLElement;
            const rects = (sel: string) => [...block.querySelectorAll<HTMLElement>(sel)].map((el) => {
              const r = el.getBoundingClientRect();
              return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, text: (el.textContent ?? "").trim().slice(0, 40), what: `${el.tagName}.${el.className}` };
            });
            const controls = rects("button, input.share-input, .share-option");
            const rows = rects(".share-row");
            const head = rects(".shares-head")[0];
            const heading = rects(".shares-title")[0];
            const change = rects(".shares-head button")[0];
            return {
              cardOverflow: card.scrollWidth - card.clientWidth,
              pageOverflow: document.documentElement.scrollWidth - innerWidth,
              blockOverflow: block.scrollWidth - block.clientWidth,
              controls: controls.map((c) => ({ height: c.height, text: c.text, right: c.right, what: c.what })),
              rows,
              blockBox: { left: block.getBoundingClientRect().left, right: block.getBoundingClientRect().right },
              head,
              heading,
              change,
              // Every line box of the "Not covered" part, so a wrapped sentence is measured line by line.
              uncovered: [...block.querySelectorAll<HTMLElement>("[data-testid='shares-not-covered'] :is(h4, p, li, a, summary)")].flatMap((el) => [...el.getClientRects()].map((r) => ({ left: r.left, right: r.right, height: r.height, link: el.tagName === "A" }))),
              uncoveredTop: rects("[data-testid='shares-not-covered']")[0]?.top ?? null,
              lastRowBottom: Math.max(...rows.map((r) => r.bottom)),
              inputProblem: rects(".error").map((e) => ({ text: e.text, right: e.right })),
            };
          });
          const where = `${state.name} at ${d.name}`;
          expect(got.cardOverflow, where).toBeLessThanOrEqual(1);
          expect(got.pageOverflow, where).toBeLessThanOrEqual(1);
          expect(got.blockOverflow, where).toBeLessThanOrEqual(1);
          for (const c of got.controls) {
            expect(c.height, `${where}: control ${c.text || c.what} is too short`).toBeGreaterThanOrEqual(43.5);
            expect(c.right, where).toBeLessThanOrEqual(got.blockBox.right + 1);
          }
          for (const r of got.rows) {
            expect(r.left, where).toBeGreaterThanOrEqual(got.blockBox.left - 1);
            expect(r.right, where).toBeLessThanOrEqual(got.blockBox.right + 1);
          }
          if (state.name.startsWith("uncovered")) {
            expect(got.uncovered.length, where).toBeGreaterThan(4);
            expect(got.uncoveredTop, `${where}: the part sits under the rows`).toBeGreaterThanOrEqual(got.lastRowBottom);
            for (const r of got.uncovered) {
              expect(r.left, where).toBeGreaterThanOrEqual(got.blockBox.left - 1);
              expect(r.right, where).toBeLessThanOrEqual(got.blockBox.right + 1);
              if (r.link) expect(r.height, `${where}: a link is too short to press`).toBeGreaterThanOrEqual(20);
            }
          }
          if (d.name === "phone-390" && got.change && got.heading && Math.abs(got.heading.top - got.change.top) < 4) {
            expect(got.change.left, `${where}: button overlaps the heading`).toBeGreaterThanOrEqual(got.heading.right - 1);
          }
          if (process.env.BOSSMAN_SCRATCH) await page.screenshot({ path: join(process.env.BOSSMAN_SCRATCH, `shares-${state.name}-${d.name}.png`), fullPage: true });
        }
      } finally {
        await page.close();
      }
    }, 180_000);
  }
});
