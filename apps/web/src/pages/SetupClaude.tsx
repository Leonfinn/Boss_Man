// Set-up wizard steps (BOS-2815): "Connect" is one equal list of every way to pay for an agent, each with its
// own short steps, and saving one also makes the funding source and points the CEO at it; "The runner" is one
// status line. The full forms stay in Settings.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { CONNECT_OPTIONS, OTHER_PROVIDER_INTRO, OTHER_PROVIDER_STEPS, OTHER_PROVIDER_VALUES, accountLoginEnvs, connectAvailable, connectSaves, connectSetsUpElsewhere, connectValueHint, connectValueProblem, harnessReadsAccount, providerLabel, type ConnectOption, type TokenCheckStatus, type TokenCheckView } from "@boss-man/shared";
import { api, type Company } from "../api";
import { usePoll } from "../hooks";
import { LoadError } from "../components/LoadError";
import { Loader } from "../components/Loader";
import { useAction } from "./settings/shared";

type Grant = { id: string; envName: string; secretName: string; secretId?: string; deployTargetId?: string | null };
/** A set-up secret for a listed option that hasn't made the CEO's funding source yet (BOS-2815). */
export type ReadyFunding = { secretId: string; optionId: string };

/**
 * BOS-4861: the login env names an account really gives the company, read from its grants so the connect step chooses
 * the same program as the picker. Falls back to the row's saved login when the grants cannot be read.
 */
async function savedLoginEnvs(companyId: string, source: { secretId?: string | null; provider: string }, fallback?: string): Promise<string[]> {
  try {
    const list = await api<Grant[]>(`/api/companies/${companyId}/grants`);
    if (Array.isArray(list)) return accountLoginEnvs(source, list);
  } catch {
    /* fall back to the saved login below */
  }
  return fallback ? [fallback] : [];
}

/** What a half-finished save already made, so a retry carries on instead of making a second secret or source. */
type Made = { secretId?: string; granted?: boolean; sourceId?: string; replaced?: boolean; kindFrom?: string };
/** Existing logins the connect step already holds, by `env:<variable>`, so a pasted value replaces its secret instead of making a second. */
export type SourceBySecret = Record<string, string>;

const guideUrl = (slug: string) => `https://github.com/Leonfinn/Boss_Man/blob/main/apps/site/src/guides/${slug}.md`;

type SourceRow = { id: string; name?: string; kind: string; provider: string; secretId?: string | null };

/** BOS-5087: the wizard runs the setup-token test itself and records the result, so the step ticks only on a pass. */
export async function checkClaudeToken(companyId: string): Promise<TokenCheckView> {
  const r = await api<{ ok: boolean; message?: string; status?: TokenCheckStatus; reason?: TokenCheckView["reason"]; detail?: string }>(`/api/companies/${companyId}/check-claude`, { method: "POST" });
  if (r.status) return { status: r.status, message: r.message ?? "", ...(r.reason ? { reason: r.reason } : {}), ...(r.detail ? { detail: r.detail } : {}) };
  // An older server sends only ok/message: a pass stands, and anything else is not tested yet, never a refused token.
  if (r.ok) return { status: "passed", message: r.message ?? "Claude answered, so your token works." };
  return { status: "not_tested", reason: "other", message: "The test stopped before Claude answered. Wait a minute, then test it again.", ...(r.message ? { detail: r.message } : {}) };
}

/** The Claude test reason in the wizard, where the workspace step comes next and the step can be skipped. */
export function claudeReasonText(result: TokenCheckView, runnerConnected = false): string {
  if (result.reason === "runner_offline")
    return runnerConnected
      ? "Your agents' workspace is connected now, so you can test it."
      : "The test runs in your agents' workspace, which isn't connected yet. That is the next step. Once it is connected, come back and test it again.";
  return result.message;
}

type ChecklistCheck = { id: string; done?: boolean; test?: TokenCheckView; tests?: Record<string, TokenCheckView> };

/**
 * An option the connect step has already done: its key is granted to the company, so it pays for agents and
 * the step says so. Null when none is (the first save).
 */
export async function existingConnection(company: Company): Promise<ConnectOption | null> {
  const grants = await api<Grant[]>(`/api/companies/${company.id}/grants`);
  return CONNECT_OPTIONS.find((o) => o.secret && grants.some((g) => g.envName === o.secret!.envName)) ?? null;
}

/**
 * Saves a value for one listed option as the CEO's funding source, the way the setup token always has
 * (BOS-1495): the secret, its grant, the funding source, then the CEO's link. Returns down to the caller and
 * leaves what was made in `made`, so pressing Save again after a failure carries on rather than duplicating.
 * A company that already holds this option's key gets that secret's value replaced with the one pasted here, so a
 * new or rotated key actually takes effect (not a second secret, and never a silent reuse of the old value).
 */
