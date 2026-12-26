// BOS-4316: early warning when GitHub hides the CI account (the second account whose GIT_CI_TOKEN pushes the gate's branches).
// BOS-4311 found that hidden bot accounts (profile page and users API answer 404, their pull requests and issues vanish)
// can keep pushing for days, and nothing noticed. Once a day, per company with a GIT_CI_TOKEN, this reads the account's
// public profile page with no token (one request on a normal day), counts it as a GitHub read (BOS-4245) and keeps the answer
// 90 days (one row a company and day, pruned by the daily github call counts prune). A 404, or a redirect away from the
// profile, raises one CEO alert naming the account and the time; a second such answer the same day raises none.
// The account's login is read once with the token (GET /user) and kept in `settings`, then read again when the answer looks
// bad (a renamed account would look hidden) and every 7 days (a rotated token may belong to another account).
import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { companies, decisions, githubAccountChecks, settings } from "../db/schema.js";
import type { AlertInput } from "./alert-ladder.js";
import { CI_TOKEN_ENV } from "./ci-identity-card.js";
import { classifyGithubHttpResult, type GithubCallEvent } from "./github-calls.js";

export type AccountAnswer = "visible" | "hidden" | "redirected" | "unclear";

/** Rows older than this many days are removed by the daily github call counts prune. */
export const GITHUB_ACCOUNT_CHECK_RETENTION_DAYS = 90;
/** The cached login is read again after this long, in case the token was rotated to another account. */
export const CI_LOGIN_MAX_AGE_MS = 7 * 86_400_000;

const TIMEOUT_MS = 15_000;
const LOGIN_SHAPE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

const loginKey = (companyId: string) => `github_ci_login:${companyId}`;
type LoginRow = { login: string; resolvedAt: string };

export type GithubAccountWatchDeps = {
  fetch?: typeof fetch;
  now?: () => Date;
  /** The CEO alert writer (the alert ladder). */
  alert?: (input: AlertInput) => Promise<unknown>;
  /** BOS-4245's counter: every GitHub call is recorded as a count, never as a token. */
  record?: (event: GithubCallEvent) => Promise<void>;
  /** The company's GIT_CI_TOKEN, or null when none is granted. */
  ciToken: (companyId: string) => Promise<string | null>;
  /** True while BOS-4238 holds the second account's token as refused: no call is made then. */
  paused?: (companyId: string) => Promise<boolean>;
  log?: (msg: string) => void;
  webBase?: string;
  apiBase?: string;
};

export type AccountCheckResult = {
  companyId: string;
  /** "skipped" = no token, paused, or already answered today. */
  outcome: "skipped" | "checked";
  login?: string;
  answer?: AccountAnswer;
  alerted?: boolean;
};

const utcDay = (d: Date) => d.toISOString().slice(0, 10);
const utcMinute = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;

