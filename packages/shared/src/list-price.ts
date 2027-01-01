// The second source for a run's cost (BOS-1866): what its own tokens cost at the model's published list price.
// The cost Boss Man records comes from the agent tool's own counter; if that counter is read wrongly (BOS-1857: a
// resumed session recorded its whole earlier cost again, about 8x too high) no test written on the same belief would
// notice. This table does not use that counter, so a run whose two figures disagree widely is flagged.
//
// Prices are US dollars per million tokens, Anthropic's first-party list prices. A bare alias ("opus") could be any
// recent version of that family, so it carries a range, and the check only flags a figure outside the whole range.
// Update this table when a model's price changes; a model missing from it is skipped (never flagged) and named.
//
// Fable (BOS-3208): Fable 5.2 is $8/$40 and Fable 5.1 is $10/$50 (platform.claude.com/docs/en/about-claude/pricing,
// read 1 Dec 2026). The family alias carries both as a range, so a run that really ran 5.1 is not flagged, while a
// recorded figure of 0.2x to 0.5x of the $10/$50 row is still caught.

export type PriceRange = { lo: number; hi: number };
export type ListPrice = { input: PriceRange; output: PriceRange; cacheRead?: PriceRange; cacheWrite?: PriceRange };

/**
 * BOS-3485: a price Boss Man read from the provider's own published source (apps/server model-prices.ts), in US dollars
 * per million tokens, as one figure per side. The server reads the row for a run's provider and model and passes it to
 * the functions below as `fetched`; it wins over the built-in table, which stays as the fallback for a host that cannot
 * reach the internet. A price for one provider is never used for another (OpenRouter lists kimi-k3.1-pro at $0.25 in
 * where Ollama's own page says $2).
 */
export type FetchedPriceRow = { input: number; output: number; cacheRead: number | null; cacheWrite: number | null };

export function fetchedListPrice(row: FetchedPriceRow | null | undefined): ListPrice | null {
  if (!row) return null;
  return {
    input: p(row.input),
    output: p(row.output),
    ...(row.cacheRead !== null ? { cacheRead: p(row.cacheRead) } : {}),
    ...(row.cacheWrite !== null ? { cacheWrite: p(row.cacheWrite) } : {}),
  };
}

const p = (lo: number, hi = lo): PriceRange => ({ lo, hi });

/** First match wins, so specific versions come before the family's alias. Matched on the model id after any "provider/" prefix. */
const PRICES: Array<{ match: RegExp; price: ListPrice }> = [
  { match: /fable-5-1/, price: { input: p(10), output: p(50) } },
  { match: /fable-5-2|fable-5(?![0-9.-])/, price: { input: p(8), output: p(40) } },
  { match: /fable/, price: { input: p(8, 10), output: p(40, 50) } },
  { match: /opus-5-5|opus-5\.5/, price: { input: p(4), output: p(20) } },
  { match: /opus-(5|4-[5-9]|4\.[5-9])(?![0-9])/, price: { input: p(5), output: p(25) } },
  { match: /opus-4(-1)?(?![0-9.-])|opus-4-1|opus-4\.1|opus-4-20/, price: { input: p(15), output: p(75) } },
  { match: /^opus/, price: { input: p(4, 5), output: p(20, 25) } },
  { match: /sonnet-5/, price: { input: p(2), output: p(10) } },
  { match: /sonnet-(4|3-7|3\.7)/, price: { input: p(3), output: p(15) } },
  { match: /^sonnet/, price: { input: p(2, 3), output: p(10, 15) } },
  { match: /haiku-5/, price: { input: p(0.1, 0.5), output: p(0.5, 2.5) } }, // the higher figure applies to prompts over 100K tokens
  { match: /haiku-4/, price: { input: p(1), output: p(5) } },
  { match: /^haiku/, price: { input: p(0.1, 1), output: p(0.5, 5) } },
];

/**
 * Ollama Cloud's published prices (BOS-3377): ollama.com/pricing, "Model pricing", read 2 Dec 2026 and re-read
 * 7 Dec 2026 for glm-5.4 (BOS-3970). Every cloud model
 * is pay-as-you-go per million tokens with no first-party Anthropic-style cache multipliers: cached input has its own
 * per-model price and there is no published cache-write price. The Ollama plan (Pro, $20 a month) only includes a
 * dollar allowance of usage credits ($60), so a run's real cost is its tokens at these prices. The last update is cited
 * beside the help text on the Funding card; a model added at Ollama after this date is not here and is named as unpriced
 * rather than guessed (BOS-3208).
 */
