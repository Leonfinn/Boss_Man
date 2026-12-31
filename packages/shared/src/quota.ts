// Parsers for subscription quota data reported by the agent adapters.
//
// Claude: `usage_update._meta["_claude/rateLimit"]` from claude-agent-acp (an adapter
// extension, not ACP spec; observed in spike S2). Codex: the app-server's
// `account/rateLimits/read` response (seen in openai/codex source; not yet run live).
import { usdToMicros } from "./billing.js";

export type QuotaWindow = "five_hour" | "seven_day" | (string & {});

export type QuotaSample = {
  provider: "anthropic" | "openai" | "google";
  window: QuotaWindow;
  /** 0..1. */
  utilization: number;
  resetsAt: Date | null;
  /** Provider-specific status, e.g. "allowed" or "rejected". */
  status: string | null;
  overageInUse: boolean;
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Unix seconds, unix milliseconds or an ISO string. */
export function toDate(v: unknown): Date | null {
  if (typeof v === "number" && Number.isFinite(v)) return new Date(v < 1e12 ? v * 1000 : v);
  if (typeof v === "string" && v.trim() !== "") {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/**
 * Utilisation as a 0..1 fraction. Spike S2 saw `1` while the week was at 100% and
 * "rejected", so the adapter reports a fraction; a value above 1.5 is taken as a percentage.
 * The scale still needs confirming with a reading below 100%.
 */
export function normaliseUtilization(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return null;
  const f = v > 1.5 ? v / 100 : v;
  return Math.min(f, 1);
}

/**
 * Whether a stored reading belongs to a window that has already ended, so it says nothing about the
 * window running now (BOS-1409). `resetsAt` is when the window the reading was taken in ends; once
 * that time has passed the reading is from the window before and every limit reads as empty (no
 * reading yet this window) rather than showing the old figure. `resetsAt` is kept so the card can say
 * the reset has happened. This is the same test the 5-hour window and the forecast already use.
 */
export function windowHasReset(resetsAt: Date | null, now: Date): boolean {
  return resetsAt !== null && resetsAt.getTime() <= now.getTime();
}

export function parseClaudeRateLimit(meta: unknown): QuotaSample[] {
  if (!isRecord(meta)) return [];
  const rl = meta["_claude/rateLimit"];
  if (!isRecord(rl)) return [];
  const windows = rl["unifiedWindows"];
  const status = typeof rl["status"] === "string" ? rl["status"] : null;
  const overageInUse = rl["overageInUse"] === true || rl["isUsingOverage"] === true;
  const limitedWindow = typeof rl["rateLimitType"] === "string" ? rl["rateLimitType"] : null;
  if (!isRecord(windows)) return [];
  const out: QuotaSample[] = [];
  for (const [name, w] of Object.entries(windows)) {
    if (!isRecord(w)) continue;
    const utilization = normaliseUtilization(w["utilization"]);
    if (utilization === null) continue;
    out.push({
      provider: "anthropic",
      window: name,
      utilization,
      resetsAt: toDate(w["resetsAt"]),
      // The top-level status describes the window named by rateLimitType.
      status: name === limitedWindow ? status : null,
      overageInUse,
    });
  }
  return out;
}

export function parseCodexRateLimits(resp: unknown): QuotaSample[] {
  if (!isRecord(resp)) return [];
  const root = isRecord(resp["rateLimits"]) ? resp["rateLimits"] : resp;
  const out: QuotaSample[] = [];
  for (const key of ["primary", "secondary"] as const) {
    const w = root[key];
    if (!isRecord(w)) continue;
    const utilization = normaliseUtilization(typeof w["usedPercent"] === "number" ? w["usedPercent"] / 100 : null);
    if (utilization === null) continue;
    const mins = typeof w["windowDurationMins"] === "number" ? w["windowDurationMins"] : null;
    out.push({
      provider: "openai",
      window: mins === 300 ? "five_hour" : mins === 10080 ? "seven_day" : mins ? `${mins}_min` : key,
      utilization,
      resetsAt: toDate(w["resetsAt"]),
      status: null,
      overageInUse: false,
    });
  }
  return out;
}

/**
 * Synthetic's own quota reading. `weekly` is the plan's weekly credit pool, which is what the
 * subscription actually spends (BOS-260): a percentage of the week's credits left, plus how much
 * comes back at the next regeneration. `requests` is the old request window, kept only so an
 * account that only reports that can still show something. A missing or unreadable measure is
 * null, never 0.
 */
export type SyntheticQuota = {
  weekly: { percentRemaining: number; nextRegenAt: Date | null; nextRegenPercent: number | null } | null;
  requests: { used: number; limit: number; renewsAt: Date | null } | null;
};

/**
 * Synthetic's own quota endpoint (`GET /v2/quotas`). A real response (BOS-260) is:
 * `{subscription: {limit, requests, renewsAt}, search: {...}, planWeeklyLimit: {nextRegenAt,
 * percentRemaining, nextRegenPercent}}`. The weekly credits are the measure the plan spends; the
 * request window is often stuck at 0 and must never be shown as usage on its own.
 */
export function parseSyntheticQuota(resp: unknown): SyntheticQuota | null {
  if (!isRecord(resp)) return null;
  const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  // The used count and renewal are sometimes beside `subscription`, sometimes inside it.
  const sub = isRecord(resp["subscription"]) ? resp["subscription"] : {};
  const used = count(sub["requests"]) ?? count(resp["requests"]);
  const limit = count(sub["limit"]) ?? count(resp["limit"]);
  const requests = used !== null && limit !== null && limit > 0 ? { used, limit, renewsAt: toDate(sub["renewsAt"]) ?? toDate(resp["renewsAt"]) } : null;
  const weeklyRaw = isRecord(resp["planWeeklyLimit"]) ? resp["planWeeklyLimit"] : null;
  // percentRemaining is 0..100; anything outside that is not a percentage we can trust.
  const percentRemaining = weeklyRaw ? count(weeklyRaw["percentRemaining"]) : null;
  const weekly =
    percentRemaining !== null && percentRemaining <= 100
      ? {
          percentRemaining,
          nextRegenAt: toDate(weeklyRaw!["nextRegenAt"]),
          nextRegenPercent: count(weeklyRaw!["nextRegenPercent"]),
        }
      : null;
  if (!weekly && !requests) return null;
  return { weekly, requests };
}

/**
 * One window of Google's Antigravity allowance, as `agy usage` reports it (BOS-3386, BOS-4098, agy 1.5.23):
 * what is LEFT (0..1), not used, and when the window resets. `group` is `"gemini"`, `"partner"` (Claude and
 * GPT models), or a lowercase slug for any future group Google adds. An unused group reports a reset of
 * 1970-01-01, which means "no window running", so it is kept as null.
 */
export type AgyWindow = { group: string; window: "five_hour" | "weekly"; remainingFraction: number; resetsAt: Date | null };
/** A reading of `agy usage`: signed in with windows, signed out, or not readable (never taken as 0 left). */
export type AgyUsage = { signedIn: true; windows: AgyWindow[] } | { signedIn: false } | { signedIn: "unknown"; error: string };

/**
 * How a Google run's end error starts when agy refused it for want of a sign-in (ACP -32000 "Authentication
 * required"): the server holds the work for a new sign-in instead of counting a failure (BOS-3379).
 */
export const AGY_SIGNIN_NEEDED = "Google sign-in needed:";

/**
 * How a Google run's end error starts when the runner would not start agy (BOS-4616). The runner reports the reason beside it
 * (`stopped` on runner.antigravity), which holds the next wake and makes the one card, so such a run is put back like a passing error.
 */
export const AGY_RUN_STOPPED = "This Google run didn't start";

/** "Please sign in to view account usage" is what agy prints when no one is signed in (BOS-3379 spike, agy 1.5.23). */
export const AGY_SIGNED_OUT = /please sign in|sign in to view|not signed in|authentication required/i;

/** Wrapper keys in `agy`'s JSON that hold structure, not a model-group name (BOS-4098). */
const AGY_STRUCTURAL_KEYS = new Set([
  "command",
  "data",
  "groups",
  "buckets",
  "limits",
  "windows",
  "quotas",
  "quota",
  "usage",
  "result",
  "response",
  "items",
  "entries",
]);

const AGY_PARTNER = /claude|gpt|anthropic|openai|(?:^|[^a-z0-9])3p(?:$|[^a-z0-9])|partner/i;
const AGY_KNOWN_GROUP = new RegExp(`gemini|${AGY_PARTNER.source}`, "i");

/**
 * Canonical group key for a Google Antigravity usage group label (BOS-4098): `"gemini"` for Gemini models,
 * `"partner"` for Claude and GPT models (kept as `"partner"` for wire/DB compatibility with BOS-3379), and a
 * clean lowercase slug for any unknown future group so it is stored, shown and held instead of collapsed.
 */
export function agyGroupKey(label: string): string {
  const clean = label.trim();
  if (!clean) return "other";
  if (/gemini/i.test(clean)) return "gemini";
  if (AGY_PARTNER.test(clean)) return "partner";
  const slug = clean
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return slug || "other";
}

const agyWindow = (label: string): AgyWindow["window"] | null => (/week/i.test(label) ? "weekly" : /five|5[\s-]*h/i.test(label) ? "five_hour" : null);
const agyReset = (v: unknown): Date | null => {
  const d = toDate(v);
  // 1970 means the group has no window running (an unused group); anything before 2000 is not a real reset.
  return d && d.getUTCFullYear() >= 2000 ? d : null;
};
const fraction = (v: unknown): number | null => {
  if (typeof v === "string" && /^\s*[\d.]+\s*%\s*$/.test(v)) return Math.min(Math.max(parseFloat(v) / 100, 0), 1);
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return null;
  return Math.min(v > 1 ? v / 100 : v, 1);
};

/**
 * Keep one window per group and window kind: the one with the least left, with its own reset time. Google may split a group
 * ("GPT models", "Claude models") that Boss Man holds as one, and the fuller half must not hide the used-up one (BOS-4098).
 * On a tie the later reset stands.
 */
const dedupeWindows = (ws: AgyWindow[]) => {
  const kept = new Map<string, AgyWindow>();
  for (const w of ws) {
    const k = agyWindowKey(w);
    const had = kept.get(k);
    const less = had ? w.remainingFraction - had.remainingFraction || (had.resetsAt?.getTime() ?? 0) - (w.resetsAt?.getTime() ?? 0) : -1;
    if (less < 0) kept.set(k, w);
  }
  return [...kept.values()];
};

/** Whether a string is a candidate group label (not empty, not a structural wrapper word, not a window label). */
const isGroupLabel = (s: unknown): s is string => {
  if (typeof s !== "string") return false;
  const t = s.trim();
  if (!t || AGY_STRUCTURAL_KEYS.has(t.replace(/^\/+/, "").toLowerCase())) return false;
  return agyWindow(t) === null;
};

/**
 * Read `agy usage --output-format json` (and `agy -p "/usage" --output-format json`).
 * Real agy 1.5.23 output (BOS-3387) has a root `response` text table containing every group alongside
 * `command.data.groups: [{ name, buckets: [{ id, name, window, remaining_fraction, reset_time }] }]`.
 * BOS-4098: ancestor `response` and `description` strings must NEVER bleed into child groups (before this fix,
 * `"Gemini Models"` in root `response` caused every bucket in `"Claude and GPT models"` to be tagged `"gemini"`
 * and dropped by dedupe). Each group is named from the nearest enclosing group label or explicit group field.
 * No window at all is "unknown", never "0 left".
 */
export function parseAgyUsageJson(raw: unknown): AgyUsage {
  const found: AgyWindow[] = [];
  const windowLabelFrom = (o: Record<string, unknown>, key: string): AgyWindow["window"] | null => {
    for (const field of [o["window"], o["name"], o["label"], o["title"], o["id"], key]) {
      if (typeof field === "string") {
        const w = agyWindow(field);
        if (w) return w;
      }
    }
    return null;
  };
  const explicitGroup = (o: Record<string, unknown>): string | null => {
    for (const field of [o["group"], o["group_name"], o["groupName"]]) {
      if (typeof field === "string" && field.trim()) return field.trim();
    }
    return null;
  };
  const containerGroup = (o: Record<string, unknown>, key: string): string | null => {
    const exp = explicitGroup(o);
    if (exp) return exp;
    for (const field of [o["name"], o["label"], o["title"]]) {
      if (isGroupLabel(field)) return field.trim();
    }
    if (isGroupLabel(key)) return key.trim();
    return null;
  };
  const walk = (v: unknown, groupStack: readonly string[], key: string, depth: number) => {
    if (depth > 8) return;
    if (Array.isArray(v)) {
      const nextStack = isGroupLabel(key) ? [...groupStack, key.trim()] : groupStack;
      for (const x of v) walk(x, nextStack, "", depth + 1);
      return;
    }
    if (!isRecord(v)) return;
    const left = fraction(v["remaining_fraction"] ?? v["remainingFraction"]);
    if (left !== null) {
      const window = windowLabelFrom(v, key);
      if (window) {
        const inlineGroup = [v["id"], v["name"], v["label"], v["title"], key].find(
          (f): f is string => typeof f === "string" && AGY_KNOWN_GROUP.test(f),
        );
        const rawGroup = explicitGroup(v) ?? groupStack.at(-1) ?? inlineGroup ?? null;
        found.push({
          group: rawGroup ? agyGroupKey(rawGroup) : "other",
          window,
          remainingFraction: left,
          resetsAt: agyReset(v["reset_time"] ?? v["resetTime"]),
        });
      }
      return;
    }
    const ownGroup = containerGroup(v, key);
    const nextStack = ownGroup ? [...groupStack, ownGroup] : groupStack;
    for (const [k, x] of Object.entries(v)) walk(x, nextStack, k, depth + 1);
  };
  walk(raw, [], "", 0);
  const windows = dedupeWindows(found);
  if (windows.length) return { signedIn: true, windows };
  if (isRecord(raw) && typeof raw["response"] === "string") {
    const fromResponse = parseAgyUsageText(raw["response"]);
    if (fromResponse.signedIn !== "unknown") return fromResponse;
  }
  return { signedIn: "unknown", error: "agy's usage report had no window Boss Man could read" };
}

/**
 * Read the text form of `agy usage` (one tab-separated row per window, BOS-3386 / BOS-3387:
 * `Gemini Models\tWeekly Limit Remaining\t99%\t2026-12-10T10:33:50Z`,
 * `Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z`), the fallback when the JSON form
 * can't be read. A percentage here is what is left.
 */
export function parseAgyUsageText(text: string): AgyUsage {
  if (AGY_SIGNED_OUT.test(text)) return { signedIn: false };
  const found: AgyWindow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const cells = line.split(/\t|\s{2,}|\s\/\s/).map((c) => c.trim()).filter(Boolean);
    const pct = cells.find((c) => /^[\d.]+%$/.test(c));
    if (!pct) continue;
    const window = agyWindow(line);
    if (!window) continue;
    const when = cells.find((c) => /^\d{4}-\d\d-\d\dT/.test(c));
    const groupCell = cells.find((c) => c !== pct && c !== when && agyWindow(c) === null);
    const groupText = groupCell ?? (AGY_KNOWN_GROUP.test(line) ? line : null);
    found.push({ group: groupText ? agyGroupKey(groupText) : "other", window, remainingFraction: fraction(pct)!, resetsAt: agyReset(when) });
  }
  const windows = dedupeWindows(found);
  return windows.length ? { signedIn: true, windows } : { signedIn: "unknown", error: "agy's usage report had no window Boss Man could read" };
}

/**
 * One `agy usage` call as the runner saw it: exit code and output. Signed-out text wins whatever the exit code;
 * JSON is tried first, then the text form; anything else is "unknown" with the first line, never a figure.
 */
export function parseAgyUsage(out: { code: number | null; stdout: string; stderr: string }): AgyUsage {
  const all = `${out.stdout}\n${out.stderr}`;
  if (AGY_SIGNED_OUT.test(all)) return { signedIn: false };
  const trimmed = out.stdout.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const json = parseAgyUsageJson(JSON.parse(trimmed));
      if (json.signedIn !== "unknown") return json;
    } catch {
      // Not JSON after all; the text reader below has a go.
    }
  }
  const text = parseAgyUsageText(out.stdout);
  if (text.signedIn !== "unknown") return text;
  const first = all.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return { signedIn: "unknown", error: out.code ? `agy usage exited ${out.code}${first ? `: ${first.slice(0, 200)}` : ""}` : "agy's usage report had no window Boss Man could read" };
}

