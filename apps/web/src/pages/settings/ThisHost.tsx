import { Fragment, useState } from "react";
import { ADDRESS_GUARD_UNPROVEN, ADDRESS_OPEN_ALLOWS, ADDRESS_SSH_ALLOWS, ADDRESS_WHILE_GUARD_OPEN } from "@boss-man/shared";
import { api } from "../../api";
import { usePoll } from "../../hooks";
import { when } from "../Runs";
import { GuideLink } from "../../guide-links";
import { factDisplayValue, isFailingCheck, NORMALLY_EMPTY_FACTS, OWNER_FACT_LABELS, STOPPED_CONTAINERS_KEY, problemText, stagingFaultLine, stoppedAddonLine, stoppedContainerNames, warningAdvice, type HostFactsView } from "../../host-facts-display";
import { Section, useAction } from "./shared";

/** standbyReason: set while this copy refuses to take charge on purpose (BOS-4041: it was moved to another machine). */
type Health = { role: "leader" | "standby" | "single"; version: string; commit: string; colour: "blue" | "green" | null; startedAt: string; standbyReason?: string | null };
type Copy = { colour: "blue" | "green"; up: boolean; role: string | null; commit: string | null; startedAt: string | null };
/** The daily database backup (BOS-2176): GET /api/daily-backup. */
type DailyBackup = { lastAt: string | null; failed: { at: string; message: string } | null; stale: boolean };
/** The "Last automatic backup" line: the time of the newest one, or plainly that there is none yet. */
export function dailyBackupLine(d: DailyBackup | null | undefined): { text: string; warn: boolean } {
  if (!d || typeof d !== "object" || !("lastAt" in d)) return { text: "No automatic backup yet", warn: false };
  const text = d.lastAt ? `Last automatic backup: ${when(d.lastAt)}` : "No automatic backup yet";
  return { text, warn: !!d.stale };
}
type BlueGreen = { enabled: false } | { enabled: true; self: "blue" | "green"; colours: Copy[] };
/** The server's role in plain words (BOS-1494); the technical name follows in small boxed text. */
const ROLE_LABEL = { leader: "In charge", standby: "Standing by: another copy is in charge, so changes here are refused", single: "The only server" };

/** Kept in the browser (BOS-924): the owner folds the reported facts away, and the choice stays as they left it. */
const HOST_FACTS_OPEN_KEY = "bossman.hostFacts.open";
const readHostFactsOpen = () => {
  try {
    return localStorage.getItem(HOST_FACTS_OPEN_KEY) === "1";
  } catch {
    return false;
  }
};

/** An add-on state saying it is not up (host-report.sh's states: running, taken_down, stopped, needs_login, not_set_up). */
const ADDON_RUNNING = "running";
/** BOS-4485: taken down on purpose is not a warning (set up before, containers gone). `stopped` still is (a crash). */
const ADDON_TAKEN_DOWN = "taken_down";
/** An add-on's name as the owner knows it (BOS-986), for the "isn't running" line. */
const ADDON_NAME: Record<string, string> = { tailscale: "private-network", ntfy: "phone-notification", penpot: "design-tool" };

/**
 * What is wrong with the reported facts, for the folded header, so folding never hides a problem (BOS-924):
 * a fact a card needs that is missing, a check that is failing, or an add-on that isn't running.
 */
export function reportedProblems(d: HostFactsView): { missing: string[]; failing: string[]; addonsDown: string[] } {
  const missing: string[] = [];
  const failing: string[] = [];
  const addonsDown: string[] = [];
  for (const [k, f] of Object.entries(d.facts)) {
    const v = f.value.trim();
    const lv = v.toLowerCase();
    if (!v) { if (!NORMALLY_EMPTY_FACTS.has(k) && !missing.includes(k)) missing.push(k); }
    else if (k.startsWith("addon.") && lv !== ADDON_RUNNING && lv !== ADDON_TAKEN_DOWN) addonsDown.push(k.slice("addon.".length));
    else if (isFailingCheck(k, v)) failing.push(k);
  }
  // BOS-4655: when there is no hostName (image-install container readings only, no host deployer),
  // unanswered owner-only facts (such as the code-host deploy key) are not missing host warnings.
  if (d.hostName) {
    for (const k of d.ownerFacts) if (!d.facts[k]?.value.trim() && !missing.includes(k)) missing.push(k);
  }
  return { missing, failing, addonsDown };
}

