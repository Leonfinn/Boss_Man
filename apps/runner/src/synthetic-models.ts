// BOS-4306: OpenCode learns Synthetic's models from models.dev, which can trail Synthetic by days: the
// DeepSeek V4.1 Flash 12/14 model was offered by Synthetic but missing from OpenCode (so from the model
// picker, and a run on it ended on ProviderModelNotFoundError). Synthetic's own model list needs no key, so
// the runner reads it and hands every `hf:` model to OpenCode in its provider config. A new Synthetic model
// then appears with no Boss Man release. A model OpenCode already knows is given the same facts; an entry the
// owner set up by hand in OPENCODE_CONFIG_CONTENT always wins (opencodeEnv).
export const SYNTHETIC_MODELS_URL = "https://api.synthetic.new/openai/v1/models";
const TTL_MS = 60 * 60_000;
const TIMEOUT_MS = 5_000;

export type SyntheticModelConfig = Record<string, { name: string; tool_call: boolean; reasoning: boolean; limit?: { context: number; output: number }; modalities?: { input: string[]; output: string[] } }>;

type ListedModel = { id?: unknown; display_name?: unknown; context_length?: unknown; max_output_length?: unknown; supported_features?: unknown; input_modalities?: unknown; output_modalities?: unknown };

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** Synthetic's model list turned into OpenCode provider models. Only the `hf:` models: its `syn:` and `infinite:` aliases are not provider models. */
export function syntheticModelConfig(body: unknown): SyntheticModelConfig {
  const data = (body as { data?: unknown } | null)?.data;
  const out: SyntheticModelConfig = {};
  if (!Array.isArray(data)) return out;
  for (const m of data as ListedModel[]) {
    if (typeof m?.id !== "string" || !m.id.startsWith("hf:")) continue;
    const features = strings(m.supported_features);
    // Agents need tool calls (the same filter the gateway list uses).
    if (!features.includes("tools")) continue;
    const context = typeof m.context_length === "number" ? m.context_length : 0;
    const output = typeof m.max_output_length === "number" ? m.max_output_length : 0;
    const input = strings(m.input_modalities);
    const outputs = strings(m.output_modalities);
    out[m.id] = {
      name: typeof m.display_name === "string" && m.display_name ? m.display_name : m.id,
      tool_call: true,
      reasoning: features.includes("reasoning"),
      ...(context > 0 && output > 0 ? { limit: { context, output } } : {}),
      ...(input.length && outputs.length ? { modalities: { input, output: outputs } } : {}),
    };
  }
  return out;
}

// shortcut: the last good answer is kept per runner process; lost on restart, harmless because the next run or probe fetches again (1 h TTL).
let cached: { at: number; models: SyntheticModelConfig } | null = null;
let failedAt: number | null = null;
const RETRY_MS = 5 * 60_000;

/** Reads Synthetic's list at most once an hour. A failure keeps the last good answer (or none) and is not retried for 5 minutes, so an offline runner doesn't wait 5 seconds on every run: it never stops a run or a probe. */
export async function refreshSyntheticModels(opts: { fetch?: typeof fetch; now?: () => number } = {}): Promise<void> {
  const now = opts.now ?? Date.now;
  if (cached && now() - cached.at < TTL_MS) return;
  if (failedAt !== null && now() - failedAt < RETRY_MS) return;
  try {
    const res = await (opts.fetch ?? fetch)(SYNTHETIC_MODELS_URL, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const models = res.ok ? syntheticModelConfig(await res.json()) : {};
    if (Object.keys(models).length) {
      cached = { at: now(), models };
      failedAt = null;
    } else failedAt = now();
  } catch {
    // Offline or slow: OpenCode's own list is still there.
    failedAt = now();
  }
}

/** The last list read, for opencodeEnv; empty before the first read. */
export const syntheticModelsRead = (): SyntheticModelConfig => cached?.models ?? {};

/** Tests only: forget the last list. */
export function forgetSyntheticModels() {
  cached = null;
  failedAt = null;
}
