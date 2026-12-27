import type { ReactNode } from "react";
import { api } from "../../api";
import { usePoll } from "../../hooks";
import { useAction } from "./shared";

export type UpdaterWatchIncident = {
  id: string;
  startedAt: string;
  recoveredAt: string | null;
  cause: string;
  action: string;
  outcome: string;
  paged: boolean;
  alertUndelivered: boolean;
  evidenceFile: string | null;
};

export type UpdaterWatchStatus = {
  version: 1;
  enabled: boolean;
  checkedAt: string | null;
  state: "healthy" | "degraded" | "down" | "paused";
  consecutiveFails: number;
  alertChannel: "ntfy_local" | "ntfy_url" | "webhook" | "none";
  /** BOS-4180: true only after a real 2xx alert delivery on the active route. */
  alertDeliveryProved?: boolean;
  heartbeatConfigured: boolean;
  downSince: string | null;
  pausedUntil: string | null;
  lastIncident: UpdaterWatchIncident | null;
  /** BOS-4180: secret-free warnings for optional images.env watch settings that were invalid and degraded. */
  configWarnings?: string[];
};

export type ComposeLogCaps = {
  uncapped: string[];
  ceilingMb: number;
  checkedAt: string;
};

export type UpdaterProgress = {
  stage: string;
  version: string | null;
  error: { code: string; message: string } | null;
  report: { level: "info" | "problem"; text: string; acknowledged: boolean } | null;
  watch?: UpdaterWatchStatus | null;
  composeLogCaps?: ComposeLogCaps | null;
};

export function watchStateWords(w: UpdaterWatchStatus): string {
  if (!w.enabled || w.state === "paused") return "Off (WATCH_ENABLED in images.env)";
  if (w.state === "healthy") return "Active (server answering)";
  if (w.state === "down") return "Server down";
  return "Standing aside or retrying";
}

export function watchAlertWords(channel: UpdaterWatchStatus["alertChannel"], alertDeliveryProved = false): string {
  const prefix = alertDeliveryProved ? "Connected" : "Route saved";
  if (channel === "ntfy_local") return `${prefix} (bundled ntfy)`;
  if (channel === "ntfy_url") return `${prefix} (ntfy)`;
  if (channel === "webhook") return `${prefix} (webhook)`;
  return "Not set up (set up ntfy in Settings → Notifications)";
}

export type ReleaseWatchView =
  | { active: false }
  | {
      active: true;
      current: string;
      channel: "beta" | "stable";
      enabled: boolean;
      ntfy: boolean;
      checkedAt: string | null;
      couldntCheck: boolean;
      available: { version: string; url: string; summary: string; publishedAt: string | null; prerelease: boolean } | null;
      /** BOS-2713: whether the server can ask the updater to install, and what the updater is doing. */
      install: { linked: boolean; updater: UpdaterProgress | null };
    };

/** What the updater is doing, in words for the owner. A stage not listed reads as "working". */
const STAGE_WORDS: Record<string, string> = {
  verifying: "Checking the release's signature",
  pulling: "Downloading the update",
  "installing-pack": "Getting Claude Code ready",
  "backing-up": "Backing up the database",
  migrating: "Updating the database",
  "starting-colour": "Starting the update beside the old one",
  "handing-over": "Handing over to the update",
  flipping: "Switching over",
  soaking: "Watching the update. It goes back to the old one by itself if anything looks wrong (about 15 minutes)",
  "stopping-old": "Stopping the old version",
  "updating-updater": "Finishing up",
};
const RUNNING = new Set(Object.keys(STAGE_WORDS));

export function updaterRunning(up: UpdaterProgress | null | undefined): boolean {
  return !!up && RUNNING.has(up.stage);
}

/**
 * BOS-4811: whether the notice above the Updates line is asking for something (a newer release on offer, an update in progress
 * or failed, or a notice to act on). Used so the plain line never says "nothing to do now" under one of those.
 */
export function releaseNoticeAsks(v: Extract<ReleaseWatchView, { active: true }>): boolean {
  const up = v.install?.updater ?? null;
  const running = updaterRunning(up);
  const unread = up && !running && (up.report || up.error) && !(up.report?.acknowledged ?? false) ? up : null;
  const failed = !!unread && (unread.error !== null || unread.report?.level === "problem");
  return !!v.available || running || failed || (up?.composeLogCaps?.uncapped.length ?? 0) > 0 || (up?.watch?.configWarnings?.length ?? 0) > 0;
}