export function githubAccountWatchService(db: Db, deps: GithubAccountWatchDeps) {
  const http = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());
  const webBase = (deps.webBase ?? "https://github.com").replace(/\/+$/, "");
  const apiBase = (deps.apiBase ?? "https://api.github.com").replace(/\/+$/, "");

  async function count(companyId: string, tokenName: string, res: { status: number; headers: Pick<Headers, "get"> } | null, ok: boolean) {
    if (!deps.record || !res) return;
    const result = ok ? "ok" : classifyGithubHttpResult(res.status, { headers: res.headers });
    try {
      await deps.record({ companyId, projectId: null, tokenName, kind: "read", result });
    } catch {
      // Counting must never break the check.
    }
  }

  /** GET /user with the CI token: the account's login, or null. */
  async function resolveLogin(companyId: string, token: string): Promise<string | null> {
    let res: Response;
    try {
      res = await http(`${apiBase}/user`, {
        method: "GET",
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      return null;
    }
    await count(companyId, CI_TOKEN_ENV, res, res.ok);
    if (!res.ok) return null;
    try {
      const j = (await res.json()) as { login?: unknown };
      const login = typeof j.login === "string" ? j.login : "";
      return LOGIN_SHAPE.test(login) ? login : null;
    } catch {
      return null;
    }
  }

  async function readLoginRow(companyId: string): Promise<LoginRow | null> {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, loginKey(companyId)));
    const v = row?.value as Partial<LoginRow> | undefined;
    return v && typeof v.login === "string" && typeof v.resolvedAt === "string" ? (v as LoginRow) : null;
  }

  async function saveLoginRow(companyId: string, login: string, at: Date) {
    const value = { login, resolvedAt: at.toISOString() } satisfies LoginRow;
    await db.insert(settings).values({ key: loginKey(companyId), value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  }

  /** One tokenless read of the public profile page. Never follows a redirect, so a move away shows. */
  async function readProfile(companyId: string, login: string): Promise<{ answer: AccountAnswer; status: number | null }> {
    const url = `${webBase}/${encodeURIComponent(login)}`;
    let res: Response;
    try {
      res = await http(url, {
        method: "GET",
        redirect: "manual",
        headers: { accept: "text/html", "user-agent": "boss-man-ci-account-check" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      return { answer: "unclear", status: null };
    }
    const status = res.status;
    // Not read: the page body is never needed, only the status.
    await res.body?.cancel().catch(() => undefined);
    let answer: AccountAnswer;
    if (status >= 200 && status < 300) answer = "visible";
    else if (status === 404) answer = "hidden";
    else if (status >= 300 && status < 400) {
      // A redirect to the same profile (the login's own capital letters) is still the profile; anything else is away from it.
      let away = true;
      const location = res.headers.get("location");
      if (location) {
        try {
          const path = new URL(location, url).pathname.replace(/\/+$/, "").toLowerCase();
          away = path !== `/${login.toLowerCase()}`;
        } catch {
          away = true;
        }
      }
      answer = away ? "redirected" : "visible";
    } else answer = "unclear";
    await count(companyId, "anonymous", res, answer === "visible");
    return { answer, status };
  }

  async function hasOpenAlert(companyId: string): Promise<boolean> {
    const [open] = await db
      .select({ id: decisions.id })
      .from(decisions)
      .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), sql`${decisions.context}->'ladder'->>'kind' = 'github_account_hidden'`))
      .limit(1);
    return !!open;
  }

  async function raiseAlert(companyId: string, login: string, answer: AccountAnswer, status: number | null, at: Date): Promise<boolean> {
    if (!deps.alert) return false;
    if (await hasOpenAlert(companyId)) return false;
    const what = answer === "hidden" ? "answered 404 (page not found)" : `sent the reader away to another page (HTTP ${status ?? "?"})`;
    const res = await deps.alert({
      companyId,
      kind: "github_account_hidden",
      from: "ceo",
      why: `GitHub's public page for the CI account ${login} is no longer there`,
      dedupeKey: `github-account-hidden:${companyId}:${utcDay(at)}`,
      question:
        `At ${utcMinute(at)}, GitHub's public profile page for the CI account "${login}" ${what} when Boss Man read it with no token. ` +
        `That is how GitHub hides an account it has suspended or flagged, and a hidden account's token can keep pushing for days while its pull requests and issues vanish. ` +
        `Open https://github.com/${login} in a signed-out browser window to see whether the page is really gone, and check what the GitHub calls counts say (merge_line_records, what: "github_calls"). ` +
        `If the account is hidden, ask GitHub Support why, and plan for a replacement account (Boss Man holds merges that wait for GitHub's checks when the account's token is refused).`,
    });
    return !!res;
  }

  /** The daily check for one company. `force` reads again even when today already has a final answer. */
  async function checkCompany(companyId: string, opts: { force?: boolean } = {}): Promise<AccountCheckResult> {
    const at = now();
    const day = utcDay(at);
    const skipped: AccountCheckResult = { companyId, outcome: "skipped" };
    const token = await deps.ciToken(companyId);
    if (!token) return skipped;
    if (await deps.paused?.(companyId)) return skipped;

    const [today] = await db.select().from(githubAccountChecks).where(and(eq(githubAccountChecks.companyId, companyId), eq(githubAccountChecks.day, day)));
    if (!opts.force && today && today.answer !== "unclear") return skipped;

    let cached = await readLoginRow(companyId);
    let resolvedNow = false;
    if (!cached || at.getTime() - new Date(cached.resolvedAt).getTime() > CI_LOGIN_MAX_AGE_MS) {
      const fresh = await resolveLogin(companyId, token);
      if (fresh) {
        await saveLoginRow(companyId, fresh, at);
        cached = { login: fresh, resolvedAt: at.toISOString() };
        resolvedNow = true;
      }
    }
    if (!cached) return skipped;

    let login = cached.login;
    let read = await readProfile(companyId, login);
    if ((read.answer === "hidden" || read.answer === "redirected") && !resolvedNow) {
      // A renamed account would look hidden under its old name: ask the token for its name once more before alerting.
      const fresh = await resolveLogin(companyId, token);
      if (fresh && fresh !== login) {
        await saveLoginRow(companyId, fresh, at);
        login = fresh;
        read = await readProfile(companyId, login);
      }
    }

    const bad = read.answer === "hidden" || read.answer === "redirected";
    let alerted = !!today?.alerted;
    if (bad && !alerted) alerted = await raiseAlert(companyId, login, read.answer, read.status, at);
    await db
      .insert(githubAccountChecks)
      .values({ companyId, day, login, answer: read.answer, status: read.status, checkedAt: at, alerted })
      .onConflictDoUpdate({
        target: [githubAccountChecks.companyId, githubAccountChecks.day],
        set: { login, answer: read.answer, status: read.status, checkedAt: at, alerted },
      });
    if (bad) deps.log?.(`github account watch: the CI account's public page answered ${read.answer} (${read.status ?? "no status"})`);
    return { companyId, outcome: "checked", login, answer: read.answer, alerted };
  }

  /** Every company with a GIT_CI_TOKEN. One company failing never stops the others. */
  async function runDue(opts: { stop?: () => boolean } = {}): Promise<AccountCheckResult[]> {
    const all = await db.select({ id: companies.id }).from(companies);
    const out: AccountCheckResult[] = [];
    for (const c of all) {
      if (opts.stop?.()) break;
      try {
        out.push(await checkCompany(c.id));
      } catch (err) {
        deps.log?.(`github account watch: ${(err as Error).message}`);
      }
    }
    return out;
  }

  return { checkCompany, runDue };
}

export type GithubAccountWatchService = ReturnType<typeof githubAccountWatchService>;