export async function runConnect(o: ConnectOption & { secret: NonNullable<ConnectOption["secret"]> }, company: Company, value: string, made: Made, known: SourceBySecret): Promise<string> {
  // BOS-4444: the model login goes to every agent on purpose, so every agent can start in this one pass (and any agent hired later too); the step says so, and Settings → Secrets can narrow it afterwards.
  const grantBody = { companyId: company.id, envName: o.secret.envName, everyAgent: true };
  // An already save grants this option's key: that secret is used again, and its value replaced with the new one,
  // so changing a revoked key works and no second secret is made. The `replaced` flag stops a retry rotating twice.
  if (!made.secretId) made.secretId = known[`env:${o.secret.envName}`];
  if (made.secretId) {
    // That secret is already granted to the company (it's how we found it), so the grant is not made a second time.
    if (known[`env:${o.secret.envName}`] === made.secretId) made.granted = true;
    if (!made.replaced) {
      await api(`/api/secrets/${made.secretId}/value`, { method: "PUT", body: { value: value.trim() } });
      made.replaced = true;
    }
  } else {
    // No end date is filled in here (BOS-4012): this step never asks for one, so the secret saves with none.
    made.secretId = (await api<{ secret: { id: string } }>("/api/secrets", { method: "POST", body: { name: `${company.name} ${o.name}`, kind: o.secret.kind, value: value.trim() } })).secret.id;
  }
  if (!made.granted) {
    await api(`/api/secrets/${made.secretId}/grants`, { method: "POST", body: grantBody });
    made.granted = true;
  }
  if (!made.sourceId) {
    const all = await api<SourceRow[]>("/api/funding-sources");
    const sameSecret = Array.isArray(all) ? all.filter((s) => s.secretId === made.secretId) : [];
    // BOS-4796: the Ollama plan and API key rows share OLLAMA_API_KEY and provider, so picking one when the other
    // kind already uses the same key changes that Ollama source's kind (never its provider). Other rows reuse a
    // same-provider source untouched, and a different-provider source is never patched into this row.
    const source = sameSecret.find((s) => s.kind === o.kind && s.provider === o.provider) ?? sameSecret.find((s) => s.provider === o.provider);
    if (source?.id) {
      if (source.kind !== o.kind && o.provider === "ollama") {
        await api(`/api/funding-sources/${source.id}`, { method: "PATCH", body: { kind: o.kind } });
        made.kindFrom = source.kind;
      }
      made.sourceId = source.id;
    } else {
      made.sourceId = (await api<{ id: string }>("/api/funding-sources", { method: "POST", body: { name: `${company.name} ${providerLabel(o.provider)}`, kind: o.kind, provider: o.provider, secretId: made.secretId } })).id;
    }
  }
  const sourceName = `${company.name} ${providerLabel(o.provider)}`;
  const keyStored = "The key is stored encrypted and won't be shown again.";
  const kindNote =
    made.kindFrom === "api_payg"
      ? "Boss Man now lists this Ollama Cloud account as a monthly plan, not pay as you go, for every company that uses it. What Ollama charges you hasn't changed. "
      : made.kindFrom === "subscription"
        ? "Boss Man now lists this Ollama Cloud account as pay as you go, not a monthly plan, for every company that uses it. What Ollama charges you hasn't changed. "
        : "";
  const ceo = company.agents.find((a) => a.role === "ceo");
  if (!ceo) return `Saved. ${kindNote}${keyStored} This company has no CEO yet, so choose what pays for it on the "What pays for the CEO" step.`;
  const kept = await keepCeoAccount(ceo, made.sourceId, sourceName, false, kindNote !== "");
  if (kept) return `${kept} ${kindNote}${keyStored}`;
  // BOS-4794/BOS-4861: re-picking the account the CEO already runs on keeps the program and model the owner chose,
  // so long as that program reads the login this account really has (its grants, not only the row's key name).
  const logins = await savedLoginEnvs(company.id, { secretId: made.secretId ?? null, provider: o.provider }, o.secret.envName);
  if (!(ceo.fundingSourceId === made.sourceId && harnessReadsAccount(o.provider, o.kind, ceo.agentKind, logins))) {
    await api(`/api/agents/${ceo.id}`, { method: "PATCH", body: { fundingSourceId: made.sourceId, agentKind: o.harness, model: o.model } });
  }
  return `Saved. ${kindNote}Your CEO will run on ${sourceName}. The key is stored encrypted and won't be shown again, so there is nothing more to do here.`;
}

/**
 * BOS-3587: the wizard never moves the CEO off an account it is already paid from. When the CEO has a different
 * one, this says so in plain words (naming both, and whether the new one is pay as you go) and the CEO is left
 * alone; the owner moves it on the "What pays for the CEO" step, or the Agents page, which asks first. Null when
 * the CEO has no account (or its account is gone), so the new one can be set.
 */
