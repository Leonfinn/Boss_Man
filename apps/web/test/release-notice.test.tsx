// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ReleaseNotice } from "../src/pages/settings/ReleaseNotice";
import { stubFetchByUrl } from "./stub-fetch";

// BOS-2663: the Updates panel line for a new release of an image install, and its two switches.

afterEach(cleanup);

const base = { active: true, current: "0.1.0-beta.2", channel: "beta", enabled: true, ntfy: false, checkedAt: "2026-11-26T10:00:00Z", couldntCheck: false, install: { linked: true, updater: null } };
const available = { version: "0.1.0-beta.3", url: "https://github.com/example-org/boss-man/releases/tag/v0.1.0-beta.3", summary: "Faster updates.", publishedAt: null, prerelease: true };

describe("ReleaseNotice", () => {
  it("shows nothing on a source install", async () => {
    const f = stubFetchByUrl({ "/api/release-watch": { active: false } });
    const { container } = render(<ReleaseNotice />);
    await waitFor(() => expect(f).toHaveBeenCalled());
    expect(container.textContent).toBe("");
  });

  it("names the version, says what is in it and links the notes", async () => {
    stubFetchByUrl({ "/api/release-watch": { ...base, available } });
    render(<ReleaseNotice />);
    expect(await screen.findByText(/Boss Man 0\.1\.0-beta\.3 is available/)).toBeTruthy();
    expect(screen.getByTestId("release-notice").textContent).toContain("Faster updates.");
    expect(screen.getByRole("link", { name: "Release notes" }).getAttribute("href")).toBe(available.url);
  });

  it("says couldn't check quietly, as a plain line and not an alert", async () => {
    stubFetchByUrl({ "/api/release-watch": { ...base, couldntCheck: true, available: null } });
    render(<ReleaseNotice />);
    expect(await screen.findByText(/Couldn't check for a new release just now/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  // BOS-2713: the Install button sends the version on offer, and the line shows what the updater is doing.
  it("Install sends the version shown, and a refusal reads as a plain sentence", async () => {
    const posts: unknown[] = [];
    stubFetchByUrl({
      "/api/release-watch": { ...base, available },
      "/api/release-watch/install": (_u: string, init?: RequestInit) => {
        posts.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ error: "An update is already running. Its progress is shown here." }), { status: 409, headers: { "content-type": "application/json" } });
      },
    });
    render(<ReleaseNotice />);
    fireEvent.click(await screen.findByRole("button", { name: "Install 0.1.0-beta.3" }));
    await waitFor(() => expect(posts).toEqual([{ version: "0.1.0-beta.3" }]));
    expect((await screen.findByRole("alert")).textContent).toContain("An update is already running");
  });

  it("while the updater works: progress in plain words, no Install button", async () => {
    stubFetchByUrl({ "/api/release-watch": { ...base, available, install: { linked: true, updater: { stage: "pulling", version: "0.1.0-beta.3", error: null, report: null } } } });
    render(<ReleaseNotice />);
    expect(await screen.findByText(/Downloading the update/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Install/ })).toBeNull();
  });

  it("an install made before the link existed is told when the button appears, with no dead button and no step beyond the update", async () => {
    stubFetchByUrl({ "/api/release-watch": { ...base, available, install: { linked: false, updater: null } } });
    render(<ReleaseNotice />);
    expect(await screen.findByText(/the button appears by itself within about 30 minutes/)).toBeTruthy();
    expect(screen.getByText(/Nothing else is needed from you/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Install/ })).toBeNull();
    const guide = screen.getByRole("link", { name: "Install a release by hand" });
    expect(guide.getAttribute("href")).toMatch(/apps\/site\/src\/guides\/install-a-release-by-hand\.md$/);
  });

  it("a finished move can be dismissed with Got it", async () => {
    const posts: string[] = [];
    stubFetchByUrl({
      "/api/release-watch": { ...base, available: null, install: { linked: true, updater: { stage: "done", version: "0.1.0-beta.3", error: null, report: { level: "info", text: "Updated to 0.1.0-beta.3.", acknowledged: false } } } },
      "/api/release-watch/ack": () => {
        posts.push("ack");
        return {};
      },
    });
    render(<ReleaseNotice />);
    expect(await screen.findByText(/Updated to 0\.1\.0-beta\.3/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Got it" }));
    await waitFor(() => expect(posts).toEqual(["ack"]));
  });

  // BOS-4610: an unread report is shown while the updater's stage is idle too (the self-update and reconnect notices).
  it("shows an unread notice when the updater's stage is idle, and Got it clears it", async () => {
    const posts: string[] = [];
    const text = "The updater updated to 0.1.0-beta.3. Its network name didn't attach straight away; it reconnects by itself within 5 minutes. No action is needed.";
    stubFetchByUrl({
      "/api/release-watch": { ...base, available: null, install: { linked: true, updater: { stage: "idle", version: "0.1.0-beta.3", error: null, report: { level: "problem", text, acknowledged: false } } } },
      "/api/release-watch/ack": () => {
        posts.push("ack");
        return {};
      },
    });
    render(<ReleaseNotice />);
    expect((await screen.findByRole("alert")).textContent).toContain(text);
    fireEvent.click(screen.getByRole("button", { name: "Got it" }));
    await waitFor(() => expect(posts).toEqual(["ack"]));
  });

  it("shows the updater-updated line when it is left unread while idle", async () => {
    stubFetchByUrl({
      "/api/release-watch": { ...base, available: null, install: { linked: true, updater: { stage: "idle", version: "0.1.0-beta.3", error: null, report: { level: "info", text: "The updater itself was updated to 0.1.0-beta.3.", acknowledged: false } } } },
    });
    render(<ReleaseNotice />);
    expect(await screen.findByText(/The updater itself was updated to 0\.1\.0-beta\.3/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not show an acknowledged report left while idle", async () => {
    stubFetchByUrl({
      "/api/release-watch": { ...base, available: null, install: { linked: true, updater: { stage: "idle", version: "0.1.0-beta.3", error: null, report: { level: "info", text: "The updater itself was updated to 0.1.0-beta.3.", acknowledged: true } } } },
    });
    render(<ReleaseNotice />);
    expect(await screen.findByText(/You run 0\.1\.0-beta\.2/)).toBeTruthy();
    expect(screen.queryByText(/The updater itself was updated/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Got it" })).toBeNull();
  });

  it("turns the daily check off, and the phone push on", async () => {
    const puts: unknown[] = [];
    stubFetchByUrl({
      "/api/release-watch": (_u: string, init?: RequestInit) => {
        if (init?.method === "PUT") {
          puts.push(JSON.parse(String(init.body)));
          return { ...base, available: null };
        }
        return { ...base, available: null };
      },
    });
    render(<ReleaseNotice />);
    fireEvent.click(await screen.findByLabelText("Also send it to my phone"));
    fireEvent.click(screen.getByLabelText("Tell me about new releases"));
    await waitFor(() => expect(puts).toEqual([{ ntfy: true }, { enabled: false }]));
  });

  it("shows updater server watch, outside heartbeat status, and the Docker/dead-host known limit (BOS-4040)", async () => {
    const watch = {
      version: 1 as const,
      enabled: true,
      checkedAt: "2026-12-09T03:00:00Z",
      state: "healthy" as const,
      consecutiveFails: 0,
      alertChannel: "ntfy_local" as const,
      heartbeatConfigured: false,
      downSince: null,
      pausedUntil: null,
      lastIncident: null,
    };
    stubFetchByUrl({
      "/api/release-watch": { ...base, available: null, install: { linked: true, updater: { stage: "idle", version: null, error: null, report: null, watch } } },
    });
    const { unmount } = render(<ReleaseNotice />);
    const box = await screen.findByTestId("updater-watch");
    expect(box.textContent).toContain("Server watch: Active (server answering)");
    expect(box.textContent).toContain("Phone alerts: Connected (bundled ntfy)");
    expect(screen.getByTestId("updater-watch-heartbeat").textContent).toContain("Outside heartbeat: Not set");
    expect(box.textContent).toContain("stuck Docker daemon or a dead host is not covered without an outside heartbeat");
    expect(box.textContent).toContain("download the newer docker-compose.images.yml from the release page first");
    unmount();

    stubFetchByUrl({
      "/api/release-watch": {
        ...base,
        available: null,
        install: { linked: true, updater: { stage: "idle", version: null, error: null, report: null, watch: { ...watch, heartbeatConfigured: true } } },
      },
    });
    render(<ReleaseNotice />);
    expect((await screen.findByTestId("updater-watch-heartbeat")).textContent).toContain("Outside heartbeat: Set");
    expect(screen.getByTestId("updater-watch").textContent).toContain("stuck Docker daemon or a dead host is not covered without an outside heartbeat");
  });
});
