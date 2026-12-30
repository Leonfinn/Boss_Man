// The setup wizard (R56): where the owner is in it, and a checklist worked out from what's
// actually set up, so it's right however each thing got done (wizard, Settings, or the CEO).
import { and, asc, eq, inArray, isNotNull, isNull, notInArray, sql } from "drizzle-orm";
import { AGENT_TEMPLATES, CONNECT_ENV_NAMES, CONNECT_OPTIONS, DEFAULT_REVIEW_POLICY, DEFAULT_TOGGLES, HARNESS_LOGINS, harnessProviderProblem, harnessProviders, parseRepoUrl, starterRolesFor, type ReviewPolicy, type StarterRole, type TokenCheckStatus, type TokenCheckView } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, fundingSources, owners, projects, runners, secretGrants, secrets, settings, tickets } from "../db/schema.js";
import { type StartHold } from "@boss-man/shared";
import { record } from "./activity.js";
import { usableFundingSources } from "./company-funding.js";
import { companyGateHolds } from "./start-holds.js";
import { claudePackGaveUp, claudePackMissing, type ClaudePackSnap } from "./claude-pack-state.js";

/** The first merge, stored once when first seen so a later revert or delete doesn't change it. `minutes` runs from the owner account's creation (setup start) to the merge. */
export type FirstMerge = { ref: string; ticketId: string; mergedAt: string; minutes: number };
/** What the owner said the team works on (step 2): written documents and research, or code in a git repository. Not set until they choose. */
export type SetupWork = "docs" | "code";
/** `left`: the owner closed the wizard (Leave setup for now); the checklist stays until `dismissed` or everything is done. */
export type SetupProgress = { dismissed: boolean; left?: boolean; step: number; companyId: string | null; firstMerge: FirstMerge | null; work?: SetupWork };
const KEY = "setup";

/** "2 h 40 min", "35 min", "3 h", "2 d 4 h". */
export function formatSetupDuration(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} min`;
  if (m < 24 * 60) return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${Math.floor(m / 60)} h`;
  const d = Math.floor(m / (24 * 60));
  const h = Math.floor((m % (24 * 60)) / 60);
  return h ? `${d} d ${h} h` : `${d} d`;
}
/**
 * The variables any agent can run on: a Claude setup-token, an API key, or a Bedrock, Foundry or gateway
 * credential. The keys the connect step saves (CONNECT_ENV_NAMES, BOS-2815) are added too, so OpenRouter,
 * Ollama Cloud and Synthetic keys count as well.
 */
const RUN_CREDENTIALS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY", "AWS_BEARER_TOKEN_BEDROCK", "ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENCODE_CONFIG_CONTENT", ...CONNECT_ENV_NAMES];
const ENV_PROVIDERS: Record<string, string> = {
  CLAUDE_CODE_OAUTH_TOKEN: "anthropic",
  ANTHROPIC_API_KEY: "anthropic",
  OPENAI_API_KEY: "openai",
  CODEX_API_KEY: "openai",
  AWS_BEARER_TOKEN_BEDROCK: "bedrock",
  ANTHROPIC_FOUNDRY_API_KEY: "foundry",
  ANTHROPIC_AUTH_TOKEN: "gateway",
  // An OpenAI-compatible service set up in OpenCode's own config (local Ollama, another gateway).
  OPENCODE_CONFIG_CONTENT: "gateway",
  ...Object.fromEntries(CONNECT_OPTIONS.filter((o) => o.secret).map((o) => [o.secret!.envName, o.provider])),
};
type GrantRow = { secretId: string; envName: string };
type AccountContext = {
  usable: Awaited<ReturnType<typeof usableFundingSources>>;
  runner: { state: string | null; stop: string | null; chatgpt: typeof runners.$inferSelect["chatgptSignin"]; chatgptSourceId: string | null } | null;
};
type TokenSecretRef = { secretId: string; version: number };
type StoredTokenCheck = TokenCheckView & { at: string; secretId: string | null; secretVersion: number | null };
type StoredTokenChecks = { grandfathered?: { credential: TokenSecretRef | null; git: TokenSecretRef | null }; claude?: StoredTokenCheck; git?: Record<string, StoredTokenCheck> };
export const tokenChecksKey = (companyId: string) => `setup-token-checks:${companyId}`;
export const NEW_COMPANY_TOKEN_CHECKS: StoredTokenChecks = { grandfathered: { credential: null, git: null } };

type StarterHireInput = { name: string; template?: string; title?: string | null; instructions?: string | null; role?: "manager" | "worker"; agentKind?: string; model?: string | null; thinking?: string | null; fundingSourceId?: string | null; duty?: string | null };

