import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { ReleaseNoticeBody, type ComposeLogCaps, type ReleaseWatchView, type UpdaterWatchStatus } from "../src/pages/settings/ReleaseNotice";
import { contentEdgeProblems } from "./content-edge";

// BOS-4040: real-browser geometry check of the Server watch & Outside heartbeat block in Settings → Server and runner → Updates.
// Loops over every finite watch state, alert channel and heartbeat setting at the owner's devices and a 380 px narrow box.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A = undefined>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number }; deviceScaleFactor?: number; hasTouch?: boolean; isMobile?: boolean }) => Promise<Page>;
  close: () => Promise<void>;
};

async function launch(): Promise<Browser | null> {
  let chromium: { launch: (opts?: { executablePath?: string }) => Promise<Browser> };
  try {
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    return null;
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch(executablePath ? { executablePath } : {});
    } catch {
      // try the next one
    }
  }
  return null;
}

const browser = await launch();
afterAll(async () => {
  await browser?.close();
});

type Active = Extract<ReleaseWatchView, { active: true }>;

const baseWatch: UpdaterWatchStatus = {
  version: 1,
  enabled: true,
  checkedAt: "2026-12-09T03:05:00.000Z",
  state: "healthy",
  consecutiveFails: 0,
  alertChannel: "ntfy_local",
  heartbeatConfigured: false,
  downSince: null,
  pausedUntil: null,
  lastIncident: null,
};

const makeView = (
  watch: UpdaterWatchStatus,
  composeLogCaps?: ComposeLogCaps | null,
  extra?: Partial<Active>,
): Active => ({
  active: true,
  current: "0.9.0-beta.3",
  channel: "beta",
  enabled: true,
  ntfy: false,
  checkedAt: "2026-12-09T03:05:00.000Z",
  couldntCheck: false,
  available: null,
  install: {
    linked: true,
    updater: { stage: "idle", version: null, error: null, report: null, watch, ...(composeLogCaps ? { composeLogCaps } : {}) },
  },
  ...extra,
});

