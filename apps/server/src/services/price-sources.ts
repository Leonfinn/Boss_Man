// BOS-3485: where each dollar-priced provider publishes its prices, and how to read them. Checked on 8 Dec 2026:
//   Ollama Cloud  no price API (/api/tags and /v1/models list names only); the table on ollama.com/pricing is the source.
//   OpenRouter    openrouter.ai/api/v1/models: JSON, no key, a price per token for prompt, completion and cache.
//   Anthropic     no price API (/v1/models needs a key and lists no price); the Markdown table on its pricing page.
//   OpenAI        no price API; its price page is script-built and was not confirmed readable, so the community
//                 LiteLLM catalogue is the next-best source (its rows for provider "openai").
//   DeepSeek, Gemini (when they land)  the same catalogue's rows; no funding provider maps to them yet.
// A price for one provider is never used for another: OpenRouter lists kimi-k3.1-pro at $0.25 in where Ollama's own page
// says $2. Every parser reads its table by header names, never by column position, and throws a PriceSourceError when
// the page no longer has the shape it expects, so a redesigned page fails loudly (the CEO is told) instead of
// storing a wrong figure.
import { bedrockPriceTarget, priceKey } from "@boss-man/shared";

export class PriceSourceError extends Error {}

export type SourcePrice = { key: string; input: number; output: number; cacheRead: number | null; cacheWrite: number | null };

export type PriceSource = {
  provider: string;
  /** The one fixed https address that is read. */
  url: string;
  /** "own page" (the provider's published page), "api" (its machine-readable list) or "community catalogue". */
  kind: "own page" | "api" | "community catalogue";
  parse: (body: string) => SourcePrice[];
  /** Reading stops past this many bytes. */
  maxBytes: number;
};

/** Dollars per million tokens above this is a parse mistake, not a price. */
const MAX_PER_M = 1000;

function checked(p: SourcePrice, allowFree = false): SourcePrice | null {
  const nums = [p.input, p.output, p.cacheRead ?? 0, p.cacheWrite ?? 0];
  if (!p.key || nums.some((n) => !Number.isFinite(n) || n < 0 || n > MAX_PER_M)) return null;
  if (!allowFree && !(p.input > 0 && p.output > 0)) return null;
  return p;
}

/** A longer name is not a model's: the key rules never have to work on a huge cell. */
const MAX_NAME = 200;

/** Every `<tag …>…</tag>` block, in one pass: a lazy regex over a page of unclosed tags would take quadratic time. */
function blocks(html: string, open: RegExp, close: RegExp): string[] {
  const parts = html.split(close);
  parts.pop();
  return parts.flatMap((part) => {
    const at = part.search(open);
    return at < 0 ? [] : [part.slice(at)];
  });
}

