// @vitest-environment jsdom
// BOS-3777: Settings → Server and runner says when Claude Code couldn't be installed on the runner, in plain words with the one
// button to press, and says nothing once the launcher stops reporting it.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Runner } from "../src/pages/settings/Runner";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const company = { id: "c1", name: "Acme" } as never;
const container = { state: "running", status: "Up 3 minutes", image: "boss-man-runner:current", guard: "on" as const };
const answer = (extra: Record<string, unknown>) => ({
  "/api/setup-progress": { dismissed: true, step: 2, companyId: "c1" },
  "/api/companies/c1/runner": { registered: false, launcher: { slug: "acme", container: { ...container, ...extra } } },
});

describe("the Claude Code install line on Settings → Server and runner (BOS-3777)", () => {
  it("shows the reason, who is affected and the button to press when the install failed", async () => {
    stubFetchByUrl(answer({ packFault: { reason: "the install stopped with an error", since: "2026-12-06T07:00:00.000Z" } }));
    render(<Runner company={company} />);
    const line = (await screen.findByTestId("runner-pack-fault")).textContent ?? "";
    expect(line).toContain("Claude Code isn't installed on this runner (the install stopped with an error).");
    expect(line).toContain("Claude agents can't run here until it is; Codex and OpenCode agents are not affected.");
    // Restart doesn't run the install, so the line must name the button that does, and that button exists on the page.
    expect(line).toContain("Press Reconnect runner");
    expect(screen.getByRole("button", { name: "Reconnect runner" })).toBeTruthy();
    // Plain words: none of the code words the launcher's log uses.
    expect(line).not.toMatch(/pack|docker|container|launcher|exit/i);
  });

  it("shows no line when the launcher reports no failure (the install worked, or an older launcher)", async () => {
    stubFetchByUrl(answer({}));
    render(<Runner company={company} />);
    await screen.findByText("Reconnect runner");
    expect(screen.queryByTestId("runner-pack-fault")).toBeNull();
  });
});