/** The quota_samples window key for one Antigravity window: the group, then the window (`gemini.five_hour`). */
export const agyWindowKey = (w: { group: string; window: string }) => `${w.group}.${w.window}`;

/** A real reset time for an Antigravity window, or null for unset / pre-2000 sentinel dates like 1970-01-01 (BOS-4098). */
export const agyRealResetDate = (v: unknown): Date | null => {
  const d = v instanceof Date ? (Number.isNaN(v.getTime()) ? null : v) : toDate(v);
  return d && d.getUTCFullYear() >= 2000 ? d : null;
};

/** Plain label for an Antigravity group key (`gemini`, `partner`, or any future slug, BOS-4098). */
export function agyGroupLabel(group: string): string {
  if (group === "gemini") return "Gemini models";
  if (group === "partner") return "Claude and GPT models";
  if (group === "other") return "Other models";
  const words = group.replace(/_/g, " ").trim();
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : "Other models";
}

/** Stable display order for Antigravity window keys: Gemini first, Claude & GPT second, future groups alphabetically; 5-hour before weekly. */
export function compareAgyWindowKeys(a: string, b: string): number {
  const rank = (k: string) => {
    const [g = "", w = ""] = k.split(".");
    const gr = g === "gemini" ? 0 : g === "partner" ? 1 : 2;
    const wr = w === "five_hour" ? 0 : w === "weekly" ? 1 : 2;
    return [gr, g, wr, w] as const;
  };
  const ra = rank(a);
  const rb = rank(b);
  return ra[0] - rb[0] || ra[1].localeCompare(rb[1]) || ra[2] - rb[2] || ra[3].localeCompare(rb[3]);
}

