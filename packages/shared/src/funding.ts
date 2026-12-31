import { CHATGPT_PLAN_ENV_NAME } from "./chatgpt-signin.js";
import { SECRET_KINDS, type SecretKind } from "./secrets.js";

/** Who a funding source pays: the provider labels cost and quota, and picks which API lists models for API-key sources. */
export const FUNDING_PROVIDERS = ["anthropic", "openai", "bedrock", "foundry", "gateway", "openrouter", "ollama", "synthetic", "google"] as const;
export type FundingProvider = (typeof FUNDING_PROVIDERS)[number];
export const FUNDING_KINDS = ["api_credit", "subscription", "usage_credits", "api_payg"] as const;

/** The harnesses an agent can run on, with the names the Agents page shows. */
export const HARNESSES = [
  { value: "claude", label: "Claude Code" },
  { value: "codex", label: "Codex" },
  { value: "opencode", label: "OpenCode" },
  { value: "antigravity", label: "Antigravity (Google)" },
] as const;
export type Harness = (typeof HARNESSES)[number]["value"];

/** The harnesses that load an agent's skills: Claude Code and OpenCode (BOS-2264). Codex doesn't, so a skill given to a Codex agent does nothing. */
export const SKILL_HARNESSES: readonly string[] = ["claude", "opencode"];
export const harnessLoadsSkills = (value: string) => SKILL_HARNESSES.includes(value);
export const harnessLabel =(value: string) => HARNESSES.find((h) => h.value === value)?.label ?? value;

/** The providers a funding source can pay, with the names the Agents page and Settings show. */
export const PROVIDER_LABELS: Record<FundingProvider, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  bedrock: "Amazon Bedrock",
  foundry: "Microsoft Foundry",
  gateway: "LLM gateway",
  openrouter: "OpenRouter",
  ollama: "Ollama",
  synthetic: "Synthetic",
  google: "Google",
};
export const providerLabel = (value: string) => PROVIDER_LABELS[value as FundingProvider] ?? value;

/** Plain words for a funding source's kind (BOS-3590): how the account charges, never a raw enum value like "api_payg". */
export function fundingKindLabel(kind: string): string {
  switch (kind) {
    case "subscription":
      return "Fixed monthly plan";
    case "api_payg":
      return "Pay as you go";
    case "api_credit":
      return "Monthly credit (pay as you go)";
    case "usage_credits":
      return "Usage credits (pay as you go)";
    default:
      return kind.replace(/_/g, " ");
  }
}

/** How the chosen account charges, in plain words for the form and the agent's row (BOS-3590). */
export const fundingChargeText = (kind: string | null | undefined, provider?: string | null): string | null =>
  !kind ? null : kind === "subscription" ? (provider === "ollama" ? "Fixed monthly plan (its included credit first, then any credit you have bought)." : "Fixed monthly plan (nothing extra per run).") : "Pay as you go (each run is charged to this account).";

/** The same beside the account's name on an agent's row: "Claude Max · fixed monthly plan (nothing extra per run)". */
export const fundingChargeBeside = (kind: string | null | undefined, provider?: string | null): string | null =>
  !kind ? null : kind === "subscription" ? (provider === "ollama" ? "fixed monthly plan (its included credit first, then any credit you have bought)" : "fixed monthly plan (nothing extra per run)") : "pay as you go (each run is charged to this account)";

/**
 * The daily readback (BOS-3545, generalising BOS-3392): what outside figure Boss Man compares each provider's use with once a
 * day. Every provider has a mark, so a new provider fails the typecheck (and `funding-readback.test.ts`) until someone says
 * whether its provider publishes a figure. A source whose mark has no figure is named on its Funding card as having "no
 * outside figure to check against", never silently passed.
 *
 * - `quota-moved`: the account's own stored quota reading (rounded percentages), so the test is "moved at all" (BOS-3392).
 * - `daily-usage`: the provider's own usage for a complete UTC day, in tokens and dollars (Ollama's `/api/usage`).
 * - `total-delta`: the provider's all-time total, read once a day; the day's use is the difference (OpenRouter's key figure).
 *
 * `kinds` limits a figure to some kinds of source (a Claude plan has a quota reading, a Claude API key has none).
 */
export type ReadbackFigure = "quota-moved" | "daily-usage" | "total-delta";
export type ReadbackMark = { figure: ReadbackFigure; kinds: readonly string[] | "all"; what: string; otherwise: string } | { figure: null; why: string };
export const PROVIDER_READBACK: Record<FundingProvider, ReadbackMark> = {
  anthropic: { figure: "quota-moved", kinds: ["subscription"], what: "the account's own quota reading", otherwise: "Anthropic reports API-key usage only to an organisation admin key" },
  openai: { figure: null, why: "OpenAI reports usage only to an organisation admin key" },
  bedrock: { figure: null, why: "Amazon Bedrock reports use in the AWS console, not to the key the runs use" },
  foundry: { figure: null, why: "Microsoft Foundry reports use in the Azure portal, not to the key the runs use" },
  gateway: { figure: null, why: "a gateway passes calls on to other providers and publishes no figure of its own" },
  openrouter: { figure: "total-delta", kinds: "all", what: "OpenRouter's own all-time total, day on day", otherwise: "" },
  ollama: { figure: "daily-usage", kinds: "all", what: "Ollama's own daily usage (tokens and dollars)", otherwise: "" },
  synthetic: { figure: "quota-moved", kinds: ["subscription"], what: "the plan's own weekly credit reading", otherwise: "Synthetic publishes a reading only for a monthly plan" },
  // The runner reads `agy usage` every 10 minutes into the same quota samples, one window per model group (BOS-3379).
  google: { figure: "quota-moved", kinds: ["subscription"], what: "the plan's own allowance reading in Antigravity", otherwise: "Google can only be added as a subscription" },
};

/** The words every source with no figure shows on its Funding card (BOS-3545). */
export const NO_OUTSIDE_FIGURE = "No outside figure to check against";

