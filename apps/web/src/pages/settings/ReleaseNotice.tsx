import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api } from "../../api";
import { usePoll } from "../../hooks";
import { useAction } from "./shared";

export type WatchSettingSource = "settings" | "env" | "none";

export type WatchSettingSources = {
  heartbeat: { active: WatchSettingSource; envSet: boolean; envHost?: string };
  ntfyAlert: { active: WatchSettingSource; envSet: boolean; envHost?: string; envTopic?: string; envHasToken?: boolean };
  webhook: { active: WatchSettingSource; envSet: boolean; envHost?: string };
};

export type WatchConfigView = {
  heartbeatUrl: string | null;
  ntfyAlert: { url: string; topic: string | null; hasToken: boolean } | null;
  webhookUrl: string | null;
};

export type WatchConfigPatch = {
  heartbeatUrl?: string | null;
  ntfyAlert?: { url: string; topic?: string | null; token?: string | null } | null;
  webhookUrl?: string | null;
};

export type WatchConfigSaveResult = {
  view: ReleaseWatchView;
  synced: boolean;
  syncNote: string | null;
};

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
  /** BOS-4609: where each active outside watch setting comes from (secret-free). */
  sources?: WatchSettingSources;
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

export function watchStateWords(w: UpdaterWatchStatus, trueNasApp = false): string {
  if (!w.enabled || w.state === "paused") return trueNasApp ? "Off (UPDATER_WATCH_ENABLED in the app's YAML)" : "Off (WATCH_ENABLED in images.env)";
  if (w.state === "healthy") return "Active (server answering)";
  if (w.state === "down") return "Server down";
  return "Standing aside or retrying";
}

function sourceDetail(src: { active: WatchSettingSource; envSet: boolean; envHost?: string }, trueNasApp: boolean): string | null {
  if (src.active === "settings") {
    if (src.envSet && !trueNasApp) return "saved here, overrides images.env";
    return "saved here";
  }
  if (src.active === "env") {
    if (trueNasApp) return src.envHost ? `from the app's YAML: ${src.envHost}` : "from the app's YAML";
    return src.envHost ? `from images.env: ${src.envHost}` : "from images.env";
  }
  return null;
}

export function watchAlertWords(
  channel: UpdaterWatchStatus["alertChannel"],
  alertDeliveryProved = false,
  sources?: WatchSettingSources,
  trueNasApp = false,
): string {
  const prefix = alertDeliveryProved ? "Connected" : "Route saved";
  if (sources?.ntfyAlert.active && sources.ntfyAlert.active !== "none") {
    const detail = sourceDetail(sources.ntfyAlert, trueNasApp);
    return detail ? `${prefix} (ntfy, ${detail})` : `${prefix} (ntfy)`;
  }
  if (channel === "ntfy_local") return `${prefix} (bundled ntfy)`;
  if (channel === "ntfy_url") return `${prefix} (ntfy)`;
  if (channel === "webhook") {
    const detail = sources?.webhook ? sourceDetail(sources.webhook, trueNasApp) : null;
    return detail ? `${prefix} (webhook, ${detail})` : `${prefix} (webhook)`;
  }
  return 'Not set up (set up ntfy in Settings → Notifications, or open "Outside heartbeat and alert addresses" below)';
}

export function watchHeartbeatWords(watch: UpdaterWatchStatus, trueNasApp = false): string {
  if (!watch.heartbeatConfigured) return "Not set";
  const src = watch.sources?.heartbeat;
  if (!src || src.active === "none") return "Set";
  if (src.active === "settings") {
    if (src.envSet && !trueNasApp) return "Set (saved here, overrides images.env)";
    return trueNasApp ? "Set" : "Set (saved here)";
  }
  if (trueNasApp) return src.envHost ? `Set (from the app's YAML: ${src.envHost})` : "Set (from the app's YAML)";
  return src.envHost ? `Set (from images.env: ${src.envHost})` : "Set (from images.env)";
}

function inUseNowLine(
  src: { active: WatchSettingSource; envSet: boolean; envHost?: string } | undefined,
  trueNasApp: boolean,
  fallbackWhenNone?: string,
): string {
  if (!src) return "In use now: not known until the updater is updated, which is the last step of an update.";
  if (src.active === "none") return fallbackWhenNone ?? "In use now: none.";
  if (src.active === "settings") {
    if (src.envSet) {
      return trueNasApp
        ? "In use now: the address saved here, instead of the one in the app's YAML."
        : "In use now: the address saved here, instead of the one in images.env.";
    }
    return "In use now: the address saved here.";
  }
  if (trueNasApp) {
    return src.envHost
      ? `In use now: the address in the app's YAML (${src.envHost}). An address saved here replaces it.`
      : "In use now: the address in the app's YAML. An address saved here replaces it.";
  }
  return src.envHost
    ? `In use now: the address in images.env (${src.envHost}). An address saved here replaces it.`
    : "In use now: the address in images.env. An address saved here replaces it.";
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
      /** BOS-4609: true on a TrueNAS Apps-screen install (no images.env). */
      trueNasApp?: boolean;
      /** BOS-4609: saved in-app outside heartbeat and alert addresses (token is never returned). */
      watchConfig?: WatchConfigView;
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
  const saveWatchConfig = async (patch: WatchConfigPatch): Promise<WatchConfigSaveResult> => {
    const res = await api<WatchConfigSaveResult>("/api/release-watch/watch-config", { method: "PUT", body: patch });
    w.reload();
    return res;
  };
  return <ReleaseNoticeBody v={view} busy={act.busy} set={set} install={install} dismiss={dismiss} saveWatchConfig={saveWatchConfig} extra={act.view} />;
}