export async function keepCeoAccount(ceo: { fundingSourceId: string | null }, newId: string, fallbackName: string, google = false, noPayg = false): Promise<string | null> {
  if (!ceo.fundingSourceId || ceo.fundingSourceId === newId) return null;
  const all = await api<Array<{ id: string; name: string; kind: string }>>("/api/funding-sources");
  const list = Array.isArray(all) ? all : [];
  const old = list.find((s) => s.id === ceo.fundingSourceId);
  if (!old) return null;
  const fresh = list.find((s) => s.id === newId);
  const newName = fresh?.name ?? fallbackName;
  if (google) return `${newName} is added, but you still need to sign in. Go to Settings → Funding and press Sign in to Google. Your CEO still runs on ${old.name}.`;
  const payg = !noPayg && fresh && fresh.kind !== "subscription" ? ` ${newName} is pay as you go, so you are charged for each use.` : "";
  return `${newName} is saved, but your CEO still runs on ${old.name}. To use ${newName} instead, choose it on the "What pays for the CEO" step.${payg}`;
}

/**
 * BOS-3587: the name the connect step's "Connected" line gives as paying for the CEO, or null when there is none to
 * name. It is the CEO's funding source, but only while that source still exists (an account removed stops being named
 * because the source is gone) and its key is still stored (a key removed stops being named; a plan signed in to in
 * its own tool has no secretId, so it keeps being named). This is the same source the Agents page shows for the CEO.
 */
export function theCeoAccountInUse(
  ceoSourceId: string | null | undefined,
  sources: Array<{ id: string; name?: string; secretId?: string | null }>,
  secretIds: Set<string>,
): string | null {
  if (!ceoSourceId) return null;
  const source = sources.find((s) => s.id === ceoSourceId);
  if (!source?.name) return null;
  if (source.secretId && !secretIds.has(source.secretId)) return null;
  return source.name;
}

/**
 * Makes a plan the CEO runs on, for a row with no value to paste (BOS-2815): a subscription funding source for that
 * provider, used again if the company already has one, then the CEO's link. This is the one pick step 7 offers for a
 * plan row instead of the full funding form.
 */
export async function runPlan(o: ConnectOption, company: Company, made: Made): Promise<string> {
  if (!connectAvailable(o)) return `${o.name} isn't available yet: ${o.notAvailable}`;
  if (!made.sourceId) {
    const all = await api<Array<{ id: string; kind: string; provider: string }>>("/api/funding-sources");
    const found = Array.isArray(all) ? all.find((s) => s.kind === o.kind && s.provider === o.provider)?.id : undefined;
    made.sourceId = found ?? (await api<{ id: string }>("/api/funding-sources", { method: "POST", body: { name: `${company.name} ${providerLabel(o.provider)}`, kind: o.kind, provider: o.provider } })).id;
  }
  const ceo = company.agents.find((a) => a.role === "ceo");
  const kept = ceo ? await keepCeoAccount(ceo, made.sourceId, `${company.name} ${providerLabel(o.provider)}`, o.provider === "google") : null;
  if (kept) return kept;
  // BOS-4794/BOS-4861: re-picking the account the CEO already runs on keeps the program and model the owner chose,
  // so long as that program reads this account's real login (for a plan signed in to in its own tool, the company's
  // grants for its provider).
  const logins = await savedLoginEnvs(company.id, { secretId: null, provider: o.provider });
  if (ceo && !(ceo.fundingSourceId === made.sourceId && harnessReadsAccount(o.provider, o.kind, ceo.agentKind, logins))) {
    await api(`/api/agents/${ceo.id}`, { method: "PATCH", body: { fundingSourceId: made.sourceId, agentKind: o.harness, model: o.model } });
  }
  if (o.provider === "google") {
    return ceo
      ? `${o.name} is chosen for the CEO, but you still need to sign in. The CEO can't start until you do. Go to Settings → Funding and press Sign in to Google.`
      : `${o.name} is added. Create your company's CEO, then choose this plan for them.`;
  }
  return ceo
    ? `${o.name} now pays for the CEO. Sign in to it under Settings → Funding, as the steps above say.`
    : "This company has no CEO yet, so there is nothing to point at it. The funding source is ready for when there is.";
}

/** The steps for making the value on a provider's website, each outside step saying when it was last checked. */
function KeySteps({ o }: { o: ConnectOption }) {
  const s = o.steps;
  if (!s) return null;
  return (
    <>
      <ol style={{ margin: 0, paddingLeft: 20, display: "flex", flexDirection: "column", gap: 6 }}>
        <li>
          Open <a href={s.url} target="_blank" rel="noreferrer">{s.site}</a> and sign in.
        </li>
        {s.actions.map((a) => (
          <li key={a}>{a}</li>
        ))}
        {s.spendingLimit && <li>If the site lets you set a spending limit, set one now. Agents can use this key without asking you each time.</li>}
        <li>Copy the whole key; the site shows it once. Paste it below.</li>
      </ol>
      <p className="muted" style={{ margin: 0, fontSize: 13 }}>{s.checkedLine}</p>
    </>
  );
}