/** The figure one source is checked against, or why there is none. Unknown providers have none. */
export function readbackFor(provider: string, kind: string): { figure: ReadbackFigure; what: string } | { figure: null; why: string } {
  const mark = PROVIDER_READBACK[provider as FundingProvider] as ReadbackMark | undefined;
  if (!mark) return { figure: null, why: "Boss Man doesn't know this provider's usage figure" };
  if (mark.figure === null) return mark;
  if (mark.kinds !== "all" && !mark.kinds.includes(kind)) return { figure: null, why: mark.otherwise };
  return { figure: mark.figure, what: mark.what };
}

/** Exact figures (dollars, tokens) agree when they are within this share of the larger one. A first value, stated on the card. */
export const READBACK_TOLERANCE = 0.15;

/**
 * Which funding providers can run on each harness; a mismatch would launch an agent that can't work.
 * A Google subscription runs only inside Google's own, unmodified Antigravity tool (`agy`), and that tool
 * runs only on it (BOS-3379; Antigravity terms clause 6: the sign-in may not be used by any other
 * harness, and agy may not be used as a model proxy for another agent loop). So `google` is on no other
 * harness's list, OpenCode's included, and `antigravity` lists nothing else.
 */
export const HARNESS_PROVIDERS: Record<Harness, readonly FundingProvider[]> = {
  claude: ["anthropic", "bedrock", "foundry", "gateway", "openrouter"],
  codex: ["openai", "bedrock", "foundry", "gateway"],
  opencode: FUNDING_PROVIDERS.filter((p) => p !== "google"),
  antigravity: ["google"],
};
export const harnessProviders = (harness: string): readonly string[] => HARNESS_PROVIDERS[harness as Harness] ?? [];

/** The env variables each program reads as its model login (BOS-4794), matching the runner's command-env lists. */
export const HARNESS_LOGINS: Record<string, readonly string[]> = {
  claude: ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "AWS_BEARER_TOKEN_BEDROCK", "ANTHROPIC_FOUNDRY_API_KEY"],
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY", CHATGPT_PLAN_ENV_NAME],
  opencode: ["OPENROUTER_API_KEY", "OLLAMA_API_KEY", "SYNTHETIC_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENCODE_CONFIG_CONTENT"],
  antigravity: [],
};

/** BOS-4861: whether this program reads any of the account's real login variables. */
export function harnessReadsLogin(harness: string, loginEnvs: readonly string[] | null | undefined): boolean {
  const reads = HARNESS_LOGINS[harness] ?? [];
  return (loginEnvs ?? []).some((e) => reads.includes(e));
}

/**
 * BOS-4794/BOS-4861: whether this program reads the login a funding account gives. When the account's real login
 * variables are known (`loginEnvs`), they decide (so an OpenRouter account set up through Claude Code's gateway
 * settings, ANTHROPIC_BASE_URL plus ANTHROPIC_AUTH_TOKEN, stays on Claude Code, while an OPENROUTER_API_KEY moves
 * to OpenCode); otherwise the account's provider and kind decide: a plan signs in to its own login, an API key
 * gives a key. Never provider alone: Claude Code does not read OPENROUTER_API_KEY, and OpenCode does not read a
 * Claude plan's setup-token.
 */
export function harnessReadsAccount(provider: string, kind: string | null | undefined, harness: string, loginEnvs?: readonly string[]): boolean {
  if (!harness || !harnessProviders(harness).includes(provider as FundingProvider)) return false;
  if (provider === "google") return harness === "antigravity";
  // A Claude or ChatGPT plan's sign-in belongs to its own program, whatever else has been granted.
  if (kind === "subscription" && (provider === "anthropic" || provider === "openai")) return harness === (provider === "anthropic" ? "claude" : "codex");
  if (loginEnvs && loginEnvs.length) return harnessReadsLogin(harness, loginEnvs);
  if (provider === "anthropic") return kind && kind !== "subscription" ? harness === "claude" || harness === "opencode" : harness === "claude";
  if (provider === "openai") return kind && kind !== "subscription" ? harness === "codex" || harness === "opencode" : harness === "codex";
  if (provider === "openrouter" || provider === "ollama" || provider === "synthetic") return harness === "opencode";
  // Bedrock, Foundry and a gateway (Anthropic format) are Claude Code's.
  return harness === "claude";
}

/** Why this harness can't run on this provider, in words for the Agents page; null when it can (or either is unset). */
export function harnessProviderProblem(harness: string, provider: string, kind?: string | null): string | null {
  if (!harness || !provider) return null;
  if (harness === "antigravity" && provider !== "google") return `Antigravity (Google) runs only on a Google subscription, so it can't be paid from ${providerLabel(provider)}. Pick a Google subscription.`;
  if (provider === "google" && harness !== "antigravity") return `A Google subscription runs only through Google's own Antigravity tool (Google's terms), so ${harnessLabel(harness)} can't use it. Pick the Antigravity (Google) harness.`;
  // BOS-4794: a Claude or ChatGPT plan's sign-in belongs to its own program, so never suggest OpenCode for it.
  if (kind === "subscription" && (provider === "anthropic" || provider === "openai")) {
    const planOwner = provider === "anthropic" ? "claude" : "codex";
    if (harness !== planOwner) {
      const plan = provider === "anthropic" ? "Claude" : "ChatGPT";
      const alt = harnessProviders(harness).includes(provider as FundingProvider) ? `, or use an ${providerLabel(provider)} API key with ${harnessLabel(harness)}` : "";
      return `${harnessLabel(harness)} can't use a ${plan} plan: its sign-in only works in ${harnessLabel(planOwner)}. Pick ${harnessLabel(planOwner)}${alt}.`;
    }
  }
  if (!harnessProviders(harness).includes(provider)) {
    const allowed = harnessProviders(harness).map(providerLabel);
    return `${harnessLabel(harness)} can't run on ${providerLabel(provider)}.${allowed.length ? ` Use ${allowed.join(", ")}, or choose OpenCode for this provider.` : ""}`;
  }
  return null;
}