const EMPTY_WATCH_CONFIG: WatchConfigView = { heartbeatUrl: null, ntfyAlert: null, webhookUrl: null };

function WatchConfigForm({
  saved,
  watch,
  trueNasApp,
  onSave,
  defaultOpen = false,
}: {
  saved: WatchConfigView;
  watch: UpdaterWatchStatus;
  trueNasApp: boolean;
  onSave?: (patch: WatchConfigPatch) => Promise<WatchConfigSaveResult>;
  defaultOpen?: boolean;
}) {
  const [heartbeatUrl, setHeartbeatUrl] = useState(saved.heartbeatUrl ?? "");
  const [ntfyUrl, setNtfyUrl] = useState(saved.ntfyAlert?.url ?? "");
  const [ntfyTopic, setNtfyTopic] = useState(saved.ntfyAlert?.topic ?? "");
  const [ntfyToken, setNtfyToken] = useState("");
  const [clearToken, setClearToken] = useState(false);
  const [webhookUrl, setWebhookUrl] = useState(saved.webhookUrl ?? "");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);

  const savedSig = JSON.stringify(saved);
  useEffect(() => {
    if (dirty) return;
    setHeartbeatUrl(saved.heartbeatUrl ?? "");
    setNtfyUrl(saved.ntfyAlert?.url ?? "");
    setNtfyTopic(saved.ntfyAlert?.topic ?? "");
    setNtfyToken("");
    setClearToken(false);
    setWebhookUrl(saved.webhookUrl ?? "");
  }, [savedSig, dirty]);

  const submitPatch = async (patch: WatchConfigPatch, okFallback: string) => {
    if (!onSave) return;
    setSaving(true);
    setNote(null);
    try {
      const res = await onSave(patch);
      setDirty(false);
      setNtfyToken("");
      setClearToken(false);
      setNote({ ok: true, text: res.syncNote ?? okFallback });
    } catch (err) {
      setNote({ ok: false, text: (err as Error).message });
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const hb = heartbeatUrl.trim();
    const nu = ntfyUrl.trim();
    const nt = ntfyTopic.trim();
    const tk = ntfyToken.trim();
    const wh = webhookUrl.trim();
    if (!nu && (nt || tk)) {
      setNote({ ok: false, text: "Enter an ntfy alert address too, or clear the topic and token." });
      return;
    }
    const ntfyAlert = nu
      ? {
          url: nu,
          topic: nt || null,
          ...(tk ? { token: tk } : clearToken ? { token: null } : {}),
        }
      : null;
    void submitPatch(
      {
        heartbeatUrl: hb || null,
        ntfyAlert,
        webhookUrl: wh || null,
      },
      "Saved. The updater is using your changes.",
    );
  };

  const removedNote = 'Removed. The "In use now" line above the box shows what Boss Man uses instead, if anything.';
  const ntfyFallback =
    watch.alertChannel === "ntfy_local" || watch.alertChannel === "ntfy_url"
      ? "In use now: your ntfy setup in Settings → Notifications. An address saved here replaces it for outage alerts only."
      : "In use now: none.";
  const hasSavedToken = saved.ntfyAlert?.hasToken === true;

  return (
    <details
      data-testid="watch-config-panel"
      open={defaultOpen || undefined}
      style={{
        marginTop: 6,
        padding: "8px 10px",
        borderRadius: 6,
        border: "1px solid var(--border, rgba(128,128,128,0.25))",
        fontSize: 13,
      }}
    >
      <summary style={{ cursor: "pointer", fontWeight: 500 }}>Outside heartbeat and alert addresses</summary>
      <form
        onSubmit={handleSubmit}
        style={{ display: "flex", flexDirection: "column", gap: 12, marginTop: 10 }}
        data-testid="watch-config-form"
      >
        <div className="field">
          <label htmlFor="watch-heartbeat-url">Outside heartbeat address</label>
          <small className="muted" data-testid="watch-heartbeat-in-force">
            {inUseNowLine(watch.sources?.heartbeat, trueNasApp)}
          </small>
          <input
            id="watch-heartbeat-url"
            type="url"
            placeholder="https://hc-ping.example.com/your-id"
            value={heartbeatUrl}
            disabled={saving}
            onChange={(e) => {
              setDirty(true);
              setHeartbeatUrl(e.target.value);
            }}
          />
          <small className="muted">
            Make a check on a monitoring service that runs on another machine, such as Healthchecks.io, set it to expect a ping every minute, and paste its ping address here. Boss Man pings it about once a minute while it is healthy. When the pings stop, the service alerts you.
          </small>
          {saved.heartbeatUrl && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              <button
                type="button"
                className="btn"
                disabled={saving}
                onClick={() => void submitPatch({ heartbeatUrl: null }, removedNote)}
              >
                Remove heartbeat
              </button>
            </div>
          )}
        </div>

        <div style={{ borderTop: "1px solid var(--border, rgba(128,128,128,0.2))", paddingTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
          <div className="field">
            <label htmlFor="watch-ntfy-url">Outside ntfy alert address</label>
            <small className="muted" data-testid="watch-ntfy-in-force">
              {inUseNowLine(watch.sources?.ntfyAlert, trueNasApp, ntfyFallback)}
            </small>
            <input
              id="watch-ntfy-url"
              type="url"
              placeholder="https://ntfy.example.com"
              value={ntfyUrl}
              disabled={saving}
              onChange={(e) => {
                setDirty(true);
                setNtfyUrl(e.target.value);
              }}
            />
            <small className="muted">
              Only needed if outage alerts should go somewhere other than your ntfy setup in Settings → Notifications.
            </small>
          </div>
          <div className="field">
            <label htmlFor="watch-ntfy-topic">ntfy alert topic (optional)</label>
            <small className="muted">Leave blank if the topic is already part of the address above.</small>
            <input
              id="watch-ntfy-topic"
              type="text"
              placeholder="bossman-alerts"
              value={ntfyTopic}
              disabled={saving}
              onChange={(e) => {
                setDirty(true);
                setNtfyTopic(e.target.value);
              }}
            />
          </div>
          <div className="field">
            <label htmlFor="watch-ntfy-token">ntfy alert token (optional)</label>
            <small className="muted">
              {hasSavedToken
                ? "A token is saved and is never shown again. Leave blank to keep it, or type a new one to replace it."
                : "Leave blank if your ntfy server needs no token."}
            </small>
            <input
              id="watch-ntfy-token"
              type="password"
              autoComplete="new-password"
              placeholder={hasSavedToken ? "Token saved" : "Access token"}
              value={ntfyToken}
              disabled={saving}
              onChange={(e) => {
                setDirty(true);
                setNtfyToken(e.target.value);
                if (e.target.value) setClearToken(false);
              }}
            />
            {hasSavedToken && (
              <label style={{ display: "flex", gap: 6, alignItems: "center", fontWeight: 400 }}>
                <input
                  type="checkbox"
                  checked={clearToken}
                  disabled={saving}
                  onChange={(e) => {
                    setDirty(true);
                    setClearToken(e.target.checked);
                    if (e.target.checked) setNtfyToken("");
                  }}
                />
                Remove saved token
              </label>
            )}
          </div>
          {saved.ntfyAlert && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              <button
                type="button"
                className="btn"
                disabled={saving}
                onClick={() => void submitPatch({ ntfyAlert: null }, removedNote)}
              >
                Remove ntfy alert
              </button>
            </div>
          )}
        </div>

        <div style={{ borderTop: "1px solid var(--border, rgba(128,128,128,0.2))", paddingTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
          <div className="field">
            <label htmlFor="watch-webhook-url">Outside webhook address</label>
            <small className="muted" data-testid="watch-webhook-in-force">
              {inUseNowLine(watch.sources?.webhook, trueNasApp)}
            </small>
            <input
              id="watch-webhook-url"
              type="url"
              placeholder="https://hooks.example.com/alert"
              value={webhookUrl}
              disabled={saving}
              onChange={(e) => {
                setDirty(true);
                setWebhookUrl(e.target.value);
              }}
            />
            <small className="muted">
              For a service that accepts JSON messages. Outage alerts go here as well as to ntfy.
            </small>
          </div>
          {saved.webhookUrl && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              <button
                type="button"
                className="btn"
                disabled={saving}
                onClick={() => void submitPatch({ webhookUrl: null }, removedNote)}
              >
                Remove webhook
              </button>
            </div>
          )}
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <button type="submit" className="btn primary" disabled={saving}>
            {saving ? "Saving…" : "Save addresses"}
          </button>
        </div>
        {note && (
          <p role={note.ok ? "status" : "alert"} className={note.ok ? "muted" : "error"} style={{ margin: 0, fontSize: 13 }} data-testid="watch-config-note">
            {note.text}
          </p>
        )}
      </form>
    </details>
  );
}

/** The release line, its Install button and its two switches, apart from the polling so a browser test can render it with fixed data. */
export function ReleaseNoticeBody({
  v,
  busy,
  set,
  install,
  dismiss,
  saveWatchConfig,
  watchConfigOpen = false,
  extra,
}: {
  v: Extract<ReleaseWatchView, { active: true }>;
  busy: boolean;
  set: (patch: { enabled?: boolean; ntfy?: boolean }) => void;
  install?: (version: string) => void;
  dismiss?: () => void;
  saveWatchConfig?: (patch: WatchConfigPatch) => Promise<WatchConfigSaveResult>;
  /** For browser render tests: render the watch config panel open so every field's geometry is measured. */
  watchConfigOpen?: boolean;
  extra?: ReactNode;
}) {
  const act = { busy, view: extra };
  const up = v.install?.updater ?? null;
  const watch = up?.watch ?? null;
  const trueNasApp = v.trueNasApp === true;
  const savedWatchConfig = v.watchConfig ?? EMPTY_WATCH_CONFIG;
  const webhookActiveAlongsideNtfy = !!watch?.sources && watch.sources.webhook.active !== "none" && watch.alertChannel !== "webhook";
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
            <strong>Server watch:</strong> {watchStateWords(watch, trueNasApp)}
          </p>
          <p className="muted" style={{ margin: 0, fontSize: 13 }}>
            <strong>Phone alerts:</strong> {watchAlertWords(watch.alertChannel, watch.alertDeliveryProved === true, watch.sources, trueNasApp)}
            {watch.alertChannel !== "none" && watch.alertDeliveryProved !== true ? ". This changes to Connected once a real outage alert has been delivered." : ""}
          </p>
          {webhookActiveAlongsideNtfy && watch.sources && (
            <p className="muted" style={{ margin: 0, fontSize: 13 }} data-testid="updater-watch-webhook">
              <strong>Outside webhook:</strong> Set ({sourceDetail(watch.sources.webhook, trueNasApp)})
            </p>
          )}
          <p className="muted" style={{ margin: 0, fontSize: 13 }} data-testid="updater-watch-heartbeat">
            <strong>Outside heartbeat:</strong> {watchHeartbeatWords(watch, trueNasApp)}
          </p>
          <p className="muted" style={{ margin: 0, fontSize: 13 }}>
            {!watch.enabled || watch.state === "paused"
              ? "The server watch is off, so Boss Man sends no heartbeat pings and no outage alerts."
              : watch.heartbeatConfigured
                ? "If Docker stops or this machine goes down, Boss Man's pings stop, and your outside monitoring service should alert you."
                : trueNasApp
                  ? 'If Docker stops or this machine goes down, Boss Man can\'t tell you, because its updater stops too. To be told, add an outside heartbeat: open "Outside heartbeat and alert addresses" below.'
                  : 'If Docker stops or this machine goes down, Boss Man can\'t tell you, because its updater stops too. To be told, add an outside heartbeat: open "Outside heartbeat and alert addresses" below, or set HEARTBEAT_URL in images.env.'}
          </p>
          <WatchConfigForm
            saved={savedWatchConfig}
            watch={watch}
            trueNasApp={trueNasApp}
            onSave={saveWatchConfig}
            defaultOpen={watchConfigOpen}
          />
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
                <strong>Watch setting warning:</strong>{" "}
                {trueNasApp
                  ? "Boss Man started normally, but one or more optional watch settings in the app's YAML were ignored or reset to their defaults:"
                  : (
                    <>
                      Boss Man started normally, but one or more optional watch settings in <code>images.env</code> were ignored or reset to their defaults:
                    </>
                  )}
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
          {trueNasApp ? (
            <p style={{ margin: 0 }}>
              <strong>Container log limit missing ({uncappedLogCaps.join(", ")}):</strong> Docker keeps these logs until the disk fills, because the YAML your TrueNAS app was made from sets no limit. To limit each log to {logCapCeilingMb} MB, open <code>docker-compose.truenas.yml</code> from the newest release on the{" "}
              <a href="https://github.com/Leonfinn/Boss_Man/releases" target="_blank" rel="noreferrer">
                release page
              </a>
              . In TrueNAS, open the boss-man app, press Edit, and copy the <code>logging:</code> lines of each service named above from the new file into the same service in yours. Then press Save. TrueNAS stops and starts Boss Man, so pick a quiet moment, and not during an update. Your data and keys stay. These steps are not yet confirmed on a real TrueNAS machine. This notice clears by itself about 5 minutes later.
            </p>
          ) : (
            <>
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
            </>
          )}
        </div>
      )}
      {act.view}
    </div>
  );
}
