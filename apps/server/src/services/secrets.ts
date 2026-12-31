import { and, desc, eq, gte, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { checkSecretFormat, isDaemonOnlySecret, isInfiniteModel, normaliseSecret, parseEndsOn, secretHint, SERVER_ONLY_SECRET_ENV_NAMES, type KeyAccess, type SecretKind } from "@boss-man/shared";
import { decryptSecret, encryptSecret, type MasterKey } from "../crypto.js";
import type { Db } from "../db/client.js";
import { record } from "./activity.js";
import { agents, companies, deploys, deployTargets, fundingSources, mcpServers, runs, secretAccessLog, secretGrantAgents, secretGrants, secrets } from "../db/schema.js";
import { MODEL_LOGIN_NAMES } from "./model-probe.js";

/** A live check against the provider, e.g. a cheap authenticated call. */
export type LiveValidator = (kind: SecretKind, value: string) => Promise<{ ok: boolean; message: string } | null>;

export class SecretRejected extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join(" "));
  }
}

/**
 * The day a saved token ends on, when the owner gave one (BOS-2825), as the storage's YYYY-MM-DD. Only a token kind
 * can end; an API key or a private key has no date, so a date given for one is ignored rather than stored.
 */
function endOfDay(endsOn: string | null | undefined): string | null {
  if (!endsOn) return null;
  return parseEndsOn(endsOn) ? endsOn : null;
}

const TOKEN_KINDS: ReadonlySet<SecretKind> = new Set(["claude_oauth_token", "generic"]);

export type SecretInput = { name: string; kind: SecretKind; value: string; endsOn?: string | null; acceptUnusualFormat?: boolean; verify?: boolean };

async function prepare(kind: SecretKind, raw: string, opts: { acceptUnusualFormat?: boolean; verify?: boolean }, live?: LiveValidator) {
  const value = normaliseSecret(kind, raw);
  const check = checkSecretFormat(kind, value);
  if (!check.ok && !opts.acceptUnusualFormat) throw new SecretRejected(check.problems);
  let verified: { ok: boolean; message: string } | null = null;
  if (opts.verify && live) {
    verified = await live(kind, value);
    if (verified && !verified.ok) throw new SecretRejected([verified.message]);
  }
  return { value, warnings: check.problems, verified };
}

/** Env names only the server may read, and the one purpose that may read them. Agent runs and runner jobs never get them. */
const SERVER_ONLY_ENV_NAMES = new Set(SERVER_ONLY_SECRET_ENV_NAMES);
const SERVER_ONLY_PURPOSES = new Set(["github_watch"]);

/**
 * Who can use a key granted under this name, for the line under it in Settings → Secrets (BOS-4438). It follows what the runner
 * does with the name: the git login never reaches a run (isDaemonOnlySecret), a tool server's login is left out of the agent
 * program's environment (command-env.ts), unless the program needs that name as its own model login.
 */
export function keyAccess(envName: string, toolLogins: ReadonlySet<string | null>): KeyAccess {
  if (SERVER_ONLY_ENV_NAMES.has(envName)) return "server";
  if (isDaemonOnlySecret(envName)) return "runner";
  if (toolLogins.has(envName) && !MODEL_LOGIN_NAMES.has(envName)) return "toolServer";
  return "commands";
}

/** Told which company grants changed (granted, given to other agents, revoked, re-valued or deleted with their secret), by env name. A change of agents only has no `action`. */
export type GrantChange = {
  companyId: string;
  envName: string;
  secretId?: string;
  deployTargetId?: string | null;
  action?: "grant" | "revoke" | "rotate" | "remove";
};
export type GrantChangeListener = (change: GrantChange) => void | Promise<void>;

/**
 * BOS-4729: told when a secret's value is replaced or the secret is deleted, so anything that keeps readings or
 * caches from that account can forget them. `grants` and `sourceIds` are the rows read before a delete (the FK
 * has already nulled them when the listener runs).
 */
export type SecretChange = {
  secretId: string;
  removed?: boolean;
  grants?: Array<{ envName: string; deployTargetId?: string | null; companyId?: string; secretId?: string }>;
  sourceIds?: string[];
};
export type SecretChangeListener = (change: SecretChange) => void | Promise<void>;

const USE_DAYS = 30;

export type UseSummary = {
  total: number;
  byCompany: { company: string; reads: number }[];
  byPurpose: { run: number; deploy: number; merge: number; other: number };
  /** Reads per UTC day, oldest first; the last cell is today. */
  perDay: number[];
};

