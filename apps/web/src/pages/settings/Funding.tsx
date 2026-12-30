import { useState, type FormEvent } from "react";
import { api, type Company, type FundingSource, type FundingStatus, type Project } from "../../api";
import { fundingKindLabel, providerLabel } from "@boss-man/shared";
import { usePoll } from "../../hooks";
import { ProjectBudget } from "../ProjectBudget";
import { Section, useAction } from "./shared";
import { Loader } from "../../components/Loader";
import { LoadError } from "../../components/LoadError";

const PROVIDERS: Array<[string, string]> = [
  ["anthropic", "Anthropic"],
  ["openai", "OpenAI"],
  ["bedrock", "Amazon Bedrock"],
  ["foundry", "Microsoft Foundry"],
  ["gateway", "LLM gateway"],
  ["openrouter", "OpenRouter"],
  ["ollama", "Ollama"],
  ["synthetic", "Synthetic"],
  ["google", "Google"],
];
/**
 * Mirrors the server's rule: a subscription is only a Claude, ChatGPT, Ollama Cloud, Synthetic or Google AI plan, and
 * Google is only ever a subscription (signed in to on the runner, BOS-3379).
 */
const providerFits = (kind: string, provider: string) =>
  provider === "google" ? kind === "subscription" : kind !== "subscription" || provider === "anthropic" || provider === "openai" || provider === "ollama" || provider === "synthetic";

type KeyProvider = "ollama" | "openrouter" | "synthetic";
const isKeyProvider = (p: string): p is KeyProvider => p === "ollama" || p === "openrouter" || p === "synthetic";
const KEY_ENV: Record<KeyProvider, string> = { ollama: "OLLAMA_API_KEY", openrouter: "OPENROUTER_API_KEY", synthetic: "SYNTHETIC_API_KEY" };
const withArticle = (label: string) => `${/^[aeiou]/i.test(label) ? "an" : "a"} ${label}`;

/**
 * The key picker for a source whose provider figure the card reads with a key attached to it (BOS-4260): Ollama's
 * balance, OpenRouter's usage and Synthetic's quota can each be read with an account key, so each can name its own.
 */