/**
 * The secret each provider's usage probe reads (BOS-3337): the env name the connect step grants, so the
 * probe finds the same key the runs use. Only providers with a read-only usage endpoint a plain key may
 * read are here; every other provider gets no figure rather than a guessed one. Ollama's serves both the
 * card's balance (BOS-4260) and the daily readback of a complete day (BOS-3545). Synthetic's is its quota, which the
 * hold on new runs also reads (BOS-4715).
 */
export const PROVIDER_USAGE_ENV: Partial<Record<string, string>> = { openrouter: "OPENROUTER_API_KEY", ollama: "OLLAMA_API_KEY", synthetic: "SYNTHETIC_API_KEY" };

/**
 * The providers whose read-only figure is this cycle's own spend and balance, not all-time usage (BOS-4260): Ollama
 * Cloud's plan resets monthly, so its figures name the period they cover. An all-time figure (OpenRouter) can't be
 * read as this cycle's spend, so the card shows those two kinds differently.
 */
export const PROVIDER_ACCOUNT_SOURCES = ["ollama"] as const;

/**
 * Ollama Cloud's own balance: `GET https://ollama.com/api/balance` sends
 * `{included: {balance_usd, allowance_usd, period: {from, until}}, purchased: {balance_usd}}`. `balance_usd` is what
 * is left of the plan's included credits and `allowance_usd` the whole period's, so spent = allowance − balance.
 * A legacy plan's `included` is `{session, weekly}` with `remaining_percent`, which has no dollar figure here, so it
 * reads as "no dollar balance" (null) rather than a guessed one. Anything unrecognised is null, never 0.
 */
