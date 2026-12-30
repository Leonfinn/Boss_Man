// @vitest-environment jsdom
// BOS-3649: the Runs page says a held run's reason in plain words, and the search box's example uses the
// company's own ticket prefix instead of BOS.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isWakeReleaseReason, RUN_HELD_REASONS, runHeldWords } from "@boss-man/shared";
import type { Company } from "../src/api";
import { Runs } from "../src/pages/Runs";

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

describe("Runs page: held runs in plain words (BOS-3649)", () => {
  it("walk every stored hold reason through the waiting list, and none prints 'concurrency'", async () => {
    // The words the Runs page knows; the server test (apps/server/test/runs-held-words.test.ts) keeps this list in
    // step with what fair-share.ts writes, so a seventh server reason fails there, not here.
    expect(RUN_HELD_REASONS).toHaveLength(6);
    expect(RUN_HELD_REASONS).toContain("at a concurrency limit: all companies");
    for (const reason of RUN_HELD_REASONS) expect(runHeldWords(reason).toLowerCase()).not.toContain("concurrency");
    // A server reason that already starts with "held:" is not shown as "Held: held: ...".
    expect(runHeldWords("held: Claude Code isn't installed on this runner yet")).toBe("Claude Code isn't installed on this runner yet");
    // Other queued reasons read well after "Held:".
    expect(runHeldWords("company paused")).toBe("company paused");
    expect(runHeldWords("agent paused")).toBe("agent paused");
    expect(runHeldWords("update pending")).toBe("update pending");
    expect(runHeldWords("wrap-up pending")).toBe("wrap-up pending");
    expect(runHeldWords("holding while the agent's assigned ticket starts")).toBe("while the agent's assigned ticket starts");
    // A released hold says so in its stored reason and must not be called held.
    expect(isWakeReleaseReason("released: the runner update waited 60 minutes with work still going, so new runs are no longer held for it")).toBe(true);
    expect(isWakeReleaseReason("update pending")).toBe(false);
    expect(isWakeReleaseReason("waiting for an AI account to be connected")).toBe(false);

    const companies = [{ id: "co-1", name: "App Co", agents: [] }] as unknown as Company[];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url === "/api/companies/co-1/wakes/waiting"
          ? json(
              RUN_HELD_REASONS.map((reason, i) => ({
                id: `w${i}`,
                agentId: "a1",
                agent: `Agent ${i}`,
                ticketId: null,
                ticket: null,
                ticketRef: null,
                reason: "assigned",
                status: "deferred",
                statusReason: reason,
                notBefore: null,
                createdAt: ago(5),
              })),
            )
          : json([]),
      ),
    );
    render(<Runs companies={companies} />);
    expect(await screen.findByText(/waiting for a slot: all the agents this server can run at once are busy/)).toBeTruthy();
    expect(document.body.textContent?.toLowerCase()).not.toContain("concurrency");
  });
});

describe("Runs page: the search box's example prefix (BOS-3649)", () => {
  it("shows the company's own prefix, not BOS", async () => {
    const companies = [{ id: "co-1", name: "Holiday Co", ticketPrefix: "HOL", agents: [] }] as unknown as Company[];
    vi.stubGlobal("fetch", vi.fn(async () => json([])));
    render(<Runs companies={companies} />);
    const box = (await screen.findByLabelText("Search by ticket")) as HTMLInputElement;
    expect(box.placeholder).toBe("HOL-12 or words in the title");
  });
});
