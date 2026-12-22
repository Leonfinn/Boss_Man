// BOS-4245: hourly counts of every GitHub call the server makes, per company, project, token secret name (never the value),
// kind (push, branch_delete, rerun, cancel, read) and result (ok, refused, rate_limited). Kept 90 days by a daily prune job.
// Size ceiling: at most ~24 x 5 x 3 rows a day per project, under 20 MB in total after 90 days. Alerts the CEO when the daily
// prune finds the table over 20 MB or when refused GitHub calls pass 5 in one UTC hour (once only for the same reason).
// The same prune removes the daily CI-account profile answers (github_account_checks, BOS-4316) older than 90 days.
import { and, eq, lte, sql } from "drizzle-orm";
import { findCredential } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { companies, decisions, githubAccountChecks, githubCallCounts } from "../db/schema.js";
import type { AlertInput } from "./alert-ladder.js";

export const GITHUB_CALL_KINDS = ["push", "branch_delete", "rerun", "cancel", "read"] as const;
export type GithubCallKind = (typeof GITHUB_CALL_KINDS)[number];

export const GITHUB_CALL_RESULTS = ["ok", "refused", "rate_limited"] as const;
export type GithubCallResult = (typeof GITHUB_CALL_RESULTS)[number];

/** Rows older than this are removed by the daily prune job. */
export const GITHUB_CALL_RETENTION_DAYS = 90;
/** Promised size ceiling for github_call_counts (data + indexes): 20 MB. Passing it raises one CEO alert. */
export const GITHUB_CALL_TABLE_CEILING_BYTES = 20 * 1024 * 1024;
/** Refused calls in one UTC hour above this count raise one CEO alert. */
export const GITHUB_CALL_REFUSED_HOURLY_LIMIT = 5;

const SAFE_TOKEN_NAME = /^(?:[A-Z][A-Z0-9_]{0,63}|anonymous)$/;
export const RATE_LIMIT_TEXT = /rate limit|secondary rate|abuse detection|too many requests/i;
const STOPPED_ACCOUNT_TEXT = /suspend|revoked|bad credentials|\b(?:account|user|token)\b[^.]{0,60}\b(?:blocked|disabled|flagged|locked)\b|\b(?:blocked|disabled|flagged|locked)\b[^.]{0,40}\b(?:account|user|token)\b/i;

/**
 * Sanitises a token label down to a secret env name (e.g. GIT_TOKEN, GIT_CI_TOKEN, GITHUB_WATCH_TOKEN) or "anonymous".
 * Any raw token value (ghp_..., github_pat_..., Bearer ..., mixed case, long unbroken string, or credential pattern) is
 * replaced with "unknown" so a secret value can never enter the table, an alert card, or a log line.
 */
export function safeTokenName(name: string | null | undefined): string {
  const trimmed = (name ?? "").trim();
  if (!trimmed) return "anonymous";
  if (!SAFE_TOKEN_NAME.test(trimmed)) return "unknown";
  if (trimmed.length > 40 && !trimmed.includes("_")) return "unknown";
  if (findCredential(trimmed)) return "unknown";
  return trimmed;
}

/** Truncates a timestamp to the start of its UTC hour. */
export function hourBucket(at: Date): Date {
  const d = new Date(at.getTime());
  d.setUTCMinutes(0, 0, 0);
  return d;
}

/** Classifies a GitHub HTTP response into ok, rate_limited or refused. */
export function classifyGithubHttpResult(
  status: number,
  opts: { headers?: Pick<Headers, "get"> | null; message?: string; okStatuses?: readonly number[]; optionalProbe?: boolean } = {},
): GithubCallResult {
  const remaining = opts.headers?.get("x-ratelimit-remaining");
  const rawRetryAfter = opts.headers?.get("retry-after")?.trim() ?? "";
  const retryAfterNum = rawRetryAfter ? Number(rawRetryAfter) : NaN;
  const hasRetryAfter = (Number.isFinite(retryAfterNum) && retryAfterNum > 0) || (rawRetryAfter.length > 0 && Number.isFinite(Date.parse(rawRetryAfter)));
  const msg = opts.message ?? "";
  if (status === 429 || (status === 403 && (remaining === "0" || hasRetryAfter || RATE_LIMIT_TEXT.test(msg)))) {
    return "rate_limited";
  }
  if ((status >= 200 && status < 300) || opts.okStatuses?.includes(status)) {
    return "ok";
  }
  // Optional/soft probes (e.g. Checks API reads with an Actions: Read-only token, anonymous fallbacks on private repos,
  // or disabled GitHub Watch alert feeds) routinely answer 404 or plain 403. Treat those as ok so normal operation doesn't
  // trip the >5/hour refused-calls CEO alert, while still classifying 401 and 403s naming a suspended/revoked/blocked
  // account as refused.
  if (opts.optionalProbe && (status === 404 || (status === 403 && !STOPPED_ACCOUNT_TEXT.test(msg)))) {
    return "ok";
  }
  return "refused";
}

