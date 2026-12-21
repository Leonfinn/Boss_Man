// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { starterRolesFor } from "@boss-man/shared";
import type { Company } from "../src/api";
import { FirstScreenSetup, needsFirstScreen } from "../src/pages/Setup";

// BOS-3864: a new company created with a purpose must still see its starter team to approve before any project
// question, and a company that skips the purpose sees the purpose prompt first. Both screens offer a way onward to
// the project screen so the owner is never trapped.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company: Company = { id: "c-first", name: "Code Co", mission: null, paused: false, purpose: "code", agents: [] };

function stub(roles: ReturnType<typeof starterRolesFor>, hired = false) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/starter-team") && init?.method === "POST") {
        return new Response(JSON.stringify({ hired: ["Senior Developer"], skipped: [] }), { status: 200 });
      }
      if (url.endsWith("/starter-team")) return new Response(JSON.stringify({ purpose: "code", roles, hired }), { status: 200 });
      return new Response("{}", { status: 200 });
    }),
  );
}

describe("new-company first screen (BOS-3864)", () => {
  it("needs the first screen until the owner moves past it, whether or not a purpose was picked", () => {
    const withPurpose = { ...company, purpose: "code" as const };
    expect(needsFirstScreen([withPurpose], false, null)?.id).toBe("c-first");
    expect(needsFirstScreen([{ ...company, purpose: null }], false, null)?.id).toBe("c-first");
    expect(needsFirstScreen([withPurpose], true, null)).toBeNull();
    expect(needsFirstScreen([withPurpose], false, "c-first")).toBeNull();
    expect(needsFirstScreen([withPurpose, { ...withPurpose, id: "c2" }], false, null)).toBeNull();
  });

  it("shows the starter team to approve when the purpose is already set, then offers the way onward", async () => {
    stub(starterRolesFor("code"));
    const onDone = vi.fn();
    render(<FirstScreenSetup company={company} onChanged={() => {}} onDone={onDone} />);
    expect(screen.getByRole("heading", { name: "Approve your starter team" })).toBeTruthy();
    expect(await screen.findByText("Senior Developer")).toBeTruthy();
    expect(screen.queryByText(/No projects yet/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Do this later" }));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("offers Continue once the starter team is hired", async () => {
    stub(starterRolesFor("code"), true);
    const onDone = vi.fn();
    render(<FirstScreenSetup company={company} onChanged={() => {}} onDone={onDone} />);
    expect(await screen.findByText(/Your starter team is set up/)).toBeTruthy();
    const go = await screen.findByRole("button", { name: "Continue to create your first project" });
    fireEvent.click(go);
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  });

  it("shows the purpose prompt first when the purpose was skipped, and Skip moves on", async () => {
    stub([]);
    const onDone = vi.fn();
    render(<FirstScreenSetup company={{ ...company, purpose: null }} onChanged={() => {}} onDone={onDone} />);
    expect(screen.getByRole("heading", { name: "Pick what this company is for" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Skip for now" }));
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});