export const OLLAMA_PRICE_SOURCE =
  "ollama.com/pricing, read 7 Dec 2026 (off-peak not used: a run's time is not recorded per turn)";
/** The day the built-in figures for a provider were last read from its page. */
export const builtInReadOn = (provider: string): string => (provider === "ollama" ? "7 Dec 2026" : "1 Dec 2026");
const OLLAMA_PRICES: Array<{ match: RegExp; price: ListPrice }> = [
  { match: /^beam$/, price: { input: p(0.125), output: p(0.4), cacheRead: p(0.015) } },
  { match: /^clef$/, price: { input: p(0.24), output: p(0.24) } },
  { match: /^deepseek-v4\.1-flash$/, price: { input: p(0.3), output: p(1.2), cacheRead: p(0.006) } },
  { match: /^deepseek-v4-pro$/, price: { input: p(1.32), output: p(3.96), cacheRead: p(0.044) } },
  { match: /^gemma4$/, price: { input: p(0.14), output: p(0.4), cacheRead: p(0.05) } },
  { match: /^glm-5\.4$/, price: { input: p(1.4), output: p(4.4), cacheRead: p(0.26) } },
  { match: /^glm-5\.3$/, price: { input: p(1.4), output: p(4.4), cacheRead: p(0.26) } },
  { match: /^glm-5\.3-flash$/, price: { input: p(0.15), output: p(0.5), cacheRead: p(0.03) } },
  { match: /^glm-5\.2$/, price: { input: p(1.4), output: p(4.4), cacheRead: p(0.26) } },
  { match: /^gpt-oss:120b$/, price: { input: p(0.15), output: p(0.6), cacheRead: p(0.014) } },
  { match: /^gpt-oss:20b$/, price: { input: p(0.07), output: p(0.3), cacheRead: p(0.035) } },
  { match: /^hy4$/, price: { input: p(0.834), output: p(2.501), cacheRead: p(0.042) } },
  { match: /^inkling-2-small$/, price: { input: p(0.3), output: p(1), cacheRead: p(0.03) } },
  { match: /^kimi-k3\.1-pro$/, price: { input: p(2), output: p(10), cacheRead: p(0.2) } },
  { match: /^kimi-k3$/, price: { input: p(3), output: p(15), cacheRead: p(0.3) } },
  { match: /^kimi-k2\.7-code$/, price: { input: p(0.95), output: p(4), cacheRead: p(0.19) } },
  { match: /^kimi-k2\.6$/, price: { input: p(0.95), output: p(4), cacheRead: p(0.16) } },
  { match: /^mimo-v2\.6-flash$/, price: { input: p(0.14), output: p(0.28), cacheRead: p(0.0028) } },
  { match: /^mimo-v2\.6-pro$/, price: { input: p(0.435), output: p(0.87), cacheRead: p(0.0036) } },
  { match: /^minimax-m3\.1-flash$/, price: { input: p(0.15), output: p(0.6), cacheRead: p(0.015) } },
  { match: /^minimax-m3$/, price: { input: p(0.6), output: p(2.4), cacheRead: p(0.12) } },
  { match: /^mistral-large-4$/, price: { input: p(0.7), output: p(2.1), cacheRead: p(0.07) } },
  { match: /^muse-spark-open$/, price: { input: p(1.25), output: p(4.25), cacheRead: p(0.15) } },
  { match: /^nemotron-3-super$/, price: { input: p(0.015), output: p(0.6), cacheRead: p(0.015) } },
  { match: /^nemotron-3-ultra$/, price: { input: p(0.1), output: p(3), cacheRead: p(0.1) } },
];

/** Cache reads cost 0.025x to 0.1x the input price by model, and cache writes 1.25x (5-minute) to 2x (1-hour). */
const CACHE_READ = { lo: 0.025, hi: 0.1 };
const CACHE_WRITE = { lo: 1.25, hi: 2 };

/** A recorded figure may be this many times the highest expected, or this fraction of the lowest, before it is out of band. */
export const COST_BAND_FACTOR = 2;
/** Below this the two figures are not compared: a few cents of rounding or short-run overhead is not a wrong figure. */
export const COST_BAND_MIN_MICROS = 50_000;

