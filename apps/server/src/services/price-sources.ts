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
import { priceKey } from "@boss-man/shared";

export class PriceSourceError extends Error {}

export type SourcePrice = { key: string; input: number; output: number; cacheRead: number | null; cacheWrite: number | null };

export type PriceSource = {
  provider: string;
  /** The one fixed https address that is read. */
  url: string;
  /** "own page" (the provider's published page), "api" (its machine-readable list) or "community catalogue". */
  kind: "own page" | "api" | "community catalogue";
  parse: (body: string) => SourcePrice[];
};

/** Dollars per million tokens above this is a parse mistake, not a price. */
const MAX_PER_M = 1000;

function checked(p: SourcePrice, allowFree = false): SourcePrice | null {
  const nums = [p.input, p.output, p.cacheRead ?? 0, p.cacheWrite ?? 0];
  if (!p.key || nums.some((n) => !Number.isFinite(n) || n < 0 || n > MAX_PER_M)) return null;
  if (!allowFree && !(p.input > 0 && p.output > 0)) return null;
  return p;
}

const stripTags = (s: string) =>
  s
    .replace(/<[^>]*>/g, "")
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
  for (const table of html.match(/<table[\s\S]*?<\/table>/gi) ?? []) {
    const rows = (table.match(/<tr[\s\S]*?<\/tr>/gi) ?? []).map((r) => (r.match(/<t[hd][\s\S]*?<\/t[hd]>/gi) ?? []).map(stripTags));
    const head = rows[0]?.map((c) => c.toLowerCase()) ?? [];
    const iModel = head.findIndex((c) => c === "model");
    const iIn = head.findIndex((c) => /^input/.test(c));
    const iCached = head.findIndex((c) => /cached/.test(c));
    const iOut = head.findIndex((c) => /^output/.test(c));
    if (iModel < 0 || iIn < 0 || iOut < 0) continue;
    for (const cells of rows.slice(1)) {
      const name = cells[iModel];
      // Off-peak rows are a time-of-day discount a run's recorded time cannot use (the BOS-3377 rule).
      if (!name || /off-?peak/i.test(name)) continue;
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
    if (typeof m?.id !== "string" || !m.pricing) continue;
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
    if (!/^claude\b/i.test(name)) continue;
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
      if (!e || typeof e !== "object" || e.litellm_provider !== litellmProvider) continue;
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

const OLLAMA: PriceSource = { provider: "ollama", url: "https://ollama.com/pricing", kind: "own page", parse: parseOllamaPricing };
const OPENROUTER: PriceSource = { provider: "openrouter", url: "https://openrouter.ai/api/v1/models", kind: "api", parse: parseOpenRouterModels };
const ANTHROPIC: PriceSource = { provider: "anthropic", url: "https://platform.claude.com/docs/en/about-claude/pricing.md", kind: "own page", parse: parseAnthropicPricing };
const ANTHROPIC_CATALOGUE: PriceSource = { provider: "anthropic", url: LITELLM_URL, kind: "community catalogue", parse: parseLiteLlm("anthropic", "anthropic") };
const OPENAI_CATALOGUE: PriceSource = { provider: "openai", url: LITELLM_URL, kind: "community catalogue", parse: parseLiteLlm("openai", "openai") };
// Registered for when Boss Man gains a DeepSeek or Gemini API funding provider; no funding provider maps to them today.
const DEEPSEEK_CATALOGUE: PriceSource = { provider: "deepseek", url: LITELLM_URL, kind: "community catalogue", parse: parseLiteLlm("deepseek", "deepseek") };
const GEMINI_CATALOGUE: PriceSource = { provider: "gemini", url: LITELLM_URL, kind: "community catalogue", parse: parseLiteLlm("gemini", "gemini") };

const SOURCES: Record<string, PriceSource[]> = {
  ollama: [OLLAMA],
  openrouter: [OPENROUTER],
  anthropic: [ANTHROPIC, ANTHROPIC_CATALOGUE],
  openai: [OPENAI_CATALOGUE],
  deepseek: [DEEPSEEK_CATALOGUE],
  gemini: [GEMINI_CATALOGUE],
};

/** The sources to try, in order, for a provider; empty when Boss Man knows no published source (Bedrock, Foundry, a gateway). */
export const sourcesFor = (provider: string): PriceSource[] => SOURCES[provider] ?? [];

/** The same list, as a short plain line for the screens: "ollama.com/pricing". */
export const sourceLabel = (url: string): string => url.replace(/^https:\/\//, "").replace(/\/$/, "");

// ---------------------------------------------------------------- reading a page

export type Fetcher = (url: string) => Promise<string>;

/** A page larger than this is not a price list (the LiteLLM file is about 5 MB). */
export const MAX_PAGE_BYTES = 12 * 1024 * 1024;
export const PAGE_TIMEOUT_MS = 10_000;

/**
 * Reads one fixed https address with a time limit and a size limit, sending nothing but a plain GET (no key, no cookie).
 * A redirect to another host is refused: the address that answered must be the one asked.
 */
export const makeFetchPage = (fetchImpl?: typeof fetch): Fetcher => async (url) => {
  const u = new URL(url);
  if (u.protocol !== "https:") throw new PriceSourceError(`${url} is not https`);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), PAGE_TIMEOUT_MS);
  try {
    const res = await (fetchImpl ?? fetch)(url, { signal: ctl.signal, headers: { "user-agent": "Boss-Man price reader", accept: "text/html,text/markdown,application/json" }, redirect: "follow" });
    if (new URL(res.url || url).hostname !== u.hostname) throw new PriceSourceError(`${u.hostname} sent the request to another host`);
    if (!res.ok) throw new PriceSourceError(`${u.hostname} answered ${res.status}`);
    const length = Number(res.headers.get("content-length") ?? 0);
    if (length > MAX_PAGE_BYTES) throw new PriceSourceError(`${u.hostname} sent ${length} bytes, more than a price list should be`);
    const text = await res.text();
    if (text.length > MAX_PAGE_BYTES) throw new PriceSourceError(`${u.hostname} sent more than a price list should be`);
    return text;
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