/** The install-first steps for a plan that needs one command, so the command exists before it is run. */
function CommandSteps({ o }: { o: ConnectOption }) {
  const c = o.command;
  if (!c) return null;
  const claude = o.id === "claude-plan";
  return (
    <>
      <ol style={{ margin: 0, paddingLeft: 20, display: "flex", flexDirection: "column", gap: 6 }}>
        {claude ? (
          <>
            <li>
              Use any computer with a web browser. It doesn't have to be the one running Boss Man. Open a terminal: on a Mac, press Command and Space, type <code>Terminal</code> and press Enter; on Windows, press the Windows key, type <code>PowerShell</code> and press Enter.
            </li>
            <li>
              Install Claude Code. Paste the line for your computer and press Enter. Mac or Linux: <code>{c.install.mac}</code>. Windows: <code>{c.install.windows}</code>. If it fails, see <a href={c.installUrl} target="_blank" rel="noreferrer">Claude Code's setup page</a>.
            </li>
            <li>Close that window, open a new terminal, type <code>{c.run}</code> and press Enter.</li>
            <li>
              Your browser opens. Sign in with the account that has your Claude plan, and approve access. If the browser shows you a code, paste it into the terminal window that is waiting, not into Boss Man. That code is not the setup token.
            </li>
            <li>The terminal then prints the setup token: a long line starting with <code>sk-ant-oat01-</code>. Copy the whole line and paste it below. It is shown once.</li>
          </>
        ) : (
          <>
            <li>Install {o.name.includes("ChatGPT") ? "Codex" : "Claude Code"} on your own computer: <a href={c.installUrl} target="_blank" rel="noreferrer">{o.name.includes("ChatGPT") ? "Codex's setup page" : "Claude Code's setup page"}</a>.</li>
            <li>Open a terminal: on a Mac, press Command and Space, type <code>Terminal</code> and press Enter; on Windows, press the Windows key, type <code>PowerShell</code> and press Enter.</li>
            <li>
              Paste the line for your computer and press Enter: <code>{c.install.mac}</code> (Mac) or <code>{c.install.windows}</code> (Windows).
            </li>
            <li>Close that window, open a new terminal, and type <code>{c.run}</code>.</li>
            <li>Sign in in the browser that opens, then copy the token the terminal prints. It is shown once.</li>
            <li className="muted">
              Steps from <a href={c.makeUrl} target="_blank" rel="noreferrer">{o.name.includes("ChatGPT") ? "OpenAI's docs" : "Claude Code's authentication page"}</a>, checked {c.checked}. {c.note}
            </li>
          </>
        )}
      </ol>
      {claude && (
        <p className="muted" style={{ margin: "8px 0 0" }}>
          These steps come from <a href={c.makeUrl} target="_blank" rel="noreferrer">Claude Code's authentication page</a>, checked {c.checked}. We haven't run the command ourselves yet, so what your terminal shows may look slightly different.
        </p>
      )}
    </>
  );
}

/** The sign-in steps for a plan set up in its own tool (the ChatGPT plan in Codex): install first, sign in, then one click to pay for the CEO. */
function SignInSteps({ o, company, onSaved }: { o: ConnectOption; company: Company; onSaved: (secretId: string, optionId: string) => void }) {
  const s = o.signIn;
  const act = useAction();
  const made = useRef<Made>({});
  const hasOther = !!company.agents.find((a) => a.role === "ceo")?.fundingSourceId;
  if (!s) return null;
  const google = o.provider === "google";
  const buttonLabel = hasOther ? `Set up ${o.name}` : `Pay for the CEO with ${o.name}`;
  return (
    <>
      {google ? (
        <>
          <ol style={{ margin: 0, paddingLeft: 20, display: "flex", flexDirection: "column", gap: 6 }}>
            <li>Press <strong>{act.busy ? "Setting up…" : buttonLabel}</strong> below.</li>
            <li>Go to Settings → Funding, find Google on the list and press Sign in to Google.</li>
            <li>Open the link it gives you on any device and sign in with your personal Google Account.</li>
            <li>Copy the code Google shows, paste it back on that page and save.</li>
          </ol>
          <p className="muted" style={{ margin: 0, fontSize: 13 }}>{s.note}</p>
        </>
      ) : (
        <ol style={{ margin: 0, paddingLeft: 20, display: "flex", flexDirection: "column", gap: 6 }}>
          {!s.noInstall && (
            <li>Install {s.tool} on the computer the runner runs on: <a href={s.installUrl} target="_blank" rel="noreferrer">{s.tool}'s download page</a>.</li>
          )}
          {s.noInstall ? (
            <>
              <li>
                Press <strong>{buttonLabel}</strong> below to add your {o.name} to Boss Man{hasOther ? "" : " and have it pay for the CEO"}.
              </li>
              <li>
                Open <a href={`#/settings/${company.id}/funding`}>Settings → Funding</a>, open your {o.name} account, {s.site}.
              </li>
            </>
          ) : (
            <li>{s.site}.</li>
          )}
          <li className="muted">
            {s.checked ? (
              <>Site steps {s.checked}, checked against <a href={s.url} target="_blank" rel="noreferrer">{s.tool}'s page</a>. {s.note}</>
            ) : (
              <>
                {s.note}
                {s.needsFence && (
                  <>
                    {" "}To stop agents reading your sign-in, Boss Man needs its built-in sandbox (the agent fence) turned on in{" "}
                    <a href={`#/settings/${company.id}/permissions`}>Settings → Permissions</a>.
                  </>
                )}
              </>
            )}
          </li>
        </ol>
      )}
      <button
        type="button"
        className="btn primary"
        style={{ alignSelf: "flex-start" }}
        disabled={act.busy}
        onClick={() =>
          void act.run(async () => {
            const msg = await runPlan(o, company, made.current);
            onSaved(made.current.sourceId!, o.id);
            return msg;
          })
        }
      >
        {act.busy ? "Setting up…" : hasOther ? `Set up ${o.name}` : `Pay for the CEO with ${o.name}`}
      </button>
      <p className="muted" style={{ margin: 0, fontSize: 13 }}>
        {hasOther
          ? google
            ? "This adds your Google AI plan. You sign in next. Your CEO keeps running on the account it has now."
            : `This makes the funding source for ${providerLabel(o.provider)}. The CEO keeps the account it is paid from now; you can move it on the "What pays for the CEO" step.`
          : google
            ? `This chooses your ${o.name} for the CEO. You sign in next.`
            : `This sets your ${o.name} to pay for the CEO. The CEO can start once you have signed in (step 2).`}
      </p>
      {act.view}
    </>
  );
}