/**
 * BOS-2663 and BOS-2713: a new release of an install from the published images, found by the server's daily check. Shows nothing on
 * a source install. The line names the version, says in plain words what is in it, links the release notes and has the Install
 * button; the two switches turn the daily check off, and the phone push on.
 */
export function ReleaseNotice() {
  const act = useAction();
  // Every 10 seconds: the server answers from its stored result and one call to the updater on its private network, so an install's
  // progress shows without a second poll.
  const w = usePoll((signal) => api<ReleaseWatchView>("/api/release-watch", { signal }), 10_000, "release-watch");
  const view = w.data;
  if (!view || !view.active) return null;
  const set = (patch: { enabled?: boolean; ntfy?: boolean }) =>
    act.run(async () => {
      await api("/api/release-watch", { method: "PUT", body: patch });
      w.reload();
    });
  const install = (version: string) =>
    act.run(async () => {
      await api("/api/release-watch/install", { method: "POST", body: { version } });
      w.reload();
    });
  const dismiss = () =>
    act.run(async () => {
      await api("/api/release-watch/ack", { method: "POST" });
      w.reload();
    });
  return <ReleaseNoticeBody v={view} busy={act.busy} set={set} install={install} dismiss={dismiss} extra={act.view} />;
}

/** The release line, its Install button and its two switches, apart from the polling so a browser test can render it with fixed data. */
export function ReleaseNoticeBody({ v, busy, set, install, dismiss, extra }: { v: Extract<ReleaseWatchView, { active: true }>; busy: boolean; set: (patch: { enabled?: boolean; ntfy?: boolean }) => void; install?: (version: string) => void; dismiss?: () => void; extra?: ReactNode }) {
  const act = { busy, view: extra };
  const up = v.install?.updater ?? null;
  const watch = up?.watch ?? null;
  const uncappedLogCaps = up?.composeLogCaps?.uncapped ?? [];
  const logCapCeilingMb = up?.composeLogCaps?.ceilingMb ?? 30;
  const running = updaterRunning(up);
  // What the updater last did, until it is read: a finished install, a roll-back, a failure, or an unread notice left while idle (BOS-4610).
  const finished = up && !running && (up.report || up.error) && !(up.report?.acknowledged ?? false) ? up : null;
  return (
    <div data-testid="release-notice" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {v.available ? (
        <p role="status" style={{ fontSize: 14 }}>
          <strong>Boss Man {v.available.version} is available</strong> (you run {v.current}).{v.available.summary ? ` ${v.available.summary}` : ""}{" "}
          <a href={v.available.url} target="_blank" rel="noreferrer">Release notes</a>
        </p>
      ) : (
        <p className="muted" style={{ fontSize: 14 }}>
          {!v.enabled ? `Checking for new releases is off. You run ${v.current}.` : v.couldntCheck ? `Couldn't check for a new release just now (you run ${v.current}). It will try again within the hour.` : `You run ${v.current}, the newest ${v.channel === "beta" ? "beta " : ""}release.`}
        </p>
      )}
      {running && up && (
        <p role="status" style={{ fontSize: 14 }}>
          Installing {up.version ?? "the update"}: {STAGE_WORDS[up.stage]}. You can leave this page; the page may blink once when the update takes over.
        </p>
      )}
      {v.available && !running && install && v.install?.linked && (
        <div>
          <button type="button" className="primary" disabled={act.busy} onClick={() => install(v.available!.version)}>
            Install {v.available.version}
          </button>
          <p className="muted" style={{ fontSize: 13, margin: "4px 0 0" }}>
            Backs up the database first, switches over without stopping the page, and goes back by itself if the update misbehaves during its 15-minute watch.
          </p>
        </div>
      )}
      {v.available && !running && v.install && !v.install.linked && (
        <p className="muted" style={{ fontSize: 14 }}>
          The Install button is not here yet: this server was made before it existed. After this release is installed by hand once (see{" "}
          <a href="https://github.com/Leonfinn/Boss_Man/blob/main/apps/site/src/guides/install-a-release-by-hand.md" target="_blank" rel="noreferrer">
            Install a release by hand
          </a>
          ), the button appears by itself within about 30 minutes. Nothing else is needed from you.
        </p>
      )}
      {finished && (
        <p role={finished.report?.level === "problem" || finished.error ? "alert" : "status"} className={finished.report?.level === "problem" || finished.error ? "error" : "muted"} style={{ fontSize: 14 }}>
          {finished.report?.text ?? finished.error?.message}{" "}
          {dismiss && (
            <button type="button" disabled={act.busy} onClick={dismiss}>
              Got it
            </button>
          )}
        </p>
      )}
      <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 14 }}>
        <input type="checkbox" checked={v.enabled} disabled={act.busy} onChange={(e) => set({ enabled: e.target.checked })} />
        Tell me about new releases
      </label>
      {v.enabled && (
        <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 14 }}>
          <input type="checkbox" checked={v.ntfy} disabled={act.busy} onChange={(e) => set({ ntfy: e.target.checked })} />
          Also send it to my phone
        </label>
      )}
      {watch && (
        <div
          data-testid="updater-watch"
          style={{
            borderTop: "1px solid var(--border, rgba(128,128,128,0.2))",
            paddingTop: 10,
            marginTop: 4,
            display: "flex",
            flexDirection: "column",
            gap: 4,
            fontSize: 14,
          }}
        >
          <p style={{ margin: 0 }}>
            <strong>Server watch:</strong> {watchStateWords(watch)}
          </p>
          <p className="muted" style={{ margin: 0, fontSize: 13 }}>
            <strong>Phone alerts:</strong> {watchAlertWords(watch.alertChannel, watch.alertDeliveryProved === true)}
            {watch.alertChannel !== "none" && watch.alertDeliveryProved !== true ? ". This changes to Connected once a real outage alert has been delivered." : ""}
          </p>
          <p className="muted" style={{ margin: 0, fontSize: 13 }} data-testid="updater-watch-heartbeat">
            <strong>Outside heartbeat:</strong> {watch.heartbeatConfigured ? "Set" : "Not set"}
          </p>
          <p className="muted" style={{ margin: 0, fontSize: 13 }}>
            {watch.heartbeatConfigured
              ? "The updater runs inside Docker, so a stuck Docker daemon or a dead host is not covered without an outside heartbeat — your outside heartbeat is set."
              : "The updater runs inside Docker, so a stuck Docker daemon or a dead host is not covered without an outside heartbeat. To add one, set HEARTBEAT_URL in images.env and re-run the start command (installs made before this release must download the newer docker-compose.images.yml from the release page first)."}
          </p>
          {watch.configWarnings && watch.configWarnings.length > 0 && (
            <div
              data-testid="updater-watch-warnings"
              role="alert"
              style={{
                marginTop: 6,
                padding: "8px 10px",
                borderRadius: 6,
                border: "1px solid var(--border, rgba(128,128,128,0.3))",
                fontSize: 13,
              }}
            >
              <p style={{ margin: "0 0 4px" }}>
                <strong>Watch setting warning:</strong> Boss Man started normally, but one or more optional watch settings in <code>images.env</code> were ignored or reset to their defaults:
              </p>
              <ul style={{ margin: 0, paddingLeft: 18 }}>
                {watch.configWarnings.map((msg, idx) => (
                  <li key={idx}>{msg}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      {uncappedLogCaps.length > 0 && (
        <div
          data-testid="compose-log-cap-notice"
          role="alert"
          style={{
            borderTop: "1px solid var(--border, rgba(128,128,128,0.2))",
            paddingTop: 10,
            marginTop: 4,
            display: "flex",
            flexDirection: "column",
            gap: 6,
            fontSize: 13,
          }}
        >
          <p style={{ margin: 0 }}>
            <strong>Container log limit missing ({uncappedLogCaps.join(", ")}):</strong> These containers on your older install have no log limit, so Docker keeps their logs until the disk fills. To give each one a {logCapCeilingMb} MB limit, download the newer <code>docker-compose.images.yml</code> from the{" "}
            <a href="https://github.com/Leonfinn/Boss_Man/releases" target="_blank" rel="noreferrer">
              release page
            </a>{" "}
            into your install folder and run this command there once:
          </p>
          <pre
            style={{
              margin: 0,
              padding: "8px 10px",
              borderRadius: 6,
              overflowX: "auto",
              maxWidth: "100%",
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
              fontSize: 12,
            }}
          >
            <code>docker compose --env-file images.env -f docker-compose.images.yml up -d db backup proxy</code>
          </pre>
          <p style={{ margin: 0 }}>
            <strong>It restarts the database, so Boss Man is offline while that happens</strong>, usually under a minute. Pick a quiet moment. Your database volume and backups are untouched. This notice clears by itself about 5 minutes later.
          </p>
        </div>
      )}
      {act.view}
    </div>
  );
}