/** Counts the last 30 days of reads. Never sees a value. */
export function summariseUse(rows: { at: Date; company: string | null; purpose: string }[], now = new Date()): UseSummary {
  const byPurpose = { run: 0, deploy: 0, merge: 0, other: 0 };
  // shortcut: local to one call, gone when it returns; nothing to upgrade
  const companies = new Map<string, number>();
  const perDay = new Array<number>(USE_DAYS).fill(0);
  const today = Math.floor(now.getTime() / 86_400_000);
  for (const r of rows) {
    const key = r.purpose === "run" || r.purpose === "claude_account" ? "run" : r.purpose === "deploy" ? "deploy" : r.purpose === "merge" ? "merge" : "other";
    byPurpose[key]++;
    const name = r.company ?? "A deleted company";
    companies.set(name, (companies.get(name) ?? 0) + 1);
    const idx = USE_DAYS - 1 - (today - Math.floor(r.at.getTime() / 86_400_000));
    if (idx >= 0 && idx < USE_DAYS) perDay[idx]!++;
  }
  const byCompany = [...companies].map(([company, reads]) => ({ company, reads })).sort((a, b) => b.reads - a.reads || a.company.localeCompare(b.company));
  return { total: rows.length, byCompany, byPurpose, perDay };
}

export function secretsService(db: Db, master: MasterKey, live?: LiveValidator) {
  // BOS-1582: the network guard opens the address in a company's PENPOT_URL grant, so it must hear when that grant or its
  // value changes, from whichever route made the change (the Secrets page, the Penpot form, a grant revoke).
  const listeners: GrantChangeListener[] = [];
  const secretListeners: SecretChangeListener[] = [];
  const changed = async (
    rows: Array<{ companyId: string; envName: string; secretId?: string; deployTargetId?: string | null }>,
    action?: GrantChange["action"],
  ) => {
    for (const r of rows) for (const l of listeners) await l({ ...r, action });
  };
  const notifySecretChange = async (change: SecretChange) => {
    for (const l of secretListeners) await l(change);
  };
  const grantsOf = (secretId: string) =>
    db
      .select({ secretId: secretGrants.secretId, companyId: secretGrants.companyId, envName: secretGrants.envName, deployTargetId: secretGrants.deployTargetId })
      .from(secretGrants)
      .where(eq(secretGrants.secretId, secretId));
  /** grantId -> the agents it is limited to; a grant missing from the map goes to every agent. */
  const agentsByGrant = async (grantIds: string[]) => {
    const map = new Map<string, string[]>();
    if (!grantIds.length) return map;
    for (const r of await db.select().from(secretGrantAgents).where(inArray(secretGrantAgents.grantId, grantIds))) map.set(r.grantId, [...(map.get(r.grantId) ?? []), r.agentId]);
    return map;
  };

  const publicFields = {
    id: secrets.id,
    name: secrets.name,
    kind: secrets.kind,
    hint: secrets.hint,
    version: secrets.version,
    createdAt: secrets.createdAt,
    updatedAt: secrets.updatedAt,
    expiresAt: secrets.expiresAt,
  };

  return {
    /** Each secret with when it was last read (null: never) and whether it has been read in the last 30 days. Counts and dates only. */
    async list() {
      const rows = await db.select(publicFields).from(secrets).orderBy(secrets.name);
      const last = await db
        .select({ secretId: secretAccessLog.secretId, lastUsedAt: sql<Date | string>`max(${secretAccessLog.at})` })
        .from(secretAccessLog)
        .groupBy(secretAccessLog.secretId);
      const byId = new Map(last.map((l) => [l.secretId, new Date(l.lastUsedAt)]));
      const cutoff = Date.now() - USE_DAYS * 86_400_000;
      return rows.map((r) => {
        const lastUsedAt = byId.get(r.id) ?? null;
        return { ...r, lastUsedAt, unusedIn30Days: !lastUsedAt || lastUsedAt.getTime() < cutoff };
      });
    },

    async create(input: SecretInput) {
      const { value, warnings, verified } = await prepare(input.kind, input.value, input, live);
      const sealed = encryptSecret(master, value);
      const endsOn = TOKEN_KINDS.has(input.kind) ? endOfDay(input.endsOn) : null;
      const [row] = await db
        .insert(secrets)
        .values({ name: input.name, kind: input.kind, hint: secretHint(value), expiresAt: endsOn, ...sealed })
        .returning(publicFields);
      return { secret: row!, warnings, verified };
    },

    /** Rotation: every company granted this secret gets the new value on its next run. */
    async rotate(id: string, raw: string, opts: { acceptUnusualFormat?: boolean; verify?: boolean; endsOn?: string | null } = {}) {
      const [existing] = await db.select({ kind: secrets.kind, version: secrets.version }).from(secrets).where(eq(secrets.id, id));
      if (!existing) return null;
      const { value, warnings, verified } = await prepare(existing.kind as SecretKind, raw, opts, live);
      const sealed = encryptSecret(master, value);
      // A new value drops the old end date unless a new one is given: the date belongs to the token it was saved
      // with, so keeping it would put the new value straight back inside the warning window and raise a second
      // card right after the owner replaced the token (BOS-2825).
      const endsOn = TOKEN_KINDS.has(existing.kind as SecretKind) ? endOfDay(opts.endsOn) : null;
      const [row] = await db
        .update(secrets)
        .set({ ...sealed, hint: secretHint(value), version: existing.version + 1, updatedAt: new Date(), ...(endsOn !== undefined ? { expiresAt: endsOn } : {}) })
        .where(eq(secrets.id, id))
        .returning(publicFields);
      const grants = await grantsOf(id);
      await changed(grants, "rotate");
      // BOS-4729: the value now belongs to a different account; sources using it must forget the old account's state.
      await notifySecretChange({ secretId: id, grants });
      return { secret: row!, warnings, verified };
    },

    /**
     * The end date of a stored secret, changed on its own (BOS-4012). The value is untouched, so this is how the owner
     * clears an end date from a token they got without one, or adds one they left off. A null or empty date stores null
     * (no end date); only a token kind can end, so a date given for any other kind is ignored and stored as null.
     */
    async setEndsOn(id: string, endsOn: string | null) {
      const [existing] = await db.select({ kind: secrets.kind }).from(secrets).where(eq(secrets.id, id));
      if (!existing) return null;
      const date = TOKEN_KINDS.has(existing.kind as SecretKind) ? endOfDay(endsOn) : null;
      const [row] = await db.update(secrets).set({ expiresAt: date, updatedAt: new Date() }).where(eq(secrets.id, id)).returning(publicFields);
      return { secret: row! };
    },

    /** Checks a value without saving it: its format, then the provider when Boss Man can ask one (R58). */
    async check(kind: SecretKind, raw: string) {
      const value = normaliseSecret(kind, raw);
      const format = checkSecretFormat(kind, value);
      return { problems: format.problems, live: live ? await live(kind, value) : null };
    },

    /** Asks the provider about a saved value again, e.g. after it may have been revoked. */
    async checkStored(id: string) {
      const [row] = await db.select().from(secrets).where(eq(secrets.id, id));
      if (!row) return null;
      return { live: live ? await live(row.kind as SecretKind, decryptSecret(master, row)) : null };
    },

    async remove(id: string) {
      // Read the grants and attached sources first: deleting the secret cascades the grants and nulls secretId.
      const grants = await grantsOf(id);
      const using = await db.select({ id: fundingSources.id }).from(fundingSources).where(eq(fundingSources.secretId, id));
      const rows = await db.delete(secrets).where(eq(secrets.id, id)).returning({ id: secrets.id });
      if (rows.length) {
        await changed(grants, "remove");
        // BOS-4729: every source that used this key now has no key (or falls back to a grant): forget its old account.
        await notifySecretChange({ secretId: id, removed: true, grants, sourceIds: using.map((r) => r.id) });
      }
      return rows.length > 0;
    },

    /** Hears every grant change (see GrantChangeListener). */
    onGrantChange(listener: GrantChangeListener) {
      listeners.push(listener);
    },

    /** Hears every secret value replacement or deletion (see SecretChangeListener). */
    onSecretChange(listener: SecretChangeListener) {
      secretListeners.push(listener);
    },

    /**
     * The value of the company's company-wide grant under this env name, for the server's own use (BOS-1582: the network
     * guard reads PENPOT_URL to open Penpot's host:port). Not a run's access, so not written to the access log; never sent
     * to a client. Null when there is no such grant.
     */
    async grantedValue(companyId: string, envName: string): Promise<string | null> {
      const [row] = await db
        .select({ ciphertext: secrets.ciphertext, wrappedKey: secrets.wrappedKey })
        .from(secretGrants)
        .innerJoin(secrets, eq(secrets.id, secretGrants.secretId))
        .where(and(eq(secretGrants.companyId, companyId), eq(secretGrants.envName, envName), isNull(secretGrants.deployTargetId)));
      return row ? decryptSecret(master, row) : null;
    },

    /** A grant tied to a deploy target is only handed to runs carrying out an approved deploy there. */
    /**
     * BOS-4444: `agentIds` (a non-empty list) makes the grant and its agent list in one step, so a key the owner
     * limited to named agents is never held by every agent for even a moment. Left out, the grant goes to every
     * agent of the company, as it always did (the stored meaning of "no agent rows").
     */
    async grant(secretId: string, companyId: string, envName: string, deployTargetId?: string, agentIds?: string[]) {
      if (deployTargetId) {
        const [t] = await db.select({ id: deployTargets.id }).from(deployTargets).where(and(eq(deployTargets.id, deployTargetId), eq(deployTargets.companyId, companyId)));
        if (!t) throw new Error("That deploy target isn't in this company.");
      }
      const ids = [...new Set(agentIds ?? [])];
      if (ids.length) {
        const mine = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), inArray(agents.id, ids)));
        if (mine.length !== ids.length) throw new Error("Every agent must belong to this company.");
      }
      const row = await db.transaction(async (tx) => {
        const [made] = await tx.insert(secretGrants).values({ secretId, companyId, envName, deployTargetId: deployTargetId ?? null }).returning();
        if (ids.length) await tx.insert(secretGrantAgents).values(ids.map((agentId) => ({ grantId: made!.id, agentId })));
        return made!;
      });
      await changed([row], "grant");
      // The line names the secret's label and the variable name only, never the value (BOS-2062).
      const [s] = await db.select({ name: secrets.name }).from(secrets).where(eq(secrets.id, secretId));
      const [co] = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, companyId));
      await record(db, { companyId, kind: "settings", summary: `Owner gave ${co?.name ?? "the company"} the secret ${s?.name ?? "(unnamed)"} as ${envName}` });
      if (ids.length) await record(db, { companyId, kind: "settings", summary: `Owner limited ${envName} to ${ids.length} agent${ids.length === 1 ? "" : "s"}` });
      return row;
    },

    async revoke(grantId: string) {
      const rows = await db
        .delete(secretGrants)
        .where(eq(secretGrants.id, grantId))
        .returning({ id: secretGrants.id, secretId: secretGrants.secretId, companyId: secretGrants.companyId, envName: secretGrants.envName, deployTargetId: secretGrants.deployTargetId });
      await changed(rows, "revoke");
      for (const r of rows) {
        const [co] = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, r.companyId));
        await record(db, { companyId: r.companyId, kind: "settings", summary: `Owner took ${r.envName} away from ${co?.name ?? "the company"}` });
      }
      return rows.length > 0;
    },

    /** A secret's value, for the server's own use (e.g. its ntfy token). Never sent to a client. */
    async reveal(secretId: string): Promise<string | null> {
      const [row] = await db.select().from(secrets).where(eq(secrets.id, secretId));
      return row ? decryptSecret(master, row) : null;
    },

    /** Who a secret is granted to, for the secrets screen. */
    async grantsForSecret(secretId: string) {
      const rows = await db
        .select({ id: secretGrants.id, envName: secretGrants.envName, companyId: secretGrants.companyId, company: companies.name, deployTargetId: secretGrants.deployTargetId, deployTarget: deployTargets.name })
        .from(secretGrants)
        .innerJoin(companies, eq(companies.id, secretGrants.companyId))
        .leftJoin(deployTargets, eq(deployTargets.id, secretGrants.deployTargetId))
        .where(eq(secretGrants.secretId, secretId))
        .orderBy(companies.name, secretGrants.envName);
      const limited = await agentsByGrant(rows.map((r) => r.id));
      return rows.map((r) => ({ ...r, agentIds: limited.get(r.id) ?? [] }));
    },

    /** Each time a run was given the secret, newest first, with a summary of the last 30 days (counts only). */
    async accessLog(secretId: string, limit = 100) {
      const since = new Date(Date.now() - USE_DAYS * 86_400_000);
      const recent = await db
        .select({ at: secretAccessLog.at, companyId: secretAccessLog.companyId, company: companies.name, purpose: secretAccessLog.purpose })
        .from(secretAccessLog)
        .leftJoin(companies, eq(companies.id, secretAccessLog.companyId))
        .where(and(eq(secretAccessLog.secretId, secretId), gte(secretAccessLog.at, since)));
      return { entries: await this.recentAccess(secretId, limit), summary: summariseUse(recent) };
    },

    async recentAccess(secretId: string, limit: number) {
      return db
        .select({ id: secretAccessLog.id, at: secretAccessLog.at, companyId: secretAccessLog.companyId, company: companies.name, runId: secretAccessLog.runId, purpose: secretAccessLog.purpose })
        .from(secretAccessLog)
        .leftJoin(companies, eq(companies.id, secretAccessLog.companyId))
        .where(eq(secretAccessLog.secretId, secretId))
        .orderBy(desc(secretAccessLog.at))
        .limit(limit);
    },

    async grantsForCompany(companyId: string) {
      const rows = await db
        .select({ id: secretGrants.id, envName: secretGrants.envName, deployTargetId: secretGrants.deployTargetId, secretId: secrets.id, secretName: secrets.name, hint: secrets.hint, expiresAt: secrets.expiresAt })
        .from(secretGrants)
        .innerJoin(secrets, eq(secrets.id, secretGrants.secretId))
        .where(eq(secretGrants.companyId, companyId))
        .orderBy(secretGrants.envName);
      const limited = await agentsByGrant(rows.map((r) => r.id));
      const logins = await db.select({ env: mcpServers.secretEnv }).from(mcpServers).where(and(eq(mcpServers.companyId, companyId), isNotNull(mcpServers.secretEnv)));
      const toolLogins = new Set(logins.map((l) => l.env));
      return rows.map((r) => ({ ...r, agentIds: limited.get(r.id) ?? [], access: keyAccess(r.envName, toolLogins) }));
    },

    /** Limits a grant to these agents of its company; none means every agent. Refuses an unknown grant or an agent from another company. */
    async setGrantAgents(grantId: string, agentIds: string[]): Promise<{ ok: true } | { ok: false; reason: "not_found" | "foreign_agent" }> {
      const [grant] = await db.select({ companyId: secretGrants.companyId, envName: secretGrants.envName }).from(secretGrants).where(eq(secretGrants.id, grantId));
      if (!grant) return { ok: false, reason: "not_found" };
      const ids = [...new Set(agentIds)];
      if (ids.length) {
        const mine = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, grant.companyId), inArray(agents.id, ids)));
        if (mine.length !== ids.length) return { ok: false, reason: "foreign_agent" };
      }
      await db.transaction(async (tx) => {
        await tx.delete(secretGrantAgents).where(eq(secretGrantAgents.grantId, grantId));
        if (ids.length) await tx.insert(secretGrantAgents).values(ids.map((agentId) => ({ grantId, agentId })));
      });
      await changed([grant]);
      await record(db, { companyId: grant.companyId, kind: "settings", summary: `Owner limited ${grant.envName} to ${ids.length ? `${ids.length} agent${ids.length === 1 ? "" : "s"}` : "every agent"}` });
      return { ok: true };
    },

    /**
     * The environment a company's runner gets for a run: every company-wide grant, plus the
     * grants of a deploy target when this run is carrying out an approved deploy to it (R14).
     * Each use is written to the access log.
     */
    async resolveCompanyEnv(companyId: string, purpose: string, runId?: string): Promise<Record<string, string>> {
      const targets = runId
        ? (await db.select({ id: deploys.targetId }).from(deploys).where(and(eq(deploys.runId, runId), eq(deploys.status, "running"), eq(deploys.companyId, companyId)))).map((d) => d.id)
        : [];
      const rows = await db
        .select({
          grantId: secretGrants.id,
          envName: secretGrants.envName,
          deployTargetId: secretGrants.deployTargetId,
          secretId: secrets.id,
          ciphertext: secrets.ciphertext,
          wrappedKey: secrets.wrappedKey,
        })
        .from(secretGrants)
        .innerJoin(secrets, eq(secrets.id, secretGrants.secretId))
        .where(and(eq(secretGrants.companyId, companyId), targets.length ? or(isNull(secretGrants.deployTargetId), inArray(secretGrants.deployTargetId, targets)) : isNull(secretGrants.deployTargetId)));
      // Company-level jobs (merge, check, pull request) have no run and so no agent: they keep every company grant.
      const [run] = runId ? await db.select({ agentId: runs.agentId, toolServersGiven: runs.toolServersGiven }).from(runs).where(and(eq(runs.id, runId), eq(runs.companyId, companyId))) : [];
      const limited = await agentsByGrant(rows.map((r) => r.grantId));
      const granted = runId ? rows.filter((r) => !limited.has(r.grantId) || (!!run?.agentId && limited.get(r.grantId)!.includes(run.agentId))) : rows;
      // Server-only grants (the GitHub watcher's token) go to the server job that reads them and to no runner job or agent run (BOS-1450).
      const serverOnly = granted.filter((r) => !SERVER_ONLY_ENV_NAMES.has(r.envName) || SERVER_ONLY_PURPOSES.has(purpose));
      // BOS-4547: a tool server's login goes only to a run of this company that the scheduler recorded as given tool servers. A run with no
      // tool servers (the CEO's, the Scrum Master's and the assistant's owner chat) has no use for one, and a harness or a command in it could read it
      // from its start-up environment; a request that names no run, a run of another company, an unknown run or a run from before the record is
      // treated the same, so a missing answer never hands anything over. Every tool server counts, the ones the scheduler leaves out too. Two names stay: one
      // that is also a harness's model login (the program can't start without it), and the git login, which the runner already keeps from every agent
      // (withoutGitCredentials) and the daemon needs for its own pushes. If the tool servers can't be read, this throws and the run gets nothing.
      // The server's own reads (SERVER_ONLY_PURPOSES, which no runner can ask for) start no program, so nothing is withheld from them.
      const withheld = SERVER_ONLY_PURPOSES.has(purpose) || run?.toolServersGiven === true ?new Set<string>() : new Set((await db.select({ secretEnv: mcpServers.secretEnv }).from(mcpServers).where(and(eq(mcpServers.companyId, companyId), isNotNull(mcpServers.secretEnv)))).map((s) => s.secretEnv!).filter((n) => !MODEL_LOGIN_NAMES.has(n) && !isDaemonOnlySecret(n)));
      const visible = serverOnly.filter((r) => !withheld.has(r.envName));
      const env: Record<string, string> = {};
      for (const r of visible) env[r.envName] = decryptSecret(master, r);
      // A run the scheduler placed on one of the owner's Claude subscriptions carries that account's login instead of the company's default (BOS-383). Never logged; sent only to the runner.
      // BOS-3385: every new run now records the account it ran on, not only one the scheduler picked from the ranked
      // list. Only a ranked account's login is swapped in, and not for an infinite-model run, which the scheduler never
      // placed on an account; an agent's own unranked account keeps running on the company's default token as before.
      const [chosen] = runId
        ? await db
            .select({ id: secrets.id, ciphertext: secrets.ciphertext, wrappedKey: secrets.wrappedKey, model: runs.model })
            .from(runs)
            .innerJoin(fundingSources, eq(fundingSources.id, runs.fundingSourceId))
            .innerJoin(secrets, eq(secrets.id, fundingSources.secretId))
            .where(and(eq(runs.id, runId), eq(runs.companyId, companyId), eq(fundingSources.provider, "anthropic"), eq(fundingSources.kind, "subscription"), isNotNull(fundingSources.fallbackRank)))
        : [];
      if (chosen && !isInfiniteModel(chosen.model)) {
        env.CLAUDE_CODE_OAUTH_TOKEN = decryptSecret(master, chosen);
        await db.insert(secretAccessLog).values({ grantId: null, secretId: chosen.id, companyId, runId: runId ?? null, purpose: "claude_account" });
      }
      if (visible.length > 0) {
        await db.insert(secretAccessLog).values(
          visible.map((r) => ({ grantId: r.grantId, secretId: r.secretId, companyId, runId: runId ?? null, purpose: r.deployTargetId ? "deploy" : purpose })),
        );
      }
      return env;
    },
  };
}

/** Live checks that cost nothing: listing models. A Claude setup-token has no free check, so it is format-checked only. */
export const providerLiveValidator: LiveValidator = async (kind, value) => {
  const attempt = async (url: string, headers: Record<string, string>) => {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(10_000) });
    if (res.ok) return { ok: true, message: "The provider accepted the key." };
    if (res.status === 401 || res.status === 403) return { ok: false, message: `The provider rejected the key (HTTP ${res.status}).` };
    return { ok: true, message: `Couldn't confirm the key (HTTP ${res.status}); saved anyway.` };
  };
  switch (kind) {
    case "anthropic_api_key":
      return attempt("https://api.anthropic.com/v1/models?limit=1", { "x-api-key": value, "anthropic-version": "2023-06-01" });
    case "openai_api_key":
      return attempt("https://api.openai.com/v1/models", { authorization: `Bearer ${value}` });
    default:
      return null;
  }
};
