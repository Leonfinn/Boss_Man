// Which add-ons are running (DR-023 ticket 1, BOS-521). Derived on the server from what it already
// knows, with no host report and no schema change: ntfy from the notification settings and the last
// phone push, Tailscale from BOSSMAN_TRUSTED_PROXIES and the last request that came through that edge.
// Penpot, and Tailscale's own container and login, stay `unknown` until the host reports them (BOS-419).
// server_status shows these facts, and the card lint (R9) refuses owner steps that rely on an add-on
// that isn't running.
import { desc, isNotNull, or, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { notifications } from "../db/schema.js";
import type { notificationsService } from "./notifications.js";

export const ADDONS = ["tailscale", "ntfy", "penpot"] as const;
export type Addon = (typeof ADDONS)[number];
export type AddonState = "not_set_up" | "taken_down" | "stopped" | "needs_login" | "running" | "unknown";
/** One add-on's state, when it was last seen in it (null when that isn't known) and what the state was read from. */
export type AddonFact = {
  state: AddonState;
  since: string | null;
  source: string;
  detail?: string;
  /** ntfy only (BOS-1482): the last test push and when the phone tapped Got it (null: never confirmed). "running" says only that ntfy accepted a push. */
  phone?: { testSentAt: string | null; confirmedAt: string | null; /** BOS-1797: the public address the test's Got it went to; a tap proves only that address. Absent on an older test. */ testedUrl?: string };
  /** ntfy only (BOS-1484): the owner's phone type, or "unknown" until they set it on the Notifications page. */
  phoneType?: "android" | "iphone" | "both" | "unknown";
  /** ntfy only, with phoneType "unknown": what an agent should do instead of guessing. */
  phoneTypeNote?: string;
};
export type AddonFacts = Record<Addon, AddonFact>;
/** Each add-on's name as the owner reads it. */
export const ADDON_LABELS: Record<Addon, string> = { tailscale: "Tailscale", ntfy: "ntfy", penpot: "Penpot" };
/** Each add-on state in plain words (not ticket stage words; BOS-3711 guard). */
export const ADDON_STATE_WORDS: Record<AddonState, string> = { not_set_up: "not set up", taken_down: "taken down", stopped: "stopped", needs_login: "needs login", running: "running", unknown: "unknown" };

/**
 * A request through the edge counts as Tailscale running for this long. Past it the overlay may have
 * stopped, so the state goes back to unknown (a warning, never a refusal) rather than claim it's up.
 */
export const EDGE_FRESH_MS = 24 * 3_600_000;

/** Node reports IPv4 peers on a dual-stack socket as ::ffff:a.b.c.d. */
const plainIp = (ip: string) => ip.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, "");

/** What we know when nothing could be read: every add-on unknown, so the lint warns and never refuses. */
export function unknownAddons(why: string): AddonFacts {
  return Object.fromEntries(ADDONS.map((a) => [a, { state: "unknown", since: null, source: why }])) as AddonFacts;
}

/** How bad each state is; "unknown" knows nothing, so it never beats a known state. */
const SEVERITY: Record<AddonState, number> = { running: 0, needs_login: 1, stopped: 2, taken_down: 2, not_set_up: 3, unknown: -1 };

/**
 * Merge what the host deployer reported (BOS-419, DR-023 ticket 2) into the server's own signals. When both know
 * and disagree, the worse state wins, so a card never relies on an add-on one side says isn't working. A host
 * state outside the known ones is ignored.
 */
export function mergeHostAddons(own: AddonFacts, reported: Record<string, string>, at: string): AddonFacts {
  const out = { ...own };
  for (const a of ADDONS) {
    const s = reported[a] as AddonState | undefined;
    if (!s || s === "unknown" || !(s in SEVERITY)) continue;
    const mine = own[a];
    const hostFact: AddonFact = { state: s, since: at, source: "the host deployer's report (host.json)" };
    if (SEVERITY[s] > SEVERITY[mine.state]) out[a] = hostFact;
  }
  return out;
}

export function addonsService(db: Db, deps: { trustedProxies: string[]; notifySettings: ReturnType<typeof notificationsService>["getSettings"]; phoneTest?: ReturnType<typeof notificationsService>["testStatus"]; now?: () => Date }) {
  const now = deps.now ?? (() => new Date());
  // Exact addresses only. A CIDR range in BOSSMAN_TRUSTED_PROXIES never matches here, so Tailscale stays
  // unknown (a warning) rather than running; that's the safe side to be wrong on.
  const edges = new Set(deps.trustedProxies.map(plainIp));
  // In memory, per process: after a restart Tailscale reads unknown until the next request through it.
  let lastEdgeAt: Date | null = null;

  return {
    /** Called for every request with the socket's peer address (not X-Forwarded-For, which the client can set). */
    noteRequest(peer: string | undefined) {
      if (peer && edges.has(plainIp(peer))) lastEdgeAt = now();
    },

    async facts(): Promise<AddonFacts> {
      const at = now();
      const tailscale: AddonFact = !edges.size
        ? { state: "not_set_up", since: null, source: "BOSSMAN_TRUSTED_PROXIES is not set, so no Tailscale edge sits in front of Boss Man" }
        : lastEdgeAt && at.getTime() - lastEdgeAt.getTime() < EDGE_FRESH_MS
          ? { state: "running", since: lastEdgeAt.toISOString(), source: "last request through the trusted edge address (BOSSMAN_TRUSTED_PROXIES)" }
          : { state: "unknown", since: lastEdgeAt?.toISOString() ?? null, source: lastEdgeAt ? "no request through the trusted edge address for over a day" : "no request through the trusted edge address since this server started" };

      const s = await deps.notifySettings();
      let ntfy: AddonFact;
      if (!s.ntfy) ntfy = { state: "not_set_up", since: null, source: "The Notifications page has no ntfy server" };
      else {
        const [last] = await db
          .select({ createdAt: notifications.createdAt, pushedAt: notifications.pushedAt, pushAttemptedAt: notifications.pushAttemptedAt, pushError: notifications.pushError })
          .from(notifications)
          .where(or(isNotNull(notifications.pushedAt), isNotNull(notifications.pushAttemptedAt), isNotNull(notifications.pushError)))
          .orderBy(desc(sql`coalesce(${notifications.pushAttemptedAt}, ${notifications.pushedAt}, ${notifications.createdAt})`))
          .limit(1);
        const attemptedAt = last?.pushAttemptedAt ?? last?.pushedAt ?? last?.createdAt;
        ntfy = !last
          ? { state: "unknown", since: null, source: "ntfy is set up but no phone push has been sent yet" }
          : last.pushError
            ? { state: "stopped", since: attemptedAt!.toISOString(), source: "the last phone push failed", detail: last.pushError }
            : { state: "running", since: attemptedAt!.toISOString(), source: "ntfy accepted the last push, which doesn't show the phone got it" };
        const test = deps.phoneTest ? await deps.phoneTest().catch(() => null) : null;
        ntfy.phone = { testSentAt: test?.sentAt ?? null, confirmedAt: test?.confirmedAt ?? null, ...(test?.url ? { testedUrl: test.url } : {}) };
        ntfy.phoneType = s.phoneType ?? "unknown";
        if (!s.phoneType) ntfy.phoneTypeNote = "phone type unknown: ask the owner";
      }

      const penpot: AddonFact = { state: "unknown", since: null, source: "Boss Man can't see Penpot until the host reports it (BOS-419)" };
      return { tailscale, ntfy, penpot };
    },
  };
}