export function setupService(db: Db, deps: { isConnected: (runnerId: string) => boolean; /** Hires one starter role through the agents service, so the template, built-in skills and watchdog pick all apply (BOS-3258). */ hire: (companyId: string, input: StarterHireInput, opts?: { starterJobs?: boolean }) => Promise<{ id: string; name: string }>; /** BOS-5074: the same runner-proof rule the scheduler uses for the safety gate. */ requireRunnerProof?: boolean; now?: () => Date; /** BOS-5077: the launcher's failed Claude Code install reason and retry state, if any. */ packFault?: (companyId: string) => Promise<ClaudePackSnap>; /** BOS-5077 (review): plain compose installs have no launcher retry route, so the hold gives the owner the compose action. */ launcherOn?: () => boolean; /** BOS-5077 (review): whether this runner image picks up a newly installed pack without a restart. */ runnerSupportsPackWatch?: (runnerId: string) => boolean }) {
  /**
   * BOS-4794: whether the company has any working account to run on: a usable account fitted to a program, or a
   * granted credential the agent can use. A keyless Google account counts only while Google's agy on this company's
   * runner is signed in and not stopped, the same readiness facts the scheduler uses before starting a run.
   */
  async function workingAccount(companyId: string, agent: { agentKind: string; fundingSourceId: string | null } | undefined, grants: GrantRow[], pre?: AccountContext): Promise<{ ok: boolean; label?: string; reason?: string }> {
    const usable = pre?.usable ?? (await usableFundingSources(db, companyId));
    const loginFits = (harness: string | undefined, envName: string, provider?: string) => {
      const loginProvider = ENV_PROVIDERS[envName];
      if (!loginProvider) return false;
      if (!harness) return true;
      return harnessProviders(harness).includes(provider ?? loginProvider) && (HARNESS_LOGINS[harness] ?? []).includes(envName);
    };
    const envs = grants.map((g) => g.envName);
    if (agent?.fundingSourceId) {
      const source = usable.find((s) => s.id === agent.fundingSourceId);
      if (!source || harnessProviderProblem(agent.agentKind, source.provider, source.kind)) return { ok: false };
      if (source.provider === "google") {
        const r = pre ? pre.runner : ((await db.select({ state: runners.agySigninState, stop: runners.agyStopReason, chatgpt: runners.chatgptSignin, chatgptSourceId: runners.chatgptFundingSourceId }).from(runners).where(eq(runners.companyId, companyId)))[0] ?? null);
        if (r?.state === "signed_in" && !r.stop) return { ok: true };
        if (r?.stop) return { ok: false, label: "Google's Antigravity tool on this company's runner", reason: `Google's Antigravity tool isn't running on this company's runner: ${r.stop}` };
        const state = r?.state === "signed_out" ? "signed out" : r?.state === "unknown" ? "not readable" : "not signed in";
        return { ok: false, label: "a Google sign-in under Settings → Funding", reason: `Google sign-in needed: ${source.name} is ${state} on this company's runner (press Sign in to Google under Settings → Funding → Funding sources)` };
      }
      // BOS-4886: a ChatGPT plan (OpenAI subscription) runs only on the runner's ChatGPT sign-in for this account, never on a granted OpenAI API key.
      if (source.provider === "openai" && source.kind === "subscription") {
        const r = pre ? pre.runner : ((await db.select({ state: runners.agySigninState, stop: runners.agyStopReason, chatgpt: runners.chatgptSignin, chatgptSourceId: runners.chatgptFundingSourceId }).from(runners).where(eq(runners.companyId, companyId)))[0] ?? null);
        if (r?.chatgptSourceId === source.id && r.chatgpt?.state === "signed_in") return { ok: true };
        const state = r?.chatgptSourceId === source.id && r.chatgpt?.state === "sign_in_again" ? "needs a new sign-in" : "not signed in";
        return { ok: false, label: "a ChatGPT sign-in under Settings → Funding", reason: `ChatGPT sign-in needed: ${source.name} ${state === "not signed in" ? "is not signed in" : state} on this company's runner (press Continue with ChatGPT under Settings → Funding)` };
      }
      // A ranked Claude subscription can be shared from another company (the run token choice swaps it in), so it
      // counts for Claude Code even when its token is granted to the company that owns it.
      if (source.kind === "subscription" && source.provider === "anthropic" && source.fallbackRank != null && agent.agentKind === "claude") return { ok: true };
      // An account with its own stored secret counts only when that secret is granted to this company under a login
      // this program reads; another granted login never stands in for the CEO's own account (BOS-4794 review).
      if (source.secretId) return { ok: grants.some((g) => g.secretId === source.secretId && loginFits(agent.agentKind, g.envName, source.provider)) };
      // A plan signed in to in its own tool (no pasted secret) counts while a granted login for its provider is readable.
      // OpenCode's own config (OPENCODE_CONFIG_CONTENT) carries any provider's setup, such as local Ollama, and Claude
      // Code reaches OpenRouter through ANTHROPIC_AUTH_TOKEN the same way it reaches a gateway (BOS-4794 review).
      if (envs.some((e) => RUN_CREDENTIALS.includes(e) && (
        (e === "OPENCODE_CONFIG_CONTENT" && agent.agentKind === "opencode" && loginFits(agent.agentKind, e, source.provider)) ||
        (e === "ANTHROPIC_AUTH_TOKEN" && agent.agentKind === "claude" && (source.provider === "gateway" || source.provider === "openrouter") && loginFits(agent.agentKind, e, source.provider)) ||
        (ENV_PROVIDERS[e] === source.provider && loginFits(agent.agentKind, e, source.provider))
      ))) return { ok: true };
      return { ok: false };
    }
    // No account linked yet: the checklist counts any granted login this agent's program reads.
    if (envs.some((e) => RUN_CREDENTIALS.includes(e) && loginFits(agent?.agentKind, e))) return { ok: true };
    return { ok: false };
  }
  const readTokenChecks = async (companyId: string): Promise<StoredTokenChecks> => {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, tokenChecksKey(companyId)));
    return (row?.value as StoredTokenChecks | undefined) ?? {};
  };
  return {
    async progress(): Promise<SetupProgress> {
      const read = async (): Promise<SetupProgress> => {
        const [row] = await db.select().from(settings).where(eq(settings.key, KEY));
        return { dismissed: false, step: 0, companyId: null, firstMerge: null, ...((row?.value as Partial<SetupProgress> | undefined) ?? {}) };
      };
      const cur = await read();
      if (cur.firstMerge) return cur;
      // Not recorded yet: the earliest merged ticket in any company (also covers an install that merged before this existed).
      const [t] = await db
        .select({ id: tickets.id, number: tickets.number, prefix: companies.ticketPrefix, mergedAt: tickets.mergedAt })
        .from(tickets)
        .innerJoin(companies, eq(companies.id, tickets.companyId))
        .where(isNotNull(tickets.mergedAt))
        .orderBy(asc(tickets.mergedAt))
        .limit(1);
      if (!t?.mergedAt) return cur;
      const [o] = await db.select({ at: sql<Date | string | null>`min(${owners.createdAt})` }).from(owners);
      const start = o?.at ? new Date(o.at).getTime() : t.mergedAt.getTime();
      const firstMerge: FirstMerge = { ref: t.number != null ? `${t.prefix ?? "T"}-${t.number}` : (t.prefix ?? "A ticket"), ticketId: t.id, mergedAt: t.mergedAt.toISOString(), minutes: Math.max(0, Math.round((t.mergedAt.getTime() - start) / 60000)) };
      const value = { ...cur, firstMerge };
      await db.insert(settings).values({ key: KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
      return value;
    },

    async save(patch: Partial<SetupProgress>) {
      const value = { ...(await this.progress()), ...patch };
      await db.insert(settings).values({ key: KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
      return value;
    },

    /** BOS-5087: a new company is never grandfathered: its Claude plan and git tokens need a real test before they tick. */
    async markCompanyNew(companyId: string) {
      await db.insert(settings).values({ key: tokenChecksKey(companyId), value: NEW_COMPANY_TOKEN_CHECKS }).onConflictDoNothing();
    },

    /** BOS-5087 review: one atomic update per result, so concurrent checks don't overwrite each other, and a test that couldn't run never replaces an earlier pass for the same token. */
    async recordClaudeCheck(companyId: string, result: TokenCheckView, secret: TokenSecretRef | null) {
      const rec: StoredTokenCheck = { ...result, at: new Date().toISOString(), secretId: secret?.secretId ?? null, secretVersion: secret?.version ?? null };
      const keepPassed =
        result.status === "not_tested" && secret
          ? sql`(${settings.value}->'claude'->>'status' = 'passed' and ${settings.value}->'claude'->>'secretId' = ${secret.secretId} and ${settings.value}->'claude'->>'secretVersion' = ${String(secret.version)})`
          : sql`false`;
      await db
        .insert(settings)
        .values({ key: tokenChecksKey(companyId), value: { claude: rec } })
        .onConflictDoUpdate({
          target: settings.key,
          set: {
            value: sql`case when ${keepPassed} then ${settings.value} else jsonb_set(coalesce(${settings.value}, '{}'::jsonb), '{claude}', ${JSON.stringify(rec)}::jsonb, true) end`,
          },
        });
    },

    /** BOS-5087 review: one atomic update per repo, so passing results from several repos tested at once are all kept. */
    async recordGitCheck(companyId: string, projectId: string, result: TokenCheckView, secret: TokenSecretRef | null) {
      const rec: StoredTokenCheck = { ...result, at: new Date().toISOString(), secretId: secret?.secretId ?? null, secretVersion: secret?.version ?? null };
      const existing = sql`${settings.value}->'git'->${projectId}`;
      const keepPassed =
        result.status === "not_tested" && secret
          ? sql`(${existing}->>'status' = 'passed' and ${existing}->>'secretId' = ${secret.secretId} and ${existing}->>'secretVersion' = ${String(secret.version)} and ${existing}->>'host' is not distinct from ${result.host ?? null} and ${existing}->>'repo' is not distinct from ${result.repo ?? null})`
          : sql`false`;
      const nextGit = sql`jsonb_set(coalesce(${settings.value}->'git', '{}'::jsonb), ARRAY[${projectId}]::text[], ${JSON.stringify(rec)}::jsonb, true)`;
      const updated = sql`jsonb_set(coalesce(${settings.value}, '{}'::jsonb), '{git}', ${nextGit}, true)`;
      await db
        .insert(settings)
        .values({ key: tokenChecksKey(companyId), value: { git: { [projectId]: rec } } })
        .onConflictDoUpdate({
          target: settings.key,
          set: { value: sql`case when ${keepPassed} then ${settings.value} else ${updated} end` },
        });
    },

    /**
     * BOS-2814: why an agent can't start yet, from the same facts the checklist reads. `items` are the must-haves
     * still missing (a working account, what pays for the CEO, a connected runner); `noFunding` are the agents with
     * nothing paying for them. Both empty means every agent can start.
     */
    async startBlock(companyId: string) {
      const [c] = await db.select({ id: companies.id, name: companies.name }).from(companies).where(eq(companies.id, companyId));
      if (!c) return null;
      const [[runner], [runnerSignins], grants, usable] = await Promise.all([
        db.select({ id: runners.id, harnessVersions: runners.harnessVersions }).from(runners).where(eq(runners.companyId, companyId)),
        db.select({ state: runners.agySigninState, stop: runners.agyStopReason, chatgpt: runners.chatgptSignin, chatgptSourceId: runners.chatgptFundingSourceId }).from(runners).where(eq(runners.companyId, companyId)),
        db.select({ secretId: secretGrants.secretId, envName: secretGrants.envName }).from(secretGrants).where(and(eq(secretGrants.companyId, companyId), inArray(secretGrants.envName, RUN_CREDENTIALS), isNull(secretGrants.deployTargetId))),
        usableFundingSources(db, companyId),
      ]);
      const team = await db.select({ id: agents.id, role: agents.role, name: agents.name, agentKind: agents.agentKind, fundingSourceId: agents.fundingSourceId, paused: agents.paused }).from(agents).where(and(eq(agents.companyId, companyId), isNull(agents.retiredAt)));
      const ceo = team.find((a) => a.role === "ceo");
      const items: Array<{ id: "claude" | "funding" | "runner"; label: string; reason: string }> = [];
      const displayName = (a: { name: string }) => (a.name === "CEO" ? "the CEO" : a.name);
      // BOS-4794 review: work out the account for each agent, not from the CEO alone, so a working worker isn't
      // told it has no account when only the CEO's sign-in is bad. Paused agents aren't expected to start.
      const active = team.filter((a) => !a.paused);
      const accountDeps: AccountContext = { usable, runner: runnerSignins ?? null };
      const accounts = await Promise.all(active.map(async (a) => ({ agent: a, account: await workingAccount(companyId, a, grants, accountDeps) })));
      const blocked = accounts.filter(({ account }) => !account.ok);
      const runnerMissing = !runner || !deps.isConnected(runner.id);
      let someCanStart = !runnerMissing && accounts.some(({ account }) => account.ok);
      const shown = blocked.find(({ agent }) => agent.id === ceo?.id) ?? blocked[0];
      if (shown) items.push({ id: "claude", label: shown.account.label ?? "an account to run on", reason: shown.account.reason ?? "the company has no working account to run on yet" });
      if (ceo && !ceo.fundingSourceId) {
        // What an agent's "Not started" line says, and its button: the CEO's account is the one the wizard's step 7 sets.
        items.push({ id: "funding", label: "what pays for the CEO", reason: `${displayName(ceo)} has no account to run on yet` });
      }
      if (runnerMissing) items.push({ id: "runner", label: "a connected runner", reason: "the runner isn't connected" });
      // BOS-5074: one shared list of holds, starting with these setup facts and adding the runner's safety gate,
      // the pauses and an update hold. The old fields stay for older clients and the checklist.
      const holds: StartHold[] = [];
      if (shown) holds.push({ code: "account", agentId: shown.agent.id, agentName: displayName(shown.agent), ceoBlocked: shown.agent.id === ceo?.id, workerOnly: shown.agent.id !== ceo?.id, companyName: c.name });
      if (ceo && !ceo.fundingSourceId) holds.push({ code: "funding", agentId: ceo.id, agentName: displayName(ceo), ceoBlocked: true, companyName: c.name });
      if (runnerMissing) holds.push({ code: "runner", companyName: c.name });
      const gate = await companyGateHolds(db, companyId, { isConnected: deps.isConnected, requireProof: !!deps.requireRunnerProof, now: deps.now?.() ?? new Date() });
      // BOS-5074 review: a paused agent is a reason the wizard and Board's new-task form must not promise a start.
      for (const a of team.filter((x) => x.paused)) holds.push({ code: "agent_paused", agentId: a.id, agentName: displayName(a), companyName: c.name });
      holds.push(...gate.holds);
      // BOS-5077: a connected runner that reports no Claude Code pack holds only Claude agents, with the specific reason
      // and retry state from the launcher. Agents on Codex or OpenCode still start.
      if (!runnerMissing && runner && claudePackMissing(runner.harnessVersions)) {
        const snap = await deps.packFault?.(companyId).catch(() => null);
        const fault = snap?.fault ?? null;
        const installing = snap?.installing === true;
        const installed = snap?.installed === true;
        const gaveUp = claudePackGaveUp(fault);
        const launcherOn = deps.launcherOn?.() ?? true;
        const watchesPack = deps.runnerSupportsPackWatch?.(runner.id) ?? true;
        const otherPrograms = active.some((a) => a.agentKind !== "claude");
        const claudeAgents = active.filter((a) => a.agentKind === "claude");
        for (const a of claudeAgents) {
          holds.push({
            code: "claude_code",
            agentId: a.id,
            agentName: displayName(a),
            companyName: c.name,
            kind: fault?.kind ?? null,
            reason: fault?.reason ?? null,
            attempt: fault?.attempt ?? null,
            nextTryAt: fault?.nextTryAt ?? null,
            installing,
            otherPrograms,
            variant: installing ? "installing" : gaveUp ? "gaveUp" : !launcherOn ? (watchesPack ? "manual" : "manualRestart") : installed && !fault && !watchesPack ? "restartRunner" : fault?.nextTryAt ? null : "waiting",
          });
        }
        if (claudeAgents.length && active.every((a) => a.agentKind === "claude")) someCanStart = false;
      }
      // BOS-5074: a company-wide hold (fence, guard, safety check, pause, update) stops every agent, so no agent can start.
      if (gate.holds.some((h) => !h.agentId)) someCanStart = false;
      return {
        items,
        noFunding: blocked.map(({ agent }) => agent.id),
        blockedNames: blocked.map(({ agent }) => displayName(agent)),
        ceoBlocked: blocked.some(({ agent }) => agent.id === ceo?.id),
        someCanStart,
        // BOS-5088: whether any account is connected at all, so a blocked CEO with none chosen gets the "choose" card.
        accountsConnected: usable.length > 0 || grants.length > 0,
        holds,
        ceoId: ceo?.id ?? null,
        ceoNeedsFunding: !!ceo && !ceo.fundingSourceId,
        ceoName: ceo?.name ?? null,
        companyName: c.name,
      };
    },

    /**
     * The purpose's setup toggle (BOS-3256): whether the guide shows the git, repo and checks steps. A company with no
     * purpose keeps BOS-2813's own answer, so nothing changes for an existing company.
     */
    async showsCodeSteps(companyId: string): Promise<boolean | null> {
      const [c] = await db.select({ purpose: companies.purpose, toggles: companies.purposeToggles }).from(companies).where(eq(companies.id, companyId));
      if (!c?.purpose) return null;
      return { ...DEFAULT_TOGGLES, ...(c.toggles ?? {}) }.setupCodeSteps;
    },

    /** The eight steps, each done or not, for the "Finish setting up" list. */
    async checklist(companyId: string) {
      const [c] = await db.select().from(companies).where(eq(companies.id, companyId));
      if (!c) return null;
      const withRepo = await db.select({ id: projects.id, verify: projects.verifyCommand, repoUrl: projects.repoUrl, gitHost: projects.gitHost }).from(projects).where(and(eq(projects.companyId, companyId), isNotNull(projects.repoUrl)));
      const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, companyId));
      const grants = await db
        .select({ secretId: secretGrants.secretId, envName: secretGrants.envName, version: secrets.version })
        .from(secretGrants)
        .innerJoin(secrets, eq(secrets.id, secretGrants.secretId))
        .where(and(eq(secretGrants.companyId, companyId), inArray(secretGrants.envName, [...RUN_CREDENTIALS, "GIT_TOKEN"]), isNull(secretGrants.deployTargetId)));
      const [ceo] = await db.select({ agentKind: agents.agentKind, fundingSourceId: agents.fundingSourceId }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
      const working = await workingAccount(companyId, ceo, grants);
      const claudeGrant = grants.find((g) => g.envName === "CLAUDE_CODE_OAUTH_TOKEN");
      const gitGrant = grants.find((g) => g.envName === "GIT_TOKEN");
      const refOf = (g: { secretId: string; version: number } | undefined): TokenSecretRef | null => (g ? { secretId: g.secretId, version: g.version } : null);
      // BOS-5087: a company that already ticked these steps before this change keeps its ticks, for the token it had
      // then. The snapshot is taken once, on first sight; a new company is marked not grandfathered when it is created.
      let checks = await readTokenChecks(companyId);
      if (!checks.grandfathered) {
        const snapshot = { credential: working.ok && claudeGrant ? refOf(claudeGrant) : null, git: gitGrant ? refOf(gitGrant) : null };
        await db
          .insert(settings)
          .values({ key: tokenChecksKey(companyId), value: { grandfathered: snapshot } })
          .onConflictDoUpdate({
            target: settings.key,
            set: { value: sql`jsonb_set(coalesce(${settings.value}, '{}'::jsonb), '{grandfathered}', ${JSON.stringify(snapshot)}::jsonb, true)` },
            setWhere: sql`(${settings.value}->>'grandfathered') is null`,
          });
        checks = await readTokenChecks(companyId);
        if (!checks.grandfathered) checks = { ...checks, grandfathered: snapshot };
      }
      const grandfather = checks.grandfathered!;
      const matches = (rec: StoredTokenCheck | undefined, grant: { secretId: string; version: number }) => !!rec && rec.secretId === grant.secretId && rec.secretVersion === grant.version;
      const grandfathered = (ref: TokenSecretRef | null, grant: { secretId: string; version: number } | undefined) => !!ref && !!grant && ref.secretId === grant.secretId && ref.version === grant.version;
      const claudeRec = claudeGrant && matches(checks.claude, claudeGrant) ? checks.claude : undefined;
      // A Claude plan token needs a real test before the connect step ticks. Another working account still ticks it
      // on its own (Google sign-in, an API key, OpenCode config); a failed test untucks even a grandfathered token.
      const otherWorking = working.ok && claudeGrant ? (await workingAccount(companyId, ceo, grants.filter((g) => g.envName !== "CLAUDE_CODE_OAUTH_TOKEN"))).ok : false;
      let credentialDone = working.ok;
      if (working.ok && claudeGrant && !otherWorking) {
        if (claudeRec?.status === "passed") credentialDone = true;
        else if (claudeRec && (claudeRec.status === "refused" || claudeRec.status === "read_only")) credentialDone = false;
        else credentialDone = grandfathered(grandfather.credential, claudeGrant);
      }
      const viewOf = (r: StoredTokenCheck): TokenCheckView => ({
        status: r.status,
        message: r.message,
        ...(r.reason ? { reason: r.reason } : {}),
        ...(r.detail ? { detail: r.detail } : {}),
        ...(r.host ? { host: r.host } : {}),
        ...(r.repo ? { repo: r.repo } : {}),
        ...(r.retryAt ? { retryAt: r.retryAt } : {}),
        ...(r.actionsRefused ? { actionsRefused: true } : {}),
      });
      const recordFitsRepo = (rec: StoredTokenCheck, p: { repoUrl: string | null; gitHost: string | null }) => {
        const a = p.repoUrl ? parseRepoUrl(p.repoUrl) : null;
        const kind = p.gitHost === "github" || p.gitHost === "gitea" ? p.gitHost : undefined;
        return rec.host === kind && rec.repo === (a ? `${a.owner}/${a.repo}` : undefined);
      };
      const gitRecs: Record<string, TokenCheckView> = {};
      for (const p of withRepo) {
        const rec = gitGrant ? checks.git?.[p.id] : undefined;
        if (gitGrant && rec && matches(rec, gitGrant) && recordFitsRepo(rec, p)) gitRecs[p.id] = viewOf(rec);
      }
      let gitDone = false;
      if (gitGrant) {
        const recs = withRepo.map((p) => (gitRecs[p.id] ? checks.git?.[p.id] : undefined));
        const allPassed = withRepo.length > 0 && recs.every((r) => r?.status === "passed");
        const definiteFail = recs.some((r) => r?.status === "refused" || r?.status === "read_only");
        gitDone = allPassed || (!definiteFail && grandfathered(grandfather.git, gitGrant));
      }
      // BOS-5087 / Soo's words: the checklist says what to do next, not only that a step is undone.
      const credentialLabel =
        working.ok && claudeGrant && !otherWorking && !credentialDone
          ? claudeRec?.status === "refused"
            ? "Replace your Claude setup token"
            : "Test your Claude setup token"
          : "Connect an account to run on";
      const gitDefiniteFail = withRepo.some((p) => {
        const r = gitRecs[p.id];
        return r?.status === "refused" || r?.status === "read_only";
      });
      const gitLabel = gitDone || !gitGrant ? "Add a git token" : gitDefiniteFail ? "Fix your git token" : "Test your git token";
      const credentialItem = { id: "credential", label: credentialLabel, done: credentialDone, ...(claudeRec ? { test: viewOf(claudeRec) } : {}) };
      // BOS-4646: the regular jobs Boss Man starts are not a first ticket the owner wrote.
      const jobTicketIds = (await db.select({ value: settings.value }).from(settings).where(sql`${settings.key} like ${`starter-job:${companyId}:%`}`))
        .map((r) => (r.value as { ticketId?: string | null } | null)?.ticketId)
        .filter((id): id is string => !!id);
      // BOS-4987: neither are the other tickets Boss Man opens by itself (a project brief, a scanner or CI ticket),
      // nor a task an agent made on its own: only a ticket the owner asked for ticks "Write a first ticket".
      // The system markers are matched with NOT EXISTS so the query does not grow with every ticket Boss Man opens.
      const systemPrefix = `system-ticket:${companyId}:`;
      const ownerMade = and(
        eq(tickets.companyId, companyId),
        isNull(tickets.createdByAgentId),
        jobTicketIds.length ? notInArray(tickets.id, jobTicketIds) : undefined,
        sql`not exists (select 1 from ${settings} where ${settings.key} = ${systemPrefix} || ${tickets.id})`,
      );
      const [ticketCount] = await db.select({ n: sql<number>`count(*)::int` }).from(tickets).where(ownerMade);
      const { firstMerge, work } = await this.progress();
      const [anyProject] = await db.select({ id: projects.id }).from(projects).where(eq(projects.companyId, companyId)).limit(1);
      const base = [
        { id: "company", label: "Say what the company is for", done: !!(c.mission?.trim() || c.purpose) },
        { id: "runner", label: "Start the runner", done: !!runner && deps.isConnected(runner.id) },
        credentialItem,
        { id: "funding", label: "Choose what pays for the CEO", done: !!ceo?.fundingSourceId },
        { id: "ticket", label: "Write a first ticket", done: (ticketCount?.n ?? 0) > 0 },
      ];
      const at = (id: string) => base.findIndex((i) => i.id === id);
      // A company with a repo keeps the code items. A company with a purpose takes its setup-code-steps toggle
      // (BOS-3256); one with no purpose keeps BOS-2813's answer. Otherwise it gets a path that can finish: whether a
      // no-repo task sets mergedAt doesn't matter, "First task finished" counts tasks in the done state.
      const purposeCodeSteps = c.purpose ? { ...DEFAULT_TOGGLES, ...(c.purposeToggles ?? {}) }.setupCodeSteps : null;
      const codeSteps = purposeCodeSteps ?? (withRepo.length > 0 || work === "code");
      if (codeSteps) {
        return [
          base[at("company")]!,
          { id: "project", label: "Add a project with its repo", done: withRepo.length > 0 },
          base[at("runner")]!,
          base[at("credential")]!,
          { id: "git", label: gitLabel, done: gitDone, ...(Object.keys(gitRecs).length ? { tests: gitRecs } : {}) },
          { id: "checks", label: "Choose the check before merging", done: withRepo.length > 0 && withRepo.every((p) => !!p.verify?.trim()) },
          base[at("funding")]!,
          base[at("ticket")]!,
          { id: "merged", label: firstMerge ? `First ticket merged: ${firstMerge.ref}, ${formatSetupDuration(firstMerge.minutes)} after setup started` : "First ticket merged", done: !!firstMerge },
        ];
      }
      const [finished] = await db.select({ n: sql<number>`count(*)::int` }).from(tickets).where(and(eq(tickets.companyId, companyId), eq(tickets.systemState, "done"), sql`${tickets.outcome} is distinct from 'cancelled'`));
      return [
        base[at("company")]!,
        { id: "project", label: "Choose what you work on", done: !!anyProject },
        base[at("runner")]!,
        base[at("credential")]!,
        base[at("funding")]!,
        base[at("ticket")]!,
        { id: "merged", label: "First task finished", done: (finished?.n ?? 0) > 0 },
      ];
    },

    /**
     * The starter team a company is offered on the setup guide (BOS-3258): the four base roles plus the purpose's
     * extra roles. A company with no purpose has no card, so an existing company is never offered one.
     */
    async starterTeam(companyId: string) {
      const [c] = await db.select({ purpose: companies.purpose }).from(companies).where(eq(companies.id, companyId));
      if (!c) return null;
      if (!c.purpose) return { purpose: null, roles: [] as StarterRole[], hired: false };
      const roles = starterRolesFor(c.purpose);
      // Done once every role it would hire is already on the team and running (the owner may have hired some
      // elsewhere), so the card stops asking; a partly-hired team keeps the card so the rest can go in one press. The
      // Wiki Maintainer a new company starts with is paused, so it does not count until it is started here.
      const team = await db.select({ template: agents.template, duty: agents.duty, id: agents.id, paused: agents.paused }).from(agents).where(and(eq(agents.companyId, companyId), isNull(agents.retiredAt)));
      const has = (role: StarterRole) => team.some((a) => !a.paused && roleMatch(role, a));
      return { purpose: c.purpose, roles, hired: roles.every(has) };
    },

    /** The one-press starter team (BOS-3258): see hireStarterTeam below. */
    async hireStarterTeam(companyId: string, ids: string[], opts: { starterJobs?: boolean } = {}) {
      return hireStarterTeam(db, companyId, ids, deps.hire, opts);
    },
  };
}

/** Whether an agent on the team already fills a starter role: by its hire template, or (a plain role) by its duty. */
function roleMatch(role: StarterRole, a: { template: string | null; duty: string | null }): boolean {
  if (role.template) return a.template === role.template;
  return !!role.duty && a.duty === role.duty;
}

type StarterHire = { id: string; name: string };
type HireResult = { hired: string[]; skipped: string[]; secondReader: string | null } | { error: "not_found" | "no_purpose" | "nothing_ticked" | "no_model" | "unknown_roles"; unknown?: string[] } | { error: "ceo_mismatch"; message: string };

/**
 * The one-press starter team (BOS-3258): hire the ticked roles on the company's normal model setup, start the Wiki
 * Maintainer, and name the second reader in the review policy so medium-risk work no longer goes to the CEO. Every
 * role is hired as the CEO already runs (same harness, provider, model and funding), so no extra provider is switched
 * on. The owner approving the card is the approval, so nothing waits: no role is paused. Each role already on the team
 * is left alone, so a second press never makes a second copy.
 */
async function hireStarterTeam(db: Db, companyId: string, ids: string[], hire: (companyId: string, input: StarterHireInput, opts?: { starterJobs?: boolean }) => Promise<StarterHire>, hireOpts: { starterJobs?: boolean } = {}): Promise<HireResult> {
  const [c] = await db.select({ purpose: companies.purpose, policy: companies.reviewPolicy }).from(companies).where(eq(companies.id, companyId));
  if (!c) return { error: "not_found" };
  if (!c.purpose) return { error: "no_purpose" };
  const wanted = new Set(ids);
  const all = starterRolesFor(c.purpose);
  const picked = all.filter((r) => wanted.has(r.id));
  const unknown = [...wanted].filter((id) => !all.some((r) => r.id === id));
  if (unknown.length) return { error: "unknown_roles", unknown };
  if (!picked.length) return { error: "nothing_ticked" };
  // The company's normal model: the CEO is set up first, and every starter role runs on the same setup.
  const [ceo] = await db.select({ agentKind: agents.agentKind, model: agents.model, thinking: agents.thinking, fundingSourceId: agents.fundingSourceId }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo")));
  if (!ceo?.fundingSourceId) return { error: "no_model" };
  // BOS-4794: refuse before hiring anyone when the CEO's stored account and program don't fit, so no half-made team is left.
  const [source] = await db.select({ provider: fundingSources.provider, kind: fundingSources.kind }).from(fundingSources).where(eq(fundingSources.id, ceo.fundingSourceId));
  const pairProblem = source ? harnessProviderProblem(ceo.agentKind, source.provider, source.kind) : null;
  if (pairProblem) return { error: "ceo_mismatch", message: `The starter team can't be hired on the CEO's setup: ${pairProblem} Fix the CEO on the Agents page, then try again.` };

  const hired: string[] = [];
  const skipped: string[] = [];
  let secondReaderId: string | null = null;
  const team = await db.select({ id: agents.id, template: agents.template, duty: agents.duty, paused: agents.paused }).from(agents).where(and(eq(agents.companyId, companyId), isNull(agents.retiredAt)));
  const find = (role: StarterRole) => team.find((a) => roleMatch(role, a));
  for (const role of picked) {
    const existing = find(role);
    // The Wiki Maintainer a new company starts with is paused with no model: the approval starts it on the normal
    // model rather than skipping it. Any other role already on the team is left alone, so no second copy is made.
    if (existing && !(role.id === "wiki-maintainer" && existing.paused)) {
      if (role.secondReader) secondReaderId = existing.id;
      skipped.push(role.name);
      continue;
    }
    if (existing) {
      // The paused Wiki Maintainer: give it the normal model and start it. Its row is updated directly because it is
      // already hired (hiring again would make a second one), and it has no model to pick or watchdog to claim.
      await db.update(agents).set({ agentKind: ceo.agentKind, model: ceo.model, thinking: ceo.thinking, fundingSourceId: ceo.fundingSourceId, paused: false }).where(eq(agents.id, existing.id));
      hired.push(role.name);
      continue;
    }
    const tpl = role.template ? AGENT_TEMPLATES.find((t) => t.id === role.template) : undefined;
    const made = await hire(companyId, { name: role.name, template: tpl?.id, title: tpl?.title ?? role.name, instructions: tpl?.instructions ?? role.instructions ?? null, role: tpl?.role ?? "worker", agentKind: ceo.agentKind, model: ceo.model, thinking: ceo.thinking, fundingSourceId: ceo.fundingSourceId, duty: tpl?.duty ?? role.duty ?? null }, hireOpts);
    hired.push(made.name);
    if (role.secondReader) secondReaderId = made.id;
  }
  // Name the second reader for medium-risk code reviews, so a medium ticket no longer waits for the CEO. Only when a
  // second reader was just hired or found: if the owner left it unticked, the policy is left as it is.
  if (secondReaderId) {
    const policy: ReviewPolicy = { ...(c.policy ?? DEFAULT_REVIEW_POLICY), medium: { ...(c.policy ?? DEFAULT_REVIEW_POLICY).medium, reviewer: secondReaderId } };
    await db.update(companies).set({ reviewPolicy: policy }).where(eq(companies.id, companyId));
  }
  if (hired.length) await record(db, { companyId, kind: "settings", summary: `Owner set up the starter team: ${hired.join(", ")}` });
  return { hired, skipped, secondReader: secondReaderId };
}
