// The one "can this agent run on an account it actually has?" answer, shared by the setup checklist and the scheduler
// (BOS-4794, BOS-5187). A linked funding source counts only when this company can use it and its login reaches the
// agent's program; a granted credential counts for the program that reads it.
import { eq } from "drizzle-orm";
import { CONNECT_ENV_NAMES, CONNECT_OPTIONS, HARNESS_LOGINS, harnessProviderProblem, harnessProviders } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { runners } from "../db/schema.js";
import { usableFundingSources } from "./company-funding.js";

/** The variables any agent can run on: a Claude setup-token, an API key, or a Bedrock, Foundry or gateway credential. */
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

export async function workingAccount(db: Db, companyId: string, agent: { agentKind: string; fundingSourceId: string | null } | undefined, grants?: GrantRow[], pre?: AccountContext): Promise<{ ok: boolean; label?: string; reason?: string }> {
  const rows = grants ?? pre?.grants ?? [];
  const loginFits = (harness: string | undefined, envName: string, provider?: string) => {
    const loginProvider = ENV_PROVIDERS[envName];
    if (!loginProvider) return false;
    if (!harness) return true;
    return harnessProviders(harness).includes(provider ?? loginProvider) && (HARNESS_LOGINS[harness] ?? []).includes(envName);
  };
  const envs = rows.map((g) => g.envName);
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
    // An account with its own stored secret counts only when that secret is granted to this company under a login
    // this program reads; another granted login never stands in for the CEO's own account (BOS-4794 review).
    if (source.secretId) return { ok: rows.some((g) => g.secretId === source.secretId && loginFits(agent.agentKind, g.envName, source.provider)) };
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
