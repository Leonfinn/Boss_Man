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
    stubFetchByUrl(answer({ packFault: { reason: "the install stopped with an error", kind: "error", attempt: 1, nextTryAt: "2026-12-06T07:01:00.000Z", since: "2026-12-06T07:00:00.000Z" } }));
    render(<Runner company={company} />);
    const line = (await screen.findByTestId("runner-pack-fault")).textContent ?? "";
    expect(line).toContain("Claude Code isn't installed on this runner (the install stopped with an error).");
    expect(line).toContain("Claude agents can't run here until it is; Codex and OpenCode agents are not affected.");
    // BOS-5077: Try again runs the installer beside the runner now, and the line does not blame the internet for
    // a fault that isn't about the download.
    expect(line).toContain("Press Try again to run the install again now");
    expect(line).not.toContain("needs this host to reach the internet");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reconnect runner" })).toBeTruthy();
    // Plain words: none of the code words the launcher's log uses.
    expect(line).not.toMatch(/pack|docker|container|launcher|exit/i);
  });

  it("blames the internet only for a download fault, and says when Boss Man gave up (BOS-5077)", async () => {
    stubFetchByUrl(answer({ packFault: { reason: "the installer couldn't download Claude Code (no internet, or the package registry couldn't be reached)", kind: "network", attempt: 1, nextTryAt: "2026-12-06T07:01:00.000Z", since: "2026-12-06T07:00:00.000Z" } }));
    render(<Runner company={company} />);
    const net = (await screen.findByTestId("runner-pack-fault")).textContent ?? "";
    expect(net).toContain("It needs this host to reach the internet.");
    expect(net).toContain("keeps trying by itself");
    cleanup();
    vi.unstubAllGlobals();
    stubFetchByUrl(answer({ packFault: { reason: "the installer couldn't start", kind: "installer", attempt: 1, gaveUp: true, since: "2026-12-06T07:00:00.000Z" } }));
    render(<Runner company={company} />);
    const gone = (await screen.findByTestId("runner-pack-fault")).textContent ?? "";
    expect(gone).toContain("Boss Man has stopped trying by itself");
    expect(gone).not.toContain("needs this host to reach the internet");
  });

  it("shows no line when the launcher reports no failure (the install worked, or an older launcher)", async () => {
    stubFetchByUrl(answer({}));
    render(<Runner company={company} />);
    await screen.findByText("Reconnect runner");
    expect(screen.queryByTestId("runner-pack-fault")).toBeNull();
  });
});