/** Classifies a failed git push / branch-delete error from the runner into rate_limited or refused. */
export function classifyGitPushError(message: string): GithubCallResult {
  return /\b429\b/.test(message) || RATE_LIMIT_TEXT.test(message) ? "rate_limited" : "refused";
}

export type GithubCallEvent = {
  companyId: string;
  projectId?: string | null;
  /** Secret name (e.g. "GIT_TOKEN", "GIT_CI_TOKEN", "GITHUB_WATCH_TOKEN", "anonymous"). Never pass a token value. */
  tokenName?: string | null;
  kind: GithubCallKind;
  result: GithubCallResult;
  at?: Date;
};

export type GithubCallsDeps = {
  alert?: (input: AlertInput) => Promise<unknown>;
  homeCompany?: () => Promise<string | null>;
  now?: () => Date;
  log?: (msg: string) => void;
  /** Test seam for table size in bytes (defaults to pg_total_relation_size('github_call_counts')). */
  tableBytes?: () => Promise<number | null>;
  /** Override the 20 MB table ceiling in tests. */
  ceilingBytes?: number;
  /** Override the 5 refused-calls/hour threshold in tests. */
  refusedHourlyLimit?: number;
};

export function githubCallsService(db: Db, deps: GithubCallsDeps = {}) {
  const now = deps.now ?? (() => new Date());
  const ceilingBytes = deps.ceilingBytes ?? GITHUB_CALL_TABLE_CEILING_BYTES;
  const refusedHourlyLimit = deps.refusedHourlyLimit ?? GITHUB_CALL_REFUSED_HOURLY_LIMIT;

  async function hasOpenAlert(companyId: string, kind: "github_calls_refused" | "github_calls_table_size"): Promise<boolean> {
    const [open] = await db
      .select({ id: decisions.id })
      .from(decisions)
      .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), sql`${decisions.context}->'ladder'->>'kind' = ${kind}`))
      .limit(1);
    return !!open;
  }

  async function readTableBytes(): Promise<number | null> {
    if (deps.tableBytes) return deps.tableBytes();
    try {
      const r = (await db.execute(sql`select pg_total_relation_size('github_call_counts')::bigint as bytes`)) as unknown as
        | { rows?: { bytes: string | number }[] }
        | { bytes: string | number }[];
      const rows = Array.isArray(r) ? r : (r.rows ?? []);
      return rows[0] ? Number(rows[0].bytes) : null;
    } catch {
      return null;
    }
  }

  async function raiseRefusedAlert(
    companyId: string,
    hour: Date,
    total: number,
    rows: Array<{ tokenName: string; kind: string; count: number }>,
  ): Promise<boolean> {
    if (!deps.alert) return false;
    if (await hasOpenAlert(companyId, "github_calls_refused")) return false;
    const byTokenKind = new Map<string, number>();
    for (const r of rows) {
      const key = `${safeTokenName(r.tokenName)} (${r.kind})`;
      byTokenKind.set(key, (byTokenKind.get(key) ?? 0) + r.count);
    }
    const breakdown = [...byTokenKind.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([k, n]) => `${k}: ${n}`)
      .join(", ");
    const hourIso = hour.toISOString();
    const res = await deps.alert({
      companyId,
      kind: "github_calls_refused",
      from: "ceo",
      why: `more than ${refusedHourlyLimit} GitHub calls were refused in one hour`,
      dedupeKey: `github-calls-refused:${companyId}:${hourIso}`,
      question:
        `GitHub refused ${total} calls from this server during the hour starting ${hourIso.slice(0, 16).replace("T", " ")} UTC (limit: ${refusedHourlyLimit}): ${breakdown}. ` +
        `Check whether a GitHub token was revoked, lacks permissions, or its account was suspended, and read the full breakdown with merge_line_records (what: "github_calls").`,
    });
    return !!res;
  }

  async function record(event: GithubCallEvent): Promise<void> {
    if (!event.companyId) return;
    const at = event.at ?? now();
    const hour = hourBucket(at);
    const tokenName = safeTokenName(event.tokenName);
    const projectId = event.projectId ?? "";
    await db
      .insert(githubCallCounts)
      .values({
        companyId: event.companyId,
        projectId,
        hour,
        tokenName,
        kind: event.kind,
        result: event.result,
        count: 1,
      })
      .onConflictDoUpdate({
        target: [
          githubCallCounts.companyId,
          githubCallCounts.projectId,
          githubCallCounts.hour,
          githubCallCounts.tokenName,
          githubCallCounts.kind,
          githubCallCounts.result,
        ],
        set: { count: sql`${githubCallCounts.count} + 1` },
      });

    if (event.result === "refused" && deps.alert) {
      const rows = await db
        .select({ tokenName: githubCallCounts.tokenName, kind: githubCallCounts.kind, count: githubCallCounts.count })
        .from(githubCallCounts)
        .where(and(eq(githubCallCounts.companyId, event.companyId), eq(githubCallCounts.hour, hour), eq(githubCallCounts.result, "refused")));
      const total = rows.reduce((s, r) => s + r.count, 0);
      if (total > refusedHourlyLimit) {
        await raiseRefusedAlert(event.companyId, hour, total, rows);
      }
    }
  }

  /**
   * Daily clean-up: removes hourly rows older than `days` (default 90) in batches, checks the table's total size
   * against the 20 MB ceiling, and raises one CEO alert card if the ceiling is passed.
   */
  async function prune(opts: { days?: number; batch?: number; now?: Date; stop?: () => boolean; maxBatches?: number } = {}): Promise<{
    deleted: number;
    /** BOS-4316: daily CI-account profile answers older than the retention, removed with the counts. */
    accountDeleted: number;
    bytes: number | null;
    alerted: boolean;
  }> {
    const days = opts.days ?? GITHUB_CALL_RETENTION_DAYS;
    const batch = opts.batch ?? 2000;
    const at = opts.now ?? now();
    const cutoff = new Date(at.getTime() - days * 86_400_000);
    let deleted = 0;
    for (let i = 0; i < (opts.maxBatches ?? 500); i++) {
      if (opts.stop?.()) break;
      const res = await db.execute(sql`
        delete from github_call_counts where ctid in (
          select ctid from github_call_counts where hour < ${cutoff.toISOString()}::timestamptz limit ${batch}
        ) returning 1`);
      const n = (res as { rows?: unknown[] }).rows?.length ?? (Array.isArray(res) ? res.length : 0);
      deleted += n;
      if (n < batch) break;
    }

    // BOS-4316: the daily CI-account profile answers (one row a company and day) are kept 90 days: today and the 89 days
    // before it, so a company holds at most 90 rows.
    const accountDeleted = (
      await db
        .delete(githubAccountChecks)
        .where(lte(githubAccountChecks.day, cutoff.toISOString().slice(0, 10)))
        .returning({ day: githubAccountChecks.day })
    ).length;

    let alerted = false;
    const bytes = await readTableBytes();
    if (bytes !== null && bytes > ceilingBytes && deps.alert) {
      let companyId = await deps.homeCompany?.().catch(() => null);
      if (!companyId) {
        const [first] = await db.select({ id: companies.id }).from(companies).limit(1);
        companyId = first?.id ?? null;
      }
      if (companyId && !(await hasOpenAlert(companyId, "github_calls_table_size"))) {
        const mb = (bytes / (1024 * 1024)).toFixed(1);
        const capMb = Math.round(ceilingBytes / (1024 * 1024));
        const res = await deps.alert({
          companyId,
          kind: "github_calls_table_size",
          from: "ceo",
          why: `github_call_counts passed its ${capMb} MB size ceiling`,
          dedupeKey: `github-calls-size:${companyId}:${at.toISOString().slice(0, 10)}`,
          question:
            `The GitHub call counts table (github_call_counts) is ${mb} MB after pruning rows older than ${days} days, above its ${capMb} MB ceiling. ` +
            `The ceiling assumption (at most ~24 x 5 x 3 rows a day per project, under ${capMb} MB over ${days} days) was wrong or row cardinality grew unexpectedly. ` +
            `Check merge_line_records (what: "github_calls") and open a ticket to tighten retention or cardinality.`,
        });
        alerted = !!res;
      }
    }
    return { deleted, accountDeleted, bytes, alerted };
  }

  return { record, prune, tableSizeBytes: readTableBytes };
}

export type GithubCallsService = ReturnType<typeof githubCallsService>;
