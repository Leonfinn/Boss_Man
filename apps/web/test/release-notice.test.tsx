// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

  it("shows updater server watch, truthful Route saved vs Connected wording, config warnings, and compose log-cap notice (BOS-4040, BOS-4180, BOS-4126)", async () => {
    const watch = {
      version: 1 as const,
      enabled: true,
      checkedAt: "2026-12-09T03:00:00Z",
      state: "healthy" as const,
      consecutiveFails: 0,
      alertChannel: "ntfy_local" as const,
      alertDeliveryProved: false,
      heartbeatConfigured: false,
      downSince: null,
      pausedUntil: null,
      lastIncident: null,
      configWarnings: ["HEARTBEAT_URL (UPDATER_HEARTBEAT_URL) must start with http:// or https://; this value is ignored."],
    };
    const composeLogCaps = {
      uncapped: ["db", "backup", "proxy"],
      ceilingMb: 30,
      checkedAt: "2026-12-22T19:00:00Z",
    };
    stubFetchByUrl({
      "/api/release-watch": {
        ...base,
        available: null,
        install: { linked: true, updater: { stage: "idle", version: null, error: null, report: null, watch, composeLogCaps } },
      },
    });
    const { unmount } = render(<ReleaseNotice />);
    const box = await screen.findByTestId("updater-watch");
    expect(box.textContent).toContain("Server watch: Active (server answering)");
    expect(box.textContent).toContain("Phone alerts: Route saved (bundled ntfy)");
    expect(box.textContent).not.toContain("Phone alerts: Connected");
    expect(screen.getByTestId("updater-watch-heartbeat").textContent).toContain("Outside heartbeat: Not set");
    expect(box.textContent).toContain(
      'If Docker stops or this machine goes down, Boss Man can\'t tell you, because its updater stops too. To be told, add an outside heartbeat: open "Outside heartbeat and alert addresses" below, or set HEARTBEAT_URL in images.env.',
    );
    // Older updater without sources reports "not known until the updater is updated" for all three fields
    expect(screen.getByTestId("watch-heartbeat-in-force").textContent).toBe(
      "In use now: not known until the updater is updated, which is the last step of an update.",
    );
    expect(screen.getByTestId("watch-ntfy-in-force").textContent).toBe(
      "In use now: not known until the updater is updated, which is the last step of an update.",
    );
    expect(screen.getByTestId("watch-webhook-in-force").textContent).toBe(
      "In use now: not known until the updater is updated, which is the last step of an update.",
    );
    const warnings = screen.getByTestId("updater-watch-warnings");
    expect(warnings.textContent).toContain("HEARTBEAT_URL");
    const logCap = screen.getByTestId("compose-log-cap-notice");
    expect(logCap.textContent).toContain("db, backup, proxy");
    expect(logCap.textContent).toContain("30 MB");
    expect(logCap.textContent).toContain("database volume and backups are untouched");
    expect(logCap.textContent).toContain("docker compose --env-file images.env -f docker-compose.images.yml up -d db backup proxy");
    // The command takes Boss Man offline for a moment: said before the owner runs it.
    expect(logCap.textContent).toContain("It restarts the database, so Boss Man is offline while that happens");
    expect(within(logCap).getByRole("link", { name: "release page" }).getAttribute("href")).toMatch(/^https:\/\/github\.com\/.+\/releases$/);
    expect(box.textContent).toContain("This changes to Connected once a real outage alert has been delivered");
    unmount();

    // Once alert delivery is proved and compose log caps are applied, switches to "Connected" and hides warnings/log-cap notice
    stubFetchByUrl({
      "/api/release-watch": {
        ...base,
        available: null,
        install: {
          linked: true,
          updater: {
            stage: "idle",
            version: null,
            error: null,
            report: null,
            watch: { ...watch, alertDeliveryProved: true, heartbeatConfigured: true, configWarnings: undefined },
            composeLogCaps: { uncapped: [], ceilingMb: 30, checkedAt: "2026-12-22T19:05:00Z" },
          },
        },
      },
    });
    render(<ReleaseNotice />);
    expect((await screen.findByTestId("updater-watch-heartbeat")).textContent).toContain("Outside heartbeat: Set");
    expect(screen.getByTestId("updater-watch").textContent).toContain("Phone alerts: Connected (bundled ntfy)");
    expect(screen.getByTestId("updater-watch").textContent).not.toContain("This changes to Connected");
    expect(screen.getByTestId("updater-watch").textContent).toContain("If Docker stops or this machine goes down, Boss Man's pings stop, and your outside monitoring service should alert you.");
    expect(screen.queryByTestId("updater-watch-warnings")).toBeNull();
    expect(screen.queryByTestId("compose-log-cap-notice")).toBeNull();
  });

  it("BOS-4609: TrueNAS Apps install shows no images.env or start command, sets and removes heartbeat and alert addresses, and never shows a saved token", async () => {
    const puts: unknown[] = [];
    const savedToken = ["tk", "never", "shown", "browser"].join("_");
    let currentView = {
      ...base,
      available: null,
      trueNasApp: true,
      watchConfig: { heartbeatUrl: null as string | null, ntfyAlert: null as { url: string; topic: string | null; hasToken: boolean } | null, webhookUrl: null as string | null },
      install: {
        linked: true,
        updater: {
          stage: "idle",
          version: null,
          error: null,
          report: null,
          watch: {
            version: 1 as const,
            enabled: true,
            checkedAt: "2026-12-30T00:00:00Z",
            state: "healthy" as const,
            consecutiveFails: 0,
            alertChannel: "none" as "ntfy_local" | "ntfy_url" | "webhook" | "none",
            alertDeliveryProved: false,
            heartbeatConfigured: false,
            sources: {
              heartbeat: { active: "none" as "settings" | "env" | "none", envSet: false },
              ntfyAlert: { active: "none" as "settings" | "env" | "none", envSet: false },
              webhook: { active: "none" as "settings" | "env" | "none", envSet: false },
            },
            downSince: null,
            pausedUntil: null,
            lastIncident: null,
            configWarnings: ["WATCH_DOWN_TICKS must be a whole number from 1 to 30; using default (3)."],
          },
          composeLogCaps: { uncapped: ["proxy"], ceilingMb: 30, checkedAt: "2026-12-30T00:00:00Z" },
        },
      },
    };
    stubFetchByUrl({
      "/api/release-watch": () => currentView,
      "/api/release-watch/watch-config": (_u: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          heartbeatUrl?: string | null;
          ntfyAlert?: { url: string; topic?: string | null; token?: string | null } | null;
          webhookUrl?: string | null;
        };
        puts.push(body);
        const nextHb = body.heartbeatUrl !== undefined ? body.heartbeatUrl : currentView.watchConfig.heartbeatUrl;
        const nextWh = body.webhookUrl !== undefined ? body.webhookUrl : currentView.watchConfig.webhookUrl;
        const nextNtfy =
          body.ntfyAlert !== undefined
            ? body.ntfyAlert
              ? {
                  url: body.ntfyAlert.url,
                  topic: body.ntfyAlert.topic ?? null,
                  hasToken: body.ntfyAlert.token === null ? false : body.ntfyAlert.token ? true : currentView.watchConfig.ntfyAlert?.hasToken ?? false,
                }
              : null
            : currentView.watchConfig.ntfyAlert;
        currentView = {
          ...currentView,
          watchConfig: { heartbeatUrl: nextHb, ntfyAlert: nextNtfy, webhookUrl: nextWh },
          install: {
            ...currentView.install,
            updater: {
              ...currentView.install.updater,
              watch: {
                ...currentView.install.updater.watch,
                heartbeatConfigured: !!nextHb,
                alertChannel: nextNtfy ? "ntfy_url" : nextWh ? "webhook" : "none",
                sources: {
                  heartbeat: { active: nextHb ? "settings" : "none", envSet: false },
                  ntfyAlert: { active: nextNtfy ? "settings" : "none", envSet: false },
                  webhook: { active: nextWh ? "settings" : "none", envSet: false },
                },
              },
            },
          },
        };
        return { view: currentView, synced: true, syncNote: null };
      },
    });

    render(<ReleaseNotice />);
    const root = await screen.findByTestId("release-notice");
    // TrueNAS install never mentions images.env or a start command anywhere
    expect(root.textContent).not.toContain("images.env");
    expect(root.textContent).not.toContain("start command");
    expect(root.textContent).not.toContain("docker-compose.images.yml");
    expect(screen.getByTestId("compose-log-cap-notice").textContent).toContain("docker-compose.truenas.yml");
    expect(screen.getByTestId("compose-log-cap-notice").textContent).toContain("These steps are not yet confirmed on a real TrueNAS machine.");
    expect(screen.getByTestId("updater-watch-warnings").textContent).toContain("in the app's YAML were ignored or reset to their defaults:");

    // Fill in heartbeat, ntfy alert with token, and webhook, then save
    fireEvent.change(screen.getByLabelText("Outside heartbeat address"), { target: { value: "https://hc-ping.example.com/truenas-1" } });
    fireEvent.change(screen.getByLabelText("Outside ntfy alert address"), { target: { value: "https://ntfy.example.com" } });
    fireEvent.change(screen.getByLabelText("ntfy alert topic (optional)"), { target: { value: "bm_nas" } });
    fireEvent.change(screen.getByLabelText("ntfy alert token (optional)"), { target: { value: savedToken } });
    fireEvent.change(screen.getByLabelText("Outside webhook address"), { target: { value: "https://hooks.example.com/nas" } });
    fireEvent.click(screen.getByRole("button", { name: "Save addresses" }));

    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({
      heartbeatUrl: "https://hc-ping.example.com/truenas-1",
      ntfyAlert: { url: "https://ntfy.example.com", topic: "bm_nas", token: savedToken },
      webhookUrl: "https://hooks.example.com/nas",
    });

    // Heartbeat shows as Set; webhook shows alongside ntfy; token input is cleared and token never appears in DOM
    await waitFor(() => expect(screen.getByTestId("updater-watch-heartbeat").textContent).toContain("Outside heartbeat: Set"));
    expect(screen.getByTestId("watch-config-note").textContent).toBe("Saved. The updater is using your changes.");
    expect(screen.getByTestId("updater-watch-webhook").textContent).toContain("Outside webhook: Set");
    expect((screen.getByLabelText("ntfy alert token (optional)") as HTMLInputElement).value).toBe("");
    expect(root.textContent).not.toContain(savedToken);
    expect(root.textContent).toContain("A token is saved and is never shown again");

    // Remove heartbeat with its button
    fireEvent.click(screen.getByRole("button", { name: "Remove heartbeat" }));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]).toEqual({ heartbeatUrl: null });
    await waitFor(() => expect(screen.getByTestId("updater-watch-heartbeat").textContent).toContain("Outside heartbeat: Not set"));
    expect(screen.getByTestId("watch-config-note").textContent).toBe(
      'Removed. The "In use now" line above the box shows what Boss Man uses instead, if anything.',
    );
  });

  it("BOS-4609: plain Docker install shows which value is in force (images.env vs saved override)", async () => {
    stubFetchByUrl({
      "/api/release-watch": {
        ...base,
        available: null,
        trueNasApp: false,
        watchConfig: {
          heartbeatUrl: "https://hc-ui.example.com/override",
          ntfyAlert: null,
          webhookUrl: null,
        },
        install: {
          linked: true,
          updater: {
            stage: "idle",
            version: null,
            error: null,
            report: null,
            watch: {
              version: 1,
              enabled: true,
              checkedAt: "2026-12-30T00:00:00Z",
              state: "healthy",
              consecutiveFails: 0,
              alertChannel: "ntfy_url",
              alertDeliveryProved: false,
              heartbeatConfigured: true,
              sources: {
                heartbeat: { active: "settings", envSet: true, envHost: "hc-env.example.com" },
                ntfyAlert: { active: "env", envSet: true, envHost: "ntfy-env.example.com" },
                webhook: { active: "env", envSet: true, envHost: "hooks-env.example.com" },
              },
              downSince: null,
              pausedUntil: null,
              lastIncident: null,
            },
          },
        },
      },
    });

    render(<ReleaseNotice />);
    const box = await screen.findByTestId("updater-watch");
    expect(screen.getByTestId("updater-watch-heartbeat").textContent).toContain("Set (saved here, overrides images.env)");
    expect(box.textContent).toContain("Route saved (ntfy, from images.env: ntfy-env.example.com)");
    expect(screen.getByTestId("updater-watch-webhook").textContent).toContain("Set (from images.env: hooks-env.example.com)");
    expect(screen.getByTestId("watch-heartbeat-in-force").textContent).toBe(
      "In use now: the address saved here, instead of the one in images.env.",
    );
    expect(screen.getByTestId("watch-ntfy-in-force").textContent).toBe(
      "In use now: the address in images.env (ntfy-env.example.com). An address saved here replaces it.",
    );
    expect(screen.getByTestId("watch-webhook-in-force").textContent).toBe(
      "In use now: the address in images.env (hooks-env.example.com). An address saved here replaces it.",
    );
  });

  it("BOS-4609: TrueNAS YAML sources and switched-off server watch show accurate wording", async () => {
    stubFetchByUrl({
      "/api/release-watch": {
        ...base,
        available: null,
        trueNasApp: true,
        watchConfig: { heartbeatUrl: "https://hc-ui.example.com/override", ntfyAlert: null, webhookUrl: null },
        install: {
          linked: true,
          updater: {
            stage: "idle",
            version: null,
            error: null,
            report: null,
            watch: {
              version: 1,
              enabled: false,
              checkedAt: "2026-12-30T00:00:00Z",
              state: "paused",
              consecutiveFails: 0,
              alertChannel: "ntfy_url",
              alertDeliveryProved: true,
              heartbeatConfigured: true,
              sources: {
                heartbeat: { active: "settings", envSet: true, envHost: "hc-yaml.example.com" },
                ntfyAlert: { active: "env", envSet: true, envHost: "ntfy-yaml.example.com" },
                webhook: { active: "env", envSet: true, envHost: "hooks-yaml.example.com" },
              },
              downSince: null,
              pausedUntil: null,
              lastIncident: null,
            },
          },
        },
      },
    });

    render(<ReleaseNotice />);
    const box = await screen.findByTestId("updater-watch");
    expect(box.textContent).toContain("Server watch: Off (UPDATER_WATCH_ENABLED in the app's YAML)");
    expect(box.textContent).toContain("The server watch is off, so Boss Man sends no heartbeat pings and no outage alerts.");
    expect(box.textContent).toContain("Connected (ntfy, from the app's YAML: ntfy-yaml.example.com)");
    expect(screen.getByTestId("updater-watch-webhook").textContent).toContain("Set (from the app's YAML: hooks-yaml.example.com)");
    expect(screen.getByTestId("watch-heartbeat-in-force").textContent).toBe(
      "In use now: the address saved here, instead of the one in the app's YAML.",
    );
    expect(screen.getByTestId("watch-ntfy-in-force").textContent).toBe(
      "In use now: the address in the app's YAML (ntfy-yaml.example.com). An address saved here replaces it.",
    );
  });
});