export type OllamaBalance = {
  /** What is left of the plan's included credits for the period, in micro-dollars. */
  remainingMicros: number | null;
  /** The period's whole included allowance, in micro-dollars. */
  allowanceMicros: number | null;
  /** Spent of the included allowance (allowance − remaining), in micro-dollars; null when either is unknown. */
  spentMicros: number | null;
  /** The included period's start and end (Ollama's own reset schedule); null when not sent. */
  periodStart: string | null;
  periodEnd: string | null;
  /** Remaining unexpired purchased (top-up) credits, in micro-dollars; null when not sent. */
  purchasedMicros: number | null;
};

export function parseOllamaBalance(resp: unknown): OllamaBalance | null {
  if (!isRecord(resp) || !isRecord(resp["included"])) return null;
  const included = resp["included"];
  const money = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? usdToMicros(v) : null);
  const remaining = money(included["balance_usd"]);
  const allowance = money(included["allowance_usd"]);
  const period = isRecord(included["period"]) ? included["period"] : null;
  const purchased = isRecord(resp["purchased"]) ? money(resp["purchased"]["balance_usd"]) : null;
  // A legacy plan (session/weekly percentages) has no dollar balance; its included object has neither field.
  if (remaining === null && allowance === null && purchased === null) return null;
  return {
    remainingMicros: remaining,
    allowanceMicros: allowance,
    spentMicros: remaining !== null && allowance !== null ? Math.max(0, allowance - remaining) : null,
    periodStart: period && typeof period["from"] === "string" ? period["from"] : null,
    periodEnd: period && typeof period["until"] === "string" ? period["until"] : null,
    purchasedMicros: purchased,
  };
}

