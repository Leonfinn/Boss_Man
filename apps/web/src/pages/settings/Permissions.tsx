import { useEffect, useState, type FormEvent } from "react";
import { CHATGPT_FENCE_OFF_WARNING, FENCE_OFF_CONSEQUENCE, SAFETY_WORDS, SECOND_OPINION_PRESETS, safetySaved, type SafetyState } from "@boss-man/shared";
import { api, type Company } from "../../api";
import { usePoll } from "../../hooks";
import { when } from "../Runs";
import { SaveButton, useSaveState } from "../../components/SaveButton";
import { Section, useAction } from "./shared";
import { GuideLink } from "../../guide-links";

type FenceStatus = { registered: boolean; sandbox?: { level: "full" | "partial" | "unavailable"; missing: string[]; probe: boolean | null; guard?: { state: "on" | "absent"; reason: string } } | null; sandboxCheckedAt?: string | null; safety?: { fence: SafetyState; guard: SafetyState; chatgpt?: boolean } | null };

/** The agent fence (BOS-325): off, watch or enforce, with this host's fence level. A refusal by the fence is wording on the card, never a decision. */
export function FenceSetting({ company, onChanged }: { company: Company; onChanged: () => void }) {
  const act = useAction();
  const status = usePoll((signal) => api<FenceStatus>(`/api/companies/${company.id}/runner`, { signal }), 30_000, `fence-${company.id}`);
  const mode = company.fenceMode ?? "off";
  const sb = status.data?.sandbox ?? null;
  // Agents never run unfenced unless the owner chose it (BOS-373): where the fence doesn't work, work is held until then.
  const unavailable = sb?.level === "unavailable";
  const safety = status.data?.safety;
  const held = unavailable && !safety?.fence.runWithout;
  const saveMode = async (fenceMode: string) => {
    await api(`/api/companies/${company.id}`, { method: "PATCH", body: { fenceMode } });
    onChanged();
    status.reload();
    if (!unavailable || fenceMode !== "off") return "Saved. It applies to runs that start from now on.";
    return safety ? safetySaved("fence", true, safety) : "Saved. Tasks can start.";
  };
  // BOS-5076: where the fence doesn't work this line is all that is said about it, in the Runner page's terms.
  const hostLine = !status.data?.registered
    ? "This company has no runner yet."
    : !sb
      ? "This host hasn't reported its fence level yet. It reports each time the runner starts."
      : held
        ? `${SAFETY_WORDS.fence.notWorking}, so agents are stopped. You can still chat with the CEO.${safety?.chatgpt ? " Your next chat with the CEO signs you out of ChatGPT, because that chat works outside the fence." : ""} To see your choices, open Settings → Server and runner → Runner.`
        : unavailable
          ? `${SAFETY_WORDS.fence.notWorking}, and you chose to run agents without it. ${SAFETY_WORDS.fence.could(company.name)} To stop agents, open Settings → Server and runner → Runner.`
          : `This host fences agents ${sb.level === "full" ? "fully" : "partly"}${sb.missing.length ? ` (not covered: ${sb.missing.join(", ")})` : ""}.${sb.probe === false ? " Its self-test did not see a write outside the agent's folders refused." : ""} Last checked ${status.data?.sandboxCheckedAt ? when(status.data.sandboxCheckedAt) : "never"}.`;
  // What the fence means for runs reading each other (BOS-555): said plainly, so Off never looks safe.
  const isolationLine =
    unavailable
      ? null
      : mode === "off"
      ? "Agent runs are not isolated: one run can read another run's memory and start-up keys, and can read the runner's key and this company's git login."
      : !sb
        ? null
        : sb.level === "partial"
          ? "Agent runs are isolated from each other, except that one run can send signals to another (this host's kernel is older than 6.12)."
          : "Agent runs are isolated from each other.";
  // Off is never left looking like a safe default (BOS-940): say why it is Off and what it means.
  const offLine =
    mode !== "off" || unavailable
      ? null
      : company.fenceModeChosenAt
        ? `You chose Off. ${FENCE_OFF_CONSEQUENCE}`
        : `Nobody chose Off: it was Boss Man's old default. ${FENCE_OFF_CONSEQUENCE}`;
  const chooseOff = () => {
    if (!window.confirm(`Run agents without the fence? ${FENCE_OFF_CONSEQUENCE} Agent runs can also read each other's memory and start-up keys. ${CHATGPT_FENCE_OFF_WARNING}`)) return;
    void act.run(() => saveMode("off"));
  };
  return (
    <Section id="fence-h" title="Agent fence">
      <p className="muted" style={{ fontSize: 14 }}>
        The fence is a kernel limit on what an agent's commands can touch: its own folders and nothing else. It doesn't ask you anything and doesn't change which permission cards appear. When it refuses something the agent just sees "Permission denied", and Boss Man writes that to its permission log.
      </p>
      <p style={{ fontSize: 14 }}>
        <GuideLink slug="what-keeps-agents-fenced-in">What keeps agents fenced in</GuideLink>
      </p>
      <p style={{ fontSize: 14 }}>{hostLine}</p>
      {sb?.guard ? (
        <p style={{ fontSize: 14 }} data-testid="network-guard-line">
          {sb.guard.state === "on"
            ? "Network guard: on. The runner tried to reach its own gateway and was refused at once."
            : `Network guard: absent. The runner's own gateway was not refused (${sb.guard.reason}), so private addresses on this network are not blocked.`}
        </p>
      ) : sb ? (
        <p className="muted" style={{ fontSize: 14 }}>Network guard: not reported yet (this runner is older than the check).</p>
      ) : null}
      {isolationLine && <p style={{ fontSize: 14 }}>{isolationLine}</p>}
      {offLine && <p style={{ fontSize: 14 }}>{offLine}</p>}
      {held && mode === "off" && (
        <p style={{ fontSize: 14 }}>The list below shows Off, but agents stay stopped until you confirm it. To confirm, press <strong>Choose Off: run agents without the fence</strong>.</p>
      )}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
        <label htmlFor="fence-mode">Fence</label>
        <select
          id="fence-mode"
          style={{ maxWidth: "100%" }}
          value={mode}
          disabled={act.busy}
          onChange={(e) => {
            const fenceMode = e.target.value;
            // Off is the owner's explicit choice, made after reading what it means (BOS-940).
            if (fenceMode === "off" && !window.confirm(`Turn the agent fence off? ${FENCE_OFF_CONSEQUENCE} Agent runs can also read each other's memory and start-up keys. ${CHATGPT_FENCE_OFF_WARNING}`)) return;
            void act.run(() => saveMode(fenceMode));
          }}
        >
          <option value="off">Off: agents run unfenced and can read the runner's key and this company's git login</option>
          <option value="watch" disabled={unavailable && mode !== "watch"}>
            {unavailable ? "Watch: not available, because the fence isn't working on this machine" : "Watch: agents run inside the fence and every refusal is logged"}
          </option>
          <option value="enforce" disabled>
            Enforce: not available yet (waiting for a security fix)
          </option>
        </select>
        {/* An unchosen Off already shows Off in the list, so picking it there changes nothing: this records the choice (BOS-373). */}
        {held && mode === "off" && (
          <button type="button" disabled={act.busy} onClick={chooseOff} data-testid="fence-choose-off">
            Choose Off: run agents without the fence
          </button>
        )}
      </div>
      <details style={{ marginTop: 10 }}>
        <summary>Setting up a host</summary>
        <ul style={{ fontSize: 14 }}>
          <li>The fence needs a Linux kernel with Landlock (5.19 or newer, and 6.12 or newer for full cover). Most current Docker hosts have it; TrueNAS, a Proxmox VM and a plain Linux machine all work if the kernel does.</li>
          <li>The runner checks the fence each time it starts. If this page says the fence isn't working, a newer version of this machine's system may fix it, but not always: some systems are built without what the fence needs. Strict container security settings can also block it. After any change, restart the runner so it checks again.</li>
          <li>A fenced agent has its own temporary folder for each run and can't write to the shared /tmp. A skill that hard-codes /tmp needs to use the folder in $TMPDIR instead.</li>
          <li>Start with Watch on one company, look at the permission log after a few days, and fix what it shows before anything stricter.</li>
        </ul>
      </details>
      {act.view}
    </Section>
  );
}

