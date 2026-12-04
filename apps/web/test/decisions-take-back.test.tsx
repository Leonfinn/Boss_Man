// @vitest-environment jsdom
// BOS-3513: Decisions → Answered shows "Take back this answer" for a question card the owner answered in the last 30
// minutes; pressing it (with one confirm) reopens the card and drops it from the list. Nothing else gets the button.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnsweredList } from "../src/pages/Decisions";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const item = (n: number, over: Record<string, unknown> = {}) => ({ id: `d${n}`, question: `Question ${n}`, status: "answered", answer: "Stripe", by: "owner", byName: null, companyName: "App Co", note: null, at: "2026-12-04T09:45:00.000Z", ticket: null, kind: "question", ...over });
const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

const openList = (container: HTMLElement) => {
  const details = container.querySelector("details")!;
  details.open = true;
  fireEvent(details, new Event("toggle"));
};

describe("Take back an answer (BOS-3513)", () => {
  it("shows the button on a take-backable card and takes it back after one confirm", async () => {
    const calls: Array<{ url: string; method?: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method });
      if (String(url).includes("can-take-back")) return reply({ ids: ["d1"] });
      if (String(url).includes("/take-back")) return reply({ id: "d1" });
      return reply({ items: [item(1)], next: null });
    }));
    const confirmed = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { container } = render(<AnsweredList companyId="11111111-1111-4111-8111-111111111111" companies={["11111111-1111-4111-8111-111111111111"]} />);
    openList(container);
    await screen.findByText("Question 1");
    const btn = await screen.findByRole("button", { name: "Take back this answer" });
    fireEvent.click(btn);
    expect(confirmed).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(calls.some((c) => c.url.includes("/api/decisions/d1/take-back") && c.method === "POST")).toBe(true));
    // The card left the Answered list once taken back.
    await waitFor(() => expect(screen.queryByText("Question 1")).toBeNull());
  });

  it("shows no button when the server says the card can't be taken back", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push(String(url));
      return String(url).includes("can-take-back") ? reply({ ids: [] }) : reply({ items: [item(1)], next: null });
    }));
    const { container } = render(<AnsweredList companyId="11111111-1111-4111-8111-111111111111" companies={["11111111-1111-4111-8111-111111111111"]} />);
    openList(container);
    await screen.findByText("Question 1");
    // Wait for the can-take-back read to land first, so an absent button proves the server said no.
    await waitFor(() => expect(calls.some((u) => u.includes("can-take-back"))).toBe(true));
    expect(screen.queryByRole("button", { name: "Take back this answer" })).toBeNull();
  });

  it("names the row's own company when the list shows several companies", async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (String(url).includes("can-take-back")) return reply({ ids: ["d2"] });
      if (String(url).includes("/take-back")) return reply({ id: "d2" });
      return reply({ items: [item(2, { companyId: "22222222-2222-4222-8222-222222222222" })], next: null });
    }));
    vi.spyOn(window, "confirm").mockReturnValue(true);
    // No company filter, and the page knows two companies: the card is from the second.
    const { container } = render(<AnsweredList companies={["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"]} />);
    openList(container);
    fireEvent.click(await screen.findByRole("button", { name: "Take back this answer" }));
    await waitFor(() => expect(calls.some((c) => c.url.includes("/api/decisions/d2/take-back") && c.method === "POST")).toBe(true));
    const post = calls.find((c) => c.url.includes("/api/decisions/d2/take-back"))!;
    expect(post.body).toEqual({ companyId: "22222222-2222-4222-8222-222222222222" });
    expect(screen.queryByTestId("take-back-error")).toBeNull();
  });

  it("does nothing when the owner cancels the confirm", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push(String(url));
      if (String(url).includes("can-take-back")) return reply({ ids: ["d1"] });
      return reply({ items: [item(1)], next: null });
    }));
    vi.spyOn(window, "confirm").mockReturnValue(false);
    const { container } = render(<AnsweredList companyId="11111111-1111-4111-8111-111111111111" companies={["11111111-1111-4111-8111-111111111111"]} />);
    openList(container);
    fireEvent.click(await screen.findByRole("button", { name: "Take back this answer" }));
    // Cancelled: the card stays, the button is still there, and no take-back request went out.
    await waitFor(() => expect(screen.getByRole("button", { name: "Take back this answer" })).toBeTruthy());
    expect(calls.some((u) => u.includes("/take-back"))).toBe(false);
    expect(screen.getByText("Question 1")).toBeTruthy();
  });
});