/** One listed option with its steps open: the value box, a plain error tied to it, and Save. */
function ConnectDetail({ o, company, onSaved, known }: { o: ConnectOption; company: Company; onSaved: (secretId: string, optionId: string) => void; known: SourceBySecret }) {
  const [value, setValue] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const act = useAction();
  // Kept across messages: a partly saved value carries on, and the funding source it made is found again.
  const made = useRef<Made>({});
  const boxId = `setup-connect-value-${o.id}`;
  const errorId = `${boxId}-error`;
  const hint = connectValueHint(o);
  if (!connectSaves(o)) {
    // A plan set up in its own tool says how to install and sign in; "Other" (several values) says where it is set.
    if (connectSetsUpElsewhere(o)) {
      return (
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <SignInSteps o={o} company={company} onSaved={onSaved} />
          <p className="muted" style={{ margin: 0, fontSize: 13 }}>
            <a href={guideUrl(o.guide)} target="_blank" rel="noreferrer">How this works</a>
          </p>
        </div>
      );
    }
    // No value Boss Man can save for this one: say where it is set instead of a box that would fail.
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <p style={{ margin: 0 }}>{OTHER_PROVIDER_INTRO}</p>
        <ol style={{ margin: 0, paddingLeft: 20, display: "flex", flexDirection: "column", gap: 6 }}>
          {OTHER_PROVIDER_STEPS.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        <ul style={{ margin: 0, paddingLeft: 20 }}>
          {OTHER_PROVIDER_VALUES.map((g) => (
            <li key={g.provider}>
              <strong>{g.provider}:</strong>{" "}
              {g.values.map((v, i) => (
                <span key={v.name}>
                  {i > 0 ? "; " : ""}
                  <code>{v.name}</code>
                  {v.value === "1" ? " set to 1" : `, ${v.value}`}
                </span>
              ))}
              {"note" in g ? g.note : "."}
            </li>
          ))}
        </ul>
        <p style={{ margin: 0 }}>
          <a href={`#/settings/${company.id}/secrets`}>Open Settings → Secrets</a> · <a href={guideUrl(o.guide)} target="_blank" rel="noreferrer">How this works</a>
        </p>
      </div>
    );
  }
  const save = (e: FormEvent) => {
    e.preventDefault();
    const bad = connectValueProblem(o, value);
    setProblem(bad);
    if (bad) return;
    void act.run(async () => {
      const msg = await runConnect(o as ConnectOption & { secret: NonNullable<ConnectOption["secret"]> }, company, value, made.current, known);
      const secretId = made.current.secretId!;
      made.current = {};
      setValue("");
      onSaved(secretId, o.id);
      // BOS-5087: the Claude plan's test result shows in the step's own message above, one message in one place.
      return o.secret.envName === "CLAUDE_CODE_OAUTH_TOKEN" ? undefined : msg;
    });
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {o.needs === "command" ? <CommandSteps o={o} /> : <KeySteps o={o} />}
      {o.billingNote && (
        <p className="muted" style={{ margin: 0, fontSize: 13 }}>
          {o.billingNote}
        </p>
      )}
      <form onSubmit={save} style={{ display: "flex", flexDirection: "column", gap: 10, maxWidth: 640 }} noValidate>
        <div className="field">
          <label htmlFor={boxId}>
            {o.id === "claude-plan" ? "The setup token" : `${providerLabel(o.provider)} key`}
          </label>
          <input
            id={boxId}
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={value}
            aria-invalid={problem ? true : undefined}
            aria-describedby={problem ? errorId : hint ? `${boxId}-hint` : undefined}
            onChange={(e) => {
              made.current = {};
              setProblem(null);
              setValue(e.target.value);
            }}
          />
          {hint && !problem && (
            <small id={`${boxId}-hint`} className="muted" style={{ fontSize: 13 }}>
              {hint}
            </small>
          )}
          {problem && (
            <small id={errorId} role="alert" className="error">
              {problem}{" "}
              <a href={`${guideUrl(o.guide)}`} target="_blank" rel="noreferrer">Still stuck? See the guide</a>
            </small>
          )}
        </div>
        <button type="submit" className="btn primary" style={{ alignSelf: "flex-start" }} disabled={act.busy || !value.trim()}>
          {act.busy ? "Saving…" : "Save and connect"}
        </button>
        <small className="muted" style={{ fontSize: 13 }}>
          This login goes to every agent in {company.name}, so each one can start. You can limit it to named agents later under Settings → Secrets.
        </small>
      </form>
      {act.view}
    </div>
  );
}