/**
 * Ollama Cloud's own usage: `GET https://ollama.com/api/usage?range=7d` sends
 * `{totals: {request_count, usage_usd, ...}, from, until, ...}`, where `usage_usd` is the total value of the requests
 * (plan-covered and purchased alike). `totals.usage_usd` is what the account spent in the range; null when absent.
 * The same response's buckets are the account's own days, which is how BOS-4260 draws the card's headline.
 */
export type OllamaUsage = {
  /** The account's own spend in the range, in micro-dollars (totals.usage_usd); null when not sent. */
  usageMicros: number | null;
  /** The number of requests the account recorded in the range; null when not sent. */
  requestCount: number | null;
  /** The range's start and end as Ollama reports them; null when not sent. */
  from: string | null;
  until: string | null;
};

export function parseOllamaUsage(resp: unknown): OllamaUsage | null {
  if (!isRecord(resp) || !isRecord(resp["totals"])) return null;
  const totals = resp["totals"];
  const money = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? usdToMicros(v) : null);
  const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
  const usage = money(totals["usage_usd"]);
  const requests = count(totals["request_count"]);
  if (usage === null && requests === null) return null;
  return {
    usageMicros: usage,
    requestCount: requests,
    from: typeof resp["from"] === "string" ? resp["from"] : null,
    until: typeof resp["until"] === "string" ? resp["until"] : null,
  };
}

