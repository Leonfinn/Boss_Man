// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SourceCard } from "../src/pages/Funding";
import type { FundingStatus } from "../src/api";

// BOS-3679: the "Hold routine work at __ %" box on a subscription's funding card could not be typed in on a phone or
// foldable: deleting the number snapped it back to 80, and typing 90 over it jumped to 100. The cause was the box
// snapping on every keystroke (a type="number" spinner plus a clamp in onChange). It is now a plain text box with a
// numeric keypad: it holds an empty or partial value while editing, checks 80 to 100 whole percent on save, and says
// the problem next to the box instead of replacing the value.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const base = {
  credit: null,
  quota: [{ window: "seven_day_overage_included", utilization: 0.33, resetsAt: null, status: null, overageInUse: false, observedAt: new Date().toISOString() }],
  windowsSeen: ["seven_day_overage_included"],
  forecasts: {},
  daily: [],
  totalSpentMicros: 0,
  coverage: "all",
};

const status = (holdAt?: number): FundingStatus =>
  ({
    ...base,
    source: { id: "s1", name: "Claude Max", kind: "subscription", provider: "anthropic", ...(holdAt ? { quotaHoldAt: holdAt } : {}) },
  }) as unknown as FundingStatus;

function stub() {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      const body = url.includes("/api/secrets") ? [] : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

const holdBox = () => screen.getByLabelText("Hold routine work at this percentage") as HTMLInputElement;

describe("Hold routine work at % box (BOS-3679)", () => {
  it("shows the saved percent, as a text box with a numeric keypad and no spinner", () => {
    stub();
    render(<SourceCard s={status(0.9)} />);
    const box = holdBox();
    expect(box.value).toBe("90");
    // A numeric keypad on a phone, but not a spinner box that steps and re-rounds the value.
    expect(box.getAttribute("type")).toBe("text");
    expect(box.getAttribute("inputmode")).toBe("decimal");
    expect(box.getAttribute("step")).toBeNull();
  });

  it("keeps an empty box empty while editing (it does not snap back to 80 or 95)", () => {
    stub();
    render(<SourceCard s={status()} />);
    const box = holdBox();
    fireEvent.change(box, { target: { value: "" } });
    expect(box.value).toBe("");
    // A partial value stays as typed, not rounded.
    fireEvent.change(box, { target: { value: "9" } });
    expect(box.value).toBe("9");
  });

  it("shows 65 as typed while editing (not snapped); saving it is refused with why, since the server takes 80 to 100", () => {
    stub();
    render(<SourceCard s={status(0.8)} />);
    const box = holdBox();
    fireEvent.change(box, { target: { value: "6" } });
    fireEvent.change(box, { target: { value: "65" } });
    expect(box.value).toBe("65");
    expect(within(screen.getByRole("alert")).getByText("Use a whole number from 80 to 100.")).toBeTruthy();
  });

  it("types 90 over the existing value and saves 0.9, never 1", async () => {
    const calls = stub();
    render(<SourceCard s={status(0.8)} />);
    const box = holdBox();
    // Press and hold selects the value, then typing 90 replaces it (the owner's second report).
    fireEvent.change(box, { target: { value: "90" } });
    expect(box.value).toBe("90");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(calls.find((c) => c.method === "PATCH")).toBeTruthy());
    expect(calls.find((c) => c.method === "PATCH")).toMatchObject({ url: "/api/funding-sources/s1", body: { quotaHoldAt: 0.9 } });
  });

  it("clears the box, types a new value and saves it", async () => {
    const calls = stub();
    render(<SourceCard s={status(0.8)} />);
    const box = holdBox();
    fireEvent.change(box, { target: { value: "" } });
    fireEvent.change(box, { target: { value: "86" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(calls.find((c) => c.method === "PATCH")).toBeTruthy());
    expect(calls.find((c) => c.method === "PATCH")).toMatchObject({ body: { quotaHoldAt: 0.86 } });
  });

  it("says what is wrong next to the box and does not save an empty or out-of-range value", () => {
    const calls = stub();
    render(<SourceCard s={status(0.9)} />);
    const box = holdBox();
    fireEvent.change(box, { target: { value: "70" } });
    expect(within(screen.getByRole("alert")).getByText("Use a whole number from 80 to 100.")).toBeTruthy();
    expect(box.getAttribute("aria-invalid")).toBe("true");
    expect(box.value).toBe("70");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(calls.find((c) => c.method === "PATCH")).toBeUndefined();
    fireEvent.change(box, { target: { value: "" } });
    expect(within(screen.getByRole("alert")).getByText("Type a percentage from 80 to 100.")).toBeTruthy();
  });

  // BOS-3679 (Rex, criterion 4): the Claude account order box turned bad text like "abc" or "1,0" into a null on save,
  // which quietly took the account out of the switch list. It now says so next to the box and does not save.
  const rankBox = () => screen.getByLabelText("Claude account order") as HTMLInputElement;

  it("saves a whole account order, and an empty box as no rank (out of the list)", async () => {
    const calls = stub();
    render(<SourceCard s={status(0.9)} />);
    fireEvent.change(rankBox(), { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(calls.find((c) => c.method === "PATCH")).toBeTruthy());
    expect(calls.find((c) => c.method === "PATCH")).toMatchObject({ body: { fallbackRank: 3 } });
    calls.length = 0;
    fireEvent.change(rankBox(), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(calls.find((c) => c.method === "PATCH")).toBeTruthy());
    expect(calls.find((c) => c.method === "PATCH")).toMatchObject({ body: { fallbackRank: null } });
  });

  it("refuses 'abc' or '1.5' for the account order, says why, and never saves a silent null", () => {
    const calls = stub();
    render(<SourceCard s={status(0.9)} />);
    for (const bad of ["abc", "1.5"]) {
      fireEvent.change(rankBox(), { target: { value: bad } });
      expect(rankBox().value).toBe(bad);
      expect(rankBox().getAttribute("aria-invalid")).toBe("true");
      expect(within(screen.getByRole("alert")).getByText("Use a whole number from 1 to 10, or leave it empty to take this account out of the list.")).toBeTruthy();
    }
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(calls.find((c) => c.method === "PATCH")).toBeUndefined();
  });

  it("reads a comma keypad's '1,0' as the whole number 1, not a silent null", async () => {
    const calls = stub();
    render(<SourceCard s={status(0.9)} />);
    fireEvent.change(rankBox(), { target: { value: "1,0" } });
    expect(rankBox().getAttribute("aria-invalid")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(calls.find((c) => c.method === "PATCH")).toBeTruthy());
    expect(calls.find((c) => c.method === "PATCH")).toMatchObject({ body: { fallbackRank: 1 } });
  });
});
