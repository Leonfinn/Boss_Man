// @vitest-environment jsdom
// BOS-3649: the Skills page's line about skills that can't load names the program the agents run in, rather than
// the internal word "harness".
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Company } from "../src/api";
import { Skills } from "../src/pages/Skills";
import { waitMs } from "./load-scaled-wait";

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
const company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, agents: [] } as unknown as Company;

describe("Skills page: the cannot-load line (BOS-3649)", () => {
  it("names the agent program, not 'harness'", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => (url.endsWith("/skills/updates") ? json({}) : url.endsWith("/skills") ? json([]) : json([]))),
    );
    render(<Skills company={company} />);
    // Wait for the page to finish loading its skills, then read what it shows.
    await screen.findByText("No skills yet.", {}, { timeout: waitMs() });
    expect(document.body.textContent?.toLowerCase()).not.toContain("harness");
  });
});
