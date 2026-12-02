// Boss Man calling a paid model itself, outside an agent run (BOS-3334). The wiki's meaning search embeds on
// a company's saved provider, the optional second opinion asks a model about a permission card, and the meaning
// searches over tickets and owner answers embed on the same provider. Those calls are paid for by the funding
// source that holds the key, but they are not agent runs, so they used to be left out of Settings → Funding. This file holds the small, shared
// pieces: the caller labels the cost rows carry, reading a provider's own cost figure from a reply, and the
// price-list fallback for a reply that reports tokens but no money.

export type BossCaller = "wiki_embeddings" | "ticket_meaning" | "owner_answer_meaning" | "second_opinion";

/** What a caller is called on the Funding page and in a cost row (BOS-3334). */
export const BOSS_CALLER_LABELS: Record<BossCaller, string> = {
  wiki_embeddings: "Wiki search embeddings",
  ticket_meaning: "Ticket meaning search",
  owner_answer_meaning: "Owner-answer meaning search",
  second_opinion: "Permission second opinion",
};

/** Which companies' settings each caller is set up in, for the "Boss Man itself" note on a card. */
export const bossCallerLabel = (caller: string | null | undefined): string | null => (caller ? (BOSS_CALLER_LABELS[caller as BossCaller] ?? caller) : null);

export type BossTokens = { input: number; output: number };

/**
 * A provider's own money figure for one call, read from its reply where it gives one (BOS-3334). Both shapes
 * are in the wild: OpenRouter (and OpenAI-compatible gateways) send `usage: { prompt_tokens, completion_tokens,
 * cost }` (the `cost` in US dollars), and OpenAI sends `usage: { prompt_tokens, completion_tokens }` with no
 * money. Anthropic's embeddings endpoint has no `usage` at all. Returns null when the reply carries no figure,
 * so the caller prices the tokens itself.
 */
export function providerCostMicros(body: unknown): { micros: number; tokens: BossTokens | null } | null {
  if (!body || typeof body !== "object") return null;
  const usage = (body as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") return null;
  const u = usage as { prompt_tokens?: unknown; completion_tokens?: unknown; input_tokens?: unknown; output_tokens?: unknown; cost?: unknown; total_cost?: unknown };
  const inTok = typeof u.prompt_tokens === "number" ? u.prompt_tokens : typeof u.input_tokens === "number" ? u.input_tokens : null;
  const outTok = typeof u.completion_tokens === "number" ? u.completion_tokens : typeof u.output_tokens === "number" ? u.output_tokens : null;
  const tokens = inTok === null && outTok === null ? null : { input: Math.max(0, Math.round(inTok ?? 0)), output: Math.max(0, Math.round(outTok ?? 0)) };
  const cost = typeof u.cost === "number" ? u.cost : typeof u.total_cost === "number" ? u.total_cost : null;
  if (cost === null || !Number.isFinite(cost)) return null;
  return { micros: Math.max(0, Math.round(cost * 1_000_000)), tokens };
}

/** A reply's token counts even when it gave no money (OpenAI, or a gateway that leaves cost out). */
export function providerTokens(body: unknown): BossTokens | null {
  const got = providerCostMicros(body);
  if (got?.tokens) return got.tokens;
  if (!body || typeof body !== "object") return null;
  const usage = (body as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") return null;
  const u = usage as { prompt_tokens?: unknown; completion_tokens?: unknown; input_tokens?: unknown; output_tokens?: unknown };
  const inTok = typeof u.prompt_tokens === "number" ? u.prompt_tokens : typeof u.input_tokens === "number" ? u.input_tokens : null;
  const outTok = typeof u.completion_tokens === "number" ? u.completion_tokens : typeof u.output_tokens === "number" ? u.output_tokens : null;
  if (inTok === null && outTok === null) return null;
  return { input: Math.max(0, Math.round(inTok ?? 0)), output: Math.max(0, Math.round(outTok ?? 0)) };
}

/**
 * Prices an embedding's input tokens at a known per-million-token embedding rate (BOS-3334), as micro-dollars.
 * Embeddings have no output tokens. This is only used where Boss Man knows the rate for the model; a model with
 * none is recorded with its tokens and no cost, never a guessed price (the BOS-3208 rule).
 */
export const embeddingMicros = (tokens: number, perMillionUsd: number): number => Math.max(0, Math.round(tokens * perMillionUsd));