const stripTags = (s: string) =>
  s
    .replace(/<[^<>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;|&#160;/g, " ")
    .replace(/&#36;/g, "$")
    .replace(/\s+/g, " ")
    .trim();

/** "$1.40", "$0.0028", "$12.50 / MTok<sup>1</sup>" -> the number; "-" or anything else -> null. */
function dollars(cell: string): number | null {
  const m = /\$\s*([0-9]+(?:\.[0-9]+)?)/.exec(stripTags(cell));
  return m ? Number(m[1]) : null;
}

// ---------------------------------------------------------------- Ollama Cloud: the table on ollama.com/pricing

export function parseOllamaPricing(html: string): SourcePrice[] {
  const out: SourcePrice[] = [];
  for (const table of blocks(html, /<table\b/i, /<\/table>/i)) {
    const rows = blocks(table, /<tr\b/i, /<\/tr>/i).map((r) => blocks(r, /<t[hd]\b/i, /<\/t[hd]>/i).map(stripTags));
    const head = rows[0]?.map((c) => c.toLowerCase()) ?? [];
    const iModel = head.findIndex((c) => c === "model");
    const iIn = head.findIndex((c) => /^input/.test(c));
    const iCached = head.findIndex((c) => /cached/.test(c));
    const iOut = head.findIndex((c) => /^output/.test(c));
    if (iModel < 0 || iIn < 0 || iOut < 0) continue;
    for (const cells of rows.slice(1)) {
      const name = cells[iModel];
      // Off-peak rows are a time-of-day discount a run's recorded time cannot use (the BOS-3377 rule).
      if (!name || name.length > MAX_NAME || /off-?peak/i.test(name)) continue;
      const input = dollars(cells[iIn] ?? "");
      const output = dollars(cells[iOut] ?? "");
      // A row with "-" for a side has no stated price for it: it is not guessed (BOS-3208); the built-in list may know it.
      if (input === null || output === null) continue;
      const row = checked({ key: priceKey("ollama", name), input, output, cacheRead: iCached >= 0 ? dollars(cells[iCached] ?? "") : null, cacheWrite: null });
      if (row) out.push(row);
    }
  }
  if (out.length < 5) throw new PriceSourceError("the table on ollama.com/pricing was not found or has changed shape (fewer than 5 priced models read)");
  return out;
}

// ---------------------------------------------------------------- OpenRouter: openrouter.ai/api/v1/models

export function parseOpenRouterModels(body: string): SourcePrice[] {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new PriceSourceError("OpenRouter's model list is not JSON");
  }
  const data = (json as { data?: unknown } | null)?.data;
  if (!Array.isArray(data) || data.length < 5) throw new PriceSourceError("OpenRouter's model list has no `data` list of models");
  const perM = (v: unknown): number | null => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v) * 1e6;
    return Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : null;
  };
  const out: SourcePrice[] = [];
  for (const m of data as Array<{ id?: unknown; pricing?: Record<string, unknown> }>) {
    if (typeof m?.id !== "string" || m.id.length > MAX_NAME || !m.pricing) continue;
    const input = perM(m.pricing.prompt);
    const output = perM(m.pricing.completion);
    // A negative price ("-1") is OpenRouter's marker for a router with no fixed price.
    if (input === null || output === null) continue;
    const row = checked({ key: priceKey("openrouter", m.id), input, output, cacheRead: perM(m.pricing.input_cache_read), cacheWrite: perM(m.pricing.input_cache_write) }, true);
    if (row) out.push(row);
  }
  if (out.length < 5) throw new PriceSourceError("OpenRouter's model list has fewer than 5 priced models");
  return out;
}

// ---------------------------------------------------------------- Anthropic: the table on its pricing page (Markdown)

export function parseAnthropicPricing(md: string): SourcePrice[] {
  const lines = md.split("\n");
  const out: SourcePrice[] = [];
  let cols: { model: number; input: number; write: number; read: number; output: number } | null = null;
  for (const line of lines) {
    if (!line.trim().startsWith("|")) {
      cols = null;
      continue;
    }
    const cells = line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
    const lower = cells.map((c) => stripTags(c).toLowerCase());
    if (lower[0] === "model") {
      // Only the table that has every column; the batch and long-prompt tables lack the cache columns.
      const find = (re: RegExp) => lower.findIndex((c) => re.test(c));
      const h = { model: 0, input: find(/^base input/), write: find(/^5m cache write/), read: find(/^cache hit/), output: find(/^output/) };
      cols = Object.values(h).some((i) => i < 0) ? null : h;
      continue;
    }
    if (!cols || /^:?-+:?$/.test(cells[0] ?? "")) continue;
    // "Claude Mythos 5.2 ([limited availability](https://…))" -> "Claude Mythos 5.2"; "A and B" rows name two models at one price.
    const name = stripTags(cells[cols.model] ?? "").replace(/\s*\(.*$/, "").trim();
    if (name.length > MAX_NAME || !/^claude\b/i.test(name)) continue;
    const input = dollars(cells[cols.input] ?? "");
    const output = dollars(cells[cols.output] ?? "");
    if (input === null || output === null) continue;
    for (const one of name.split(/\s+and\s+/i)) {
      const row = checked({ key: priceKey("anthropic", one), input, output, cacheRead: dollars(cells[cols.read] ?? ""), cacheWrite: dollars(cells[cols.write] ?? "") });
      if (row) out.push(row);
    }
  }
  if (out.length < 3) throw new PriceSourceError("the model price table on Anthropic's pricing page was not found or has changed shape");
  return out;
}

// ---------------------------------------------------------------- LiteLLM's community catalogue (the next-best source)

const LITELLM_URL = "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

export function parseLiteLlm(litellmProvider: string, providerKey: string) {
  return (body: string): SourcePrice[] => {
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      throw new PriceSourceError("the LiteLLM price catalogue is not JSON");
    }
    if (!json || typeof json !== "object") throw new PriceSourceError("the LiteLLM price catalogue is not an object");
    const perM = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 1e12) / 1e6 : null);
    const out: SourcePrice[] = [];
    for (const [id, e] of Object.entries(json as Record<string, Record<string, unknown>>)) {
      if (id.length > MAX_NAME || !e || typeof e !== "object" || e.litellm_provider !== litellmProvider) continue;
      const input = perM(e.input_cost_per_token);
      const output = perM(e.output_cost_per_token);
      if (input === null || output === null) continue;
      const row = checked({ key: priceKey(providerKey, id), input, output, cacheRead: perM(e.cache_read_input_token_cost), cacheWrite: perM(e.cache_creation_input_token_cost) });
      if (row) out.push(row);
    }
    if (out.length < 3) throw new PriceSourceError(`the LiteLLM price catalogue has fewer than 3 priced "${litellmProvider}" models`);
    return out;
  };
}

