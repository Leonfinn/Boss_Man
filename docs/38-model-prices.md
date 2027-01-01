# How Boss Man gets a model's price (BOS-3485)

A run's dollar cost is its tokens at the price of the model on the account that served it. Boss Man reads that price from
a **published price list** (the provider's own where it has one that can be read, else a community
catalogue) and keeps it with the address it came from and the time it was read. Nobody
types a price in. A short built-in list (`packages/shared/src/list-price.ts`) stays as the fallback for a host with no
internet; a price that was read wins over it.

## Where each provider's price is read

Checked on 8 Dec 2026 from a runner. Each source is one fixed https address (`apps/server/src/services/price-sources.ts`).

| Provider (funding provider) | Source | Kind |
|---|---|---|
| Ollama Cloud (`ollama`) | `https://ollama.com/pricing`, the model table (read by its header names; off-peak rows left out). `ollama.com/api/tags` and `/v1/models` list model names only | the provider's own page: no price API exists |
| OpenRouter (`openrouter`) | `https://openrouter.ai/api/v1/models` (no key) | the provider's API |
| Anthropic API (`anthropic`) | `https://platform.claude.com/docs/en/about-claude/pricing.md`, the model table; fallback the LiteLLM catalogue's `anthropic` rows. `/v1/models` needs a key and lists no price | the provider's own page, then a community catalogue |
| OpenAI (`openai`) | the LiteLLM catalogue's `openai` rows (`https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json`). OpenAI's own price page is script-built and was not confirmed readable | a community catalogue; the screens say so |
| DeepSeek, Gemini | the same catalogue's rows, registered for when a funding provider for them exists (none today) | a community catalogue |
| Bedrock | AWS Price List API regional offer, checked 1 January 2027. It distinguishes regional on-demand rates from batch and cross-region rates. | Reads regional rates for explicit Nova Micro, Lite and Pro foundation model ARNs. Bare IDs, inference profiles and custom deployments do not identify a comparable regional rate. `AWS_REGION` selects an endpoint and does not identify an inference profile's billing mode. |
| Foundry, a gateway | no public rate confirmed for the configured account | goes straight to "no price known" with that reason |
| Synthetic, a Google subscription | not dollar-measured (allowance) | out of scope |

A price for one provider is never used for another: OpenRouter lists `kimi-k3.1-pro` at about $0.25 in per million tokens
where Ollama's own page says $2.

## What happens

1. **A run on a model with no price.** At the run's start Boss Man begins reading the provider's list; at the run's end,
   before its cost is saved and outside the database transaction, it waits up to 5 seconds for the answer
   (`ModelPrices.beforeRunEvent`, called from `runners.ts` `ingest`). Only a dollar-measured source is looked up.
2. **Stored.** One row per provider and model in `model_prices`: dollars per million tokens (input, cached input,
   output, cache write), source address, source kind, when it was read (`fetched_at`) and last checked
   (`last_checked_at`).
3. **Earlier runs.** Every run still marked `skipped:no_list_price` for that model is costed from its tokens: one
   `list_estimate` cost row each, never a second (`repriceUnpricedRuns`, narrowed to the model). A run saved just
   after the price was applied is costed by the leader's once-a-minute sweep. The model forms (hire,
   agent setup, model change) stop warning that the model has no price.
   A model priced at zero (OpenRouter's `:free` models) settles its runs with no cost row.
4. **A lookup that fails** is retried at +1 minute, +10 minutes, +1 hour and +6 hours. The screens read "price being
   looked up". The fifth failure makes the price `failed`: the screens read "no price known" and the CEO gets
   BOS-3383's card once per funding source and model, naming the reason (page unreachable, model not listed, page changed
   shape, no source for the provider). A failed price is tried again once a day and the card closes by itself when a price
   is stored.
5. **The daily read.** Every minute the leader checks whether the stored time of the last daily read is over 24 hours
   old (`model_prices_refresh` in `settings`), so a restart changes nothing. It reads each provider used by a
   dollar-measured source once and updates every stored price and every model used in the last 30 days. A provider
   whose list cannot be read keeps its prices and is tried again every hour; after a day the CEO gets one card
   (`price_source_unread`, key `price-unread:<provider>`), which closes by itself once the list is read.
6. **The 2x rule.** An input, output, cache read or cache write rate more than 2x above or below the one in use (or, for a model never read before, the
   built-in list's) is **held**: the old price keeps being used, the CEO gets one card (`price_change_held`, key
   `price-held:<provider>:<model>`, so a daily read of the same figure raises nothing new), and the CEO decides with the
   `model_prices` tool (`list`, `apply`, `keep`). `keep` remembers the figure so it is not held again. If nobody could
   be told, the next read tries again. A held price is **server-wide**: there is one price per provider and model, so
   the server CEO decides for every company on the server.

## On the owner's host

- The reads come from the **server**, not a runner, and the network guard only wraps runner containers, so no guard line
  is needed. The addresses use HTTPS on port 443. Allow `ollama.com`, `openrouter.ai`, `platform.claude.com`,
  `raw.githubusercontent.com` and `pricing.us-east-1.amazonaws.com` if the host filters the server's outbound traffic. This is not yet confirmed on the owner's host.
- Cost: no money; up to about 8 MB a day (measured 29 Dec 2026: Ollama 65 KB, Anthropic 41 KB, OpenRouter 1 MB, the
  LiteLLM file 7 MB, read only when OpenAI or Anthropic's fallback is used). The Bedrock catalogue adds one read per region used
  by supported model ARNs. The US East (N. Virginia) response was 1.52 MB on 1 January 2027.
- The server refuses redirects. A source that moves fails the read until its address is updated in the code.
  The size limit is 2 MB per price page and 12 MB per JSON catalogue.
- Roll back: revert the commit. The `model_prices` table can stay unused; costs already written are ordinary
  `list_estimate` rows.

## In real use: day 1, restarts, a week on, owner away

Nobody repeats a step: no owner step, daily or otherwise.

- **Day 1.** The first run on an unpriced model gets its price read before the cost is saved, earlier unpriced runs of
  that model are costed, and Funding's "Prices used" fold shows each price's source and read time.
- **Restarts and updates.** Pending retries and the "daily read due" time are stored in the database (`model_prices`,
  `model_prices_refresh`), so a server restart or update neither loses a retry nor re-reads early. The reads come from the
  server, so a runner rebuild changes nothing and no network-guard line exists to lose.
- **A week on.** The daily read runs about 7 times. A price that moved more than 2x is held, the old price keeps being
  used, and the CEO gets one card; the same figure read again the next day raises nothing new (same card key), and
  `keep` stops it being held again.
- **Owner away.** Nothing waits on the owner. A lookup that fails every retry raises one CEO card with the reason; the
  CEO, not the owner, sees it and the card closes by itself when a price is later stored. The held-price card is also the
  CEO's, decided with `model_prices`; it is not phone-approvable.

## When a source changes shape

Every parser reads by header names and refuses a price of zero (except OpenRouter's free models), a negative one or one
above $1,000 per million. A page that no longer has the table fails the read instead of storing a wrong figure: a new
model ends at "no price known" with its card, and stored prices stay as they were, with the unreadable-list card after
a day. Add the new shape to the parser and a fixture in `apps/server/test/fixtures/price-sources/`.