/**
 * A provider's own read-only spend figure, beside Boss Man's own count (BOS-3337). It is never the same
 * period as Boss Man's: OpenRouter's key endpoint reports a key's all-time usage, so `scope` says which
 * figure it is and the card must show that, not read it as the same period. `usedMicros` is null when
 * the provider didn't send a number it recognises, never 0.
 */
export type ProviderUsage = {
  /** What the figure measures: one API key's all-time usage, or the whole account's all-time usage. */
  scope: "key" | "account";
  usedMicros: number | null;
  /** The key's spending limit, only when the key has one set; null otherwise. */
  limitMicros: number | null;
};

/**
 * OpenRouter's own usage for this key: `GET https://openrouter.ai/api/v1/key` sends
 * `{data: {limit, usage, limit_remaining, ...}}` where `usage` is the key's credits used, all time,
 * and `limit` is only there when the key has a spending limit set (else null). There is no per-day
 * figure, so this never pretends to be one. An unreadable response is null.
 */
export function parseOpenRouterKeyUsage(resp: unknown): ProviderUsage | null {
  if (!isRecord(resp) || !isRecord(resp["data"])) return null;
  const data = resp["data"];
  const money = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? usdToMicros(v) : null);
  const used = money(data["usage"]) ?? money(resp["usage"]);
  if (used === null) return null;
  const limit = money(data["limit"]) ?? money(resp["limit"]);
  return { scope: "key", usedMicros: used, limitMicros: limit };
}