/**
 * Google's Antigravity allowance is per model group (BOS-3386, BOS-4098: `agy usage` reports a 5-hour and a
 * weekly window for "Gemini Models", one pair for "Claude and GPT models", and potentially future groups).
 * Maps known models to their group (`gemini` or `partner`); returns null for any unknown or unset model so
 * the scheduler fails safe and holds it against every group's limits rather than running unheld.
 */
export type AntigravityGroup = "gemini" | "partner";
export function antigravityModelGroup(model: string | null | undefined): AntigravityGroup | null {
  if (!model?.trim()) return null;
  const id = model.trim().toLowerCase();
  if (/gemini/.test(id)) return "gemini";
  if (/(?:^|[\s/_-])(?:claude|gpt)/.test(id)) return "partner";
  return null;
}
export const ANTIGRAVITY_GROUP_LABELS: Record<AntigravityGroup, string> = { gemini: "Gemini models", partner: "Claude and GPT models" };
/**
 * A Google subscription never runs past its allowance (BOS-3379 plan: Google's paid AI credits stay off), so its card
 * has no extra-usage choice and the server keeps its hold at "Hold everything at the limit".
 */
export const GOOGLE_NO_CREDITS = "A Google subscription always holds work at its limit: Boss Man never runs Google agents on Google's paid AI credits.";

/** OpenCode names a model with its provider as a prefix (`anthropic/claude-sonnet-4-5`), so drop a
 * leading `<provider>/` before judging the family. Another provider's prefix is left in place. */
const withoutProviderPrefix = (model: string, provider: string) => {
  const id = model.trim().toLowerCase();
  return provider && id.startsWith(`${provider}/`) ? id.slice(provider.length + 1) : id;
};

/** Whether a model ID is a Claude one, as Claude accounts and Claude Code expect. */
export const isClaudeModel = (model: string, provider = "") => {
  const id = withoutProviderPrefix(model, provider);
  return id === "default" || id === "opus" || id === "sonnet" || id === "haiku" || id === "fable" || /^claude[-.]/.test(id);
};