// ---------------------------------------------------------------- which sources price which provider

/** A published price page is tens of KB; the model lists are a few MB (LiteLLM's was 7 MB on 29 Dec 2026). */
const PAGE_BYTES = 2 * 1024 * 1024;
/** The largest any source may send. */
export const MAX_PAGE_BYTES = 12 * 1024 * 1024;

const OLLAMA: PriceSource = { provider: "ollama", url: "https://ollama.com/pricing", kind: "own page", parse: parseOllamaPricing, maxBytes: PAGE_BYTES };
const OPENROUTER: PriceSource = { provider: "openrouter", url: "https://openrouter.ai/api/v1/models", kind: "api", parse: parseOpenRouterModels, maxBytes: MAX_PAGE_BYTES };
const ANTHROPIC: PriceSource = { provider: "anthropic", url: "https://platform.claude.com/docs/en/about-claude/pricing.md", kind: "own page", parse: parseAnthropicPricing, maxBytes: PAGE_BYTES };
const catalogue = (provider: string): PriceSource => ({ provider, url: LITELLM_URL, kind: "community catalogue", parse: parseLiteLlm(provider, provider), maxBytes: MAX_PAGE_BYTES });
const ANTHROPIC_CATALOGUE = catalogue("anthropic");
const OPENAI_CATALOGUE = catalogue("openai");
// Registered for when Boss Man gains a DeepSeek or Gemini API funding provider; no funding provider maps to them today.
const DEEPSEEK_CATALOGUE = catalogue("deepseek");
const GEMINI_CATALOGUE = catalogue("gemini");

// AWS labels these catalogue entries by family rather than the versioned runtime model ID.
const bedrockNovaModels = [
  { id: "amazon.nova-micro-v1:0", name: "Nova Micro", usage: "NovaMicro" },
  { id: "amazon.nova-lite-v1:0", name: "Nova Lite", usage: "NovaLite" },
  { id: "amazon.nova-pro-v1:0", name: "Nova Pro", usage: "NovaPro" },
];
const bedrockDimensions = {
  "Input tokens": ["input", "input-tokens"],
  "Output tokens": ["output", "output-tokens"],
  "Prompt cache read input tokens": ["cacheRead", "cache-read-input-token-count"],
  "Prompt cache write input tokens": ["cacheWrite", "cache-write-input-token-count"],
} as const;

export function bedrockRegionalSource(key: string): PriceSource | null {
  const target = bedrockPriceTarget(key);
  if (!target) return null;
  const { region } = target;
  return {
    provider: "bedrock",
    url: `https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrock/current/${region}/index.json`,
    kind: "api",
    maxBytes: MAX_PAGE_BYTES,
    parse: (body) => parseBedrockRegion(body, region),
  };
}