/** The monthly reconciliation's band (BOS-3207): recorded over token-priced outside 0.4 to 1.5 is flagged. */
export const RECONCILE_BAND = { lo: 0.4, hi: 1.5 } as const;

export function listPriceFor(model: string | null | undefined): ListPrice | null {
  if (!model) return null;
  const id = model.trim().toLowerCase();
  const bare = id.slice(id.lastIndexOf("/") + 1).replace(/^claude[-.]/, "").replace(/\[.*\]$/, "");
  for (const row of PRICES) if (row.match.test(bare)) return row.price;
  return null;
}

/**
 * Whether a model is Ollama Cloud's (BOS-3377): the source is Ollama, or the model is launched as "ollama/<name>" or
 * "ollama-cloud/<name>". The owner's own agents launch Ollama Cloud models as "ollama-cloud/<model>" (Credentials.tsx),
 * which is the name Freddy's runs carry; the server also sees a null provider from the runner, so this prefix is the
 * only proof there. Ollama's names are bare ("kimi-k3.1-pro") and a local Ollama also uses them, so a bare name alone
 * is not proof.
 */
const OLLAMA_PREFIX = /^ollama(?:-cloud)?\//;

/**
 * The price of a model on an Ollama Cloud run (BOS-3377), or null when this table has no Ollama row for it.
 * `provider` is the funding source's provider ("ollama"); `model` is what the run recorded, usually "ollama/<name>".
 * A note on a model ("kimi-k3.1-pro:cloud" through a signed-in local server) is trimmed to its base name.
 */
/** A "provider/" prefix, before the model name (BOS-3377): "ollama/kimi-k3.1-pro", "ollama-cloud/kimi-k3.1-pro". */
const MODEL_PROVIDER_PREFIX = /^[a-z0-9-]+\//;