/** The "provider/" prefix OpenCode puts on a model id (`ollama-cloud/kimi-k3.1-pro`), lower-cased, or "". */
const prefixOf = (model: string) => {
  const m = model.trim().toLowerCase().match(/^([a-z0-9-]+)\//);
  return m ? m[1]! : "";
};

/**
 * Ollama Cloud models, as OpenCode and the runner name them (`ollama-cloud/<model>`, credentials page and
 * list-price.ts use the same prefix). They are Ollama's own models, paid for by the Ollama account, so an
 * Ollama funding source serves them just as it serves the models it has pulled (BOS-3526).
 */
const OLLAMA_CLOUD_PREFIX = /^ollama-cloud\//;

/** Whether an Ollama account serves this model: one it has pulled (a bare or `ollama/…` name) or an Ollama Cloud
 * one (`ollama-cloud/…`). The one rule the "Paid from" pick, the server and model_options share (BOS-3526). */
export const isOllamaModel = (model: string) => {
  const id = model.trim().toLowerCase();
  if (!id) return false;
  if (OLLAMA_CLOUD_PREFIX.test(id) || id.startsWith("ollama/")) return true;
  if (id.includes("/")) return false;
  // A bare name is Ollama's unless it is plainly another provider's family (a Claude alias, or a model with a
  // colon tag such as "qwen3:8b" is Ollama's; a dotted Claude name is not).
  return isClaudeModel(model) ? false : true;
};

/**
 * The provider whose account alone can pay for this model by name (BOS-3526), or null when the model is not
 * one provider's alone (a Claude or OpenAI model also runs on a gateway, Bedrock or Foundry, so their reported
 * model list decides). Only an explicit prefix claims a model: `ollama-cloud/…` and `ollama/…` are Ollama's,
 * `synthetic/…` is Synthetic's. A bare name is never claimed here: `gpt-5`, `o3` and the Bedrock ids are
 * OpenAI's or Bedrock's by their own lists, and a bare Ollama name (`qwen3:8b`) is judged by modelFitProblem
 * on an Ollama account, not claimed for Ollama on every other one. This is the one rule the form's "Paid from"
 * pick, the server's validation and model_options share.
 */
export function modelProvider(model: string): FundingProvider | null {
  if (!model.trim()) return null;
  const id = model.trim().toLowerCase();
  if (OLLAMA_CLOUD_PREFIX.test(id) || id.startsWith("ollama/")) return "ollama";
  if (id.startsWith("synthetic/")) return "synthetic";
  return null;
}

/**
 * Why this model can't run on this funding source, or null when nothing rules it out (BOS-477).
 * Anthropic (every Claude account) serves Claude models only, an OpenAI account serves OpenAI
 * models, and Ollama and Synthetic serve their own. Ollama Cloud models (`ollama-cloud/…`) are
 * Ollama's, so an Ollama account serves them too (BOS-3526). Bedrock, Foundry and gateways serve a
 * mix, so their reported model list is the check.
 */
export function modelFitProblem(harness: string, provider: string, model: string): string | null {
  if (!model.trim()) return null;
  const id = model.trim().toLowerCase();
  const bare = withoutProviderPrefix(model, provider);
  const prefix = prefixOf(model);
  const others = harness === "claude" ? "" : " You can also move the agent to a provider that serves this model.";
  if (provider === "anthropic" && (prefix === "ollama" || prefix === "ollama-cloud" || prefix === "synthetic") && !isClaudeModel(model)) return `Anthropic serves Claude models only, so it can't run ${model}. Pick a Claude model, or a provider whose account serves it.${others}`;
  if (provider === "anthropic" && !isClaudeModel(model, provider)) return `Anthropic serves Claude models only, so it can't run ${model}. Pick a Claude model, or a provider whose account serves it.${others}`;
  if (provider === "openai" && !/^(gpt-|o\d|codex|chatgpt)/.test(bare)) return `OpenAI serves OpenAI models only, so it can't run ${model}. Pick an OpenAI model.${others}`;
  // An Ollama account serves the models it has pulled (a bare name or "ollama/…") and its own Ollama Cloud
  // models ("ollama-cloud/…"); another provider's prefix is never served.
  if (provider === "ollama" && !isOllamaModel(model)) return `Ollama serves its own models and Ollama Cloud models, so it can't run ${model}. Pick an Ollama model (a bare name, an "ollama/" or an "ollama-cloud/" one).${others}`;
  if (provider === "synthetic" && !id.startsWith("synthetic/")) return `Synthetic serves its own models, so it can't run ${model}. Pick a model that starts with "synthetic/".${others}`;
  return null;
}

/**
 * Whether this funding source can serve this model at all (BOS-3609): the same rule the Agents page and
 * `modelFitProblem` use. A Claude/Anthropic source serves Claude models only, so a run on any other model
 * must never be booked to it (or switched onto another Claude account). Judged by provider and model only;
 * a source with a reported model list is left to that list at the call site.
 */
export function sourceServesModel(harness: string, source: { provider: string }, model: string): boolean {
  return modelFitProblem(harness, source.provider, model) === null;
}

/**
 * The ways to connect a first agent, as the setup wizard lists them (BOS-2815): fixed by provider, a plan
 * and its API key next to each other, and nothing favoured. Each row opens its own short steps.
 * `from` names the funding.ts entry it is (the provider, plus the plan kind), so the list follows the
 * providers the server can pay; "other" is one row for Bedrock, Foundry and gateways, whose keys are
 * several values and so are set in Settings > Secrets (funding.ts says how).
 */
export type ConnectOption = {
  id: string;
  name: string;
  /** What it costs, in a few words. */
  cost: string;
  /** What the owner needs to hand: a browser, or one command on their own computer. */
  needs: "browser" | "command";
  kind: "subscription" | "api_payg";
  provider: FundingProvider;
  /** The secret kind and the variable an agent reads, when the wizard saves the value itself; null for "other". */
  secret: { kind: SecretKind; envName: string } | null;
  /** The harness its agents run on, so the runner reports the right models. */
  harness: Harness;
  /** The model the setup wizard sets on the CEO for this account, one the account serves; null means the program's own default. */
  model: string | null;
  /** Why this row can't be picked yet, in plain words; absent when it can be. */
  notAvailable?: string;
  /** The value's expected start, for the plain error under the box; null when Boss Man can't tell. */
  valueStarts: string | null;
  /** Steps on the provider's own website (BOS-5078): the address to open, one action per line, and how they were checked. */
  steps: { site: string; url: string; actions: readonly string[]; spendingLimit: boolean; checkedLine: string } | null;
  /** What using this account costs beyond any included amount, in plain words; shown under its steps. */
  billingNote?: string;
  /** The command path: where the tool is installed from, and the command that prints the value. */
  command: { install: { mac: string; windows: string }; installUrl: string; run: string; makeUrl: string; checked: string; note: string } | null;
  /** A plan signed in to in its own tool, where the wizard saves nothing: what to do (install, sign in), and where. */
  signIn: { tool: string; installUrl: string; noInstall?: boolean; needsFence?: boolean; site: string; url: string; checked: string | null; note: string } | null;
  /** Where the website explains it. */
  guide: string;
};

const INSTALL = { mac: "curl -fsSL https://claude.ai/install.sh | bash", windows: "irm https://claude.ai/install.ps1 | iex" };

/**
 * BOS-5078: the values an "Other API provider" account is set up with under Settings → Secrets (Add → Other).
 * The names are the ones the runner reads (`apps/runner/src/claude-auth.ts`) and the Funding help lists; a test
 * keeps all three in step.
 */
export const OTHER_PROVIDER_INTRO = "These need more than one value, so you set them up in Settings instead of here.";
export const OTHER_PROVIDER_STEPS = [
  "Go to Settings → Secrets, choose Other under Add, and add each value below under exactly this name.",
  "Go to Settings → Funding and add a funding source for the provider.",
  'Come back to the "What pays for the CEO" step and choose it.',
] as const;
export const OTHER_PROVIDER_VALUES = [
  {
    provider: "Amazon Bedrock",
    values: [
      { name: "CLAUDE_CODE_USE_BEDROCK", value: "1" },
      { name: "AWS_REGION", value: "your region" },
      { name: "AWS_BEARER_TOKEN_BEDROCK", value: "your Bedrock API key" },
    ],
  },
  {
    provider: "Microsoft Foundry",
    values: [
      { name: "CLAUDE_CODE_USE_FOUNDRY", value: "1" },
      { name: "ANTHROPIC_FOUNDRY_RESOURCE", value: "your resource's name" },
      { name: "ANTHROPIC_FOUNDRY_API_KEY", value: "its key" },
    ],
  },
  {
    provider: "LLM gateway",
    values: [
      { name: "ANTHROPIC_BASE_URL", value: "the gateway's address" },
      { name: "ANTHROPIC_AUTH_TOKEN", value: "its key" },
    ],
    note: " It must serve Claude models.",
  },
] as const;

export const CONNECT_OPTIONS: readonly ConnectOption[] = [
  {
    id: "claude-plan",
    name: "Claude Pro or Max plan",
    cost: "Fixed monthly",
    needs: "command",
    kind: "subscription",
    provider: "anthropic",
    secret: { kind: "claude_oauth_token", envName: "CLAUDE_CODE_OAUTH_TOKEN" },
    harness: "claude",
    model: null,
    valueStarts: "sk-ant-oat01-",
    steps: null,
    command: { install: INSTALL, installUrl: "https://code.claude.com/docs/en/setup", run: "claude setup-token", makeUrl: "https://code.claude.com/docs/en/authentication#generate-a-long-lived-token", checked: "28 December 2026", note: "Claude Code's setup and authentication pages; the command has not been run for this wizard." },
    signIn: null,
    guide: "connect-a-claude-account",
  },
  {
    id: "anthropic-key",
    name: "Anthropic API key",
    cost: "Pay as you go",
    needs: "browser",
    kind: "api_payg",
    provider: "anthropic",
    secret: { kind: "anthropic_api_key", envName: "ANTHROPIC_API_KEY" },
    harness: "claude",
    model: null,
    valueStarts: "sk-ant-api",
    steps: {
      site: "platform.claude.com",
      url: "https://platform.claude.com/settings/keys",
      actions: ["Go to Billing and buy some credit.", "Go to Spend limits and set the most you want to spend in a month.", "Go to API keys and press Create key."],
      spendingLimit: false,
      checkedLine: "Checked against Anthropic's help pages on 27 November 2026, but not in a signed-in account. The page may look different.",
    },
    command: null,
    signIn: null,
    guide: "connect-a-claude-account",
  },
  {
    id: "chatgpt-plan",
    name: "ChatGPT plan",
    cost: "Fixed monthly",
    needs: "browser",
    kind: "subscription",
    provider: "openai",
    secret: null,
    harness: "codex",
    model: null,
    valueStarts: null,
    steps: null,
    command: null,
    signIn: {
      tool: "ChatGPT",
      installUrl: "https://chatgpt.com/",
      noInstall: true,
      needsFence: true,
      site: "tick \"Agents may use my ChatGPT plan when I'm not here\", press Continue with ChatGPT, approve in your browser, and paste back the address of the page that didn't load",
      url: "https://chatgpt.com/",
      checked: null,
      note: "Boss Man keeps and renews your sign-in only on the runner; nothing is pasted into Secrets.",
    },
    guide: "agents-and-models",
  },
  {
    id: "openai-key",
    name: "OpenAI API key",
    cost: "Pay as you go",
    needs: "browser",
    kind: "api_payg",
    provider: "openai",
    secret: { kind: "openai_api_key", envName: "OPENAI_API_KEY" },
    harness: "codex",
    model: null,
    valueStarts: "sk-",
    steps: {
      site: "platform.openai.com",
      url: "https://platform.openai.com/api-keys",
      actions: ["Go to Billing and add some credit.", "Go to API keys and press Create new secret key."],
      spendingLimit: true,
      checkedLine: "We haven't walked through these steps in a signed-in account yet, so OpenAI's page may look different. The key you need is the one it calls an API key.",
    },
    command: null,
    signIn: null,
    guide: "agents-and-models",
  },
  {
    // BOS-4796: an API key is Ollama's documented route and the one OpenCode already reads, so a plan is saved
    // as a subscription with the same OLLAMA_API_KEY variable as the pay-as-you-go row.
    id: "ollama-plan",
    name: "Ollama Cloud plan",
    cost: "Fixed monthly",
    needs: "browser",
    kind: "subscription",
    provider: "ollama",
    secret: { kind: "generic", envName: "OLLAMA_API_KEY" },
    harness: "opencode",
    model: "ollama-cloud/kimi-k3.1-pro",
    valueStarts: null,
    steps: {
      site: "ollama.com",
      url: "https://ollama.com/settings/keys",
      actions: ["On ollama.com, open Settings, then Keys, and press Create key."],
      spendingLimit: true,
      checkedLine: "We haven't walked through these steps in a signed-in account yet, so Ollama's page may look different. The key you need is the one it calls an API key.",
    },
    billingNote: "Your plan's included credit is used first. After that, Ollama uses any credit you have bought, which is real money.",
    command: null,
    signIn: null,
    guide: "agents-and-models",
  },
  {
    id: "ollama-key",
    name: "Ollama Cloud API key",
    cost: "Pay as you go",
    needs: "browser",
    kind: "api_payg",
    provider: "ollama",
    secret: { kind: "generic", envName: "OLLAMA_API_KEY" },
    harness: "opencode",
    model: "ollama-cloud/kimi-k3.1-pro",
    valueStarts: null,
    steps: {
      site: "ollama.com",
      url: "https://ollama.com/settings/keys",
      actions: ["On ollama.com, open Settings, then Keys, and press Create key."],
      spendingLimit: true,
      checkedLine: "We haven't walked through these steps in a signed-in account yet, so Ollama's page may look different. The key you need is the one it calls an API key.",
    },
    command: null,
    signIn: null,
    guide: "agents-and-models",
  },
  {
    id: "synthetic",
    name: "Synthetic",
    cost: "Pay as you go, or a fixed monthly plan",
    needs: "browser",
    kind: "api_payg",
    provider: "synthetic",
    secret: { kind: "generic", envName: "SYNTHETIC_API_KEY" },
    harness: "opencode",
    model: "synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017",
    valueStarts: null,
    steps: {
      site: "synthetic.new",
      url: "https://synthetic.new/",
      actions: ["Go to API keys and press Create key."],
      spendingLimit: true,
      checkedLine: "We haven't walked through these steps in a signed-in account yet, so Synthetic's page may look different. The key you need is the one it calls an API key.",
    },
    command: null,
    signIn: null,
    guide: "agents-and-models",
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    cost: "Pay as you go",
    needs: "browser",
    kind: "api_payg",
    provider: "openrouter",
    secret: { kind: "generic", envName: "OPENROUTER_API_KEY" },
    // OpenCode is the right harness here: its key is OPENROUTER_API_KEY, which only OpenCode reads (the runner's
    // model-login list and the server's probe list); Claude Code has no OpenRouter login in the runner.
    harness: "opencode",
    model: "openrouter/anthropic/claude-sonnet-4",
    valueStarts: null,
    steps: {
      site: "openrouter.ai",
      url: "https://openrouter.ai/keys",
      actions: ["Go to Credits and add some credit.", "Go to Keys and press Create key."],
      spendingLimit: true,
      checkedLine: "We haven't walked through these steps in a signed-in account yet, so OpenRouter's page may look different. The key you need is the one it calls an API key.",
    },
    command: null,
    signIn: null,
    guide: "agents-and-models",
  },
  {
    // BOS-3379: the one route Google's Antigravity terms allow. Nothing is pasted or saved: the owner signs in to
    // Google's own agy tool on the runner from Settings → Funding, and the sign-in stays in agy's own file there.
    id: "google-plan",
    // Short like the other plan rows: a longer name wraps at 390 px and makes this row taller than the rest.
    name: "Google AI plan",
    cost: "Fixed monthly",
    needs: "browser",
    kind: "subscription",
    provider: "google",
    secret: null,
    harness: "antigravity",
    model: null,
    valueStarts: null,
    steps: null,
    command: null,
    signIn: {
      tool: "Antigravity (Google's agy)",
      installUrl: "https://antigravity.google/",
      site: "Go to Settings → Funding, find Google on the list and press Sign in to Google",
      url: "https://antigravity.google/",
      checked: "not yet confirmed",
      note: "You don't need to install anything. Your sign-in is kept on the runner and is never sent to the Boss Man server. Not yet confirmed in a real Google account.",
    },
    guide: "agents-and-models",
  },
  {
    id: "other",
    name: "Other API provider",
    cost: "Pay as you go",
    needs: "browser",
    kind: "api_payg",
    provider: "gateway",
    secret: null,
    harness: "claude",
    model: null,
    valueStarts: null,
    steps: null,
    command: null,
    signIn: null,
    guide: "agents-and-models",
  },
];

/** BOS-4861: which provider a login variable belongs to, for reading a keyless account's real login from grants. */
export const LOGIN_ENV_PROVIDERS: Record<string, string> = {
  CLAUDE_CODE_OAUTH_TOKEN: "anthropic",
  ANTHROPIC_API_KEY: "anthropic",
  OPENAI_API_KEY: "openai",
  CODEX_API_KEY: "openai",
  AWS_BEARER_TOKEN_BEDROCK: "bedrock",
  ANTHROPIC_FOUNDRY_API_KEY: "foundry",
  ANTHROPIC_AUTH_TOKEN: "gateway",
  ANTHROPIC_BASE_URL: "gateway",
  OPENCODE_CONFIG_CONTENT: "gateway",
  ...Object.fromEntries(CONNECT_OPTIONS.filter((o) => o.secret).map((o) => [o.secret!.envName, o.provider])),
};

/**
 * BOS-4861: the env variable names a funding account really gives this company as its login. An account with its own
 * stored secret gets that secret's company-wide grants; a keyless account gets the company's grants for its provider
 * (including Claude Code's ANTHROPIC_AUTH_TOKEN gateway login for OpenRouter). Deploy-target grants are left out:
 * they are not a login for the company's runs.
 */
export function accountLoginEnvs(
  source: { secretId?: string | null; provider: string },
  grants: ReadonlyArray<{ secretId?: string | null; envName: string; deployTargetId?: string | null }>,
): string[] {
  const live = grants.filter((g) => !g.deployTargetId);
  if (source.secretId) return [...new Set(live.filter((g) => g.secretId === source.secretId).map((g) => g.envName))];
  return [
    ...new Set(
      live
        .map((g) => g.envName)
        .filter(
          (e) =>
            LOGIN_ENV_PROVIDERS[e] === source.provider ||
            e === "OPENCODE_CONFIG_CONTENT" ||
            ((source.provider === "gateway" || source.provider === "openrouter") && (e === "ANTHROPIC_AUTH_TOKEN" || e === "ANTHROPIC_BASE_URL")),
        ),
    ),
  ];
}

/** BOS-4794/BOS-4861: the program to save with an account chosen outside the connect rows: keep the current program
 * only when it reads the login this account really gives, else a program that does, else the connect row's program
 * for it. `kind` is the funding source's kind (a subscription plan or an API key); `loginEnvs` are the account's
 * real login variables when known (otherwise the provider and kind decide). */
export function harnessForProvider(provider: string, currentHarness?: string | null, kind?: string | null, loginEnvs?: readonly string[]): Harness {
  if (currentHarness && harnessReadsAccount(provider, kind, currentHarness, loginEnvs)) return currentHarness as Harness;
  const row =
    CONNECT_OPTIONS.find((o) => o.provider === provider && !o.notAvailable && o.id !== "other") ??
    CONNECT_OPTIONS.find((o) => o.provider === provider && o.id !== "other") ??
    CONNECT_OPTIONS.find((o) => o.provider === provider);
  if (loginEnvs && loginEnvs.length) {
    if (row && harnessReadsAccount(provider, kind, row.harness, loginEnvs)) return row.harness;
    const reads = HARNESSES.map((h) => h.value).find((h) => harnessReadsAccount(provider, kind, h, loginEnvs));
    if (reads) return reads;
  }
  if (row) return row.harness;
  if (provider === "bedrock" || provider === "foundry" || provider === "gateway") return "claude";
  return "opencode";
}

/** BOS-4794: the model to save with an account chosen outside the connect rows: keep the current model when the
 * program stays the same and it serves this provider, else the connect row's model for that program (null means
 * the program's own default). */
export function modelForProvider(provider: string, harness: string, currentModel?: string | null, currentHarness?: string | null): string | null {
  if (harness === currentHarness && currentModel && (modelProvider(currentModel) ?? provider) === provider && modelFitProblem(harness, provider, currentModel) === null) return currentModel;
  const row = CONNECT_OPTIONS.find((o) => o.provider === provider && !o.notAvailable && o.id !== "other" && o.harness === harness);
  return row?.model ?? null;
}

/** Whether a connect row can be picked and saved in the wizard; false while its sign-in can't reach an agent yet. */
export const connectAvailable = (o: ConnectOption): boolean => !o.notAvailable;

/** The env variables the connect step can save: a plan's or key's own, and the others (each harness has a key it starts on). */
export const CONNECT_ENV_NAMES: readonly string[] = CONNECT_OPTIONS.flatMap((o) => (o.secret ? [o.secret.envName] : []));

/** The options whose secret is saved from the connect step. */
export const connectSaves = (o: ConnectOption): o is ConnectOption & { secret: NonNullable<ConnectOption["secret"]> } => o.secret !== null;

/**
 * An option with no value to paste, whose steps are already there, is not connected from this page: it is signed in
 * to in its own tool, and Boss Man is set up for it under Settings (BOS-2815). Only "Other API provider" is left,
 * whose keys are several values.
 */
export const connectSetsUpElsewhere = (o: ConnectOption): boolean => !connectSaves(o) && (o.signIn !== null || o.steps !== null);

/** A listed secret kind must be one the server stores, or its save must be refused before anything is written. */
for (const o of CONNECT_OPTIONS) if (o.secret && !SECRET_KINDS.includes(o.secret.kind)) throw new Error(`${o.id} names a secret kind the server doesn't have: ${o.secret.kind}`);

/** "sk-ant-api", not "sk-", in a sentence. */
const shownStart = (prefix: string) => prefix.replace(/-$/, "");

/**
 * Why a setup token or API key can't be saved, as the connect step says it (BOS-2815): what the value
 * looks like and what to do about it, not "Expected the value to start with". Null when nothing is wrong.
 */
export function connectValueProblem(option: ConnectOption, value: string): string | null {
  const v = value.replace(/\s+/g, "");
  if (!v) return "The box is empty. Paste the key here.";
  if (option.id === "claude-plan") {
    if (v.startsWith("sk-ant-api")) return "That's an API key, not a setup token. Go back and choose Anthropic API key, or run the command again for a setup token.";
    if (!v.startsWith("sk-ant-oat01-")) return 'That isn\'t a setup token: one starts with "sk-ant-oat01-". Copy the whole line the command printed and paste it again.';
    return null;
  }
  if (option.id === "anthropic-key") {
    if (v.startsWith("sk-ant-oat01-")) return "That's a setup token, not an API key. Go back and choose your Claude plan, or create an API key in the Console.";
    if (!v.startsWith("sk-ant-api")) return 'That isn\'t an Anthropic API key: one starts with "sk-ant-api". Copy the whole key from the Console and paste it again.';
    return null;
  }
  if (option.id === "openai-key") {
    if (!v.startsWith("sk-")) return 'That isn\'t an OpenAI API key: one starts with "sk-". Copy the whole key and paste it again.';
    return null;
  }
  return null;
}

/** The value's expected start, as the error names it, for the hint under the box. */
export function connectValueHint(option: ConnectOption): string | null {
  return option.secret && option.valueStarts ? `${option.secret.kind === "claude_oauth_token" ? "The token" : "The key"} starts with "${shownStart(option.valueStarts)}".` : null;
}

/**
 * What a new Synthetic subscription does once its weekly allowance is used (BOS-3424). Synthetic tracks use by
 * its weekly credits, and the account may carry paid top-up credit, so a Synthetic plan carries on past 100% by
 * default: `urgent` holds routine work at the hold level, keeps chats and reviews running and spends top-up
 * credit on urgent tickets. The owner can choose "pause" or "all" on the Funding page. Other plans keep the
 * server's own default (pause). Null when the kind is not a Synthetic plan.
 */
export function defaultQuotaOverage(kind: string, provider: string): "pause" | "urgent" | "all" | null {
  return kind === "subscription" && provider === "synthetic" ? "urgent" : null;
}

/** A subscription is a Claude, ChatGPT, Ollama Cloud, Synthetic or Google AI plan, so only those providers can have one. */
export function fundingComboError(kind: string, provider: string): string | null {
  if (kind === "subscription" && provider !== "anthropic" && provider !== "openai" && provider !== "ollama" && provider !== "synthetic" && provider !== "google") return "A subscription can only be Anthropic (Claude Pro/Max), OpenAI (ChatGPT plan), Ollama (Ollama Cloud plan), Synthetic (standard plan) or Google (Google AI plan, through Antigravity). Use an API kind for this provider.";
  // BOS-3379: Google is reached only through a signed-in agy on the runner; there is no Google API key route here.
  if (provider === "google" && kind !== "subscription") return "Google can only be added as a subscription: agents run on it through Google's own Antigravity tool, signed in on the runner.";
  return null;
}

/** A funding source as the automatic "paid from" pick needs it: who it pays, and which models it can run. */
export type FundingFit = {
  id: string;
  name: string;
  kind: string;
  provider: string;
  /** Position in the owner's ordered accounts (1 = first, BOS-383); null when not in the list. */
  fallbackRank?: number | null;
  /** Whether this source is the runner's reported models' own account (it may pay for any model of its provider). */
  accountsForModels?: boolean;
  /** The models an API key has listed; undefined or empty when the list isn't known, so the fit can't be judged here. */
  models?: string[];
};

/**
 * The funding sources that can pay for this model (BOS-3335), in the order the owner would pick them.
 * The rule is the same one validateModelConfig and modelFitProblem use (BOS-477): a source whose provider
 * serves the model (Anthropic → Claude, Synthetic → its own, and so on), or a source whose reported model
 * list has it (a gateway, Bedrock, Foundry, a Kinetic key). The current source comes first when it fits,
 * then the runner's reported-model account, then a subscription (a plan, no extra cost) by account order,
 * then the rest by name. Empty means no source can pay for this model.
 */
export function fitsFundingSources(harness: string, model: string, sources: readonly FundingFit[], currentId?: string | null): FundingFit[] {
  // A blank model is the harness's own default: the agent runs on whichever model its harness picks, so any
  // account that can run the harness can pay for it (BOS-3586). This is why a Default hire is never left unpaid.
  if (!model.trim()) {
    const blankFits = sources.filter((s) => !harnessProviderProblem(harness, s.provider, s.kind));
    const order = (s: FundingFit) => (s.id === currentId ? 0 : s.accountsForModels ? 1 : s.kind === "subscription" ? 2 : 3);
    return [...blankFits].sort((a, b) => order(a) - order(b) || (a.fallbackRank ?? 99) - (b.fallbackRank ?? 99) || a.name.localeCompare(b.name));
  }
  // A model an "ollama-cloud/" prefix names is Ollama Cloud's: only an Ollama account can pay for it, never
  // another source whose list happens to match or a fallback (BOS-3526). The same rule modelFitProblem uses.
  const owner = modelProvider(model);
  const fits = (s: FundingFit) => {
    // A source whose provider the harness can't run on never pays for it, whatever model it lists (BOS-3586).
    // BOS-4794: a plan the program can't use is skipped too, so an auto-pick never saves a mismatch.
    if (harnessProviderProblem(harness, s.provider, s.kind)) return false;
    if (owner) return s.provider === owner && modelFitProblem(harness, s.provider, model) === null;
    const listed = s.models ?? [];
    // A known model list judges it: the model must be on it (Infinite mode is offered on top, BOS-279).
    if (listed.length) return listed.includes(model) || (s.provider === "synthetic" && isInfiniteModel(model));
    // No list to judge by: the provider's own rule (modelFitProblem) decides a bare ID.
    return modelFitProblem(harness, s.provider, model) === null;
  };
  const ranked = sources.filter(fits);
  const order = (s: FundingFit) => (s.id === currentId ? 0 : s.accountsForModels ? 1 : s.kind === "subscription" ? 2 : 3);
  return [...ranked].sort((a, b) => order(a) - order(b) || (a.fallbackRank ?? 99) - (b.fallbackRank ?? 99) || a.name.localeCompare(b.name));
}

/**
 * Harnesses whose blank model is a fixed default that one provider's plan pays for. OpenCode's default model
 * follows its own config and logged-in provider rather than a single plan, so a blank-model OpenCode agent is
 * never linked automatically (BOS-3586 review); its owner picks the account.
 */
const AUTO_LINK_DEFAULT_HARNESSES: readonly string[] = ["claude", "codex", "antigravity"];

/**
 * The subscription that pays for an agent on `harness` (a blank model is its default), in the owner's pick
 * order, or null when no subscription can run it (BOS-3586). Deliberately narrow: only a subscription is
 * picked automatically, never a pay-as-you-go account nobody chose (BOS-3335's confirm).
 */
export function fittingSubscriptionFor<T extends { id: string; name: string; kind: string; provider: string; fallbackRank?: number | null }>(
  harness: string,
  rows: readonly T[],
  model = "",
): T | null {
  if (!model.trim() && !AUTO_LINK_DEFAULT_HARNESSES.includes(harness)) return null;
  const fits: FundingFit[] = rows
    .filter((s) => s.kind === "subscription")
    .map((s) => ({ id: s.id, name: s.name, kind: s.kind, provider: s.provider, fallbackRank: s.fallbackRank, accountsForModels: true }));
  const pick = fitsFundingSources(harness, model, fits, null)[0];
  return pick ? rows.find((s) => s.id === pick.id) ?? null : null;
}

/**
 * The line under "Paid from" on a form (BOS-3335): the only source, the changed one, or that none fits.
 * Plain words, no company names; `picked` is the source it would use now, `before` the source already set.
 */
export function fundingPickLine(fits: readonly FundingFit[], picked: FundingFit | null, before: FundingFit | null, model: string): string {
  // A blank model is the harness's default, not "no model": say which account pays for it, or that none can.
  const forWhat = model.trim() ? "this model" : "this agent's default model";
  if (!fits.length) return `No funding source can pay for ${forWhat}. Add one in Settings → Funding, or pick another model.`;
  if (!picked) return "";
  if (before && before.id === picked.id) return fits.length === 1 ? `Paid from: ${picked.name}, the only source for ${forWhat}.` : `Paid from: ${picked.name}.`;
  if (before) return `Paid from changed: ${before.name} → ${picked.name}.`;
  return fits.length === 1 ? `Paid from: ${picked.name}, the only source for ${forWhat}.` : `Paid from: ${picked.name}.`;
}

/** Whether moving to this source goes from a subscription (a plan) to a pay-as-you-go one (API credit), which the owner must confirm (BOS-3335). */
export const movesToPayAsYouGo = (before: FundingFit | null, after: FundingFit | null): boolean => before?.kind === "subscription" && after?.kind !== "subscription" && !!after;

/**
 * Synthetic's Infinite mode (BOS-279, Big plan): the model alias `infinite:small:vision` doesn't spend the
 * plan's credits but is slow and needs streaming. Agents on a model whose last path part starts
 * `infinite:` run in the background: no quota hold, their own run limit, a longer quiet-run limit, and no
 * usage estimate. Matched on the model id alone, so it holds however OpenCode spells the provider
 * (`synthetic/infinite:...`, `hf/infinite:...`).
 */
export const INFINITE_MODEL = "infinite:small:vision";
export function isInfiniteModel(model: string | null | undefined): boolean {
  if (!model) return false;
  const id = model.trim().slice(model.lastIndexOf("/") + 1);
  return id.toLowerCase().startsWith("infinite:");
}

/** The same model, named as OpenCode launches it on the infinite provider (runner: session-manager.ts). */
export const infiniteLaunchModel = (model: string) => `hf/${model.slice(model.lastIndexOf("/") + 1)}`;

/** The model picker's entry for Infinite mode, offered to OpenCode agents paid from a Synthetic plan. */
export const INFINITE_MODEL_CHOICE = {
  value: `synthetic/${INFINITE_MODEL}`,
  name: "Infinite mode — free, slow (Synthetic Big plan)",
  description: "Doesn't spend the plan's credits, so it never waits for the quota. Much slower. Runs in the background slots, not the normal ones.",
} as const;
