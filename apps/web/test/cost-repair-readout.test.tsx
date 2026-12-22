// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CostRepairReadout } from "../src/pages/settings/Projects";

// BOS-3415: the cost correction's figures used to be a bare JSON address the owner could not open, which sat loading for
// minutes on the live database. They now have a screen (Settings → Projects → Edit settings → Cost correction) that reads
// the same stored figures and shows them in plain words.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const project = { id: "473754fd-edfe-4179-96d6-267ebd93e294", companyId: "c1", name: "Development" } as never;

const readout = {
  report: {
    dryRun: true,
    months: [
      { month: "2026-10", recordedMicros: 1_000_000_000, tokenPricedMicros: 1_500_000_000, correctedMicros: 1_532_800_000, rows: 10 },
      { month: "2026-11", recordedMicros: 16_000_000_000, tokenPricedMicros: 15_690_430_000, correctedMicros: 15_690_430_000, rows: 20 },
    ],
    runsChanged: 0,
    rowsChanged: 0,
  },
  audit: { duplicateRowCount: 3107, orphanRowCount: 0, mismatchedRowCount: 0 },
  figuresAt: "2026-12-03T10:00:00.000Z",
  held: null,
};

describe("Settings → Projects → Cost correction (BOS-3415)", () => {
  it("shows the per-month figures, the runs/rows line and the audit's three counts", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(readout)));
    render(<CostRepairReadout p={project} />);
    await screen.findByText("2026-11");
    // October's corrected figure and November's (token-priced equals corrected there). usd() is plain dollars, no separators.
    expect(screen.getAllByText("$1532.80").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("$15690.43").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/The correction would change 0 runs \(0 cost rows\)\./)).toBeTruthy();
    expect(screen.getByText(/3107 runs with more than one cost row, 0 cost rows with no run, 0 rows whose company or funding source differs/)).toBeTruthy();
    expect(screen.queryByText(/Held back/)).toBeNull();
  });

  it("says when the correction is held back, with the figure it saw", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ ...readout, held: { at: "2026-12-03T09:00:00.000Z", novMicros: 30_000_000 } })));
    render(<CostRepairReadout p={project} />);
    await screen.findByText(/Held back:/);
    expect(screen.getByText(/\$30\.00/)).toBeTruthy();
  });

  it("shows the error with Retry when the readout fails, then the figures once it works", async () => {
    let fail = true;
    vi.stubGlobal("fetch", vi.fn(async () => (fail ? json({ error: "boom" }, 500) : json(readout))));
    render(<CostRepairReadout p={project} />);
    await screen.findByText(/Couldn't load the cost correction's figures/);
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("2026-11");
  });

  it("does not render an empty table for an answer with neither report nor audit, and retries", async () => {
    let empty = true;
    vi.stubGlobal("fetch", vi.fn(async () => (empty ? json({ report: undefined, audit: null, figuresAt: null, held: null }) : json(readout))));
    render(<CostRepairReadout p={project} />);
    // The quiet server's reply has neither report nor audit: that is not the readout, so show the error with Retry.
    await screen.findByText(/Couldn't load the cost correction's figures/);
    expect(screen.queryByRole("table")).toBeNull();
    empty = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("2026-11");
    expect(screen.getByRole("table")).toBeTruthy();
  });

  // BOS-4268: the old cost-row checks are computed at server start, so an early open answers with audit null. The panel says
  // the check is not ready yet (rather than scanning and timing out), and still shows the per-month figures it does have.
  it("says the old cost-row check is not ready yet when audit is null, and still shows the monthly figures", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ ...readout, audit: null })));
    render(<CostRepairReadout p={project} />);
    await screen.findByText("2026-11");
    expect(screen.getByText(/Old cost-row check: not ready yet\./)).toBeTruthy();
    expect(screen.queryByText(/with more than one cost row/)).toBeNull();
  });

  // BOS-4489: the Refresh link looked dead because it refetched the same read-only figures with no feedback. While it
  // runs it says "Refreshing…" and is disabled, then it says whether the figures changed.
  it("gives visible feedback while refreshing and says when the figures are unchanged", async () => {
    let release: (res: Response) => void = () => {};
    let calls = 0;
    const fetch = vi.fn(async () => {
      calls++;
      if (calls === 1) return json(readout);
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    });
    vi.stubGlobal("fetch", fetch);
    render(<CostRepairReadout p={project} />);
    await screen.findByText("2026-11");
    const button = screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement;
    fireEvent.click(button);
    // Immediately busy: the link reads "Refreshing…", is disabled, and the fetch is in flight.
    const busy = screen.getByRole("button", { name: "Refreshing…" }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("status")).toBeNull();
    await act(async () => {
      release(json(readout));
    });
    const status = await screen.findByRole("status");
    expect(status.textContent).toMatch(/^Figures unchanged — checked /);
    // The readout is still there, read-only, and the button is back to its normal state.
    expect(screen.getByText("2026-11")).toBeTruthy();
    const again = screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement;
    expect(again.disabled).toBe(false);
  });

  it("says the figures were updated when the refreshed readout differs", async () => {
    let calls = 0;
    const fetch = vi.fn(async () => {
      calls++;
      return json(calls === 1 ? readout : { ...readout, audit: { duplicateRowCount: 0, orphanRowCount: 0, mismatchedRowCount: 0 } });
    });
    vi.stubGlobal("fetch", fetch);
    render(<CostRepairReadout p={project} />);
    await screen.findByText("2026-11");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect((await screen.findByRole("status")).textContent).toBe("Figures updated.");
    expect(screen.getByText(/Old cost-row check: 0 runs with more than one cost row/)).toBeTruthy();
  });

  // BOS-4489 review: a failed Refresh must give a visible response in the panel too, and the next click clears it.
  it("shows a failed refresh in the panel and clears the note on the next click", async () => {
    let calls = 0;
    let releaseThird: (res: Response) => void = () => {};
    const fetch = vi.fn(async () => {
      calls++;
      if (calls === 1) return json(readout);
      if (calls === 2) return json({ error: "boom" }, 500);
      return new Promise<Response>((resolve) => {
        releaseThird = resolve;
      });
    });
    vi.stubGlobal("fetch", fetch);
    render(<CostRepairReadout p={project} />);
    await screen.findByText("2026-11");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/^Could not refresh: .*boom/);
    // Figures stay on screen, read-only, and the control returns to normal.
    expect(screen.getByText("2026-11")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(false);
    // The next click clears the failure note while the new request runs, then shows the outcome note.
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(screen.queryByRole("alert")).toBeNull();
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
    expect(screen.getByRole("button", { name: "Refreshing…" })).toBeTruthy();
    await act(async () => {
      releaseThird(json(readout));
    });
    expect((await screen.findByRole("status")).textContent).toMatch(/^Figures unchanged — checked /);
  });

  it("shows a failed refresh when the reply has neither report nor audit", async () => {
    let calls = 0;
    const fetch = vi.fn(async () => {
      calls++;
      return calls === 1 ? json(readout) : json({ report: undefined, audit: null, figuresAt: null, held: null });
    });
    vi.stubGlobal("fetch", fetch);
    render(<CostRepairReadout p={project} />);
    await screen.findByText("2026-11");
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Could not refresh: The server did not return the correction's figures. Try again.");
    expect(screen.getByText("2026-11")).toBeTruthy();
  });

  it("loads once, not on a timer", async () => {
    const fetch = vi.fn(async () => json(readout));
    vi.stubGlobal("fetch", fetch);
    vi.useFakeTimers();
    try {
      render(<CostRepairReadout p={project} />);
      // The figures are read once on mount and never polled (BOS-3415). The fetch resolves as a microtask, so flush it
      // without real time, then advancing well past any poll interval must not send a second request.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("2026-11")).toBeTruthy();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