const renderPage = (v: Active, watchConfigOpen = false) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><section class="card" style="padding:16px">${renderToStaticMarkup(<ReleaseNoticeBody v={v} busy={false} set={() => {}} install={() => {}} dismiss={() => {}} watchConfigOpen={watchConfigOpen} />)}</section></main></body></html>`;

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
  { name: "narrow-380", viewport: { width: 380, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

const variants: Array<{ label: string; watch: UpdaterWatchStatus; composeLogCaps?: ComposeLogCaps; extra?: Partial<Active>; openForm?: boolean }> = [
  { label: "healthy + ntfy_local (Route saved) + heartbeat not set", watch: { ...baseWatch, state: "healthy", alertChannel: "ntfy_local", alertDeliveryProved: false, heartbeatConfigured: false } },
  { label: "healthy + ntfy_url (Connected) + heartbeat set", watch: { ...baseWatch, state: "healthy", alertChannel: "ntfy_url", alertDeliveryProved: true, heartbeatConfigured: true } },
  { label: "degraded + webhook (Route saved) + config warnings + uncapped compose log caps", watch: { ...baseWatch, state: "degraded", alertChannel: "webhook", alertDeliveryProved: false, heartbeatConfigured: false, configWarnings: ["HEARTBEAT_URL (UPDATER_HEARTBEAT_URL) must start with http:// or https://; this value is ignored."] }, composeLogCaps: { uncapped: ["db", "backup", "proxy"], ceilingMb: 30, checkedAt: "2026-12-22T19:00:00Z" } },
  { label: "down + none + heartbeat not set", watch: { ...baseWatch, state: "down", alertChannel: "none", heartbeatConfigured: false } },
  { label: "paused/disabled + none + heartbeat set", watch: { ...baseWatch, enabled: false, state: "paused", alertChannel: "none", heartbeatConfigured: true } },
  {
    label: "BOS-4609 TrueNAS Apps install with open watch-config form and saved heartbeat/ntfy/webhook",
    watch: {
      ...baseWatch,
      state: "healthy",
      alertChannel: "ntfy_url",
      alertDeliveryProved: false,
      heartbeatConfigured: true,
      sources: {
        heartbeat: { active: "settings", envSet: false },
        ntfyAlert: { active: "settings", envSet: false },
        webhook: { active: "settings", envSet: false },
      },
    },
    extra: {
      trueNasApp: true,
      watchConfig: {
        heartbeatUrl: "https://hc-ping.example.com/truenas-check-1234567890",
        ntfyAlert: { url: "https://ntfy.example.com", topic: "bossman_alerts", hasToken: true },
        webhookUrl: "https://hooks.example.com/services/example/alert",
      },
    },
    composeLogCaps: { uncapped: ["db", "backup", "proxy"], ceilingMb: 30, checkedAt: "2026-12-30T00:00:00Z" },
    openForm: true,
  },
  {
    label: "BOS-4609 plain Docker install with images.env + Settings override open form",
    watch: {
      ...baseWatch,
      state: "healthy",
      alertChannel: "ntfy_url",
      alertDeliveryProved: false,
      heartbeatConfigured: true,
      sources: {
        heartbeat: { active: "settings", envSet: true, envHost: "hc-env.example.com" },
        ntfyAlert: { active: "env", envSet: true, envHost: "ntfy-env.example.com" },
        webhook: { active: "env", envSet: true, envHost: "hooks-env.example.com" },
      },
    },
    extra: {
      trueNasApp: false,
      watchConfig: {
        heartbeatUrl: "https://hc-ui.example.com/override-check",
        ntfyAlert: null,
        webhookUrl: null,
      },
    },
    openForm: true,
  },
];

describe.skipIf(!browser)("updater watch block in Settings (BOS-4040, BOS-4180, BOS-4126, BOS-4609)", () => {
  for (const d of devices) {
    it(`${d.name}: every finite watch state, alert channel, config warning and compose log-cap notice stays inside the content edge`, async () => {
      const p = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        for (const variant of variants) {
          await p.setContent(renderPage(makeView(variant.watch, variant.composeLogCaps, variant.extra), variant.openForm === true), { waitUntil: "load" });
          const problems = await p.evaluate(contentEdgeProblems, { boxSelector: ".card" });
          expect(problems, `${d.name} (${variant.label})`).toEqual([]);
          const metrics = await p.evaluate(() => {
            const box = document.querySelector('[data-testid="updater-watch"]') as HTMLElement;
            const r = box.getBoundingClientRect();
            const notice = document.querySelector('[data-testid="compose-log-cap-notice"]') as HTMLElement | null;
            return {
              text: box.innerText,
              noticeText: notice?.innerText ?? "",
              visible: r.width > 0 && r.height > 0,
              overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            };
          });
          expect(metrics.visible, variant.label).toBe(true);
          expect(metrics.overflow, variant.label).toBeLessThanOrEqual(1);
          expect(metrics.text).toContain(variant.watch.heartbeatConfigured ? "Outside heartbeat: Set" : "Outside heartbeat: Not set");
          if (!variant.watch.enabled || variant.watch.state === "paused") {
            expect(metrics.text).toContain("The server watch is off, so Boss Man sends no heartbeat pings and no outage alerts.");
          } else if (variant.watch.heartbeatConfigured) {
            expect(metrics.text).toContain("If Docker stops or this machine goes down, Boss Man's pings stop, and your outside monitoring service should alert you.");
          } else {
            expect(metrics.text).toContain('open "Outside heartbeat and alert addresses" below');
          }
          if (variant.watch.alertChannel !== "none") {
            expect(metrics.text).toContain(variant.watch.alertDeliveryProved ? "Phone alerts: Connected" : "Phone alerts: Route saved");
          }
          if (variant.extra?.trueNasApp) {
            expect(metrics.text).not.toContain("images.env");
            expect(metrics.text).not.toContain("start command");
          }
          if (variant.composeLogCaps?.uncapped.length) {
            if (variant.extra?.trueNasApp) {
              expect(metrics.noticeText).toContain("docker-compose.truenas.yml");
              expect(metrics.noticeText).toContain("These steps are not yet confirmed on a real TrueNAS machine.");
            } else {
              expect(metrics.noticeText).toContain("docker compose --env-file images.env -f docker-compose.images.yml up -d db backup proxy");
              expect(metrics.noticeText).toContain("Boss Man is offline while that happens");
            }
          }
        }
      } finally {
        await p.close();
      }
    });
  }
});