type SecondOpinion = { enabled: boolean; baseUrl: string; model: string; secretId: string | null };
type SecondOpinionWindow = {
  answered: number; allowed: number; denied: number; fellBack: number; pending: number; reasons: Array<{ reason: string; count: number }>;
  bothVerdicts: number; agreed: number; agreement: number | null; perDay: Array<{ day: string; cards: number }>;
};
type SecondOpinionStats = { last24h: SecondOpinionWindow; last7d: SecondOpinionWindow; last30d: SecondOpinionWindow };
type SecondOpinionRange = "last24h" | "last7d" | "last30d";
const RANGE_LABELS: Record<SecondOpinionRange, string> = { last24h: "Last 24 hours", last7d: "Last 7 days", last30d: "Last 30 days" };
const RANGE_KEY = "second-opinion-range";
const readRange = (): SecondOpinionRange => {
  try {
    const v = localStorage.getItem(RANGE_KEY);
    return v === "last7d" || v === "last30d" ? v : "last24h";
  } catch {
    return "last24h";
  }
};

const cards = (n: number) => `${n} card${n === 1 ? "" : "s"}`;

/** BOS-1052, BOS-2428: whether the model is really answering, over the window the owner picked (remembered in the browser). */
function SecondOpinionStatsView({ stats }: { stats: SecondOpinionStats | undefined }) {
  const [range, setRange] = useState<SecondOpinionRange>(readRange);
  const w = stats?.[range];
  if (!stats || !w) return null;
  const label = RANGE_LABELS[range];
  const pick = (
    <select aria-label="Time range" value={range} onChange={(e) => {
      const r = e.target.value as SecondOpinionRange;
      setRange(r);
      try { localStorage.setItem(RANGE_KEY, r); } catch { /* private mode: the choice just isn't kept */ }
    }}>
      {(Object.keys(RANGE_LABELS) as SecondOpinionRange[]).map((k) => <option key={k} value={k}>{RANGE_LABELS[k]}</option>)}
    </select>
  );
  const total = w.answered + w.fellBack;
  if (total === 0) return <div style={{ fontSize: 14 }}>{pick} <span className="muted">{label}: the model wasn't asked about any cards.</span></div>;
  const max = Math.max(1, ...w.perDay.map((d) => d.cards));
  return (
    <div style={{ fontSize: 14 }}>
      {pick}
      <p style={{ margin: "4px 0 0" }}>
        <strong>{label}:</strong> the model answered {cards(w.answered)} ({w.allowed} allow, {w.denied} deny); {cards(w.fellBack)} fell back to the rules judge alone.
      </p>
      <p style={{ margin: "4px 0 0" }}>
        Agreed with the rules judge: {w.agreement === null ? "not recorded" : `${Math.round(w.agreement * 100)}% (${w.agreed} of ${w.bothVerdicts} cards where both gave a verdict)`}.
      </p>
      {w.perDay.length > 0 && (
        <div role="img" aria-label={`Cards per day, ${label.toLowerCase()}`} style={{ display: "flex", alignItems: "flex-end", gap: 2, height: 36, margin: "6px 0" }}>
          {w.perDay.map((d) => (
            <div key={d.day} title={`${d.day}: ${cards(d.cards)}`} style={{ flex: 1, minWidth: 2, height: `${Math.max(d.cards > 0 ? 8 : 2, (d.cards / max) * 100)}%`, background: "currentColor", opacity: d.cards > 0 ? 0.6 : 0.15 }} />
          ))}
        </div>
      )}
      {w.reasons.length > 0 && <p className="muted" style={{ margin: "4px 0 0" }}>Top reasons it fell back:</p>}
      {w.reasons.length > 0 && (
        <ul style={{ margin: "4px 0", paddingLeft: 20 }} className="muted">
          {w.reasons.map((r) => (
            <li key={r.reason}>
              {r.count}× {r.reason}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The optional model second opinion on permission cards (BOS-338): off by default. The key is a secret from the encrypted store. */
export function SecondOpinionSetting({ company }: { company: Company }) {
  const cur = usePoll((signal) => api<SecondOpinion>(`/api/companies/${company.id}/second-opinion`, { signal }), 600_000, `second-${company.id}`);
  const secrets = usePoll((signal) => api<Array<{ id: string; name: string }>>("/api/secrets", { signal }), 600_000, "secrets");
  const stats = usePoll((signal) => api<SecondOpinionStats>(`/api/companies/${company.id}/second-opinion/stats`, { signal }), 60_000, `second-stats-${company.id}`);
  const [v, setV] = useState<SecondOpinion | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sv = useSaveState(v);
  // Only the first load fills the form, so a background refresh never overwrites an edit in progress.
  useEffect(() => {
    if (!cur.data || v) return;
    setV(cur.data);
    sv.reset(cur.data);
  }, [cur.data]);
  if (!v) return null;
  const judgeOff = (company.permissionJudge ?? "watch") === "off";
  const save = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    api(`/api/companies/${company.id}/second-opinion`, { method: "PUT", body: v })
      .then(
        () => (sv.markSaved(), setMsg("Saved.")),
        (err: Error) => setMsg(err.message),
      )
      .finally(() => setBusy(false));
  };
  const test = () => {
    setBusy(true);
    setMsg("Asking the model…");
    api<{ ok: boolean; message: string }>(`/api/companies/${company.id}/second-opinion/test`, { method: "POST", body: v })
      .then(
        (r) => setMsg(r.message),
        (err: Error) => setMsg(err.message),
      )
      .finally(() => setBusy(false));
  };
  return (
    <Section id="second-opinion-h" title="Second opinion from a model (optional)">
      <form onSubmit={save} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <p className="muted" style={{ fontSize: 14 }}>
          Off by default. When it's on, a card the rules above would suggest allowing is also shown to a model you pick. It can only make the advice stricter: a card is suggested Allow only when both agree. If the model is slow (over 5 seconds), down, busy, out of credit or gives an answer Boss Man can't read, the rules decide alone. It never presses a button. The card's text is sent to the provider, with tokens, keys and passwords removed first.
        </p>
        {judgeOff && <p className="muted" style={{ fontSize: 14 }}>Advice on permission cards is off, so the model isn't asked. Set it to Watch or Advise first.</p>}
        <label>
          <input type="checkbox" checked={v.enabled} onChange={(e) => setV({ ...v, enabled: e.target.checked })} /> Ask a model for a second opinion
        </label>
        <div>
          <strong style={{ fontSize: 14 }}>Suggested models</strong> <span className="muted" style={{ fontSize: 14 }}>(from our test on 203 real cards; click one to fill in the fields)</span>
          <ul style={{ margin: "6px 0", paddingLeft: 20, fontSize: 14 }}>
            {SECOND_OPINION_PRESETS.map((p) => (
              <li key={p.label}>
                <button type="button" className="linkish" onClick={() => setV({ ...v, baseUrl: p.baseUrl, model: p.model })}>
                  {p.label}
                </button>{" "}
                <span className="muted">— {p.note}</span>
              </li>
            ))}
          </ul>
          <small className="muted">Decision models such as Jev, d3 and the others that only return a score don't work for this: they can't tell safe from unsafe reliably and give no reason. Use a chat model.</small>
        </div>
        <div className="field">
          <label htmlFor="second-url">Provider address</label>
          <input id="second-url" value={v.baseUrl} placeholder="https://openrouter.ai/api/v1" onChange={(e) => setV({ ...v, baseUrl: e.target.value })} />
          <small className="muted">Any OpenAI-compatible service (it must accept /chat/completions): OpenRouter, Synthetic, or your own server such as Ollama. For Ollama on your own machine, enter that computer's address on your network (not localhost), and make Ollama listen on all network interfaces (its OLLAMA_HOST=0.0.0.0:11434 setting). Boss Man's server makes this call, so no Network guard step is needed.</small>
        </div>
        <div className="field">
          <label htmlFor="second-model">Model</label>
          <input id="second-model" value={v.model} placeholder="openai/gpt-oss-safeguard-20b" onChange={(e) => setV({ ...v, model: e.target.value })} />
        </div>
        <div className="field">
          <label htmlFor="second-key">API key</label>
          <select id="second-key" value={v.secretId ?? ""} onChange={(e) => setV({ ...v, secretId: e.target.value || null })}>
            <option value="">None (a local server)</option>
            {(secrets.data ?? []).map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
          {!v.secretId && <small className="muted">Add the key under Secrets first, then pick it here.</small>}
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <SaveButton {...sv} busy={busy} />
          <button type="button" className="btn" disabled={busy || !v.baseUrl || !v.model} onClick={test}>
            Test
          </button>
        </div>
        {msg && <p role="status">{msg}</p>}
        {(cur.data?.enabled || (stats.data?.last30d && stats.data.last30d.answered + stats.data.last30d.fellBack > 0)) && <SecondOpinionStatsView stats={stats.data ?? undefined} />}
      </form>
    </Section>
  );
}

/** The company's hourly nudge limit (BOS-73). */
export function NudgeCap({ company, onChanged }: { company: Company; onChanged: () => void }) {
  const [cap, setCap] = useState(String(company.nudgesPerHour ?? 30));
  const [saved, setSaved] = useState(false);
  const act = useAction();
  const n = Number(cap);
  const valid = Number.isInteger(n) && n >= 1 && n <= 1000;
  return (
    <Section id="nudge-cap-h" title="Nudges">
      <p className="muted" style={{ fontSize: 14 }}>
        Agents nudge each other to hand over work or ask a question, and each nudge wakes the colleague. Past this many in an hour, they write on the ticket instead. The Scrum Master's nudges have their own limit under Watchdog.
      </p>
      <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
        <label htmlFor="nudge-cap">Nudges per hour</label>
        <input id="nudge-cap" type="number" min={1} max={1000} value={cap} onChange={(e) => setCap(e.target.value)} style={{ width: 80 }} />
        <SaveButton
          dirty={cap !== String(company.nudgesPerHour ?? 30)}
          saved={saved}
          busy={act.busy}
          disabled={!valid}
          onClick={() =>
            void act.run(async () => {
              await api(`/api/companies/${company.id}`, { method: "PATCH", body: { nudgesPerHour: n } });
              setSaved(true);
              onChanged();
              return "Saved.";
            })
          }
        />
      </div>
      {act.view}
    </Section>
  );
}

/** The longest one run may go (BOS-846). Empty means no limit. */
export function RunTimeLimit({ company, onChanged }: { company: Company; onChanged: () => void }) {
  const [mins, setMins] = useState(company.maxRunMinutes != null ? String(company.maxRunMinutes) : "");
  const [saved, setSaved] = useState(false);
  const act = useAction();
  const n = Number(mins);
  const empty = mins.trim() === "";
  const valid = empty || (Number.isInteger(n) && n >= 1 && n <= 10_080);
  return (
    <Section id="run-time-limit-h" title="Run time limit">
      <p className="muted" style={{ fontSize: 14 }}>
        Stops any single run that goes longer than this many minutes, the same as pressing Stop, and asks you whether to raise the limit. Leave it empty for no limit. Under about 50 minutes it also stops an agent that is waiting on a full check.
      </p>
      <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
        <label htmlFor="run-time-limit">Most minutes per run</label>
        <input id="run-time-limit" type="number" min={1} max={10080} step={1} placeholder="No limit" value={mins} onChange={(e) => setMins(e.target.value)} style={{ width: 100 }} />
        <SaveButton
          dirty={mins.trim() !== (company.maxRunMinutes != null ? String(company.maxRunMinutes) : "")}
          saved={saved}
          busy={act.busy}
          disabled={!valid}
          onClick={() =>
            void act.run(async () => {
              await api(`/api/companies/${company.id}`, { method: "PATCH", body: { maxRunMinutes: empty ? null : n } });
              setSaved(true);
              onChanged();
              return empty ? "Saved: no limit." : "Saved.";
            })
          }
        />
      </div>
      {act.view}
    </Section>
  );
}