/**
 * The list of equal rows, drawn from its options and which one is open (BOS-2815), so a test can draw a real open
 * row with no data loaded. `ClaudeStep` keeps the open row in state; this only draws.
 */
export function ConnectList({ options, open, company, known, onPick, onSaved }: { options: readonly ConnectOption[]; open: string | null; company: Company; known: SourceBySecret; onPick: (id: string) => void; onSaved: (secretId: string, optionId: string) => void }) {
  return (
    <div role="list" aria-label="Ways to connect an agent" className="connect-list">
      {options.map((o) => {
        const available = connectAvailable(o);
        const isOpen = open === o.id && available;
        return (
          <div key={o.id} role="listitem" className="connect-row" data-testid={`setup-connect-row-${o.id}`}>
            <button
              type="button"
              className="connect-pick"
              aria-expanded={isOpen}
              disabled={!available}
              title={o.notAvailable}
              onClick={() => {
                if (available) onPick(o.id);
              }}
            >
              <span className="connect-name">{o.name}</span>
              <span className="connect-meta">
                {available ? (
                  <>
                    {o.cost} · {o.needs === "browser" ? "You only need a browser" : "You run one command on your computer"}
                  </>
                ) : (
                  <>
                    {"Not available yet"} · {o.cost}
                  </>
                )}
              </span>
            </button>
            {isOpen && (
              <div className="connect-detail">
                <ConnectDetail o={o} company={company} known={known} onSaved={onSaved} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * The connect step: every way to pay for an agent as equal rows, in one order, with no favourite (BOS-2815).
 * A row opens its own short steps; saving one sets what pays for the CEO, so step 7 is done.
 */
export function ClaudeStep({ company, onChanged, onSaved, checklist }: { company: Company; onChanged: () => void; onSaved: (secretId: string, optionId: string) => void; checklist?: ChecklistCheck[] }) {
  const grants = usePoll((signal) => api<Grant[]>(`/api/companies/${company.id}/grants`, { signal }), 30_000, `setup-connect-grants-${company.id}`);
  const sources = usePoll((signal) => api<SourceRow[]>("/api/funding-sources", { signal }), 30_000, "setup-sources");
  // The stored keys, so the CEO's account is named only while the key it runs on is still there (BOS-3587).
  const secrets = usePoll((signal) => api<Array<{ id: string }>>("/api/secrets", { signal }), 30_000, `setup-secrets-${company.id}`);
  const [open, setOpen] = useState<string | null>(null);
  const [localTest, setLocalTest] = useState<TokenCheckView | "testing" | null>(null);
  // BOS-5087: show the saved banner at once, before the grants poll comes back.
  const [localSaved, setLocalSaved] = useState<ConnectOption | null>(null);
  // BOS-5087 review: don't carry one company's local test result or saved banner over to another.
  useEffect(() => {
    setLocalTest(null);
    setLocalSaved(null);
  }, [company.id]);
  // Only once both loads have answered: an error answer is not a list, and must not crash the step.
  if (grants.data === null) return <Loader label="Loading what your agents can connect to" size={16} />;
  if (!Array.isArray(grants.data)) return <LoadError what="your accounts" message="Boss Man couldn't load your accounts. Nothing has been changed. Reload the page to try again." onRetry={grants.reload} />;
  const sourceList = Array.isArray(sources.data) ? sources.data : [];
  const granted = new Set(grants.data.map((g) => g.envName));
  const saved = CONNECT_OPTIONS.find((o) => o.secret && granted.has(o.secret.envName)) ?? localSaved;
  // By secret (funding source) and by variable (the secret it is), so a value is saved onto one already there.
  const known: SourceBySecret = {};
  for (const g of grants.data) if (g.secretId) known[`env:${g.envName}`] = g.secretId;
  for (const s of sourceList) if (s.secretId) known[s.secretId] = s.id;
  // The account the Agents page shows for the CEO (its funding source), named only while that source still exists and
  // still has its key. A plan signed in to in its own tool has no key, so it is named with no secretId (BOS-3587).
  const secretIds = new Set((Array.isArray(secrets.data) ? secrets.data : []).map((s) => s.id));
  const ceoSourceId = company.agents.find((a) => a.role === "ceo")?.fundingSourceId;
  const ceoAccountInUse = theCeoAccountInUse(ceoSourceId, sourceList, secretIds);
  const credentialItem = checklist?.find((i) => i.id === "credential");
  const runnerConnected = checklist?.find((i) => i.id === "runner")?.done === true;
  const savedGrant = saved?.secret ? grants.data.find((g) => g.envName === saved.secret!.envName) : undefined;
  const savedSourceId = savedGrant?.secretId ? known[savedGrant.secretId] : undefined;
  const testing = localTest === "testing";
  const shown = testing ? null : localTest ?? credentialItem?.test ?? null;
  const runTest = async () => {
    setLocalTest("testing");
    try {
      setLocalTest(await checkClaudeToken(company.id));
    } catch (err) {
      setLocalTest({ status: "not_tested", reason: "other", message: "The test stopped before Claude answered. Wait a minute, then test it again.", detail: (err as Error).message });
    }
    onChanged();
  };
  const ceoLine = ceoAccountInUse ? (
    ceoSourceId === savedSourceId ? (
      <>Your CEO runs on {ceoAccountInUse}. To change this, choose another account on the "What pays for the CEO" step.</>
    ) : (
      <>Your CEO still runs on {ceoAccountInUse}. To change this, choose another account on the "What pays for the CEO" step.</>
    )
  ) : (
    <>Your CEO isn't using it yet, so the CEO can't start. Choose it on the "What pays for the CEO" step.</>
  );
  const carryOn = credentialItem?.done === false ? " You can press Skip this step and come back to this later." : "";
  const isClaudePlan = saved?.id === "claude-plan";
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {saved &&
        (isClaudePlan ? (
          <>
            {testing ? (
              <p role="status" style={{ margin: 0 }}>
                <span className="tag grey">Testing</span> Your token is saved. Boss Man is now asking Claude to answer with it. This can take up to 2 minutes and uses a tiny part of your plan's allowance.
              </p>
            ) : shown?.status === "passed" ? (
              <p role="status" style={{ margin: 0 }}>
                <span className="tag green">Connected</span> Claude answered, so your token works. {ceoLine}
              </p>
            ) : shown?.status === "refused" ? (
              <p role="status" style={{ margin: 0 }}>
                <span className="tag red">Not working</span> Claude didn't accept this token. It may have expired, or part of it may be missing. Follow the steps under "Claude Pro or Max plan" below to make a new one, then paste the whole token and save it.
              </p>
            ) : shown ? (
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <p role="status" style={{ margin: 0 }}>
                  <span className="tag amber">Not tested yet</span> Your token is saved, but it hasn't been tested yet. {claudeReasonText(shown, runnerConnected)}
                  {shown.reason === "other" && shown.detail ? <span style={{ display: "block" }}>Technical detail: {shown.detail}</span> : null}
                  {carryOn}
                </p>
                <button type="button" className="btn" disabled={testing} onClick={() => void runTest()}>
                  {runnerConnected && shown.reason === "runner_offline" ? "Test the token" : "Test again"}
                </button>
              </div>
            ) : credentialItem?.done === true ? (
              <p role="status" style={{ margin: 0 }}>
                <span className="tag green">Connected</span> Your Claude token is saved. {ceoLine}
              </p>
            ) : (
              <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                <p role="status" style={{ margin: 0 }}>
                  <span className="tag amber">Not tested yet</span> Your token is saved, but it hasn't been tested yet.{carryOn}
                </p>
                <button type="button" className="btn" disabled={testing} onClick={() => void runTest()}>
                  Test the token
                </button>
              </div>
            )}
          </>
        ) : (
          <p role="status">
            {ceoAccountInUse ? (
              <>
                <span className="tag green">Connected</span> Your CEO runs on {ceoAccountInUse}. To change this, choose another account on the "What pays for the CEO" step.
              </>
            ) : (
              <>
                <span className="tag">Saved</span> An account is saved, but it isn't chosen for your CEO yet. Choose it on the "What pays for the CEO" step.
              </>
            )}
          </p>
        ))}
      <ConnectList
        options={CONNECT_OPTIONS}
        open={open}
        company={company}
        known={known}
        onPick={(id) => setOpen(open === id ? null : id)}
        onSaved={(a, b) => {
          setLocalSaved(CONNECT_OPTIONS.find((o) => o.id === b) ?? null);
          onSaved(a, b);
          onChanged();
          grants.reload();
          sources.reload();
          secrets.reload();
          if (b === "claude-plan") void runTest();
        }}
      />
      <p className="muted" style={{ fontSize: 14, margin: 0 }}>
        <a href={guideUrl("connect-a-claude-account")} target="_blank" rel="noreferrer">Plan or API key: which is right for me?</a>
      </p>
    </div>
  );
}

/** Step 7, until the connect step has set it up: what pays for the CEO, the funding-source form above it. */
export function fundingHint(): string {
  return "No account is connected yet, so your CEO has nothing to run on. Connect one and this step is done for you.";
}

/** What GET /runner says of the launcher (services/launcher.ts status()); null or absent when there is no launcher. */
type Launched = { slug: string; container: { state: string; status: string; guard?: string; guardReason?: string } | null; error?: string } | null;
type RunnerState = { registered: boolean; connected?: boolean; launcher?: Launched; memoryLine?: string | null };

const TROUBLESHOOT = "https://github.com/Leonfinn/Boss_Man/blob/main/docs/29-tune-and-troubleshoot.md";

/**
 * BOS-1895: why a launched runner isn't connected, in plain words, each with the docs/29 section that fixes it.
 * Empty when nothing is known to be wrong (not started yet, or still starting): the step keeps "not connected yet".
 */
function runnerProblems(l: Launched | undefined): { key: string; text: string; anchor: string }[] {
  if (!l) return [];
  const out: { key: string; text: string; anchor: string }[] = [];
  if (l.error) out.push({ key: "launcher", text: `Boss Man couldn't reach the launcher, which starts the runner. It said: ${l.error}`, anchor: "the-launcher-cant-be-reached" });
  const c = l.container;
  if (c && c.state !== "running") out.push({ key: "container", text: `The runner's container is ${c.state}${c.status ? ` (Docker says "${c.status}")` : ""}.`, anchor: "the-runners-container-has-stopped" });
  if (c?.guardReason) out.push({ key: "guard", text: `The runner's network guard didn't start: ${c.guardReason}`, anchor: "the-runners-network-guard-wont-start" });
  return out;
}

/** Runner step: connected or not, and if not the one thing to do. The full panel is Settings → Runner. */
export function RunnerStep({ company, onChanged }: { company: Company; onChanged: () => void }) {
  const status = usePoll((signal) => api<RunnerState>(`/api/companies/${company.id}/runner`, { signal }), 5_000, `setup-runner-${company.id}`);
  const act = useAction();
  const s = status.data;
  const connected = !!s?.registered && !!s.connected;
  // BOS-4987 review: the runner can connect without a save, so tell the wizard (and the sidebar's setup count) once it does.
  const toldConnected = useRef(false);
  useEffect(() => {
    if (!connected || toldConnected.current) return;
    toldConnected.current = true;
    onChanged();
  }, [connected, onChanged]);
  if (!s) return <p className="muted">Checking the runner…</p>;
  const problems = connected ? [] : runnerProblems(s.launcher);
  const start = () =>
    void act.run(async () => {
      await api(`/api/companies/${company.id}/runner/launch`, { method: "POST" });
      status.reload();
      onChanged();
      return "Starting the runner. This page updates when it connects.";
    });
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <p role="status" data-testid="setup-runner-line">
        {connected ? (
          <>
            <span className="tag green">Connected</span> The runner is connected.
          </>
        ) : problems.length ? (
          <>
            <span className="tag red">Not connected</span> The runner is not connected, and something is wrong:
          </>
        ) : (
          <>
            <span className="tag amber">Not connected</span> The runner is not connected yet.
          </>
        )}
      </p>
      {problems.length > 0 && (
        <ul style={{ margin: 0, paddingLeft: 20 }} data-testid="setup-runner-problems">
          {problems.map((p) => (
            <li key={p.key} data-testid={`setup-runner-problem-${p.key}`}>
              {p.text}{" "}
              <a href={`${TROUBLESHOOT}#${p.anchor}`} target="_blank" rel="noreferrer">
                How to fix it
              </a>
            </li>
          ))}
        </ul>
      )}
      {/* BOS-1498: what the runner is given and why ("11 GB: 6 agents at once and 1 check, on a 16 GB machine."). */}
      {s.memoryLine && (
        <p className="muted" style={{ margin: 0, fontSize: 14 }} data-testid="setup-runner-memory">
          {s.memoryLine}
        </p>
      )}
      {!connected &&
        (s.launcher ? (
          <button type="button" className="btn primary" style={{ alignSelf: "flex-start" }} disabled={act.busy} onClick={start}>
            Start the runner
          </button>
        ) : (
          <p style={{ margin: 0 }}>
            This host has no launcher, so the workspace is started by hand. Follow <a href={TROUBLESHOOT} target="_blank" rel="noreferrer">the runner guide</a>.
          </p>
        ))}
      {act.view}
    </div>
  );
}
