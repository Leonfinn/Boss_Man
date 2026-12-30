import { Fragment, useState, type FormEvent } from "react";
import { defaultTokenLifeDays, endsOnDay, isKeptFromAgents, KEY_ACCESS_LINES, ownerTerm, ownerTermsIn, type KeyAccess } from "@boss-man/shared";
import { api, type Agent, type Company } from "../../api";
import { usePoll } from "../../hooks";
import { SaveButton, useSaveState } from "../../components/SaveButton";
import { AgentChoice, NOBODY_CHOSEN, whoBody, whoIsChosen, whoSentence, type WhoGetsIt } from "../../components/AgentChoice";
import { LoadError } from "../../components/LoadError";
import { Loader } from "../../components/Loader";
import { Section, useAction } from "./shared";

/** What each kind of credential is called inside an agent's environment by default. */
const CREDENTIALS = [
  { kind: "claude_oauth_token", label: "Claude setup-token", env: "CLAUDE_CODE_OAUTH_TOKEN", help: "Run `claude setup-token` on your own computer and paste the token it prints." },
  { kind: "generic", label: "Git token (GitHub or Gitea)", env: "GIT_TOKEN", help: "GitHub: a fine-grained token for the company's repos, with Contents, Pull requests and Workflows read and write, plus Actions read and write (so Boss Man can read CI runs, and run again a job that failed by chance). Gitea: a token with the write:repository scope." },
  { kind: "generic", label: "Merge gate token (second account)", env: "GIT_CI_TOKEN", help: "Optional. GitHub's Terms (https://docs.github.com/en/site-policy/github-terms/github-terms-of-service, section B.3) allow one machine account in addition to your own free account: you create it yourself, accept the Terms for it, give it an email address you read, and keep it for automated tasks only. The Terms say you are responsible for that account, so write in its profile that it is a machine account for this project and who runs it, and keep to this one. A classic token (scopes repo and workflow) from a second GitHub account that is a collaborator on the company's repo; a fine-grained token can't reach a repo you are only a collaborator on (if an organisation owns the repo, a fine-grained token with the organisation as resource owner works). A classic token can't be limited to one repo, so keep the limit in the account: a dedicated one that is a collaborator only on this repo, owns no repos and belongs to no organisations. Give the token 90 days and tick This secret expires, set Ends on to the same date, so a card reminds you a week before it ends (the gate's pushes fail if it lapses); for a token with no expiry, leave This secret expires unticked. Boss Man pushes its merge-check branches (bossman-ci/...) with it, so GitHub's failed-run emails go to that account, not yours, and re-runs a job that failed by chance with it, so your own token doesn't need Actions write (the repo scope covers it)." },
  { kind: "anthropic_api_key", label: "Anthropic API key", env: "ANTHROPIC_API_KEY", help: "From the Anthropic Console. Runs on it are billed to your API credit." },
  { kind: "openai_api_key", label: "OpenAI API key", env: "OPENAI_API_KEY", help: "For Codex agents." },
  { kind: "generic", label: "OpenRouter API key", env: "OPENROUTER_API_KEY", help: "For OpenCode agents. Models are named openrouter/<model>." },
  { kind: "generic", label: "Ollama Cloud API key", env: "OLLAMA_API_KEY", help: "For OpenCode agents. Models are named ollama-cloud/<model>." },
  { kind: "generic", label: "Synthetic API key", env: "SYNTHETIC_API_KEY", help: "For OpenCode agents. Models are named synthetic/<model>, e.g. synthetic/hf:deepseek-ai/DeepSeek-V4.1-Flash-1017" },
  { kind: "generic", label: "GitHub watcher token", env: "GITHUB_WATCH_TOKEN", help: "A fine-grained GitHub token for the project's GitHub watcher: Metadata read, plus Issues, Discussions, Secret scanning alerts and Dependabot alerts read and write (write lets Support answer and close issues and discussions, and the security reviewer close an alert, from inside Boss Man; it changes nothing else on GitHub)." },
  { kind: "generic", label: "Other", env: "", help: "Any other value an agent needs, under the variable name you choose. Some names, such as GIT_TOKEN, NPM_TOKEN and GITHUB_WATCH_TOKEN, are never handed to an agent; the form says so when you use one." },
] as const;