export function ollamaPriceFor(provider: string | null | undefined, model: string | null | undefined): ListPrice | null {
  const prefixed = model ? OLLAMA_PREFIX.test(model.trim().toLowerCase()) : false;
  if (provider !== "ollama" && !prefixed) return null;
  const bare = (model ?? "")
    .trim()
    .toLowerCase()
    .replace(MODEL_PROVIDER_PREFIX, "")
    .replace(/^.*\//, "")
    .replace(/:cloud$/, "")
    .replace(/\[.*\]$/, "");
  if (!bare) return null;
  for (const row of OLLAMA_PRICES) if (row.match.test(bare)) return row.price;
  return null;
}

/**
 * Whether this table knows the model's price for a run, given its funding provider: a Claude model by Anthropic's list
 * prices, or an Ollama Cloud model by Ollama's published table (BOS-3377). A bare Ollama name with no Ollama provider is
 * not priced, because a local Ollama model of the same name costs nothing on a bill.
 */
export const hasListPrice = (model: string | null | undefined, provider?: string | null, fetched?: ListPrice | null): boolean =>
  priceOf(model, provider, fetched) !== null;

/** The price a run's tokens are costed at: the one fetched from the provider (BOS-3485), else the built-in table. */
const priceOf = (model: string | null | undefined, provider: string | null | undefined, fetched: ListPrice | null | undefined): ListPrice | null =>
  fetched ?? (priceProviderOf(provider, model) === "bedrock" ? null : listPriceFor(model) ?? ollamaPriceFor(provider, model));

/**
 * Whether the model is priced from Ollama's own table for this provider (BOS-3377 review), regardless of whether it also
 * has a Claude list price. The server fills in a missing cost only this way: a Claude run that ended with tokens and no
 * cost row keeps no figure (BOS-3208 says a tokens-only plan run is tokens only), and filling one in would add spend the
 * plan never reported. An "ollama-cloud/<name>" prefix is enough, since the runner sends no provider.
 */
export const isOllamaPriced = (provider: string | null | undefined, model: string | null | undefined, fetched?: ListPrice | null): boolean =>
  fetched != null || ollamaPriceFor(provider, model) !== null;

/**
 * Whether a run on this funding provider should leave the agent tool's cost out of the plan-use figure (BOS-3208).
 *
 * The table prices only Claude models, but "no list price for the model" alone must not decide this: a Codex plan run
 * on a gpt-* model or an opencode run on a provider this table doesn't know still records a real cost the page needs
 * (the reviewer's point on BOS-3208: dropping every unpriced model would zero the Codex plan figure). The fault was
 * narrower: the OpenCode adapter reports a list-price *guess* for Synthetic and Ollama Cloud models (a 0-token Kimi run
 * recorded $0.32), so those providers' guesses are dropped. BOS-3377 prices Ollama Cloud's own table, so a run whose
 * model this table prices for Ollama keeps its figure; a model it doesn't price is still a guess and is dropped.
 *
 * An unknown-provider model with neither the "synthetic/" nor an "ollama(-cloud)/" prefix keeps its figure (a Codex
 * gpt-* run, an embedding model), as before: the regexes below are the whole rule, with no catch-all prefix to duplicate.
 */
/** The model ids that belong to an unpriced-by-first-party provider, with or without a "synthetic/" or "ollama-cloud/" prefix. */
const SYNTHETIC_ID = /^synthetic\b|^synthetic\//;
const OLLAMA_ID = /^ollama(-cloud)?\b|^ollama(-cloud)?\//;

export function recordsPlanCost(
  provider: string | null | undefined,
  model: string | null | undefined,
  ollamaPrice: (provider: string | null | undefined, model: string | null | undefined) => unknown = ollamaPriceFor,
): boolean {
  // Synthetic's figure is always a guess (Boss Man has no first-party price for it); everything else is kept unless
  // the model is an Ollama Cloud one this table has no price for.
  if (provider === "synthetic") return false;
  if (provider === "ollama") return ollamaPrice(provider, model) !== null;
  if (provider === "anthropic" || provider === "openai") return true;
  // An unknown provider (the runner has only the agent kind): fall back to the model's provider prefix, as OpenCode
  // launches it ("synthetic/…", "ollama/…"). A model with neither prefix, or no model, keeps its figure.
  if (!model) return true;
  const id = model.trim().toLowerCase();
  if (SYNTHETIC_ID.test(id)) return false;
  if (OLLAMA_ID.test(id)) return ollamaPrice(provider, model) !== null;
  return true;
}

export type RunTokens = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** What the run's tokens should cost at list price, as a low and a high figure in micro-dollars, or null with no price for the model. */
export function expectedCostMicros(
  model: string | null | undefined,
  t: RunTokens,
  provider?: string | null,
  fetched?: ListPrice | null,
): { lo: number; hi: number } | null {
  const price = priceOf(model, provider, fetched);
  if (!price) return null;
  const at = (side: "lo" | "hi") => {
    const inPrice = price.input[side];
    // A published cache-read price replaces the Claude multiplier; without one the Claude multiplier applies.
    const readPrice = price.cacheRead ? price.cacheRead[side] : inPrice * CACHE_READ[side];
    // Ollama publishes no cache-write price; its runs record none, so that term is nil for it. A fetched price that
    // carries a cache-write figure (OpenRouter, Anthropic) uses it.
    const writePrice = price.cacheWrite ? price.cacheWrite[side] : price.cacheRead ? inPrice * 1.25 : inPrice * CACHE_WRITE[side];
    return t.input * inPrice + t.output * price.output[side] + t.cacheRead * readPrice + t.cacheWrite * writePrice;
  };
  // Prices are dollars per million tokens, so tokens x price is already micro-dollars.
  return { lo: Math.round(at("lo")), hi: Math.round(at("hi")) };
}

/**
 * What the run's tokens should cost at list price at the *standard* cache rates (read 0.1x input, a 5-minute cache
 * write at 1.25x input), as one figure, or null with no price for the model (BOS-3312).
 *
 * The band above (expectedCostMicros) deliberately spans the cache multipliers so a real bill at either rate still
 * passes. When correcting a recorded figure to list price, the standard rates give the one figure to correct to: a
 * range row (a bare "opus"/"sonnet" alias) is taken at its top, the current rate of that family.
 */
export function standardCostMicros(model: string | null | undefined, t: RunTokens, provider?: string | null, fetched?: ListPrice | null): number | null {
  const price = priceOf(model, provider, fetched);
  if (!price) return null;
  const inPrice = price.input.hi;
  // Ollama publishes a cached-input price and no cache-write price; expectedCostMicros charges no cache write for it, so
  // this must agree (BOS-3377 review). Claude uses the standard multipliers. A fetched price's own cache-write figure
  // (BOS-3485) is used when it has one.
  const readPrice = price.cacheRead ? price.cacheRead.hi : inPrice * 0.1;
  const writePrice = price.cacheWrite ? price.cacheWrite.hi : price.cacheRead ? 0 : inPrice * 1.25;
  const micros = t.input * inPrice + t.output * price.output.hi + t.cacheRead * readPrice + t.cacheWrite * writePrice;
  return Math.round(micros);
}

/**
 * Embedding models' published input price, in US dollars per million tokens (BOS-3334), for the two embedding
 * families Boss Man itself can be set up on (the wiki meaning search's default is google/gemini-embedding-001 on
 * OpenRouter; OpenAI's text-embedding-3 is the common alternative). Read 2 Dec 2026 from OpenRouter's model page
 * (openrouter.ai/google/gemini-embedding-001, $0.15 per million) and OpenAI's pricing (platform.openai.com/docs/
 * pricing: text-embedding-3-small $0.02, text-embedding-3-large $0.13 per million). A model not here gets no
 * guessed price: its call is recorded with its tokens and no cost, the BOS-3208 rule.
 */
const EMBEDDING_PRICES: Array<{ match: RegExp; perMillion: number }> = [
  { match: /gemini-embedding-001/, perMillion: 0.15 },
  { match: /text-embedding-3-small/, perMillion: 0.02 },
  { match: /text-embedding-3-large/, perMillion: 0.13 },
  { match: /text-embedding-ada-002/, perMillion: 0.1 },
];

/** The embedding model's published input price per million tokens, or null when Boss Man has no figure for it. */
export function embeddingPriceFor(model: string | null | undefined): number | null {
  if (!model) return null;
  const id = model.trim().toLowerCase();
  for (const row of EMBEDDING_PRICES) if (row.match.test(id)) return row.perMillion;
  return null;
}

export type CostCheck =
  | { status: "ok" }
  | { status: "out_of_band"; recordedMicros: number; expectedLo: number; expectedHi: number }
  | { status: "skipped"; reason: "no_list_price" | "no_recorded_cost" | "no_tokens" | "too_small" };

/** Compares a run's recorded cost with its tokens at list price. Skips (never flags) what it cannot judge. */
export function checkRunCost(model: string | null | undefined, t: RunTokens, recordedMicros: number, provider?: string | null, fetched?: ListPrice | null): CostCheck {
  // A run with no tokens costs nothing, so it is never "unpriced": this is asked first, before the price lookup, so a
  // zero-token run on a model with no price is not stored as `no_list_price` and does not count as "no price" on a card
  // (BOS-3970). Checked on the raw tokens, since with zero tokens no price is needed to know the cost is nothing.
  if (t.input + t.output + t.cacheRead + t.cacheWrite <= 0) return { status: "skipped", reason: "no_tokens" };
  const expected = expectedCostMicros(model, t, provider, fetched);
  if (!expected) return { status: "skipped", reason: "no_list_price" };
  if (recordedMicros <= 0) return { status: "skipped", reason: "no_recorded_cost" };
  if (expected.hi <= 0) return { status: "skipped", reason: "no_tokens" };
  if (Math.max(recordedMicros, expected.hi) < COST_BAND_MIN_MICROS) return { status: "skipped", reason: "too_small" };
  if (recordedMicros > expected.hi * COST_BAND_FACTOR || recordedMicros < expected.lo / COST_BAND_FACTOR) {
    return { status: "out_of_band", recordedMicros, expectedLo: expected.lo, expectedHi: expected.hi };
  }
  return { status: "ok" };
}

/** Plain words for why a run was not checked, for the panel. */
export const COST_SKIP_TEXT: Record<string, string> = {
  no_list_price: "no list price known for the model",
  no_recorded_cost: "no cost recorded (a subscription tool that reports none)",
  no_tokens: "no tokens recorded",
  too_small: "too small to compare",
};

/** Funding kinds measured in dollars: API credit, pay-as-you-go and credits bought on top of a plan. A subscription is measured in plan use. */
export const DOLLAR_KINDS: readonly string[] = ["api_credit", "api_payg", "usage_credits"];

/**
 * BOS-3384: the line shown before the owner approves (or saves) a model on a funding source measured in dollars when
 * Boss Man has no list price for that model, so its cost would not be counted. Null when there is nothing to warn
 * about: no model chosen (the agent's default), a subscription, no source, or a model the table prices.
 */
export function unpricedModelWarning(
  kind: string | null | undefined,
  model: string | null | undefined,
  provider?: string | null,
  /** A funding source's `pricedModels`: "provider/key" for each price Boss Man has already read (BOS-3485). */
  read?: readonly string[],
): string | null {
  if (!kind || !DOLLAR_KINDS.includes(kind)) return null;
  if (!model || !model.trim() || model.trim().toLowerCase() === "default") return null;
  if (hasListPrice(model, provider)) return null;
  const priced = priceProviderOf(provider, model);
  if (priced && read?.includes(`${priced}/${priceKey(priced, model)}`)) return null;
  // BOS-3485: a provider with a published price list Boss Man can read gets the price when the model first runs; one with none
  // (Bedrock, Foundry, a gateway) really is uncounted, so the warning says so up front.
  return priceReadOnFirstRun(model, provider)
    ? "Boss Man has no price for this model yet. When an agent runs on it, Boss Man looks for the price in a published price list, then counts the cost, earlier runs included. If the list doesn't show the model, the cost isn't counted and spending limits can't include it."
    : "Your provider still charges for this model, but Boss Man has no price for this model: its cost won't be counted, so spending limits cannot count it.";
}

/** A price in dollars per million tokens, to at least two decimals: "$3.30", "$0.033". Zero reads "$0". */
export const priceText = (n: number): string => (n === 0 ? "$0" : `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6, useGrouping: false })}`);

/** Whether a model with no price yet gets one from a published list Boss Man reads. */
export function priceReadOnFirstRun(model: string | null | undefined, provider: string | null | undefined): boolean {
  if (provider === "bedrock" && model) return bedrockPriceTarget(priceKey(provider, model)) !== null;
  return !!provider && PRICE_SOURCE_PROVIDERS.includes(priceProviderOf(provider, model) ?? provider);
}

/** A direct regional Bedrock foundation model with a verified catalogue mapping. */
export function bedrockPriceTarget(key: string): { region: string; id: string } | null {
  const match = /^arn:aws:bedrock:([a-z]{2}(?:-[a-z]+){1,3}-[0-9]+)::foundation-model\/(amazon\.nova-(?:micro|lite|pro)-v1:0)$/.exec(key);
  return match ? { region: match[1]!, id: match[2]! } : null;
}

/** The funding providers Boss Man reads a published price list for (apps/server price-sources.ts keeps the same list; a test checks they agree). */
export const PRICE_SOURCE_PROVIDERS: readonly string[] = ["ollama", "openrouter", "anthropic", "openai"];

/**
 * The provider whose published price list prices a run (BOS-3485): an "ollama-cloud/" or "ollama/" model prefix proves
 * Ollama (the rule `ollamaPriceFor` already uses), else the funding source's provider. Null when neither is known.
 */
export function priceProviderOf(provider: string | null | undefined, model: string | null | undefined): string | null {
  if (model && OLLAMA_PREFIX.test(model.trim().toLowerCase())) return "ollama";
  return provider ? provider : null;
}

/**
 * The key a fetched price is stored and looked up under (BOS-3485): lower case, with the "provider/" prefix, a
 * ":cloud" note and a "[1m]"-style suffix dropped. OpenRouter keeps its "vendor/model" id whole, because that is the id
 * its list uses. Anthropic's ids and its page's names meet in one shape: no "claude-" prefix, dots as dashes, no date
 * or "-latest" suffix, so "claude-opus-5-5-20261001" and the page's "Claude Opus 5.5" are both "opus-5-5".
 */
export function priceKey(provider: string, model: string): string {
  let id = model.trim().toLowerCase().replace(/\[.*\]$/, "").replace(/:cloud$/, "");
  if (provider === "openrouter") return id.replace(/^openrouter\//, "");
  id = id.replace(OLLAMA_PREFIX, "");
  if (provider === "ollama") return id.replace(/^[a-z0-9-]+\//, "").replace(/^.*\//, "");
  if (provider === "anthropic") {
    return id
      .replace(/^anthropic\//, "")
      .replace(/^claude[-.\s]+/, "")
      .replace(/\s+/g, "-")
      .replace(/\./g, "-")
      .replace(/-(latest|\d{8})$/, "");
  }
  return id.replace(new RegExp(`^${provider}/`), "");
}