/**
 * OpenRouter's account-level credits: `GET https://openrouter.ai/api/v1/credits` sends
 * `{data: {total_credits, total_usage}}`, both all-time and account-wide (not per key). Used when the
 * key endpoint answers without a usage figure. An unreadable response is null.
 */
export function parseOpenRouterCredits(resp: unknown): ProviderUsage | null {
  if (!isRecord(resp) || !isRecord(resp["data"])) return null;
  const data = resp["data"];
  const money = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? usdToMicros(v) : null);
  const used = money(data["total_usage"]) ?? money(resp["total_usage"]);
  if (used === null) return null;
  return { scope: "account", usedMicros: used, limitMicros: null };
}

/** One complete UTC day of a provider's own usage (BOS-3545). `tokens` counts input (cached included) and output. */
export type ProviderDay = { day: string; usedMicros: number | null; tokens: number | null; requests: number | null };

/**
 * Ollama's own usage for one complete UTC day (BOS-3545): `GET https://ollama.com/api/usage?range=7d` sends
 * `{granularity: "day", buckets: [{from, until, partial?, request_count, usage_usd, input_tokens, cached_input_tokens,
 * output_tokens}]}` (docs.ollama.com/api/cloud-usage, read 4 Dec 2026; not yet called with a real key). `input_tokens`
 * already includes the cached ones. Null when the day is missing, still partial, or the reply isn't daily buckets. Usage that
 * includes legacy-plan requests comes back with a request count only: its dollars and tokens are null, which is no figure.
 */
export function parseOllamaUsageDay(resp: unknown, day: string): ProviderDay | null {
  if (!isRecord(resp) || resp["granularity"] !== "day" || !Array.isArray(resp["buckets"])) return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  for (const b of resp["buckets"]) {
    if (!isRecord(b) || b["partial"] === true) continue;
    const from = toDate(b["from"]);
    if (!from || from.toISOString().slice(0, 10) !== day) continue;
    const usd = num(b["usage_usd"]);
    const input = num(b["input_tokens"]);
    const output = num(b["output_tokens"]);
    return { day, usedMicros: usd === null ? null : usdToMicros(usd), tokens: input === null || output === null ? null : input + output, requests: num(b["request_count"]) };
  }
  return null;
}

export type UsageCost = { costMicros: number; currency: string; model: string | null; contextUsed: number | null };

/**
 * Cost from an ACP `usage_update` (claude-agent-acp attaches `cost` on the final update of a turn).
 * Kandev reports this figure is cumulative per session; until confirmed, callers record the
 * delta from the previous value for the same session (R34).
 */
export function parseAcpUsageCost(update: unknown): UsageCost | null {
  if (!isRecord(update)) return null;
  const cost = update["cost"];
  if (!isRecord(cost) || typeof cost["amount"] !== "number") return null;
  const meta = isRecord(update["_meta"]) ? update["_meta"] : {};
  return {
    costMicros: usdToMicros(cost["amount"]),
    currency: typeof cost["currency"] === "string" ? cost["currency"] : "USD",
    model: typeof meta["_claude/model"] === "string" ? meta["_claude/model"] : null,
    contextUsed: typeof update["used"] === "number" ? update["used"] : null,
  };
}

