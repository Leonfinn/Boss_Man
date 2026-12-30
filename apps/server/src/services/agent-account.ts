// The one "can this agent run on an account it actually has?" answer, shared by the setup checklist and the scheduler
// (BOS-4794, BOS-5187). A linked funding source counts only when this company can use it and its login reaches the
// agent's program; a granted credential counts for the program that reads it.
import { eq } from "drizzle-orm";
import { accountLoginEnvs, CONNECT_ENV_NAMES, CONNECT_OPTIONS, harnessProviderProblem, harnessReadsAccount, harnessReadsLogin } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { runners } from "../db/schema.js";
import { usableFundingSources } from "./company-funding.js";

/**
 * The variables any agent can run on: a Claude setup-token, an API key, or a Bedrock, Foundry or gateway
 * credential. The keys the connect step saves (CONNECT_ENV_NAMES, BOS-2815) are added too, so OpenRouter,
 * Ollama Cloud and Synthetic keys count as well.
 */
export const RUN_CREDENTIALS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY", "AWS_BEARER_TOKEN_BEDROCK", "ANTHROPIC_FOUNDRY_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENCODE_CONFIG_CONTENT", ...CONNECT_ENV_NAMES];
export const ENV_PROVIDERS: Record<string, string> = {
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
export type GrantRow = { secretId: string; envName: string };
export type AccountContext = {
  usable: Awaited<ReturnType<typeof usableFundingSources>>;
  grants?: GrantRow[];
  runner: { state: string | null; stop: string | null; chatgpt: typeof runners.$inferSelect["chatgptSignin"]; chatgptSourceId: string | null } | null;
};

/**
 * BOS-4794: whether the company has any working account to run on: a usable account fitted to a program, or a
 * granted credential the agent can use. A keyless Google account counts only while Google's agy on this company's
 * runner is signed in and not stopped, the same readiness facts the scheduler uses before starting a run.
 */
export async function workingAccount(db: Db, companyId: string, agent: { agentKind: string; fundingSourceId: string | null } | undefined, grants?: GrantRow[], pre?: AccountContext): Promise<{ ok: boolean; label?: string; reason?: string }> {
  const rows = grants ?? pre?.grants ?? [];
  const envs = rows.filter((g) => RUN_CREDENTIALS.includes(g.envName)).map((g) => g.envName);
  if (agent?.fundingSourceId) {
    const usable = pre?.usable ?? (await usableFundingSources(db, companyId));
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
    // BOS-4861: judge by the login this account really gives the company (its secret's grants, or a keyless
    // account's grants for its provider), never another granted login standing in for the CEO's own account.
    const logins = accountLoginEnvs(source, rows).filter((e) => RUN_CREDENTIALS.includes(e));
    // BOS-4861 review: the account must also give a login this program really reads, or a plan CEO on
    // OPENCODE_CONFIG_CONTENT alone (or a key granted under a name its program doesn't read) wrongly counts ready.
    return { ok: logins.length > 0 && harnessReadsLogin(agent.agentKind, logins) && harnessReadsAccount(source.provider, source.kind, agent.agentKind, logins) };
  }
  // No account linked yet: the checklist counts any granted login this agent's program reads.
  if (!agent?.agentKind) return { ok: envs.length > 0 };
  if (envs.some((e) => harnessReadsLogin(agent.agentKind, [e]))) return { ok: true };
  return { ok: false };
}