function parseBedrockRegion(body: string, region: string): SourcePrice[] {
  type Dimension = { unit: string; beginRange: string; endRange: string; pricePerUnit?: { USD?: string } };
  type Document = {
    products?: Record<string, { attributes?: Record<string, string> }>;
    terms?: { OnDemand?: Record<string, Record<string, { priceDimensions?: Record<string, Dimension> }>> };
  };
  let document: Document | null;
  try {
    document = JSON.parse(body) as Document | null;
  } catch {
    throw new PriceSourceError("AWS did not return a regional Bedrock price list");
  }
  if (!document?.products || !document.terms?.OnDemand) throw new PriceSourceError("AWS did not return a regional Bedrock price list");
  const products = Object.entries(document.products);
  const terms = document.terms.OnDemand;
  return bedrockNovaModels.flatMap((model) => {
    const rates = new Map<string, number>();
    for (const [sku, product] of products) {
      const a = product.attributes;
      if (a?.regionCode !== region || a.servicecode !== "AmazonBedrock" || a.model !== model.name || a.feature !== "On-demand Inference" || a.service_tier) continue;
      const type = a.inferenceType as keyof typeof bedrockDimensions;
      if (!Object.hasOwn(bedrockDimensions, type)) continue;
      const [rate, usage] = bedrockDimensions[type];
      if (!new RegExp(`^[A-Z0-9]+-${model.usage}-${usage}$`).test(a.usagetype ?? "")) continue;
      const dimensions = Object.values(terms[sku] ?? {}).flatMap((term) => Object.values(term.priceDimensions ?? {}));
      const [d] = dimensions;
      const usd = d?.pricePerUnit?.USD;
      if (rates.has(rate) || dimensions.length !== 1 || d?.unit !== "1K tokens" || d.beginRange !== "0" || d.endRange !== "Inf" || !usd || !/^\d+(?:\.\d+)?$/.test(usd)) return [];
      rates.set(rate, Number(usd) * 1000);
    }
    if (rates.size !== 4) return [];
    const price = checked({
      key: `arn:aws:bedrock:${region}::foundation-model/${model.id}`,
      input: rates.get("input") ?? NaN,
      output: rates.get("output") ?? NaN,
      cacheRead: rates.get("cacheRead") ?? null,
      cacheWrite: rates.get("cacheWrite") ?? null,
    });
    return price ? [price] : [];
  });
}

const SOURCES: Record<string, PriceSource[]> = {
  ollama: [OLLAMA],
  openrouter: [OPENROUTER],
  anthropic: [ANTHROPIC, ANTHROPIC_CATALOGUE],
  openai: [OPENAI_CATALOGUE],
  deepseek: [DEEPSEEK_CATALOGUE],
  gemini: [GEMINI_CATALOGUE],
};

/** The sources to try, in order, for a provider; empty when Boss Man knows no published source (Bedrock, Foundry, a gateway). */
export function sourcesFor(provider: string, key?: string): PriceSource[] {
  const regional = provider === "bedrock" && key ? bedrockRegionalSource(key) : null;
  return regional ? [regional] : SOURCES[provider] ?? [];
}

/** A source address as a short plain line for the screens: "ollama.com/pricing". The catalogue's raw file address means nothing to a reader. */
export const sourceLabel = (url: string): string => (url === LITELLM_URL ? "github.com/BerriAI/litellm" : url.replace(/^https:\/\//, "").replace(/\/$/, ""));

// ---------------------------------------------------------------- reading a page

export type Fetcher = (url: string, maxBytes?: number) => Promise<string>;

export const PAGE_TIMEOUT_MS = 10_000;

/** The body as text, abandoned as soon as it passes the limit, so an endless answer is never held in memory. */
async function readUpTo(res: Response, maxBytes: number, host: string): Promise<string> {
  const tooBig = () => new PriceSourceError(`${host} sent more than a price list should be`);
  if (Number(res.headers.get("content-length") ?? 0) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw tooBig();
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooBig();
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * Reads one fixed https address with a time limit and a size limit, sending nothing but a plain GET (no key, no cookie).
 * No redirect is followed: following one would send a request to whatever address the answer named.
 */
export const makeFetchPage = (fetchImpl?: typeof fetch): Fetcher => async (url, maxBytes = MAX_PAGE_BYTES) => {
  const u = new URL(url);
  if (u.protocol !== "https:") throw new PriceSourceError(`${url} is not https`);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), PAGE_TIMEOUT_MS);
  try {
    const res = await (fetchImpl ?? fetch)(url, { signal: ctl.signal, headers: { "user-agent": "Boss-Man price reader", accept: "text/html,text/markdown,application/json" }, redirect: "manual" });
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) throw new PriceSourceError(`${u.hostname} sent the request to another address`);
    if (!res.ok) throw new PriceSourceError(`${u.hostname} answered ${res.status}`);
    return await readUpTo(res, maxBytes, u.hostname);
  } catch (err) {
    if (err instanceof PriceSourceError) throw err;
    const name = (err as { name?: string })?.name;
    throw new PriceSourceError(name === "AbortError" ? `${u.hostname} did not answer within ${PAGE_TIMEOUT_MS / 1000} seconds` : `${u.hostname} could not be reached (${err instanceof Error ? err.message : String(err)})`);
  } finally {
    clearTimeout(timer);
  }
};

/** The reader over the global fetch (read at call time, so a test's stub is seen). */
export const fetchPage: Fetcher = makeFetchPage();