/**
 * Plain names for the limits Claude reports; anything unknown gets a readable name, never the raw key.
 * The Fable key is a guess: the owner's screenshot showed "seven day overage included", and no sample of that
 * data is in the repo, so any key containing `fable` or `overage_included` is taken as the weekly Fable limit.
 */
export function windowLabel(key: string): { name: string; note?: string } {
  if (key === "five_hour") return { name: "5-hour window" };
  if (key === "seven_day") return { name: "This week" };
  // Synthetic's own reading, fed into the hold by the server (BOS-852).
  if (key === "synthetic_weekly") return { name: "Weekly credit allowance" };
  if (key === "synthetic_requests") return { name: "Synthetic request window" };
  // Google's Antigravity allowance, one pair of windows per model group (BOS-3379, BOS-4098).
  const agy = /^([a-z0-9_]+)\.(five_hour|weekly)$/.exec(key);
  if (agy) return { name: `${agyGroupLabel(agy[1]!)}: ${agy[2] === "weekly" ? "this week" : "5-hour window"}` };
  if (/fable|overage_included/.test(key))
    return { name: "Fable (this week)", note: "Fable can use up to 50% of your weekly limit." };
  const m = /^(\d+)_min$/.exec(key);
  if (m) return { name: `${m[1]}-minute window` };
  const words = key.replace(/_/g, " ").trim();
  return { name: words ? `${words[0]!.toUpperCase()}${words.slice(1)} limit` : "Other limit" };
}

/**
 * The limits an account reports now (BOS-1916). One report from Claude Code or Codex is stored as a batch of
 * samples sharing one observedAt, so the newest sample per window is current only when it is from the newest
 * report: a window whose newest sample is older was left out of a later report (the account stopped
 * reporting it). Such a window is kept until its own reset time (BOS-2676: one report may carry only some
 * windows, e.g. a per-model weekly limit that appears only when a run used that model, so one report that
 * leaves it out is not proof it is gone), and dropped, from the card, the hold list, the hold and account
 * switching, once that time has passed (or if its sample had no reset time) with no report bringing it back.
 * A window that has never had a sample is simply absent ("no report yet"). Synthetic readings are written
 * per measure with their own times, so the caller leaves those alone. Pass `now` only for the card and its
 * switch list (they carry a left-out window to its reset); the hold and account switching call without it, so a
 * carried reading never holds work.
 */
export function currentReportSamples<T extends { observedAt: Date; resetsAt?: Date | null }>(newestPerWindow: T[], now?: Date): T[] {
  // A reading Boss Man wrote itself (BOS-463) is never a report: it updates its own window and does not
  // hide the limits the account's last real report included (BOS-2670).
  const real = newestPerWindow.filter((s) => !isMadeUpReading(s));
  const newest = Math.max(...(real.length ? real : newestPerWindow).map((s) => s.observedAt.getTime()));
  return newestPerWindow.filter(
    (s) =>
      s.observedAt.getTime() === newest ||
      (isMadeUpReading(s) && s.observedAt.getTime() > newest) ||
      (now !== undefined && s.resetsAt != null && !windowHasReset(s.resetsAt, now)),
  );
}

/** BOS-463 marks an account full for this long after a weekly-limit refusal; the made-up reading is told apart by its exact length. */
export const MADE_UP_READING_MS = 60 * 60_000;

/** A reading Boss Man wrote itself after a weekly-limit refusal, not one the account reported. */
export function isMadeUpReading(s: { observedAt: Date; resetsAt?: Date | null }): boolean {
  return !!s.resetsAt && s.resetsAt.getTime() - s.observedAt.getTime() === MADE_UP_READING_MS;
}
