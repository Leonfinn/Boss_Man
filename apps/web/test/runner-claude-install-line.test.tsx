// @vitest-environment jsdom
// BOS-3777: Settings → Server and runner says when Claude Code couldn't be installed on the runner, in plain words with the one
// button to press, and says nothing once the launcher stops reporting it. BOS-5077: section H words (reason, retry timing,
// gave up, installing) and Try again beside the still-running runner.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
const soon = new Date(Date.now() + 5 * 60_000).toISOString();

describe("the Claude Code install line on Settings → Server and runner (BOS-3777, BOS-5077)", () => {
  it("shows the specific reason, when Boss Man tries again, who is affected and Try again", async () => {
    let retries = 0;
    const fetchMock = stubFetchByUrl({
      ...answer({ packFault: { reason: "the install stopped with an error", kind: "error", attempt: 1, nextTryAt: soon, since: "2026-12-06T07:00:00.000Z" } }),
      "/api/companies/c1/runner/pack/retry": () => {
        retries++;
        return { ok: true };
      },
    });
    render(<Runner company={company} />);
    const line = (await screen.findByTestId("runner-pack-fault")).textContent ?? "";
    expect(line).toContain("Claude Code isn't installed on this runner.");
    expect(line).toContain("The install stopped with an error.");
    expect(line).toMatch(/Boss Man tries again in [45] minutes\./);
    expect(line).toContain("Claude agents wait until it is installed. Agents on other programs carry on.");
    const retry = screen.getByRole("button", { name: "Try again" });
    fireEvent.click(retry);
    await waitFor(() => expect(retries).toBe(1));
    expect(fetchMock.stub.calls).toContain("POST /api/companies/c1/runner/pack/retry");
    expect(screen.getByRole("button", { name: "Reconnect runner" })).toBeTruthy();
    expect(screen.queryByText("That didn't work.")).toBeNull();
    // Plain words: none of the code words the launcher's log uses.
    expect(line).not.toMatch(/pack|docker|container|launcher|exit/i);
  });

  it("shows Trying… while the request runs and That didn't work. if the install fails again", async () => {
    stubFetchByUrl({
      ...answer({ packFault: { reason: "the installer ran out of memory", kind: "memory", attempt: 1, since: "2026-12-06T07:00:00.000Z" } }),
      "/api/companies/c1/runner/pack/retry": { ok: false, reason: "the installer ran out of memory", kind: "memory", attempt: 2, nextTryAt: soon },
    });
    render(<Runner company={company} />);
    await screen.findByTestId("runner-pack-fault");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    const trying = screen.getByRole("button", { name: "Trying…" });
    expect(trying.hasAttribute("disabled")).toBe(true);
    const note = await screen.findByText("That didn't work.");
    expect(note.getAttribute("role")).toBe("status");
    expect(screen.getByRole("button", { name: "Try again" }).hasAttribute("disabled")).toBe(false);
  });

  it("shows plain words when the Try again request itself fails", async () => {
    stubFetchByUrl({
      ...answer({ packFault: { reason: "the installer ran out of memory", kind: "memory", attempt: 1, since: "2026-12-06T07:00:00.000Z" } }),
      "/api/companies/c1/runner/pack/retry": () => new Response(JSON.stringify({ error: "The launcher's key isn't there yet" }), { status: 503, headers: { "content-type": "application/json" } }),
    });
    render(<Runner company={company} />);
    await screen.findByTestId("runner-pack-fault");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    const msg = await screen.findByText("Boss Man couldn't start the install. Wait a minute, then try again.");
    expect(msg.getAttribute("role")).toBe("alert");
    expect(document.body.textContent).not.toContain("launcher's key");
  });

  it("names the download cause plainly and says when Boss Man gave up", async () => {
    stubFetchByUrl(answer({ packFault: { reason: "the installer couldn't download Claude Code", kind: "network", attempt: 5, nextTryAt: soon, since: "2026-12-06T07:00:00.000Z" } }));
    render(<Runner company={company} />);
    const net = (await screen.findByTestId("runner-pack-fault")).textContent ?? "";
    expect(net).toContain("The download failed. Check that this machine can reach the internet.");
    expect(net).toMatch(/Boss Man tries again in [45] minutes\./);
    cleanup();
    vi.unstubAllGlobals();
    stubFetchByUrl(answer({ packFault: { reason: "the installer couldn't start", kind: "installer", attempt: 1, gaveUp: true, since: "2026-12-06T07:00:00.000Z" } }));
    render(<Runner company={company} />);
    const gone = (await screen.findByTestId("runner-pack-fault")).textContent ?? "";
    expect(gone).toContain("The installer couldn't start.");
    expect(gone).toContain("Press Try again.");
    expect(gone).toContain("If that fails too, look for a Boss Man update in Settings → Server and runner → Updates.");
    expect(gone).not.toContain("Boss Man tried"); // attempt 1: the count is left out
  });

  it("says Boss Man is installing it now while an install runs, even over an old gave-up record, with no button", async () => {
    stubFetchByUrl(answer({ packFault: { reason: "the install stopped with an error", kind: "error", attempt: 1, nextTryAt: soon, since: "2026-12-06T07:00:00.000Z" }, packInstalling: true }));
    render(<Runner company={company} />);
    const line = (await screen.findByTestId("runner-pack-fault")).textContent ?? "";
    expect(line).toBe("Claude Code isn't installed on this runner yet. Boss Man is installing it now. This can take up to 15 minutes. Claude agents wait until then. Agents on other programs carry on.");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    cleanup();
    vi.unstubAllGlobals();
    stubFetchByUrl(answer({ packFault: { reason: "the installer couldn't start", kind: "installer", attempt: 1, gaveUp: true, since: "2026-12-06T07:00:00.000Z" }, packInstalling: true }));
    render(<Runner company={company} />);
    expect((await screen.findByTestId("runner-pack-fault")).textContent).toBe(
      "Claude Code isn't installed on this runner yet. Boss Man is installing it now. This can take up to 15 minutes. Claude agents wait until then. Agents on other programs carry on.",
    );
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("promises no retry time when none is recorded, and offers Try again instead", async () => {
    stubFetchByUrl(answer({ packFault: { reason: "the installer ran out of memory", kind: "memory", attempt: 1, since: "2026-12-06T07:00:00.000Z" } }));
    render(<Runner company={company} />);
    const line = (await screen.findByTestId("runner-pack-fault")).textContent ?? "";
    expect(line).toContain("The install ran out of memory.");
    expect(line).toContain("Press Try again.");
    expect(line).not.toContain("less than a minute");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("says to restart an older runner after a successful Try again", async () => {
    stubFetchByUrl({
      ...answer({ packFault: { reason: "the installer ran out of memory", kind: "memory", attempt: 1, since: "2026-12-06T07:00:00.000Z" } }),
      "/api/companies/c1/runner/pack/retry": { ok: true, restartNeeded: true },
    });
    render(<Runner company={company} />);
    await screen.findByTestId("runner-pack-fault");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    const note = await screen.findByText("Claude Code is installed. Now press Restart below. Waiting tasks then start by themselves.");
    expect(note.getAttribute("role")).toBe("status");
  });

  it("keeps the Restart below line on screen for an older runner after the fault clears", async () => {
    const base = answer({});
    stubFetchByUrl({
      ...base,
      "/api/companies/c1/runner": { ...(base["/api/companies/c1/runner"] as object), packRestartNeeded: true },
    });
    render(<Runner company={company} />);
    const line = await screen.findByTestId("runner-pack-fault");
    expect(line.textContent).toBe("Claude Code is installed. Now press Restart below. Waiting tasks then start by themselves.");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("shows no line when the launcher reports no failure (the install worked, or an older launcher)", async () => {
    stubFetchByUrl(answer({}));
    render(<Runner company={company} />);
    await screen.findByText("Reconnect runner");
    expect(screen.queryByTestId("runner-pack-fault")).toBeNull();
  });
});