export function FundingKeyField({
  provider,
  value,
  secrets,
  onChange,
}: {
  provider: KeyProvider;
  value: string;
  secrets: Array<{ id: string; name: string; kind: string }>;
  onChange: (secretId: string) => void;
}) {
  const envName = KEY_ENV[provider];
  const what =
    provider === "ollama" ? "Ollama's own balance and usage" : provider === "openrouter" ? "OpenRouter's own usage" : "Synthetic's own quota";
  return (
    <div className="field funding-key-field">
      <label htmlFor="fs-provider-key">
        {provider === "ollama" ? "Ollama account key" : provider === "openrouter" ? "OpenRouter account key" : "Synthetic account key"}
      </label>
      <select id="fs-provider-key" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">None (company key)</option>
        {secrets
          .filter((t) => t.kind === "generic")
          .map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
      </select>
      <small className="muted">
        The card reads {what} with this key, or with {envName} from Settings → Secrets when none is picked. Add the key under Settings → Secrets first.
      </small>
    </div>
  );
}

export function Funding({ company, onChanged, inSettings }: { company: Company; onChanged: () => void; inSettings?: boolean }) {
  const sources = usePoll((signal) => api<FundingSource[]>("/api/funding-sources", { signal }), 30_000, "sources");
  const blank = { name: "", kind: "subscription", provider: "anthropic", grant: "", anchor: "", secretId: "" };
  const [form, setForm] = useState(blank);
  const [editing, setEditing] = useState<FundingSource | null>(null);
  const act = useAction();
  // Ollama's balance and OpenRouter's usage are read with a key attached to the source (BOS-4260): list the
  // owner's secrets so one can be picked here.
  const keyProvider = isKeyProvider(form.provider) ? form.provider : null;
  const wantsKey = keyProvider !== null;
  const secrets = usePoll(
    (signal) => (wantsKey ? api<Array<{ id: string; name: string; kind: string }>>("/api/secrets", { signal }) : Promise.resolve([])),
    60_000,
    wantsKey ? "secrets-for-provider-source" : "secrets-for-provider-source-off",
  );
  const edit = (s: FundingSource) => {
    setEditing(s);
    setForm({
      name: s.name,
      kind: s.kind,
      provider: s.provider,
      grant: s.monthlyGrantMicros != null ? String(s.monthlyGrantMicros / 1e6) : "",
      anchor: s.cycleAnchor?.slice(0, 10) ?? "",
      secretId: isKeyProvider(s.provider) ? (s.secretId ?? "") : "",
    });
  };
  const remove = (s: FundingSource) => {
    void act.run(async () => {
      const status = await api<FundingStatus>(`/api/funding-sources/${s.id}/status`);
      const n = status.assignedAgents?.length ?? 0;
      const question =
        n === 0
          ? `Delete ${s.name}? No agents run on it.`
          : n === 1
            ? `Delete ${s.name}? 1 agent runs on it. You'll need to choose another account for it on the Agents page.`
            : `Delete ${s.name}? ${n} agents run on it. You'll need to choose another account for them on the Agents page.`;
      if (!window.confirm(question)) return;
      const r = await api<{ agentsUnlinked: number; chatgptSignOut?: { message: string | null } }>(`/api/funding-sources/${s.id}`, { method: "DELETE" });
      sources.reload();
      onChanged?.();
      const deleted =
        r.agentsUnlinked === 0
          ? "Deleted. No agents were using it."
          : r.agentsUnlinked === 1
            ? "Deleted. 1 agent needs another account: choose one on the Agents page."
            : `Deleted. ${r.agentsUnlinked} agents need another account: choose one on the Agents page.`;
      return [deleted, r.chatgptSignOut?.message].filter(Boolean).join(" ");
    });
  };
  const add = (e: FormEvent) => {
    e.preventDefault();
    void act.run(async () => {
      await api(editing ? `/api/funding-sources/${editing.id}` : "/api/funding-sources", {
        method: editing ? "PATCH" : "POST",
        body: {
          name: form.name,
          kind: form.kind,
          provider: form.provider,
          ...(form.kind === "api_credit" && form.grant ? { monthlyGrantUsd: Number(form.grant) } : {}),
          ...(form.kind === "api_credit" && form.anchor ? { cycleAnchor: form.anchor } : {}),
          // An Ollama or OpenRouter source can name its own key; clearing it on an edit sends null so the company's
          // key from Settings → Secrets is used again.
          ...(keyProvider ? { secretId: form.secretId || (editing ? null : undefined) } : {}),
        },
      });
      setForm(editing ? blank : { ...form, name: "", grant: "", anchor: "", secretId: "" });
      setEditing(null);
      sources.reload();
      onChanged?.();
      return editing ? "Saved." : "Added.";
    });
  };
  return (
    <Section id="funding-h" title="Funding sources">
      <p className="muted" style={{ fontSize: 14 }}>
        {inSettings
          ? "These are the accounts your agents run on. Add one here, then choose it for an agent on the Agents page."
          : "Choose which of your accounts the CEO runs on. The CEO's work counts towards that account's bill or allowance. You can choose a different account for any other agent later, on the Agents page."}
      </p>
      {sources.data && sources.data.length > 0 && (
        <ul style={{ margin: 0, paddingLeft: 18 }}>
          {sources.data.map((s) => (
            <li key={s.id}>
              {s.name} <span className="muted">· {fundingKindLabel(s.kind)} · {providerLabel(s.provider)}</span>{" "}
              <button type="button" className="btn small" aria-label={`Edit ${s.name}`} onClick={() => edit(s)}>
                Edit
              </button>{" "}
              <button type="button" className="btn small" aria-label={`Delete ${s.name}`} disabled={act.busy} onClick={() => remove(s)}>
                Delete
              </button>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={add} style={{ display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", alignItems: "start" }}>
        <div className="field">
          <label htmlFor="fs-name">{editing ? `Editing ${editing.name}` : "New funding source"}</label>
          <input id="fs-name" required placeholder="Claude Max" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </div>
        <div className="field">
          <label htmlFor="fs-kind">Kind</label>
          <select
            id="fs-kind"
            value={form.kind}
            onChange={(e) => {
              const kind = e.target.value;
              const provider = providerFits(kind, form.provider) ? form.provider : "anthropic";
              setForm({ ...form, kind, provider, secretId: provider === form.provider ? form.secretId : "" });
            }}
          >
            <option value="subscription">Monthly plan</option>
            <option value="api_credit">API key with a monthly credit</option>
            <option value="api_payg">API key, pay for what you use</option>
            <option value="usage_credits">Extra usage credits</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="fs-provider">Provider</label>
          <select id="fs-provider" value={form.provider} onChange={(e) => setForm({ ...form, provider: e.target.value, secretId: "" })}>
            {PROVIDERS.filter(([id]) => providerFits(form.kind, id)).map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </div>
        {keyProvider && (
          <FundingKeyField
            provider={keyProvider}
            value={form.secretId}
            secrets={secrets.data ?? []}
            onChange={(secretId) => setForm({ ...form, secretId })}
          />
        )}
        {editing?.secretId && editing.provider !== form.provider && (
          <p className="card-warning" role="status" data-testid="funding-key-removed-warning" style={{ gridColumn: "1 / -1", margin: 0 }}>
            The current key belongs to {providerLabel(editing.provider)} and will be taken off when you save.
            {form.secretId
              ? ` The ${providerLabel(form.provider)} key you chose will be attached instead.`
              : keyProvider
                ? ` Choose a key for ${providerLabel(form.provider)} if you want one attached to this source.`
                : ` This form can't attach a key to ${withArticle(providerLabel(form.provider))} source.`}
          </p>
        )}
        <details style={{ gridColumn: "1 / -1" }}>
          <summary>What the provider controls</summary>
          <div className="muted" style={{ fontSize: 14, display: "flex", flexDirection: "column", gap: 6, marginTop: 6 }}>
            <p>
              The provider decides which service lists models for an API-key source (Anthropic, OpenAI and LLM gateways such as OpenRouter; Bedrock and Foundry use the list Claude Code reports from the runner) and labels the quota readings. It doesn't deliver the credential: agents get that from the Secrets page, as environment variables.
            </p>
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              <li>Monthly plan + Anthropic: a Claude Pro or Max plan, run with a setup-token (<code>CLAUDE_CODE_OAUTH_TOKEN</code>).</li>
              <li>Monthly plan + OpenAI: a ChatGPT plan, used by Codex agents. Add it, then press Continue with ChatGPT on its card below; nothing goes in Secrets.</li>
              <li>Monthly plan + Ollama or Synthetic: an Ollama Cloud or Synthetic plan, used by OpenCode agents.</li>
              <li>Monthly plan + Google: a Google AI plan, used only by Antigravity agents through Google's own tool on the runner. Add it, then press Sign in to Google on its card below; nothing goes in Secrets.</li>
              <li>API key kinds: a key from that provider (Anthropic, OpenAI).</li>
              <li>
                Amazon Bedrock (API key kinds only): add three credentials with "Other": <code>CLAUDE_CODE_USE_BEDROCK</code> = 1, <code>AWS_REGION</code> and <code>AWS_BEARER_TOKEN_BEDROCK</code> (a Bedrock API key). Name models as Bedrock IDs, e.g. <code>us.anthropic.claude-sonnet-4-6</code>.
              </li>
              <li>
                Microsoft Foundry (API key kinds only): <code>CLAUDE_CODE_USE_FOUNDRY</code> = 1, <code>ANTHROPIC_FOUNDRY_RESOURCE</code> (the resource name) and <code>ANTHROPIC_FOUNDRY_API_KEY</code>. Model names are your deployment names.
              </li>
              <li>
                LLM gateway (API key kinds only): <code>ANTHROPIC_BASE_URL</code> and <code>ANTHROPIC_AUTH_TOKEN</code>, for a gateway that serves Claude models in the Anthropic format. For OpenRouter: <code>https://openrouter.ai/api</code>, and the OpenRouter key on this funding source; the model list then comes from OpenRouter. Claude Code is only supported on Claude models, so others are marked "may not work".
              </li>
            </ul>
            <p>Claude agents only: Codex runs on OpenAI.</p>
            <p>
              OpenCode agents (pick "OpenCode" when hiring) read <code>OPENROUTER_API_KEY</code>, <code>OLLAMA_API_KEY</code> (Ollama Cloud), <code>SYNTHETIC_API_KEY</code> (Synthetic), <code>OPENAI_API_KEY</code> and <code>ANTHROPIC_API_KEY</code> by themselves; models are named <code>provider/model</code>. A local Ollama has no key: add a credential with "Other" named <code>OPENCODE_CONFIG_CONTENT</code>, whose value is JSON such as{" "}
              <code>{`{"provider":{"ollama":{"npm":"@ai-sdk/openai-compatible","name":"Ollama","options":{"baseURL":"http://192.168.1.50:11434/v1"},"models":{"qwen3:8b":{"name":"Qwen3 8B"}}}}}`}</code>.
            </p>
            <p>
              That example uses the address of the computer running Ollama on your network, not <code>host.docker.internal</code>: a runner container can't reach that name (Linux doesn't set it up, and on Docker Desktop the network guard blocks it). Make Ollama listen on all network interfaces (its <code>OLLAMA_HOST=0.0.0.0:11434</code> setting) and replace <code>192.168.1.50</code> with that computer's address. Then open the address and port for the company under Settings → Server and runner → This server → Network guard → Extra addresses for a company (here <code>192.168.1.50:11434</code>).
            </p>
          </div>
        </details>
        {form.kind === "api_credit" && (
          <>
            <div className="field">
              <label htmlFor="fs-grant">Monthly grant (USD)</label>
              <input id="fs-grant" type="number" min="0" step="0.01" value={form.grant} onChange={(e) => setForm({ ...form, grant: e.target.value })} />
            </div>
            <div className="field">
              <label htmlFor="fs-anchor">Cycle starts on</label>
              <input id="fs-anchor" type="date" value={form.anchor} onChange={(e) => setForm({ ...form, anchor: e.target.value })} />
            </div>
          </>
        )}
        {editing && <p className="muted" style={{ gridColumn: "1 / -1", fontSize: 14 }}>Spend already recorded stays, but it's counted by this source's current kind, so changing the kind changes how past spend counts too (for example, a subscription's spend never counts toward money caps).</p>}
        <div style={{ display: "flex", gap: 8 }}>
          <button className="btn primary" type="submit" disabled={act.busy}>
            {editing ? "Save" : "Add funding source"}
          </button>
          {editing && (
            <button className="btn" type="button" onClick={() => (setEditing(null), setForm(blank))}>
              Cancel
            </button>
          )}
        </div>
      </form>
      {act.view}
    </Section>
  );
}

/** Each project's budget (Funding → Caps, BOS-1018): the same figures the project's Budget tab shows. */
export function ProjectBudgets({ company }: { company: Company }) {
  const projects = usePoll((signal) => api<Project[]>(`/api/companies/${company.id}/projects`, { signal }), 60_000, `settings-budgets-${company.id}`);
  const rows = (projects.data ?? []).filter((p) => !p.archivedAt);
  return (
    <Section id="budgets-h" title="Caps per project">
      <p className="muted" style={{ fontSize: 14 }}>
        What each project has cost on API and credit runs (list-price estimates, not a bill), and its cap per task and per month. Runs paid from a subscription are left out of the dollar figures. Set a project's caps on its Config tab.
      </p>
      {projects.error && projects.data === null ? <LoadError what="the projects" message={projects.error.message} onRetry={projects.reload} /> : projects.data === null ? <Loader label="Loading projects" /> : rows.length === 0 ? <p className="muted">No projects yet. Add one on the Projects page.</p> : (
        <div style={{ display: "flex", flexDirection: "column" }}>
          {rows.map((p) => (
            <div key={p.id} className="project-spend-block">
              <ProjectBudget project={p} heading={p.name} />
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}
