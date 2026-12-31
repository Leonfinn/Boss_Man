// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shareHeldReason, type ShareHold } from "@boss-man/shared";
import type { Company } from "../src/api";
import { Ticket } from "../src/pages/Ticket";

Element.prototype.scrollIntoView = () => {};
// jsdom has no matchMedia; a fine pointer is what a desktop reports (BOS-471 uses it for phone ordering).
vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} }));
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const at = new Date(Date.now() + 60 * 60_000).toISOString();
// 7 Nov 14:00 UTC, the reset the ticket quotes.
const resets = "2026-11-07T14:00:00.000Z";

function stub(ticket: Record<string, unknown>, ranNow: string[], patched: unknown[] = []) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/tickets/t1/run-now" && init?.method === "POST") {
        ranNow.push(url);
        return json({ released: 1 });
      }
      if (url === "/api/tickets/t1" && init?.method === "PATCH") {
        patched.push(JSON.parse(String(init.body)));
        return json(ticket);
      }
      if (url === "/api/tickets/t1") return json(ticket);
      if (url.includes("/links")) return json({ waitsOn: [], blocks: [], blockedBy: [] });
      if (url.includes("/features")) return json({ features: [] });
      if (url.endsWith("/artifacts") || url.endsWith("/reviews") || url.includes("/runs") || url.includes("risk") || url.includes("objectives")) return json([]);
      if (url.includes("/messages")) return json({ live: null, items: [] });
      return json({});
    }),
  );
}

const base = {
  id: "t1",
  title: "Fix the login page",
  risk: "medium",
  repoUrl: null,
  defaultBranch: "main",
  landing: "merge",
  projectId: "p1",
  project: "App",
  companyId: "c1",
  assignee: "Penfold",
  assigneeAgentId: "a1",
  createdAt: at,
  lastActivityAt: at,
};

/** Held by the company's share of the subscription (DR-099). */
const held = (h: Partial<ShareHold>) => ({ ...base, systemState: "ready", quotaHeldUntil: resets, quotaHeldReason: shareHeldReason({ company: "Acme", plan: "Claude Max", why: "over_share", lending: true, ...h }), quotaHeldSource: "Claude Max" });