type Grant = { id: string; envName: string; secretId: string; secretName: string; hint: string | null; deployTargetId: string | null; agentIds: string[]; expiresAt: string | null; access: KeyAccess };
type Secret = { id: string; name: string; kind: string; hint: string | null; expiresAt: string | null };

/** A setup-token can only be proved by Claude Code, so its check runs on the runner (R58). */
const CLAUDE_TOKEN_ENV = "CLAUDE_CODE_OAUTH_TOKEN";

/** Which of the company's agents get a key; none ticked means all of them. */
function GrantAgents({ grant, agents, busy, onSave }: { grant: Grant; agents: Agent[]; busy: boolean; onSave: (ids: string[]) => void }) {
  const [picked, setPicked] = useState(grant.agentIds);
  const names = agents.filter((a) => grant.agentIds.includes(a.id)).map((a) => a.name);
  return (
    <div>
      <details onToggle={(e) => e.currentTarget.open && setPicked(grant.agentIds)}>
        <summary aria-label={`Agents for ${grant.envName}`}>
          {names.length ? `Only ${names.join(", ")}` : "Every agent"} <span className="muted">({names.length ? "change" : "limit to some"})</span>
        </summary>
        <fieldset style={{ border: 0, padding: 0, margin: "6px 0" }}>
          <legend className="muted" style={{ fontSize: 13 }}>Leave all unticked to give the key to every agent in this company.</legend>
          {agents.map((a) => (
            <label key={a.id} style={{ display: "block" }}>
              <input type="checkbox" checked={picked.includes(a.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, a.id] : picked.filter((id) => id !== a.id))} /> {a.name}
            </label>
          ))}
        </fieldset>
        <SaveButton dirty={[...picked].sort().join() !== [...grant.agentIds].sort().join()} saved={false} busy={busy} onClick={() => onSave(picked)} ariaLabel={`Save agents for ${grant.envName}`} />
      </details>
    </div>
  );
}