/** The folded header's one line: what the problems are, in plain words, or nothing when all is well. */
function problemLine(p: { missing: string[]; failing: string[]; addonsDown: string[] }): string | null {
  const bits: string[] = [];
  if (p.missing.length) bits.push(`${p.missing.length} missing`);
  if (p.failing.length) bits.push(`${p.failing.length} check${p.failing.length === 1 ? "" : "s"} failing`);
  if (p.addonsDown.length) bits.push(`${p.addonsDown.length} add-on${p.addonsDown.length === 1 ? "" : "s"} not running`);
  return bits.length ? bits.join(" · ") : null;
}

/** BOS-4485: the quiet stopped-add-ons line, real component of Settings → This host so a render test can measure it. */
export function StoppedAddonsLine({ d }: { d: HostFactsView }) {
  const line = stoppedAddonLine(d);
  if (!line) return null;
  return (
    <p className="muted" data-testid="stopped-addons" style={{ fontSize: 14 }}>
      {line}
    </p>
  );
}

/** BOS-2674: the three plain lines under a warning: does it matter, what Boss Man is doing, does the owner need to act. */
export function AdviceLines({ k, d }: { k: string; d: HostFactsView }) {
  const a = warningAdvice(k, d.impact, d.handling?.[k]);
  return (
    <ul data-testid="warning-advice" style={{ margin: "2px 0 6px", paddingLeft: 18, listStyle: "none" }}>
      <li><strong>Does it matter?</strong> {a.matters}</li>
      <li><strong>What Boss Man is doing:</strong> {a.doing}</li>
      <li><strong>Do you need to do anything?</strong> {a.needs}</li>
    </ul>
  );
}

/** The "Deployer script" line of Settings → This host (BOS-990). */
export function deployerScriptLine(s: { state: string; since?: string }): string {
  if (s.state === "current") return "current";
  if (s.state === "behind") return `behind${s.since ? ` (since ${when(s.since)})` : ""}. A card in your queue has the copy steps.`;
  return "unknown: this host's deployer is too old to report its version. A card in your queue has the copy steps.";
}

/** A report that has gone quiet, in plain words (BOS-2890): the owner should know the panel is no longer changing. */
export function reportStaleLine(r: { ageMs: number; reportedAt: string }): string {
  const mins = Math.max(0, Math.floor(r.ageMs / 60_000));
  const age = mins < 120 ? `${mins} minutes` : `${Math.floor(mins / 60)} hours`;
  return `The host stopped updating this report ${age} ago (last at ${when(r.reportedAt)}). It should update every minute, so the panel may be out of date. A server update that is running pauses it until it finishes; if none is running, Check for updates now usually wakes it, and otherwise the update service on the host needs looking at.`;
}