describe("the quota hold on a ticket (BOS-253, BOS-471)", () => {
  it("names the agent, the account, what is paused and the reset time in plain words", async () => {
    stub(
      { ...base, systemState: "ready", quotaHeldUntil: resets, quotaHeldReason: "subscription seven_day window nearly used up", quotaHeldSource: "Claude Max", quotaHeldAgent: false },
      [],
    );
    render(<Ticket id="t1" companies={[company]} />);
    expect(await screen.findByText("Penfold is paused until Sat 7 Nov, 14:00 UTC.")).toBeTruthy();
    expect(screen.getByText(/Penfold is paid from Claude Max, whose weekly allowance is nearly used up\./)).toBeTruthy();
    expect(screen.getByText(/Boss Man pauses their routine work until it resets on Sat 7 Nov, 14:00 UTC\./)).toBeTruthy();
    expect(screen.getByText(/Run this one now, mark it urgent, or move Penfold to another account in Agents\./)).toBeTruthy();
    // Never the old vague line on a ticket that is not held by another task.
    expect(screen.queryByText(/held by other work/)).toBeNull();
  });

  it("a used-up account (BOS-3701): says the agent waits for the account's reset, held and not failed", async () => {
    stub(
      { ...base, systemState: "ready", quotaHeldUntil: resets, quotaHeldReason: "subscription used up: waiting for Claude Max to reset at Sat 7 Nov 14:00 UTC", quotaHeldSource: "Claude Max", quotaHeldAgent: false },
      [],
    );
    render(<Ticket id="t1" companies={[company]} />);
    expect(await screen.findByText("Penfold is waiting for Claude Max to reset at Sat 7 Nov 14:00 UTC.")).toBeTruthy();
    expect(screen.getByText(/this work is held, not failed, and starts by itself after the reset/)).toBeTruthy();
    expect(screen.queryByText(/nearly used up/)).toBeNull();
  });

  it("a used-up account with no reset time (BOS-4630): names the next try and offers Run now", async () => {
    stub(
      {
        ...base,
        systemState: "ready",
        quotaHeldUntil: resets,
        quotaHeldReason: "subscription used up: waiting for Claude Max to reset (no reset time given; Boss Man tries one run on it at Sat 7 Nov 14:00 UTC)",
        quotaHeldSource: "Claude Max",
        quotaHeldAgent: false,
      },
      [],
    );
    render(<Ticket id="t1" companies={[company]} />);
    expect(await screen.findByText("Penfold is waiting for Claude Max to reset. Next try: Sat 7 Nov 14:00 UTC.")).toBeTruthy();
    expect(screen.getByText(/starts by itself once a try gets through\..*Run now tries it at once; or move Penfold/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Run now" })).toBeTruthy();
  });

  it("a hold saved before BOS-4630, with no next try time in its reason, still reads as a sentence", async () => {
    stub(
      { ...base, systemState: "ready", quotaHeldUntil: resets, quotaHeldReason: "subscription used up: waiting for Claude Max to reset (no reset time given; Boss Man tries one run on it every 30 minutes)", quotaHeldSource: "Claude Max" },
      [],
    );
    render(<Ticket id="t1" companies={[company]} />);
    expect(await screen.findByText("Penfold is waiting for Claude Max to reset.")).toBeTruthy();
  });

  it("held by the company's share (DR-099): the cause, what ends it, and Run now", async () => {
    const ranNow: string[] = [];
    stub(held({}), ranNow);
    render(<Ticket id="t1" companies={[company]} />);
    expect(await screen.findByText("Penfold is waiting for spare allowance.")).toBeTruthy();
    expect(
      screen.getByText(
        "Acme has used its share of Claude Max for this week, and there is nothing to borrow right now. This starts by itself when there is, or at the reset on Sat 7 Nov at 14:00 UTC. Run this one now, mark it urgent, or give Acme a bigger share in Settings.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/nearly used up/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(ranNow).toHaveLength(1));
  });

  it("a share kept until the reset (DR-099): only the reset ends it", async () => {
    stub(held({ lending: false }), []);
    render(<Ticket id="t1" companies={[company]} />);
    expect(await screen.findByText("Penfold is paused until Sat 7 Nov at 14:00 UTC.")).toBeTruthy();
    expect(screen.getByText(/so its routine work waits for the reset\./)).toBeTruthy();
  });

  it("says which ticket holds the agent only when one really does", async () => {
    stub(
      {
        ...base,
        systemState: "ready",
        quotaHeldUntil: resets,
        quotaHeldReason: "subscription seven_day window nearly used up",
        quotaHeldSource: "Claude Max",
        quotaHeldAgent: true,
        quotaHeldOther: { ref: "BOS-7", title: "Ship the dashboard" },
      },
      [],
    );
    render(<Ticket id="t1" companies={[company]} />);
    expect(await screen.findByText("Penfold is held by BOS-7.")).toBeTruthy();
    expect(screen.getByText(/BOS-7 \(Ship the dashboard\) is the work that holds them\./)).toBeTruthy();
    expect(screen.queryByText(/held by other work/)).toBeNull();
  });

  it("still offers Run now and Mark urgent on a ticket that really waits for its agent", async () => {
    const ranNow: string[] = [];
    const patched: unknown[] = [];
    stub({ ...base, systemState: "ready", quotaHeldUntil: resets, quotaHeldReason: "subscription seven_day window nearly used up", quotaHeldSource: "Claude Max" }, ranNow, patched);
    render(<Ticket id="t1" companies={[company]} />);
    fireEvent.click(await screen.findByRole("button", { name: "Run now" }));
    await waitFor(() => expect(ranNow).toHaveLength(1));
    // Run now disables both buttons until its call and reload finish; a click on a disabled button does
    // nothing, so wait for it to be enabled (on a slow runner the POST is recorded well before that).
    // Run now disables both buttons until its call and reload finish; a click on a disabled button does
    // nothing, so wait for it to be enabled (on a slow runner the POST is recorded well before that).
    await waitFor(() => expect((screen.getByRole("button", { name: "Make Priority 1" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Make Priority 1" }));
    await waitFor(() => expect(patched).toEqual([{ urgent: true }]));
  });

  it("shows no hold banner on a finished ticket", async () => {
    stub({ ...base, systemState: "done", quotaHeldUntil: resets, quotaHeldReason: "subscription seven_day window nearly used up", quotaHeldSource: "Claude Max" }, []);
    render(<Ticket id="t1" companies={[company]} />);
    expect(await screen.findByText("Fix the login page", { selector: "h1" })).toBeTruthy();
    expect(screen.queryByText(/Routine work is held/)).toBeNull();
    expect(screen.queryByText(/is paused until/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Run now" })).toBeNull();
  });

  it("shows no hold banner on a ticket in review, even with the hold fields set", async () => {
    stub({ ...base, systemState: "review", quotaHeldUntil: resets, quotaHeldReason: "subscription seven_day window nearly used up", quotaHeldSource: "Claude Max" }, []);
    render(<Ticket id="t1" companies={[company]} />);
    expect(await screen.findByText("waiting for you")).toBeTruthy();
    expect(screen.queryByText(/is paused until/)).toBeNull();
    expect(screen.queryByText(/held by other work/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Run now" })).toBeNull();
  });

  it("shows no hold notice or Run now when nothing is held", async () => {
    stub({ ...base, systemState: "ready" }, []);
    render(<Ticket id="t1" companies={[company]} />);
    expect(await screen.findByText("Fix the login page", { selector: "h1" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Run now" })).toBeNull();
    expect(screen.queryByText(/Routine work is held/)).toBeNull();
  });
});