export function Credentials({ company, onChanged, title = "Credentials" }: { company: Company; onChanged?: () => void; title?: string }) {
  const grants = usePoll((signal) => api<Grant[]>(`/api/companies/${company.id}/grants`, { signal }), 30_000, `grants-${company.id}`);
  const targets = usePoll((signal) => api<{ id: string; name: string }[]>(`/api/companies/${company.id}/deploy-targets`, { signal }), 30_000, `deploy-targets-${company.id}`);
  const secrets = usePoll((signal) => api<Secret[]>("/api/secrets", { signal }), 30_000, "secrets");
  // No default kind: a value checked as the wrong kind fails confusingly, so the owner always picks.
  const [choice, setChoice] = useState(-1);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [env, setEnv] = useState("");
  const [existing, setExisting] = useState("");
  // An end date is opt-in (BOS-4012): unticked by default, so a new token saves with no end date unless the owner asks
  // for one. The date starts blank (never a pre-filled today), because an untouched date box reads as already filled in.
  const [expires, setExpires] = useState(false);
  const [endsOn, setEndsOn] = useState("");
  // BOS-4444: who gets the key is chosen before it is saved; nothing is chosen to start with.
  const [who, setWho] = useState<WhoGetsIt>(NOBODY_CHOSEN);
  const act = useAction();
  const sv = useSaveState({ choice, name, value, env, existing, endsOn, expires, who });
  const c = CREDENTIALS[choice];
  const kept = isKeptFromAgents(env);
  // A pasted key file (e.g. a Google service-account JSON) only fits "Other".
  const looksLikeJson = !!c && c.kind !== "generic" && value.trim().startsWith("{");
  // The name is only the label in the secret store; left blank it follows the variable for "Other".
  const defaultName = !c ? "" : c.env ? `${company.name} ${c.label}` : env;
  const describe = (r: { problems?: string[]; live: { ok: boolean; message: string } | null }) => {
    const problems = r.problems?.length ? ` ${r.problems.join(" ")}` : "";
    if (r.live) {
      if (!r.live.ok) throw new Error(`${r.live.message}${problems}`);
      return `${r.live.message}${problems}`;
    }
    if (problems) throw new Error(problems.trim());
    return c?.kind === "claude_oauth_token" ? "The format looks right. A setup-token can only be fully checked by Claude Code itself: save it, then choose Check with Claude." : "The format looks right. Boss Man can't ask a provider about this kind of value.";
  };
  const check = () =>
    void act.run(async () => describe(await api<{ problems: string[]; live: { ok: boolean; message: string } | null }>("/api/secrets/check", { method: "POST", body: { kind: c!.kind, value } })));
  const checkSaved = (g: Grant) =>
    void act.run(async () => {
      if (g.envName === CLAUDE_TOKEN_ENV) {
        const r = await api<{ ok: boolean; message: string; status?: string }>(`/api/companies/${company.id}/check-claude`, { method: "POST" });
        if (!r.ok) {
          if (r.status === "refused")
            throw new Error(
              `${g.secretName}: Claude didn't accept this token. It may have expired, or part of it may be missing. To make a new one, run claude setup-token on your own computer and copy the whole token. Then open ${g.secretName} under All stored secrets below, paste the token into "Rotate: new value" and press Rotate. After that, press Check with Claude again.`,
            );
          throw new Error(`${g.secretName}: ${r.message}`);
        }
        return `${g.secretName}: ${r.message}`;
      }
      const r = await api<{ live: { ok: boolean; message: string } | null }>(`/api/secrets/${g.secretId}/check`, { method: "POST" });
      if (!r.live) return `${g.secretName}: Boss Man can't ask a provider about this kind of value.`;
      if (!r.live.ok) throw new Error(`${g.secretName}: ${r.live.message}`);
      return `${g.secretName}: ${r.live.message}`;
    });

  // Stops this company getting the value; the secret itself stays, for other companies or to grant again.
  const remove = (g: Grant) =>
    window.confirm(`Stop giving ${g.secretName} to ${company.name} as ${g.envName}? The secret itself is kept.`) &&
    void act.run(async () => {
      await api(`/api/grants/${g.id}`, { method: "DELETE" });
      grants.reload();
      onChanged?.();
      return `${company.name}'s agents no longer get ${g.envName} (from the next run). ${g.secretName} is still stored; delete it under All stored secrets if nothing else uses it.`;
    });

  const setAgents = (g: Grant, ids: string[]) =>
    void act.run(async () => {
      await api(`/api/grants/${g.id}/agents`, { method: "PUT", body: { agentIds: ids } });
      grants.reload();
      return ids.length ? `${g.envName} now goes only to the agents you ticked (from the next run).` : `${g.envName} goes to every agent in ${company.name} (from the next run).`;
    });

  const add = (e: FormEvent) => {
    e.preventDefault();
    // A ticked "expires" with no date is refused before saving: the server would store it with no end date, which is
    // not what the owner asked for once they ticked the box.
    if (!existing && expires && !endsOn) {
      void act.run(async () => {
        throw new Error("Choose the date this secret expires, or untick 'This secret expires' for one that never expires.");
      });
      return;
    }
    void act.run(async () => {
      if (!kept && !whoIsChosen(who)) throw new Error("Choose which agents get this key: every agent, or the ones you tick.");
      let secretId = existing;
      let warnings: string[] = [];
      if (!secretId) {
        const created = await api<{ secret: { id: string }; warnings: string[] }>("/api/secrets", { method: "POST", body: { name: name.trim() || defaultName, kind: c!.kind, value, ...(expires && endsOn ? { endsOn } : {}) } });
        secretId = created.secret.id;
        warnings = created.warnings;
      }
      await api(`/api/secrets/${secretId}/grants`, { method: "POST", body: { companyId: company.id, envName: env, ...(kept ? { everyAgent: true } : whoBody(who)) } });
      const said = kept ? `No agent is handed ${env}.` : whoSentence(who, company.agents, env);
      // Each new credential starts from a blank form, so nothing carries over from the last one.
      setValue("");
      setName("");
      setExisting("");
      setChoice(-1);
      setEnv("");
      setExpires(false);
      setEndsOn("");
      setWho(NOBODY_CHOSEN);
      sv.markSaved({ choice: -1, name: "", value: "", env: "", existing: "", endsOn: "", expires: false, who: NOBODY_CHOSEN });
      grants.reload();
      secrets.reload();
      onChanged?.();
      return `Saved. ${said}${warnings.length ? ` Note: ${warnings.join(" ")}` : ""}`;
    });
  };

  return (
    <Section id="creds-h" title={title}>
      <p className="muted" style={{ fontSize: 14 }}>
        Values are encrypted on the server and never shown again. The line under each key says who can use it. Each value is checked when saved, e.g. for stray spaces.
      </p>
      {grants.data?.some((g) => ownerTermsIn(KEY_ACCESS_LINES[g.access]).some((t) => t.id === "agent-fence")) && (
        <p className="muted" style={{ fontSize: 14 }} data-testid="agent-fence-meaning">
          <strong>Agent fence:</strong> {ownerTerm("agent-fence")?.meaning}
        </p>
      )}
      {grants.data?.length ? (
        <div className="table-wrap" style={{ containerType: "inline-size" }}>
          {/* stack-table: on a phone each row stacks as label/value lines instead of squeezing the cells (styles.css, BOS-3137/BOS-5171). */}
          <table className="table stack-table credentials-table">
            <thead>
              <tr>
                <th scope="col">Variable</th>
                <th scope="col">Secret</th>
                <th scope="col">Ends in</th>
                <th scope="col">Used for</th>
                <th scope="col">Agents</th>
                <th scope="col">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {grants.data.map((g) => (
                <Fragment key={g.id}>
                  <tr>
                    <td data-label="Variable" className="mono">{g.envName}</td>
                    <td data-label="Secret">{g.secretName}</td>
                    <td data-label="Ends in" className="mono muted">{g.expiresAt ? endsOnDay(g.expiresAt) : "No end date"}</td>
                    <td data-label="Used for">{g.deployTargetId ? (targets.data?.find((t) => t.id === g.deployTargetId)?.name ?? "One deploy target") : "Every run"}</td>
                    <td data-label="Agents">
                      <GrantAgents key={g.agentIds.join()} grant={g} agents={company.agents} busy={act.busy} onSave={(ids) => setAgents(g, ids)} />
                    </td>
                    <td data-label="Actions">
                      <button type="button" className="btn small" disabled={act.busy} onClick={() => checkSaved(g)} style={{ whiteSpace: "nowrap" }} title={g.envName === CLAUDE_TOKEN_ENV ? "Runs one tiny prompt on the company's runner, using a little of the subscription allowance" : undefined}>
                        {g.envName === CLAUDE_TOKEN_ENV ? "Check with Claude" : "Check"}
                      </button>{" "}
                      <button type="button" className="btn small" disabled={act.busy} onClick={() => remove(g)} aria-label={`Remove ${g.envName} from ${company.name}`}>
                        Remove
                      </button>
                    </td>
                  </tr>
                  {/* Who can really use this key (BOS-4438): a full-width line under its row, never wider than the visible part of the table (100cqw, less the cell's padding), so a phone reads it without scrolling sideways. */}
                  <tr className="credentials-access-row" style={{ borderTop: 0 }}>
                    <td colSpan={6} style={{ paddingTop: 0 }}>
                      <p className="muted" style={{ fontSize: 13, margin: 0, maxWidth: "min(110ch, calc(100cqw - 32px))" }} data-testid={`grant-access-line-${g.envName}`}>
                        {KEY_ACCESS_LINES[g.access]}
                      </p>
                    </td>
                  </tr>
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      ) : grants.data ? (
        <p>No credentials yet. Agents need at least a Claude setup-token or an API key to run.</p>
      ) : grants.error ? (
        <LoadError what="the credentials" message={grants.error.message} onRetry={grants.reload} />
      ) : (
        <Loader label="Loading the credentials" size={16} />
      )}
      {grants.data?.some((g) => g.envName === CLAUDE_TOKEN_ENV) && (
        <p className="muted" style={{ fontSize: 13 }}>
          <strong>Check with Claude</strong> runs one tiny prompt on the company's runner, so it uses a little of the subscription allowance and can take a minute.
        </p>
      )}
      <form onSubmit={add} style={{ display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", alignItems: "end" }}>
        <div className="field">
          <label htmlFor="cred-kind">Add</label>
          <select
            id="cred-kind"
            required={!existing}
            value={choice < 0 ? "" : choice}
            onChange={(e) => {
              const i = Number(e.target.value);
              setChoice(i);
              setEnv(CREDENTIALS[i]!.env);
              // Changing what is being added starts expiry fresh: unticked, with no date (BOS-4012).
              setExpires(false);
              setEndsOn("");
            }}
          >
            <option value="" disabled>
              Choose what you're adding
            </option>
            {CREDENTIALS.map((k, i) => (
              <option key={k.label} value={i}>
                {k.label}
              </option>
            ))}
          </select>
        </div>
        {(secrets.data?.length ?? 0) > 0 && (
          <div className="field">
            <label htmlFor="cred-existing">Value</label>
            <select id="cred-existing" value={existing} onChange={(e) => setExisting(e.target.value)}>
              <option value="">A new value</option>
              {secrets.data!.map((s) => (
                <option key={s.id} value={s.id}>
                  Reuse {s.name}
                  {s.hint ? ` (${s.hint})` : ""}
                </option>
              ))}
            </select>
          </div>
        )}
        {!existing && (
          <>
            <div className="field">
              <label htmlFor="cred-name">Name</label>
              <input id="cred-name" autoComplete="off" aria-describedby="cred-name-hint" placeholder={defaultName} value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="cred-value">Value</label>
              <input id="cred-value" type="password" autoComplete="off" spellCheck={false} required value={value} onChange={(e) => setValue(e.target.value)} />
            </div>
          </>
        )}
        <div className="field">
          <label htmlFor="cred-env">Variable name</label>
          <input id="cred-env" className="mono" autoComplete="off" required pattern="[A-Z_][A-Z0-9_]*" value={env} onChange={(e) => setEnv(e.target.value.toUpperCase())} />
        </div>
        {!existing && c && defaultTokenLifeDays(c.kind) !== null && (
          <div className="field" style={{ alignSelf: "start" }}>
            <label htmlFor="cred-expires" style={{ display: "flex", gap: 8, alignItems: "center", fontWeight: 400 }}>
              <input type="checkbox" id="cred-expires" aria-describedby="cred-ends-hint" checked={expires} onChange={(e) => setExpires(e.target.checked)} />
              This secret expires
            </label>
          </div>
        )}
        {!existing && c && expires && defaultTokenLifeDays(c.kind) !== null && (
          <div className="field">
            <label htmlFor="cred-ends">Ends on</label>
            <input id="cred-ends" type="date" aria-describedby="cred-ends-hint" value={endsOn} onChange={(e) => setEndsOn(e.target.value)} />
          </div>
        )}
        {kept ? (
          <p className="muted" style={{ fontSize: 13, margin: 0, gridColumn: "1 / -1" }}>
            No agent is handed a key saved as <code>{env}</code>: Boss Man keeps it out of every agent's environment, so you are not asked who gets it.
          </p>
        ) : (
          <AgentChoice agents={company.agents} value={who} onChange={setWho} />
        )}
        <div style={{ display: "flex", gap: 8 }}>
          {!existing && (
            <button className="btn" type="button" disabled={act.busy || !value.trim() || !c} onClick={check}>
              Check
            </button>
          )}
          <SaveButton {...sv} busy={act.busy} disabled={!kept && !whoIsChosen(who)} />
        </div>
      </form>
      {!existing && (
        <p id="cred-name-hint" className="muted" style={{ fontSize: 13 }}>
          <strong>Name</strong> is optional: it's how the value is listed under Secrets, and lets you reuse it in another company under a different variable name. Leave it blank to use the one shown. <strong>Variable name</strong> is what agents see.
        </p>
      )}
      {looksLikeJson && (
        <p role="alert" className="error" style={{ fontSize: 14 }}>
          This looks like a JSON key file (such as a Google service-account key), not a {c!.label}. Choose <strong>Other</strong> under Add, and keep the whole file as the value.
        </p>
      )}
      {c && (
        <p className="muted" style={{ fontSize: 13 }}>
          {c.help.split("`").map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part))}
        </p>
      )}
      {!existing && c && defaultTokenLifeDays(c.kind) !== null && (
        <p id="cred-ends-hint" className="muted" style={{ fontSize: 13 }}>
          <strong>This secret expires</strong> is optional. Leave it unticked for a token that never expires, and none is saved as ending. Tick it to choose the day the token stops working; a week before, you get one card saying how to replace it, and it closes by itself once you paste a new one.
        </p>
      )}
      {act.view}
    </Section>
  );
}
