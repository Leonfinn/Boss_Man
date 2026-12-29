// BOS-3485: reading the price Boss Man fetched for a model (services/model-prices.ts writes it). Kept apart from the
// service that fetches, so the cost code (cost-check.ts) can read a price without importing the code that calls it.
import { and, eq } from "drizzle-orm";
import { fetchedListPrice, priceKey, priceProviderOf, type ListPrice } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { modelPrices } from "../db/schema.js";

type Row = typeof modelPrices.$inferSelect;

/** The `settings` key holding when the price lists were last read, and which of them cannot be read. */
export const PRICE_REFRESH_KEY = "model_prices_refresh";
export type PriceRefreshState = {
  /** When every provider was last tried in one pass (the daily read). */
  at: string;
  /** When the providers that could not be read were last tried. */
  triedAt: string;
  /** Each provider whose list cannot be read: since when, and whether the CEO has been told. */
  unread: Record<string, { since: string; told: boolean }>;
};

/** The price a row is applying, or null for a pending, failed or held-only row (no applied price yet). */
export const rowPrice = (row: Row | null | undefined): ListPrice | null =>
  row && row.inputPerM !== null && row.outputPerM !== null
    ? fetchedListPrice({ input: row.inputPerM, output: row.outputPerM, cacheRead: row.cacheReadPerM, cacheWrite: row.cacheWritePerM })
    : null;

/** The row for a funding provider's model (an "ollama-cloud/" prefix proves Ollama), or null when nothing was fetched for it. */
export async function modelPriceRow(h: Pick<Db, "select">, fundingProvider: string | null | undefined, model: string | null | undefined): Promise<Row | null> {
  if (!model) return null;
  const provider = priceProviderOf(fundingProvider, model);
  if (!provider) return null;
  const [row] = await h.select().from(modelPrices).where(and(eq(modelPrices.provider, provider), eq(modelPrices.model, priceKey(provider, model))));
  return row ?? null;
}

/** "provider/key" for every model with a price in use, so a form stops saying Boss Man has none. */
export async function pricedModelKeys(h: Pick<Db, "select">): Promise<string[]> {
  return (await h.select().from(modelPrices)).filter((r) => rowPrice(r)).map((r) => `${r.provider}/${r.model}`);
}

/** The fetched price in use for a model on a funding provider, or null (then the built-in list is the fallback). */
export async function fetchedPriceFor(h: Pick<Db, "select">, fundingProvider: string | null | undefined, model: string | null | undefined): Promise<ListPrice | null> {
  return rowPrice(await modelPriceRow(h, fundingProvider, model));
}