/** Settings → This host (BOS-419): what the host deployer reported, and the facts only the owner can confirm. */
export function ThisHost() {
  const facts = usePoll((signal) => api<HostFactsView>("/api/host-facts", { signal }), 30_000, "host-facts");
  const act = useAction();
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [open, setOpen] = useState(readHostFactsOpen);
  const d = facts.data;
  if (!d) return null;
  const keys = Object.keys(d.facts).sort();
  const problems = reportedProblems(d);
  const trouble = problemLine(problems);
  // BOS-986: name what is wrong, not the raw key. The stopped containers come from the host as a list; its reason the
  // code-host read failed comes with the probe result. Both are plain text the host wrote, shown as text only.
  const stopped = stoppedContainerNames(d.facts[STOPPED_CONTAINERS_KEY]?.value ?? "");
  const probeWhy = d.facts["repo.probeWhy"]?.value?.trim() ?? "";
  const stagingLine = stagingFaultLine(d); // BOS-2781: a quiet info line, never a warning
  const problemTexts = [...problems.missing, ...problems.failing].map((k) => ({ key: k, text: problemText(k, d, stopped, probeWhy) }));
  const toggle = () => {
    const next = !open;
    setOpen(next);
    try {
      localStorage.setItem(HOST_FACTS_OPEN_KEY, next ? "1" : "0");
    } catch {}
  };
  const save = (key: string) =>
    act.run(async () => {
      await api("/api/host-facts", { method: "PUT", body: { key, value: draft[key] ?? "" } });
      facts.reload();
      return "Saved.";
    });
  const summary = `${d.hostName ? `${d.hostName}, ` : ""}${when(d.reportedAt)}`;
  return (
    <Section id="this-host-h" title="This host">
      <p className="muted" style={{ fontSize: 14 }}>
        {d.reportedAt
          ? d.hostName
            ? `What the host ${d.hostName} last told Boss Man about itself, ${when(d.reportedAt)}. Agents' cards use these facts, so a card can't be raised while one it needs is missing.`
            : `Container memory and limit readings last reported by the updater, ${when(d.reportedAt)}. This install has no host deployer, so only its container readings show up here.`
          : "The host hasn't reported yet. Once its deployer runs, its facts show up here."}
      </p>
      {d.reportAge?.stale && (
        <p className="muted" data-testid="host-report-stale" role="status" style={{ fontSize: 14 }}>
          <strong>Worth a look:</strong> {reportStaleLine(d.reportAge)}
        </p>
      )}
      {d.deployerScript && d.deployerScript.state !== "none" && (
        <p data-testid="deployer-script" style={{ fontSize: 14 }}>
          <strong>Deployer script:</strong> {deployerScriptLine(d.deployerScript)}
        </p>
      )}
      {stagingLine && (
        <p className="muted" data-testid="staging-faults" style={{ fontSize: 14 }}>
          {stagingLine}
        </p>
      )}
      <StoppedAddonsLine d={d} />
      {keys.length > 0 && (
        <div className="host-facts">
          <button type="button" className="host-facts-toggle" aria-expanded={open} aria-controls="host-facts-body" onClick={toggle}>
            <span className="pl-arrow" aria-hidden="true">{open ? "▾" : "▸"}</span>
            <span>
              Reported facts ({keys.length}) — {summary}
            </span>
            {trouble && (
              <span className="tag amber" data-testid="host-facts-problems">
                {trouble}
              </span>
            )}
            {d.reportAge?.stale && (
              <span className="tag amber" data-testid="host-report-stale-tag">
                Not updating
              </span>
            )}
          </button>
          <div id="host-facts-body" hidden={!open} style={open ? undefined : { display: "none" }}>
            {trouble && (
              <div className="muted" data-testid="host-facts-problem-detail" style={{ fontSize: 13 }}>
                <p style={{ marginTop: 0, marginBottom: 4 }}>Worth a look. Raw keys are in the list below.</p>
                <ul style={{ margin: 0, paddingLeft: 18 }}>
                  {problemTexts.map((p) => (
                    <li key={p.key}>
                      {p.text}
                      <AdviceLines k={p.key} d={d} />
                    </li>
                  ))}
                  {problems.addonsDown.map((a) => (
                    <li key={`addon.${a}`}>
                      The {ADDON_NAME[a] ?? a} add-on isn't running, so whatever uses it can't be reached. Turn it back on for this host and it starts again.
                      <AdviceLines k={`addon.${a}`} d={d} />
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <dl data-testid="host-facts" className="host-facts-list">
              {keys.map((k) => {
                const f = d.facts[k]!;
                return (
                  <Fragment key={k}>
                    <dt className="mono">{k}</dt>
                    <dd>
                      <span className="mono host-fact-value">{factDisplayValue(k, f.value)}</span> <span className="muted">({f.source === "host" ? (d.hostName ? "reported by the host" : "reported by the updater") : "confirmed by you"})</span>
                      {f.conflict && (
                        <span className="error" role="alert">
                          {" "}
                          You confirmed "{f.conflict.confirmed}" but the host reports "{f.conflict.reported}". The host's value is used.
                        </span>
                      )}
                    </dd>
                  </Fragment>
                );
              })}
            </dl>
          </div>
        </div>
      )}
      <h3 style={{ fontSize: 15, fontWeight: 600 }}>Facts only you can give</h3>
      {d.ownerFacts.map((k) => (
        <div key={k} style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          <label htmlFor={`hf-${k}`}>{OWNER_FACT_LABELS[k] ?? k}</label>
          <input id={`hf-${k}`} className="mono" maxLength={500} placeholder={d.facts[k]?.value ?? ""} value={draft[k] ?? ""} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })} />
          <button type="button" className="btn" disabled={act.busy || !(draft[k] ?? "").trim() || d.facts[k]?.source === "host"} onClick={() => void save(k)}>
            Confirm
          </button>
        </div>
      ))}
      {act.view}
    </Section>
  );
}

type AutomaticEntryView = {
  address: string;
  kind: "tool server" | "git host" | "Penpot";
  name: string;
  company: string | null;
  trusted: boolean;
  notAllowed: string | null;
};

type NetguardAllowView = {
  report: {
    mode: string | null;
    entries: { entry: string; coveredBy: string[]; note: string | null }[] | null;
    lineCanGo: boolean;
    automatic: AutomaticEntryView[] | null;
    env: { lines: string[][]; reportedAt: string; envFound: boolean } | null;
    warnings: string[];
    /** The companies whose runner reports its guard as not proven. */
    guardUnavailable?: string[];
  } | null;
};

/** What an address the guard opens by itself is, in plain words. */
function automaticLabel(e: AutomaticEntryView): string {
  if (e.kind === "Penpot") return "Penpot (Settings → Tools)";
  return e.kind === "git host" ? `git host for the project "${e.name}"` : `tool server "${e.name}"`;
}

/**
 * Settings → Network guard (BOS-770, BOS-791): what runners may reach. The addresses Boss Man opens by itself (each
 * company's tool servers and project git hosts), then the owner's own BOSSMAN_NETGUARD_ALLOW lines from .env, with the
 * ones Boss Man already covers marked. An address the guard now drops shows as not allowed, with the reason.
 * Read only: it never changes .env.
 */
export function NetguardAllow() {
  const q = usePoll((signal) => api<NetguardAllowView>("/api/netguard-allow", { signal }), 60_000, "netguard-allow");
  const r = q.data?.report;
  if (!r) return null;
  const lines = r.env?.lines ?? [];
  const automatic = r.automatic ?? [];
  const notAllowed = automatic.filter((e) => e.notAllowed !== null);
  return (
    <Section id="netguard-allow-h" title="Network guard">
      <p className="muted" style={{ fontSize: 14 }}>
        The addresses Boss Man opens for your runners by itself, any extra addresses you added in your .env, and the extra addresses you open for one company at the bottom. The first two only report; this page never changes .env.
      </p>
      {r.mode === "off" && <p>The network guard is turned off (BOSSMAN_NETGUARD=off), so these lists aren't used.</p>}
      <h3 style={{ fontSize: 15, fontWeight: 600 }}>Allowed automatically</h3>
      <p className="muted" style={{ fontSize: 14 }}>
        Addresses Boss Man opens itself: each company's tool servers, its projects' git hosts and its Penpot. A company's entries are only reachable from that company's own runners.
      </p>
      {r.automatic === null ? (
        <p className="muted" data-testid="netguard-automatic-unknown">Boss Man couldn't work out the addresses it opens by itself just now.</p>
      ) : automatic.length === 0 ? (
        <p data-testid="netguard-automatic-empty">Boss Man opens no extra addresses by itself: no tool servers, no project git addresses, no Penpot.</p>
      ) : (
        <ul data-testid="netguard-automatic" style={{ fontSize: 14 }}>
          {automatic.map((e) => (
            <li key={`${e.company ?? ""}|${e.address}`}>
              <span className="mono">{e.address}</span> <span className="muted">· {automaticLabel(e)}</span>
              {e.company && <span className="muted"> · for {e.company}</span>}
              {e.notAllowed ? (
                <span className="error" data-testid="netguard-not-allowed"> · {e.notAllowed}</span>
              ) : (
                <span className="muted"> · allowed</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {notAllowed.length > 0 && (
        <p className="error" role="alert" data-testid="netguard-not-allowed-summary">
          {notAllowed.length === 1 ? "One address above is not allowed" : `${notAllowed.length} addresses above are not allowed`}, so runners can't reach {notAllowed.length === 1 ? "it" : "them"}.
        </p>
      )}
      <h3 style={{ fontSize: 15, fontWeight: 600 }}>Extra lines from your .env</h3>
      <p className="muted" style={{ fontSize: 14 }}>
        Addresses you added in the BOSSMAN_NETGUARD_ALLOW line in your .env, so every runner may reach them. Anything Boss Man already opens by itself doesn't need a line here.
      </p>
      {r.entries === null ? (
        <p className="muted">The launcher didn't say which entries it uses (it isn't running, or it is older than this page).</p>
      ) : r.entries.length === 0 ? (
        <p data-testid="netguard-allow-empty">You have no extra lines.</p>
      ) : (
        <ul data-testid="netguard-allow-entries" style={{ fontSize: 14 }}>
          {r.entries.map((e) => (
            <li key={e.entry}>
              <span className="mono">{e.entry}</span>
              {e.note && <span className="muted"> · {e.note}</span>}
            </li>
          ))}
        </ul>
      )}
      {r.lineCanGo && r.entries && r.entries.length > 1 && <p data-testid="netguard-allow-line-can-go">Every entry is already allowed by Boss Man; this line can go.</p>}
      {r.env && lines.length > 1 && (
        <div style={{ fontSize: 14 }}>
          <p>Lines in .env (the host reported {when(r.env.reportedAt)}):</p>
          <ol>
            {lines.map((l, i) => (
              <li key={i}>
                <span className="mono">{l.join(" ") || "(empty)"}</span> <span className="muted">{i === lines.length - 1 ? "(used)" : "(ignored)"}</span>
              </li>
            ))}
          </ol>
        </div>
      )}
      {r.warnings.map((w) => (
        <p key={w} className="error" role="alert">
          {w}
        </p>
      ))}
      <NetguardExtras guardOff={r.mode === "off"} unproven={r.guardUnavailable} />
    </Section>
  );
}

export type ExtraView = { id: string; companyId: string; company: string; address: string; note: string; trusted: boolean; notAllowed: string | null };
export type ExtrasView = { extras: ExtraView[]; companies: { id: string; name: string }[]; limits: { perCompany: number; noteLength: number } };
type ExtraAnswer = { added?: string[]; removed?: string; sync: "sent" | "later" | "off" };

/** What the owner is told once the server has saved a change, by what the launcher said (BOS-3267). */
function extraSyncLine(what: string, sync: ExtraAnswer["sync"]): string {
  if (sync === "sent") return `${what}. The runner reads it within about 15 seconds; nothing to rebuild or restart.`;
  if (sync === "later") return `${what}. It is saved, but the runner couldn't be reached just now: it gets the list the next time it starts.`;
  return `${what}. It is saved, but this server has no runner launcher, so nothing is sent.`;
}

/**
 * Settings → Network guard → Extra addresses for a company (BOS-3267). The owner opens one home-network address (a NAS, Home
 * Assistant, a router) for one company's runners only, with no .env edit and no runner rebuild. Only the owner can use it:
 * agents ask on a card. The server refuses web addresses, ranges, wildcards, Boss Man's own services and public addresses.
 */
type GuardState = { guardOff?: boolean; unproven?: string[] };

function NetguardExtras({ guardOff, unproven }: GuardState) {
  const q = usePoll((signal) => api<ExtrasView>("/api/netguard-extras", { signal }), 60_000, "netguard-extras");
  return q.data ? <NetguardExtrasPanel d={q.data} reload={q.reload} guardOff={guardOff} unproven={unproven} /> : null;
}

/** The list and the form, from what the server sent (exported so a browser test can lay out the real thing). */
export function NetguardExtrasPanel({ d, reload, guardOff = false, unproven = [] }: { d: ExtrasView; reload: () => void } & GuardState) {
  const [companyId, setCompanyId] = useState("");
  const [address, setAddress] = useState("");
  const [note, setNote] = useState("");
  const [dockerTick, setDockerTick] = useState(false);
  const [needsTick, setNeedsTick] = useState(false);
  const act = useAction();
  const picked = companyId || d.companies[0]?.id || "";
  // The guard is off for every runner, or not proven on the picked company's own runner (BOS-4438).
  const openLine = guardOff ? ADDRESS_WHILE_GUARD_OPEN : unproven.includes(picked) ? ADDRESS_GUARD_UNPROVEN : null;
  const add = () =>
    act.run(async () => {
      try {
        const r = await api<ExtraAnswer>(`/api/companies/${picked}/netguard-extras`, { method: "POST", body: { address, note, confirmDockerRange: dockerTick } });
        setAddress("");
        setNote("");
        setDockerTick(false);
        setNeedsTick(false);
        reload();
        return extraSyncLine(`Opened ${(r.added ?? []).join(", ")} for this company`, r.sync);
      } catch (err) {
        if ((err as { status?: number }).status === 409 && (err as Error).message.includes("Tick the box")) setNeedsTick(true);
        throw err;
      }
    });
  const remove = (x: ExtraView) =>
    act.run(async () => {
      const r = await api<ExtraAnswer>(`/api/netguard-extras/${x.id}`, { method: "DELETE" });
      reload();
      return extraSyncLine(`Closed ${r.removed ?? x.address} for ${x.company}`, r.sync);
    });
  return (
    <div data-testid="netguard-extras">
      <h3 id="netguard-extra-h" style={{ fontSize: 15, fontWeight: 600 }}>Extra addresses for a company</h3>
      <p className="muted" style={{ fontSize: 14 }}>
        Open one more address on your home network (a NAS, Home Assistant, a router) for one company's runners only. Type the address and port, like 192.168.1.50:8443, or several ports of one address, like 192.168.1.50:80,443. Web addresses, ranges, wildcards, Boss Man's own services and public addresses are refused. Agents can't add these: they ask on a card and you add it here.
      </p>
      {openLine && (
        <p data-testid="netguard-extras-guard-open" style={{ fontSize: 14 }}>
          {openLine}
        </p>
      )}
      <p id="netguard-extra-address-hint" className="muted" data-testid="netguard-extras-allows" style={{ fontSize: 14 }}>
        {ADDRESS_OPEN_ALLOWS} {ADDRESS_SSH_ALLOWS}
      </p>
      {d.extras.length === 0 ? (
        <p data-testid="netguard-extras-empty">No extra addresses yet.</p>
      ) : (
        <ul data-testid="netguard-extras-list" style={{ fontSize: 14, display: "flex", flexDirection: "column", gap: 6 }}>
          {d.extras.map((x) => (
            <li key={x.id} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <span className="mono">{x.address}</span>
              <span className="muted">· for {x.company}</span>
              {x.note && <span className="muted">· {x.note}</span>}
              {x.notAllowed && <span className="error" data-testid="netguard-extra-not-allowed">· {x.notAllowed}</span>}
              <button type="button" className="btn" disabled={act.busy} aria-label={`Remove ${x.address} for ${x.company}`} onClick={() => void remove(x)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {d.companies.length > 0 && (
        <form
          style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginTop: 8 }}
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <label htmlFor="netguard-extra-company">Company</label>
          <select id="netguard-extra-company" value={picked} onChange={(e) => setCompanyId(e.target.value)}>
            {d.companies.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <label htmlFor="netguard-extra-address">Address and port</label>
          <input id="netguard-extra-address" aria-describedby="netguard-extra-address-hint" className="mono" value={address} placeholder="192.168.1.50:8443" maxLength={300} onChange={(e) => setAddress(e.target.value)} />
          <label htmlFor="netguard-extra-note">Note (optional)</label>
          <input id="netguard-extra-note" value={note} maxLength={d.limits.noteLength} placeholder="NAS API" onChange={(e) => setNote(e.target.value)} />
          {needsTick && (
            <label style={{ flexBasis: "100%" }}>
              <input type="checkbox" checked={dockerTick} onChange={(e) => setDockerTick(e.target.checked)} /> This is a real device on my network, not part of Boss Man.
            </label>
          )}
          <button type="submit" className="btn primary" disabled={act.busy || !address.trim() || !picked}>
            Add address
          </button>
        </form>
      )}
      {act.view}
    </div>
  );
}

/** The Role row. A copy held back on purpose after a move says so, and how to lift it, instead of "another copy is in charge". */
export function RoleFact({ role, standbyReason }: { role: Health["role"]; standbyReason?: string | null }) {
  const held = role === "standby" && !!standbyReason;
  return (
    <>
      <dt>Role</dt>
      <dd>
        <strong>{held ? "Held back on purpose: this copy was moved to another machine" : ROLE_LABEL[role]}</strong> <code className="mono">role: {role}</code>
        {held && (
          <p className="muted" data-testid="moved-away-note" style={{ margin: "4px 0 0" }}>
            {standbyReason.charAt(0).toUpperCase() + standbyReason.slice(1)}.
          </p>
        )}
      </dd>
    </>
  );
}

export function ServerPanel() {
  const h = usePoll((signal) => api<Health>("/api/health", { signal }), 10_000, "server-role");
  const bg = usePoll((signal) => api<BlueGreen>("/api/bluegreen", { signal }), 10_000, "bluegreen");
  const backup = usePoll((signal) => api<DailyBackup>("/api/daily-backup", { signal }), 60_000, "daily-backup");
  if (!h.data) return null;
  const { role, version, commit, startedAt } = h.data;
  const b = bg.data;
  const bl = dailyBackupLine(backup.data);
  const movedAway = role === "standby" && !!h.data.standbyReason;
  return (
    <Section id="server-h" title="Server">
      <dl className="facts" data-testid="server-role">
        <RoleFact role={role} standbyReason={h.data.standbyReason} />
        <dt>Version</dt>
        <dd>
          {version} · <span className="mono">{commit.slice(0, 7)}</span>
        </dd>
        <dt>Running since</dt>
        <dd>{when(startedAt)}</dd>
        <dt>Backup</dt>
        <dd data-testid="daily-backup">
          {bl.text}
          {bl.warn && <span className="muted"> · over 36 hours ago: check that the backup service is running (an alert is on your list)</span>}
          {backup.data?.failed && <span className="muted"> · the last attempt failed: {backup.data.failed.message}</span>}
        </dd>
        {b?.enabled && <ServerCopies b={b} movedAway={movedAway} />}
      </dl>
    </Section>
  );
}

/** The two-copies rows of the Server panel. `movedAway`: this copy is held back after a move (BOS-4041), and the rows say so rather than "spare copy". */
export function ServerCopies({ b, movedAway }: { b: Extract<BlueGreen, { enabled: true }>; movedAway: boolean }) {
  return (
    <>
      <dt>Server copies</dt>
      <dd>
        Two server copies: on. This page comes from the {movedAway ? "moved-away" : "live"} copy <span className={`tag ${b.self}`}>{b.self}</span>
      </dd>
      {b.colours.map((c) => (
        <CopyRow key={c.colour} c={c} movedAway={movedAway && c.colour === b.self} />
      ))}
      {b.colours.some((c) => !c.up) && (
        <>
          <dt>Note</dt>
          <dd data-testid="copy-down-note">
            {movedAway ? (
              "This copy was moved to another machine and is held back on purpose, so it is not in charge here. That is right when the live copy now runs on the new machine. To bring this copy back, follow \"Clearing the mark\" in the move guide."
            ) : b.colours.find((c) => { return c.colour === b.self; })?.role === "leader" ? (
              <>
                One of the two server copies is not running. This is normal after a finished update: the previous version is stopped on purpose and replaced at the next update. Boss Man only switches back by itself during the 15-minute watch just after an update, and there is no switch back in the app after that. To return to an earlier version, see{" "}
                <GuideLink slug="updates-and-backups" anchor="go-back-to-an-earlier-version">Go back to an earlier version</GuideLink>{" "}
                in Updating and backups. If this is not just after an update, check the last update's result.
              </>
            ) : (
              "This copy is not in charge and the other copy is not running, so nothing is in charge. Start the live copy on the host; the update's alert lists the exact steps. If both copies are stopped this page cannot load at all, so use that alert."
            )}
          </dd>
        </>
      )}
    </>
  );
}

/** BOS-3981: a copy's row leads with plain words; the colour stays as a small tag after them, since the host commands use it. */
function CopyRow({ c, movedAway = false }: { c: Copy; movedAway?: boolean }) {
  // BOS-4041: the copy this page comes from, held back after a move, is neither a spare nor ready for an update.
  const who = movedAway ? "Moved-away copy" : c.role === "leader" ? "Live copy" : c.role === "standby" ? "Spare copy" : "Other copy";
  const state = movedAway ? "held back on purpose" : !c.up ? "not running" : c.role === "leader" ? "in use" : c.role === "standby" ? "ready for an update" : (c.role ?? "running");
  return (
    <>
      <dt>
        {who} <span className={`tag ${c.colour}`}>{c.colour}</span>
      </dt>
      <dd>
        <span className={c.up ? undefined : "muted"}>{state}</span>
        {c.up && c.commit && (
          <span className="muted">
            {" "}
            · <span className="mono">{c.commit.slice(0, 7)}</span>
            {c.startedAt ? ` · running since ${when(c.startedAt)}` : ""}
          </span>
        )}
      </dd>
    </>
  );
}
