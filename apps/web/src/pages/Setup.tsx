// The setup wizard (R56): eight steps from a new install to agents at work, each skippable,
// with progress saved so it resumes. The steps reuse the Settings sections, so there's one way
// to do each thing. What's still undone shows on Decisions until it's done or dismissed.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { PURPOSES, purposeLabel, ownerTerm, starterRolesFor, harnessForProvider, harnessReadsAccount, modelForProvider, startPromise, type Purpose, type StarterRole, type TokenCheckStatus, type TokenCheckView } from "@boss-man/shared";
import { api, ApiError, type Company, type FundingSource, type Project } from "../api";
import { SaveButton, useSaveState } from "../components/SaveButton";
import { usePoll } from "../hooks";
import { clearDraft, readDraft, useFormDraft } from "../drafts";
import { DraftTextarea } from "../components/DraftTextarea";
import { useAction } from "./settings/shared";
import { Funding } from "./settings/Funding";
import { ProjectRow } from "./settings/Projects";
import { ClaudeStep, fundingHint, RunnerStep } from "./SetupClaude";
import { useStartBlock } from "../components/StartBlock";
import { StartHoldAction } from "../components/StartHoldAction";
import { HoldWords } from "../components/HoldWords";
import { GuideLink, type GuideSlug } from "../guide-links";

type Progress = { dismissed: boolean; left?: boolean; step: number; companyId: string | null; firstMerge?: { ref: string; minutes: number } | null; work?: "docs" | "code" };
export type ChecklistItem = { id: string; label: string; done: boolean; test?: TokenCheckView; tests?: Record<string, TokenCheckView> };

/** The connect step's title (BOS-2815), also used as the wizard's heading so it reads the same in both places. */
export const CONNECT_TITLE = "How do you want to connect your first agent?";

const STEPS = [
  { id: "company", title: "Your company", why: "Name it and say what it's for. Boss Man hires a CEO for you, and the CEO plans the work from this." },
  { id: "project", title: "What will your team work on?", why: "Pick the kind of work your team does and name its first project. You can change this later in Settings." },
  { id: "credential", title: CONNECT_TITLE, why: "Your agents need an account to run on, and that account is what you pay for their work. Pick whichever you already have; saving an API key sets what pays for the CEO." },
  { id: "runner", title: "Your agents' workspace", why: "This is the private space on your machine where your agents do their work. It usually takes under 2 minutes. When it is ready you will see a green Connected." },
  { id: "git", title: "A git token", why: "So agents can clone, push, and open pull requests on the project's repo." },
  { id: "checks", title: "Checks before merging", why: "Boss Man looks at the repo, through the runner, and proposes the check that runs before work merges. High-risk work can add a slower one." },
  { id: "funding", title: "What pays for the CEO", why: "Funding sources track cost and quota. Choose the one the CEO runs on; the Agents page sets the rest." },
  { id: "ticket", title: "First task", why: "Give your team something to do. You can skip this and add tasks later from the Board." },
  { id: "before", title: "Before you go", why: "What is ready, what still stops agents starting, and how Boss Man reaches you." },
] as const;

/** The explainer a step's subtitle links to (BOS-2832), right after the line it explains. */
const STEP_GUIDE: Partial<Record<(typeof STEPS)[number]["id"], { slug: GuideSlug; text: string }>> = {
  company: { slug: "the-ceo", text: "What does the CEO do?" },
  credential: { slug: "connect-a-claude-account", text: "Plan or API key: which is right for me?" },
  runner: { slug: "the-runner", text: "What's the runner?" },
  funding: { slug: "what-agents-cost", text: "What's a funding source?" },
};

/** The saved step number keeps its old meaning (2 = the workspace, 3 = Claude) so an owner mid-wizard when the Claude step moved ahead of the workspace resumes on the same step. The swap is its own inverse: use it on read and on write. */
const savedStep = (n: number) => (n === 2 ? 3 : n === 3 ? 2 : n);

/** The last step (BOS-2818): what is ready and what still stops agents, how permission cards work, and the optional phone push. */
export function BeforeStep({ items, onFix }: { items: ChecklistItem[]; onFix: (stepId: string) => void }) {
  const parts = items.filter((i) => i.id !== "ticket" && STEPS.some((s) => s.id === i.id));
  const ready = parts.filter((i) => i.done);
  const missing = parts.filter((i) => !i.done);
  return (
    <div className="setup-before">
      <h2 style={{ fontSize: 16, fontWeight: 600 }}>Ready</h2>
      {ready.length ? (
        <ul>
          {ready.map((i) => (
            <li key={i.id}>
              <span>
                <span aria-hidden="true">✓</span>
                <span className="sr-only">Ready:</span> {i.label}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">Nothing yet.</p>
      )}
      <h2 style={{ fontSize: 16, fontWeight: 600 }}>Still stops agents starting</h2>
      {missing.length ? (
        <ul>
          {missing.map((i) => (
            <li key={i.id}>
              <span>
                <span aria-hidden="true">○</span>
                <span className="sr-only">Still needed:</span> {i.label}
              </span>
              {/* The name starts with the visible words (label in name, WCAG 2.5.3) and says which item, so three missing items aren't three identical buttons. */}
              <button type="button" className="btn" aria-label={`Fix this: ${i.label}`} onClick={() => onFix(i.id)}>
                Fix this
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">Nothing. Your agents can start.</p>
      )}
      <h2 style={{ fontSize: 16, fontWeight: 600 }}>When an agent needs your OK</h2>
      <p style={{ margin: 0 }}>When an agent needs your OK it asks in Decisions. A plan on a ticket waits until you answer it. A request to run something, or a plan from a chat, is treated as No if nobody answers in 10 minutes.</p>
      <p style={{ margin: 0 }}>
        Optional: <a href="#/settings/notifications">Get a push on your phone when agents need you</a>.
      </p>
    </div>
  );
}

export function CompanyStep({ company, onCreated }: { company: Company | undefined; onCreated: (id: string) => void }) {
  const [name, setName] = useState(company?.name ?? "");
  const [mission, setMission] = useState(company?.mission ?? "");
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  // The run time limit (BOS-3666): a new company starts with one so its first runaway run has a stop. The owner can
  // change it or clear it here; it is the same setting as Settings → Team and CEO → Run time limit.
  const [typedMins, setMins] = useState<string | null>(null);
  const mins = typedMins ?? (company?.maxRunMinutes != null ? String(company.maxRunMinutes) : "");
  const limitNote = mins.trim() === "" ? "Empty means no limit: an agent can keep going until you stop it." : "An agent still working after this many minutes is stopped, so a stuck agent can't keep going all night. You'll be asked whether to give it more time.";
  // The mission box is kept in this browser as it is typed (DR-045); it goes once the company is saved.
  const missionKey = `setup-mission/${company?.id ?? "new"}`;
  const [busy, setBusy] = useState(false);
  const sv = useSaveState({ name, mission });
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      if (company) {
        await api(`/api/companies/${company.id}`, { method: "PATCH", body: { name: name.trim(), mission: mission.trim() || null } });
        onCreated(company.id);
      } else {
        const { company: c } = await api<{ company: Company }>("/api/companies", { method: "POST", body: { name: name.trim(), ...(mission.trim() ? { mission: mission.trim() } : {}) } });
        onCreated(c.id);
      }
      clearDraft(missionKey);
      sv.markSaved();
      setNote({ ok: true, text: "Saved." });
    } catch (err) {
      setNote({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };
  // The run limit's own save: it is a separate PATCH so the owner can change just it without re-saving the name.
  const limitNum = Number(mins);
  const limitEmpty = mins.trim() === "";
  const limitValid = limitEmpty || (Number.isInteger(limitNum) && limitNum >= 1 && limitNum <= 10_080);
  const saveLimit = async () => {
    if (!company || !limitValid) return;
    setBusy(true);
    try {
      await api(`/api/companies/${company.id}`, { method: "PATCH", body: { maxRunMinutes: limitEmpty ? null : limitNum } });
      onCreated(company.id);
      setNote({ ok: true, text: limitEmpty ? "Saved: no run time limit." : "Saved." });
    } catch (err) {
      setNote({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={save} style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 640 }}>
      <div className="field">
        <label htmlFor="setup-name">Company name</label>
        <input id="setup-name" required maxLength={80} placeholder="e.g. Fernleaf Studio" value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="field">
        <label htmlFor="setup-mission">What it's for</label>
        <DraftTextarea draftKey={missionKey} id="setup-mission" rows={3} maxLength={2000} placeholder="e.g. Research and write a monthly report on garden-centre trends for our customers." value={mission} onChange={setMission} />
      </div>
      {company ? (
        <SaveButton {...sv} busy={busy} disabled={!name.trim()} style={{ alignSelf: "flex-start" }} />
      ) : (
        <button type="submit" className="btn primary" style={{ alignSelf: "flex-start" }} disabled={busy || !name.trim()}>
          Create the company
        </button>
      )}
      {company && (
        <div className="field">
          <label htmlFor="setup-run-limit">Longest an agent may work in one go (minutes)</label>
          <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
            <input id="setup-run-limit" type="number" min={1} max={10080} step={1} placeholder="No limit" value={mins} onChange={(e) => setMins(e.target.value)} style={{ width: 100 }} />
            <SaveButton dirty={mins.trim() !== (company.maxRunMinutes != null ? String(company.maxRunMinutes) : "")} saved={false} busy={busy} disabled={!limitValid} ariaLabel="Save run time limit" onClick={() => void saveLimit()} />
          </div>
          <p className="muted" style={{ fontSize: 14, margin: 0 }}>{limitNote}</p>
        </div>
      )}
      {note && (
        <p role={note.ok ? "status" : "alert"} className={note.ok ? "muted" : "error"}>
          {note.text}
        </p>
      )}
    </form>
  );
}

export type Work = "docs" | "code";

/** The work a purpose implies for the setup guide's git, repo and checks steps: only code turns them on. */
export const workOf = (p: Purpose): Work => (p === "code" ? "code" : "docs");

/**
 * The purpose picker on step 2 (BOS-3256, extending BOS-2813's "What will your team work on?"). It is the one place a
 * new company sets its purpose: picking one fills the toggle list from the preset and stores it at once, since a new
 * company has nothing to confirm. Side by side when there is room, stacked on a phone.
 */
export function PurposeChoice({ purpose, onPick, busy }: { purpose: Purpose | null; onPick: (p: Purpose) => void; busy?: boolean }) {
  return (
    <fieldset className="work-choice" style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: 8, gridTemplateColumns: "repeat(auto-fit, minmax(min(240px, 100%), 1fr))" }}>
      <legend className="sr-only">What will your team work on?</legend>
      {PURPOSES.map((c) => (
        <label key={c.id} className="card" style={{ display: "flex", gap: 8, alignItems: "flex-start", cursor: "pointer", borderColor: purpose === c.id ? "var(--link)" : undefined }}>
          <input type="radio" name="setup-purpose" checked={purpose === c.id} disabled={busy} onChange={() => onPick(c.id)} />
          <span>
            {c.label}
            <br />
            <small className="muted">{c.summary}</small>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

type StarterTeamData = { purpose: Purpose | null; roles: StarterRole[]; hired: boolean };

/**
 * The starter team card's body, without the fetch or the click: the roles with a tick each and the one hire button. Split
 * out so a render test can measure it (BOS-3258) with long role names and many roles, without a running server.
 */
export function StarterRolesPanel({ roles, unticked, onToggle, busy, onHire, note }: { roles: StarterRole[]; unticked: Set<string>; onToggle: (id: string, checked: boolean) => void; busy: boolean; onHire: () => void; note: { ok: boolean; text: string } | null }) {
  return (
    <div className="card starter-team-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <h3 style={{ fontSize: 15, fontWeight: 600, margin: 0 }}>Your starter team</h3>
      <p className="muted" style={{ fontSize: 14, margin: 0 }}>
        {ownerTerm("starter-team")?.meaning}
      </p>
      <p className="muted" style={{ fontSize: 14, margin: 0 }}>
        Untick any you do not want, then hire them all at once. They all run on the account you set up for the CEO.
      </p>
      <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 6 }}>
        {roles.map((r) => (
          <li key={r.id} data-role={r.id}>
            <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 14 }}>
              <input type="checkbox" checked={!unticked.has(r.id)} onChange={(e) => onToggle(r.id, e.target.checked)} />
              <span style={{ minWidth: 0 }}>
                <strong>{r.name}</strong>
                <br />
                <small className="muted">{r.why}{r.secondReader && r.id === "second-reader" ? ` ${ownerTerm("second-reviewer")?.meaning ?? ""}` : ""}</small>
              </span>
            </label>
          </li>
        ))}
      </ul>
      <button type="button" className="btn primary" style={{ alignSelf: "flex-start" }} disabled={busy || unticked.size === roles.length} onClick={onHire}>
        {busy ? "Hiring…" : "Hire the starter team"}
      </button>
      {note && (
        <p role={note.ok ? "status" : "alert"} className={note.ok ? "muted" : "error"} style={{ margin: 0 }}>
          {note.text}
        </p>
      )}
    </div>
  );
}

/**
 * The starter team (BOS-3258): one card, right after the purpose is picked, listing the roles Boss Man works best with
 * plus the purpose's extra roles. Every role is ticked by default; untick any and hire the rest in one press. When the
 * company already has the whole team the card says so and stops asking. Hidden until a purpose is set, so an existing
 * company never sees it.
 */
export function StarterTeamCard({ company, purpose, onHired }: { company: Company; purpose: Purpose | null; onHired: () => void }) {
  const team = usePoll((signal) => (purpose ? api<StarterTeamData>(`/api/companies/${company.id}/starter-team`, { signal }) : Promise.resolve({ purpose: null, roles: [] as StarterRole[], hired: false })), 60_000, `starter-team-${company.id}-${purpose ?? "none"}`);
  const [unticked, setUnticked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  if (!purpose) return null;
  const roles = team.data?.roles ?? [];
  if (!roles.length) return null;
  if (team.data?.hired && !note) {
    return (
      <p className="muted" style={{ fontSize: 14, margin: 0 }}>
        Your starter team is set up. You can change who is on the team on the Agents page.
      </p>
    );
  }
  const hire = async () => {
    setBusy(true);
    setNote(null);
    try {
      const roleIds = roles.filter((r) => !unticked.has(r.id)).map((r) => r.id);
      const r = await api<{ hired: string[]; skipped: string[] }>(`/api/companies/${company.id}/starter-team`, { method: "POST", body: { roleIds } });
      setNote({ ok: true, text: `Hired ${r.hired.length ? r.hired.join(", ") : "nobody new"}${r.skipped.length ? `. Already on your team: ${r.skipped.join(", ")}` : ""}.` });
      team.reload();
      onHired();
    } catch (err) {
      setNote({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <StarterRolesPanel
      roles={roles}
      unticked={unticked}
      onToggle={(id, checked) =>
        setUnticked((s) => {
          const n = new Set(s);
          if (checked) n.delete(id);
          else n.add(id);
          return n;
        })
      }
      busy={busy}
      onHire={hire}
      note={note}
    />
  );
}

const firstScreenKey = (companyId: string) => `bm-first-screen-left:${companyId}`;
/** Whether the owner has moved past this company's first screen (skipped, or finished the starter team). */
export function firstScreenDismissed(companyId: string): boolean {
  try {
    return localStorage.getItem(firstScreenKey(companyId)) === "1";
  } catch {
    return false;
  }
}
/** Remember, in this browser, that the owner moved past a company's first screen so it doesn't come back on reload. */
export function dismissFirstScreen(companyId: string) {
  try {
    localStorage.setItem(firstScreenKey(companyId), "1");
  } catch {
    // Storage blocked: the choice lasts until the page reloads.
  }
}

/** Whether every role the purpose offers is already on the active team (so the first screen has nothing left to ask). */
export function starterTeamAlreadyHired(company: Company): boolean {
  if (!company.purpose) return false;
  const active = company.agents.filter((a) => !a.paused);
  return starterRolesFor(company.purpose).every((role) => active.some((a) => (role.template ? a.template === role.template : !!role.duty && a.duty === role.duty)));
}

/** Whether the board should show the new-company first screen: a single company with no project yet, the owner hasn't moved past it, and its starter team isn't already hired. */
export function needsFirstScreen(companies: Company[], hasProject: boolean, left: string | null): Company | null {
  const c = companies.length === 1 ? companies[0] : undefined;
  if (!c || hasProject || left === c.id || firstScreenDismissed(c.id)) return null;
  return c.purpose && starterTeamAlreadyHired(c) ? null : c;
}

/**
 * A company's first screen when it is made from the company list (BOS-3864): the create form there asks the name and
 * maybe the purpose, so this offers the purpose (the same four cards as the setup guide), then what pays for the CEO,
 * then the starter team, before the board asks for a project name. Picking a purpose stores it and reloads, so the
 * rest fills in.
 */
export function FirstScreenSetup({ company, onChanged, onDone }: { company: Company; onChanged: () => void; onDone: () => void }) {
  const [purpose, setPurpose] = useState<Purpose | null>(company.purpose ?? null);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hired, setHired] = useState(false);
  const [funded, setFunded] = useState(false);
  const ceo = company.agents.find((a) => a.role === "ceo");
  const ceoFunded = funded || !!ceo?.fundingSourceId;
  const showTeam = !!purpose && ceoFunded;
  const team = usePoll(
    (signal) => (showTeam ? api<StarterTeamData>(`/api/companies/${company.id}/starter-team`, { signal }) : Promise.resolve<StarterTeamData>({ purpose: null, roles: [], hired: false })),
    60_000,
    `first-screen-team-${company.id}-${purpose ?? "none"}-${showTeam ? "funded" : "unfunded"}`,
  );
  const pick = async (p: Purpose) => {
    setPicking(true);
    setError(null);
    try {
      await api(`/api/companies/${company.id}`, { method: "PATCH", body: { purpose: p } });
      setPurpose(p);
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setPicking(false);
    }
  };
  const done = () => {
    dismissFirstScreen(company.id);
    onDone();
  };
  if (!purpose) {
    return (
      <div className="first-screen-purpose" style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 720 }}>
        <h1 style={{ margin: 0 }}>Pick what this company is for</h1>
        <p className="muted" style={{ fontSize: 14, margin: 0 }}>
          This sets the starter team and how the company works, as a starting point you can change later. You do not need to go into Settings for it.
        </p>
        <PurposeChoice purpose={purpose} onPick={pick} busy={picking} />
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button type="button" className="linkish" style={{ alignSelf: "flex-start" }} onClick={done}>
          Skip for now
        </button>
      </div>
    );
  }
  if (!ceoFunded) {
    return (
      <div className="first-screen-funding" style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 720 }}>
        <h1 style={{ margin: 0 }}>What pays for the CEO</h1>
        <p className="muted" style={{ fontSize: 14, margin: 0 }}>
          Choose the account the CEO runs on, or add one above. The starter team will run on the same account.
        </p>
        <CeoFunding company={company} onChanged={onChanged} pollKey={`first-screen-sources-${company.id}`} selectId="first-screen-ceo-funding" onPicked={(id) => setFunded(!!id)} />
        <button type="button" className="linkish" style={{ alignSelf: "flex-start" }} onClick={done}>
          Do this later
        </button>
      </div>
    );
  }
  const teamReady = hired || !!team.data?.hired;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 720 }}>
      <h1 style={{ margin: 0 }}>Approve your starter team</h1>
      <StarterTeamCard
        company={company}
        purpose={purpose}
        onHired={() => {
          setHired(true);
          onChanged();
        }}
      />
      {teamReady ? (
        <button type="button" className="btn primary" style={{ alignSelf: "flex-start" }} onClick={done}>
          Continue to create your first project
        </button>
      ) : (
        <button type="button" className="linkish" style={{ alignSelf: "flex-start" }} onClick={done}>
          Do this later
        </button>
      )}
    </div>
  );
}

function ProjectStep({ company, work, onWork, onChanged }: { company: Company; work: Work; onWork: (w: Work) => void; onChanged: () => void }) {
  const projects = usePoll((signal) => api<Project[]>(`/api/companies/${company.id}/projects`, { signal }), 30_000, `setup-projects-${company.id}`);
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  // BOS-3256: picking a purpose stores it at once (a new company has nothing to confirm) and drives the guide's git,
  // repo and checks steps. The step keeps it in local state, so the new purpose shows here without waiting for the
  // parent's next poll; the parent shows the code steps from the same stored toggle.
  const [purpose, setPurpose] = useState<Purpose | null>(company.purpose ?? null);
  const [picking, setPicking] = useState(false);
  const pickPurpose = async (p: Purpose) => {
    setPicking(true);
    try {
      await api(`/api/companies/${company.id}`, { method: "PATCH", body: { purpose: p } });
      setPurpose(p);
      onWork(workOf(p));
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setPicking(false);
    }
  };
  const add = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await api(`/api/companies/${company.id}/projects`, { method: "POST", body: { name: name.trim() } });
      setName("");
      projects.reload();
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  const list = projects.data ?? [];
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <p className="muted" style={{ fontSize: 14, margin: 0 }}>
        Pick the kind of work your team does. You can change it later in Settings.
      </p>
      <PurposeChoice purpose={purpose} onPick={pickPurpose} busy={picking} />
      <StarterTeamCard company={company} purpose={purpose} onHired={onChanged} />
      {purpose === "media" && (
        <p className="muted" style={{ fontSize: 14, margin: 0 }}>
          Large files such as video: Boss Man hands them over as links for now.
        </p>
      )}
      <p style={{ margin: 0 }}>
        <GuideLink slug="work-that-isnt-code">Work that isn't code: what you can skip</GuideLink>
      </p>
      {list.length === 0 && (
        <form onSubmit={add} style={{ display: "flex", gap: 8, alignItems: "flex-end", flexWrap: "wrap" }}>
          <div className="field" style={{ flex: "1 1 240px" }}>
            <label htmlFor="setup-project">Project name</label>
            <input id="setup-project" required maxLength={80} placeholder={work === "code" ? "e.g. Boss Man" : "e.g. Market research"} value={name} onChange={(e) => setName(e.target.value)} />
            <small className="muted">A project is one body of work; its tasks sit together on one board.</small>
          </div>
          <button type="submit" className="btn primary" disabled={!name.trim()}>
            Add the project
          </button>
        </form>
      )}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {list.map((p) =>
        work === "code" ? (
          <ProjectRow key={p.id} p={p} only="repo" onChanged={onChanged} />
        ) : (
          <p key={p.id} style={{ margin: 0, fontWeight: 600 }}>
            {p.name}
          </p>
        ),
      )}
      {work === "code" && (
        <p className="muted" style={{ fontSize: 13, margin: 0 }}>
          The checks that run before merging are chosen at the "Checks before merging" step, once the runner and git token are set up.
        </p>
      )}
      {work === "code" && (
        <p style={{ margin: 0 }}>
          <GuideLink slug="code-words">Merge or pull request? Code words in plain words</GuideLink>
        </p>
      )}
    </div>
  );
}

function ChecksStep({ company, onChanged }: { company: Company; onChanged: () => void }) {
  const projects = usePoll((signal) => api<Project[]>(`/api/companies/${company.id}/projects`, { signal }), 60_000, `setup-checks-${company.id}`);
  const withRepo = (projects.data ?? []).filter((p) => p.repoUrl);
  if (!withRepo.length) return <p className="muted">No project has a repo yet. Add one in step 2, then come back for this.</p>;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <p style={{ margin: 0 }}>A check is a command that runs on every change before it merges, such as your tests. Not sure? Choose Nothing; you can change it later.</p>
      {withRepo.map((p) => (
        <ProjectRow key={p.id} p={p} only="checks" onChanged={onChanged} />
      ))}
    </div>
  );
}

function TokenHelp({ projects, savedName }: { projects: Project[]; savedName?: string }) {
  const hosts = new Set(projects.map((p) => p.gitHost ?? (p.repoUrl ? (/^https?:\/\/(www\.)?github\.com\//i.test(p.repoUrl) ? "github" : "gitea") : null)));
  hosts.delete(null);
  const repo = projects.find((p) => p.repoUrl)?.name ?? "the project";
  const both = hosts.size !== 1;
  const lastStep = savedName
    ? `Generate the token and copy it straight away, because it is shown only once. Go to Settings → Secrets, open ${savedName} under All stored secrets, paste the token into "Rotate: new value" and press Rotate. Then come back here and test it again.`
    : "Generate the token and copy it straight away, because it is shown only once. Paste it here and press Save and test.";
  return (
    <details className="token-help" style={{ fontSize: 14 }} open>
      <summary style={{ cursor: "pointer", color: "var(--link)" }}>How do I get a token?</summary>
      {(both || hosts.has("github")) && (
        <section aria-label="GitHub token steps">
          {/* h2: the step's only heading above this is the h1, so an h4 skips levels (axe heading-order). 1em keeps the old h4 size. */}
          <h2 style={{ margin: "8px 0 4px", fontSize: "1em" }}>GitHub (fine-grained personal access token)</h2>
          <ol style={{ margin: 0, paddingLeft: 20 }}>
            <li>GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token.</li>
            <li>Name it (e.g. boss-man) and pick an expiry. 90 days is a sensible default.</li>
            <li>Repository access: Only select repositories, then pick {repo}'s repo.</li>
            <li>Repository permissions: Contents read and write; Pull requests read and write; Workflows read and write (so agents can change the repo's CI files); Actions read and write (so Boss Man can read CI runs, and run again a job that failed by chance); Metadata read-only (added automatically).</li>
            <li>{lastStep}</li>
          </ol>
          <p style={{ margin: "4px 0" }}>
            <a href="https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens" target="_blank" rel="noreferrer">GitHub's own guide</a>
          </p>
        </section>
      )}
      {(both || hosts.has("gitea")) && (
        <section aria-label="Gitea token steps">
          <h2 style={{ margin: "8px 0 4px", fontSize: "1em" }}>Gitea (self-hosted, e.g. http://192.0.2.10:3003)</h2>
          <ol style={{ margin: 0, paddingLeft: 20 }}>
            <li>Gitea → Settings → Applications → Generate New Token.</li>
            <li>Name it and set the repository scope to Read and Write (<span className="mono">write:repository</span>).</li>
            <li>{lastStep}</li>
          </ol>
        </section>
      )}
    </details>
  );
}

/** The owner and repo from a repo address, as Soo's copy names it: example/shop. */
function repoLabelOf(p: Project): string {
  const path = (p.repoUrl ?? "").replace(/^[a-z]+:\/\/[^/]+\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  return path || p.name;
}

function gitResultText(v: TokenCheckView, p: Project): string {
  const host = v.host === "github" ? "GitHub" : v.host === "gitea" ? "Gitea" : "The git site";
  if (v.reason === "rate_limited" && v.retryAt) {
    const time = new Date(v.retryAt).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
    return `Not tested yet. ${host} is limiting how often Boss Man can ask it things. Test it again after ${time}.`;
  }
  return v.message || (v.status === "passed" ? `The token works: Boss Man can read ${v.repo ?? repoLabelOf(p)} and save to it.` : "Not tested yet.");
}

function GitStep({ company, onChanged, checklist }: { company: Company; onChanged: () => void; checklist?: ChecklistItem[] }) {
  const projects = usePoll((signal) => api<Project[]>(`/api/companies/${company.id}/projects`, { signal }), 60_000, `setup-git-${company.id}`);
  const grants = usePoll((signal) => api<{ id: string; envName: string; secretName: string }[]>(`/api/companies/${company.id}/grants`, { signal }), 30_000, `setup-git-grants-${company.id}`);
  const [results, setResults] = useState<Record<string, TokenCheckView>>({});
  const [testing, setTesting] = useState<Record<string, boolean>>({});
  const [value, setValue] = useState("");
  const act = useAction();
  // What a half-finished save already made, so a retry doesn't make a second secret.
  const made = useRef<{ secretId?: string }>({});
  const withRepo = (projects.data ?? []).filter((p) => p.repoUrl);
  const connected = grants.data?.find((g) => g.envName === "GIT_TOKEN");
  const stored = checklist?.find((i) => i.id === "git")?.tests ?? {};
  const anyTesting = withRepo.some((p) => testing[p.id]);
  // BOS-5087: the step ticks only when every repo's test passes; a test that couldn't run is not tested yet, not a bad token.
  const check = async (p: Project) => {
    setTesting((t) => ({ ...t, [p.id]: true }));
    try {
      const r = await api<{ ok: boolean; canPush: boolean; defaultBranch?: string; message?: string; status?: TokenCheckStatus; reason?: TokenCheckView["reason"]; detail?: string; host?: "github" | "gitea"; repo?: string; retryAt?: string; actionsRefused?: boolean }>(`/api/projects/${p.id}/check-git-token`, { method: "POST" });
      const status: TokenCheckStatus = r.status ?? (r.ok ? (r.canPush ? "passed" : "read_only") : "not_tested");
      const view: TokenCheckView = {
        status,
        message: r.message ?? (status === "passed" ? `The token works: Boss Man can read ${r.repo ?? repoLabelOf(p)} and save to it.` : "Not tested yet."),
        ...(r.reason ? { reason: r.reason } : {}),
        ...(r.detail ? { detail: r.detail } : {}),
        ...(r.host ? { host: r.host } : {}),
        ...(r.repo ? { repo: r.repo } : {}),
        ...(r.retryAt ? { retryAt: r.retryAt } : {}),
        ...(r.actionsRefused ? { actionsRefused: true } : {}),
      };
      setResults((m) => ({ ...m, [p.id]: view }));
      // Ask the repo once what its main branch is called, so the owner doesn't have to know.
      if (r.ok && r.defaultBranch && r.defaultBranch !== p.defaultBranch) {
        await api(`/api/projects/${p.id}`, { method: "PATCH", body: { defaultBranch: r.defaultBranch } });
        projects.reload();
      }
    } catch (err) {
      setResults((m) => ({ ...m, [p.id]: { status: "not_tested", reason: "no_answer", host: p.gitHost === "github" ? "github" : p.gitHost === "gitea" ? "gitea" : undefined, repo: repoLabelOf(p), message: "Not tested yet. The test didn't finish. Wait a minute, then test it again.", detail: (err as Error).message } }));
    } finally {
      setTesting((t) => ({ ...t, [p.id]: false }));
    }
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    void act.run(async () => {
      if (!made.current.secretId) made.current.secretId = (await api<{ secret: { id: string } }>("/api/secrets", { method: "POST", body: { name: `${company.name} git token`, kind: "generic", value: value.trim() } })).secret.id;
      // BOS-4444: not asked who gets it, because no agent does: the runner strips the git login from every agent's environment.
      await api(`/api/secrets/${made.current.secretId}/grants`, { method: "POST", body: { companyId: company.id, envName: "GIT_TOKEN", everyAgent: true } });
      made.current = {};
      setValue("");
      grants.reload();
      onChanged();
      if (withRepo.length) {
        await Promise.all(withRepo.map((p) => check(p)));
        onChanged();
      }
      return undefined;
    });
  };
  const retry = (p: Project) =>
    void act.run(async () => {
      await check(p);
      onChanged();
    });
  const shownOf = (p: Project) => results[p.id] ?? stored[p.id];
  const multi = withRepo.length > 1;
  const withProject = (p: Project, text: string) => (multi ? `${p.name}: ${text}` : text);
  const passedCount = withRepo.filter((p) => shownOf(p)?.status === "passed").length;
  const anyResult = withRepo.some((p) => !!shownOf(p));
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 640 }}>
      <p style={{ margin: 0 }}>Lets your agents save their work to your GitHub repository.</p>
      {connected ? (
        <p role="status">
          <span className="tag green">Saved</span> A git token is saved. To replace it, go to <a href={`#/settings/${company.id}/secrets`}>Settings → Secrets</a>.
        </p>
      ) : (
        <form onSubmit={save} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="field">
            <label htmlFor="setup-git-token">Git token</label>
            <input id="setup-git-token" type="password" autoComplete="off" spellCheck={false} required value={value} onChange={(e) => {
              made.current = {};
              setValue(e.target.value);
            }} />
          </div>
          <button type="submit" className="btn primary" style={{ alignSelf: "flex-start" }} disabled={act.busy || !value.trim()}>
            Save and test
          </button>
          <small className="muted" style={{ fontSize: 13 }}>
            The token is stored encrypted and won't be shown again. Agents never see it: Boss Man uses it to save their work.
          </small>
        </form>
      )}
      {projects.data && <TokenHelp projects={withRepo} savedName={connected?.secretName} />}
      {connected && withRepo.length === 0 && (
        <p role="status" className="muted" style={{ margin: 0 }}>
          There is no repo to test the token on yet. Add your project's repo address in step 2, then come back and test it. If you don't have a repo, press Skip this step.
        </p>
      )}
      {connected &&
        withRepo.map((p) => {
          const shown = shownOf(p);
          const isTesting = !!testing[p.id];
          const busy = act.busy || isTesting;
          const repo = shown?.repo ?? repoLabelOf(p);
          const needsButton = !isTesting && (!shown || shown.status !== "passed" || shown.actionsRefused === true);
          const showDetail = !!shown && !!shown.detail && (shown.reason === "forbidden" || shown.reason === "unreachable" || shown.reason === "host_fault" || shown.reason === "no_answer" || shown.reason === "other");
          return (
            <p key={p.id} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", margin: 0 }}>
              {(isTesting || shown) && (
                <span role="status" className={isTesting ? "muted" : shown!.status === "passed" && !shown!.actionsRefused ? "" : shown!.status === "not_tested" ? "muted" : "error"}>
                  {isTesting
                    ? withProject(p, `Testing the token on ${repo}…`)
                    : withProject(p, gitResultText(shown!, p))}
                  {!isTesting && showDetail && (
                    <span style={{ display: "block" }}>Technical detail: {shown!.detail}</span>
                  )}
                </span>
              )}
              {!isTesting && !shown && (
                <span role="status" className="muted">{withProject(p, "Not tested yet.")}</span>
              )}
              {needsButton && (
                <button type="button" className="btn" disabled={busy} aria-label={withRepo.length > 1 ? `${shown ? "Test again" : "Test the token"}: ${p.name}` : undefined} onClick={() => retry(p)}>
                  {shown ? "Test again" : "Test the token"}
                </button>
              )}
            </p>
          );
        })}
      {connected && withRepo.length > 1 && !anyTesting && anyResult && passedCount < withRepo.length && (
        <p style={{ margin: 0 }}>
          {passedCount === 0
            ? `This step is ticked once the token works on all ${withRepo.length} repos.`
            : `So far the token works on ${passedCount} of ${withRepo.length} repos. This step is ticked once it works on all of them.`}
        </p>
      )}
      {act.view}
      <p className="muted" style={{ fontSize: 14, margin: 0 }}>
        Three words you will see: the <strong>default branch</strong> is the main copy of your code that approved work is added to. To <strong>merge</strong> is to add approved work into that copy. A <strong>pull request</strong> is a proposal to merge that you read and accept on GitHub first. Other kinds of key and the full form are in Settings → Secrets.
      </p>
    </div>
  );
}

/**
 * BOS-4861: the one confirmation shown before a move from a plan to a pay-as-you-go account, in plain words with one
 * way to confirm and one way to leave things as they are. Also drawn by the browser render test.
 */
export function PaygConfirm({ toName, fromName, onConfirm, onLeave }: { toName: string; fromName: string | null; onConfirm: () => void; onLeave: () => void }) {
  return (
    <div className="banner" role="group" aria-label="Confirm moving to pay as you go" data-testid="setup-ceo-funding-confirm" style={{ margin: 0, display: "flex", flexDirection: "column", gap: 8, overflowWrap: "anywhere" }}>
      <p style={{ margin: 0 }}>
        <strong>{toName}</strong> is charged per use: you pay for each use, not a fixed monthly plan.{" "}
        {fromName
          ? `Confirm to move the CEO from ${fromName} to ${toName}, or leave the CEO on ${fromName}.`
          : `Confirm to use ${toName} for the CEO, or leave the CEO's account as it is.`}
      </p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="button" className="btn primary" onClick={onConfirm}>
          Confirm and use {toName}
        </button>
        <button type="button" className="btn" onClick={onLeave}>
          {fromName ? `Leave the CEO on ${fromName}` : "Leave the CEO's account as it is"}
        </button>
      </div>
    </div>
  );
}

/**
 * What pays for the CEO (BOS-2815, BOS-3864): the funding-source form and the CEO's account picker, shared by the setup
 * guide's funding step and a new company's first screen, so both ask the same way.
 */
export function CeoFunding({ company, onChanged, goTo, saved, pollKey, selectId = "setup-ceo-funding", onPicked }: { company: Company; onChanged: () => void; goTo?: (to: number) => void; saved?: boolean; pollKey: string; selectId?: string; onPicked?: (fundingSourceId: string) => void }) {
  const sources = usePoll((signal) => api<FundingSource[]>(`/api/companies/${company.id}/funding-sources`, { signal }), 15_000, pollKey);
  const ceo = company.agents.find((a) => a.role === "ceo");
  const [error, setError] = useState<string | null>(null);
  const [savedName, setSavedName] = useState<string | null>(null);
  const [pending, setPending] = useState<{ fundingSourceId: string; body: Record<string, unknown>; fromName: string | null; toName: string } | null>(null);
  const sourceList = Array.isArray(sources.data) ? sources.data : [];
  const hasAccounts = sourceList.length > 0;
  const hintNode =
    goTo && !saved && !ceo?.fundingSourceId ? (
      <p className="banner" data-testid="setup-funding-hint" style={{ margin: 0 }}>
        {hasAccounts ? (
          <span>An account is saved, but it isn't chosen for your CEO yet. Choose it in the list below.</span>
        ) : (
          <>
            <span>{fundingHint()}</span> <button type="button" className="linkish" onClick={() => goTo(2)}>Connect an account</button>
          </>
        )}
      </p>
    ) : null;
  if (!ceo) {
    return (
      <>
        {hintNode}
        <Funding company={company} onChanged={() => (sources.reload(), onChanged())} />
      </>
    );
  }
  const save = (fundingSourceId: string, body: Record<string, unknown>, confirmFunding: boolean) => {
    void api(`/api/agents/${ceo.id}`, { method: "PATCH", body: confirmFunding ? { ...body, confirmFunding: true } : body }).then(
      () => {
        setError(null);
        setPending(null);
        const picked = sourceList.find((s) => s.id === fundingSourceId);
        setSavedName(fundingSourceId && picked ? picked.name : null);
        onChanged();
        onPicked?.(fundingSourceId);
      },
      (err) => {
        setSavedName(null);
        // BOS-4861: if the server still asks for the plan-to-pay-as-you-go confirmation (the sources we hold were
        // behind), ask the same question in plain words rather than showing "Save again" with no Save button.
        if (err instanceof ApiError && err.status === 409 && err.code === "confirm_payg") {
          const before = sourceList.find((s) => s.id === ceo.fundingSourceId) ?? null;
          const picked = sourceList.find((s) => s.id === fundingSourceId) ?? null;
          setPending({ fundingSourceId, body, fromName: before?.name ?? null, toName: picked?.name ?? "this account" });
          setError(null);
          return;
        }
        setError((err as Error).message);
      },
    );
  };
  const pick = (fundingSourceId: string) => {
    const picked = sourceList.find((s) => s.id === fundingSourceId);
    if (!picked) {
      setPending(null);
      setSavedName(null);
      save(fundingSourceId, { fundingSourceId: fundingSourceId || null }, false);
      return;
    }
    // BOS-4794/BOS-4861: a chosen account may need another program (and a model it serves); keep the CEO's own
    // program and model only when that program reads this account's real login, else save a fitting set together.
    const body =
      ceo.fundingSourceId === picked.id && harnessReadsAccount(picked.provider, picked.kind, ceo.agentKind, picked.loginEnvs)
        ? { fundingSourceId: picked.id }
        : (() => {
            const agentKind = harnessForProvider(picked.provider, ceo.agentKind, picked.kind, picked.loginEnvs);
            return { fundingSourceId: picked.id, agentKind, model: modelForProvider(picked.provider, agentKind, ceo.model, ceo.agentKind) };
          })();
    const before = sourceList.find((s) => s.id === ceo.fundingSourceId) ?? null;
    // BOS-4861: never move the CEO to pay-as-you-go without the owner's confirmation, unless the CEO is already on
    // a pay-as-you-go account. Asking whenever it is not pay-as-you-go also covers "Not set", where the plan the
    // CEO came off is no longer visible in the picker.
    if (picked.kind !== "subscription" && !(before && before.kind !== "subscription")) {
      setError(null);
      setSavedName(null);
      setPending({ fundingSourceId: picked.id, body, fromName: before?.name ?? null, toName: picked.name });
      return;
    }
    setPending(null);
    save(picked.id, body, false);
  };
  return (
    <>
      {hintNode}
      {/* Nothing saved from the connect step yet: say where it is set up, above the general form (BOS-2815). */}
      <Funding company={company} onChanged={() => (sources.reload(), onChanged())} />
      <div className="field" style={{ maxWidth: 420 }}>
        <label htmlFor={selectId}>{ceo.name === "CEO" ? "The CEO" : `${ceo.name} (CEO)`} runs on</label>
        <select id={selectId} value={pending?.fundingSourceId ?? ceo.fundingSourceId ?? ""} onChange={(e) => pick(e.target.value)}>
          <option value="">Choose an account</option>
          {sourceList.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
        {!ceo.fundingSourceId && <small className="muted">Choose the account your CEO should run on.</small>}
        {pending && <PaygConfirm toName={pending.toName} fromName={pending.fromName} onConfirm={() => save(pending.fundingSourceId, pending.body, true)} onLeave={() => { setPending(null); setError(null); }} />}
        {savedName && <small role="status" className="muted">Saved. Your CEO now runs on {savedName}.</small>}
        {error && <small className="error">{error}</small>}
      </div>
    </>
  );
}

function FundingStep({ company, onChanged, goTo, saved }: { company: Company; onChanged: () => void; goTo: (to: number) => void; saved: boolean }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <CeoFunding company={company} onChanged={onChanged} goTo={goTo} saved={saved} pollKey="setup-sources" selectId="setup-ceo-funding" />
    </div>
  );
}

function TicketStep({ company, projectTitle, nextTitle, stepDone, onChanged, onBack, onGoProject, onNext }: { company: Company; projectTitle: string; nextTitle: string; stepDone: boolean; onChanged: () => void; onBack: () => void; onGoProject: () => void; onNext: () => void }) {
  const projects = usePoll((signal) => api<Project[]>(`/api/companies/${company.id}/projects`, { signal }), 60_000, `setup-ticket-${company.id}`);
  const ceo = company.agents.find((a) => a.role === "ceo");
  const who = ceo ? (ceo.name === "CEO" ? "the CEO" : ceo.name) : "";
  const Who = who ? `${who[0]!.toUpperCase()}${who.slice(1)}` : "";
  // BOS-2814 / BOS-5074: the tick says what will really happen, from the shared start holds (account, runner, fence choice, pauses).
  const block = useStartBlock(company.id);
  const promise = ceo ? startPromise({ block, assigneeId: ceo.id, assigneeName: ceo.name, companyName: company.name, companyId: company.id, mode: "wizard" }) : null;
  const metaKey = `setup-ticket-meta/${company.id}`;
  const [meta, setMeta, resetMeta, metaRestored] = useFormDraft<{ title: string; toCeo: boolean }>(metaKey, { title: "", toCeo: false }, (v) => !v.title && !v.toCeo);
  // The task description is kept in this browser as it is typed (DR-045); it goes once the task is added.
  const bodyKey = `setup-ticket-body/${company.id}`;
  const [body, setBody] = useState(() => readDraft(bodyKey));
  const [restoredText, setRestoredText] = useState(() => metaRestored || readDraft(bodyKey) !== "");
  const [adding, setAdding] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string; taskId?: string } | null>(null);
  const project = projects.data?.find((p) => !p.archivedAt);
  const filled = meta.title.trim() !== "" || body.trim() !== "";
  const done = stepDone || !!note?.ok;
  useEffect(() => {
    if (!filled) setRestoredText(false);
  }, [filled]);
  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!project || adding) return;
    const toCeo = meta.toCeo && !!ceo;
    setAdding(true);
    try {
      const t = await api<{ id: string }>(`/api/projects/${project.id}/tickets`, {
        method: "POST",
        body: { title: meta.title.trim(), body: body.trim() || null, ...(toCeo ? { assigneeAgentId: ceo!.id } : {}) },
      });
      resetMeta();
      setBody("");
      clearDraft(bodyKey);
      setRestoredText(false);
      setNote({
        ok: true,
        text: toCeo
          ? `Added to ${project.name} and given to ${who}.`
          : `Added to ${project.name}. Nobody has it yet: open it and choose who should do it.`,
        taskId: t.id,
      });
      onChanged();
    } catch (err) {
      const reason = (err as Error).message.replace(/\.+$/, "");
      setNote({ ok: false, text: `The task wasn't added: ${reason}. What you typed is still here. Try again.` });
    } finally {
      setAdding(false);
    }
  };
  if (projects.data === null) {
    return (
      <>
        {projects.error && <p style={{ margin: 0 }}>Boss Man couldn't load your projects. It tries again by itself in about a minute.</p>}
        <div className="setup-nav">
          <button type="button" className="btn" onClick={onBack}>
            Back
          </button>
          <button type="button" className="btn primary" onClick={onNext}>
            Skip for now
          </button>
        </div>
      </>
    );
  }
  if (!project) {
    return (
      <>
        <p style={{ margin: 0 }}>
          A task needs a project to go in. Name one in the "{projectTitle}" step, then come back.
        </p>
        <div className="setup-nav">
          <button type="button" className="btn" onClick={onBack}>
            Back
          </button>
          <button type="button" className="btn" onClick={onNext}>
            Skip for now
          </button>
          <button type="button" className="btn primary" onClick={onGoProject}>
            Go to that step
          </button>
        </div>
      </>
    );
  }
  const descriptionOnly = body.trim() !== "" && meta.title.trim() === "";
  return (
    <>
      <form onSubmit={add} style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 640 }}>
        <p style={{ margin: 0, overflowWrap: "anywhere" }}>
          This adds a task to the Board, in your project <strong>{project.name}</strong>.
        </p>
        <div className="field">
          <label htmlFor="setup-ticket-title">Title</label>
          <input id="setup-ticket-title" required maxLength={200} placeholder="e.g. Draft a one-page proposal template for new clients" value={meta.title} onChange={(e) => setMeta({ ...meta, title: e.target.value })} />
        </div>
        <div className="field">
          <label htmlFor="setup-ticket-body">Description</label>
          <DraftTextarea draftKey={bodyKey} id="setup-ticket-body" rows={4} value={body} onChange={setBody} />
        </div>
        {ceo && (
          <div className="field" style={{ gap: 4 }}>
            <div style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 14 }}>
              <input id="setup-ticket-to-ceo" type="checkbox" style={{ marginTop: 2, minHeight: 0 }} checked={meta.toCeo} onChange={(e) => setMeta({ ...meta, toCeo: e.target.checked })} />
              <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                <label htmlFor="setup-ticket-to-ceo" style={{ minWidth: 0 }}>
                  {promise ? <HoldWords text={promise.text} /> : `Give it to ${who}.`}
                </label>
                {promise?.link && (
                  <a className="linkish setup-ticket-choose" href={promise.link.href}>
                    {promise.link.label}
                  </a>
                )}
                {promise?.hold && (
                  <StartHoldAction hold={promise.hold} companyId={company.id} className="linkish setup-ticket-choose" onDone={() => (block?.reload?.(), onChanged())} />
                )}
              </div>
            </div>
            <small className="muted">
              {meta.toCeo
                ? `${Who} reads the task, plans it and gets it going.`
                : "If you leave this unticked, the task waits on the Board until you give it to someone."}
            </small>
          </div>
        )}
        {filled && (
          <>
            {descriptionOnly && <small className="muted">Give the task a title first.</small>}
            <button type="submit" className="btn primary" style={{ alignSelf: "flex-start" }} disabled={adding || descriptionOnly}>
              {adding ? "Adding…" : "Add this task"}
            </button>
          </>
        )}
        {note && (!note.ok || !filled) && (
          <p role={note.ok ? "status" : "alert"} className={note.ok ? "muted" : "error"}>
            {note.text}
            {note.taskId && (
              <>
                {" "}
                <a href={`#/tickets/${note.taskId}`}>Open the task</a>
              </>
            )}
          </p>
        )}
      </form>
      {restoredText && filled && !adding && !(note && !note.ok) && (
        <p className="muted" style={{ margin: 0 }}>
          {descriptionOnly ? "You haven't added this task yet." : 'You haven\'t added this task yet. Press "Add this task" to put it on the Board.'}
        </p>
      )}
      <div className="setup-nav">
        <button type="button" className="btn" onClick={onBack}>
          Back
        </button>
        {filled ? (
          adding ? null : (
            <button type="button" className="btn" onClick={onNext}>
              Next without adding it
            </button>
          )
        ) : done ? (
          <button type="button" className="btn primary" onClick={onNext}>
            Next: {nextTitle}
          </button>
        ) : (
          <button type="button" className="btn primary" onClick={onNext}>
            Skip for now
          </button>
        )}
      </div>
    </>
  );
}

/** "Finish setting up" (R56): what's still undone, on Decisions, until it's done or dismissed. */
export function SetupChecklist({ companyId, go, folded = false }: { companyId: string | undefined; go: (to: string) => void; folded?: boolean }) {
  const progress = usePoll((signal) => api<Progress>("/api/setup-progress", { signal }), 60_000, "setup-progress");
  const list = usePoll((signal) => (companyId ? api<ChecklistItem[]>(`/api/companies/${companyId}/setup-checklist`, { signal }) : Promise.resolve([])), 30_000, `setup-checklist-${companyId ?? "none"}`);
  const items = list.data ?? [];
  const act = useAction();
  if (!companyId || !progress.data || progress.data.dismissed || !items.length) return null;
  const doneCount = items.filter((i) => i.done).length;
  // Once everything is ticked (the first merge is the last item) the card stays, with the merge time, until dismissed.
  const allDone = doneCount === items.length;
  const Wrap = folded ? "details" : "section";
  return (
    <Wrap className="card" aria-labelledby={folded ? undefined : "finish-setup-h"} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {folded && (
        <summary style={{ fontSize: 16, fontWeight: 600, cursor: "pointer" }}>
          {allDone ? "Setup finished" : "Finish setting up"}: {doneCount} of {items.length} done
        </summary>
      )}
      <div style={{ display: "flex", justifyContent: folded ? "flex-end" : "space-between", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        {!folded && (
          <h2 id="finish-setup-h" style={{ fontSize: 16, fontWeight: 600 }}>
            {allDone ? "Setup finished" : "Finish setting up"}
          </h2>
        )}
        <span style={{ display: "flex", gap: 8 }}>
          {!allDone && (
            <button type="button" className="btn primary" onClick={() => go("setup")}>
              Continue
            </button>
          )}
          <button
            type="button"
            className="btn"
            disabled={act.busy}
            onClick={() =>
              void act.run(async () => {
                await api("/api/setup-progress", { method: "PUT", body: { dismissed: true } });
                progress.reload();
              })
            }
          >
            {act.busy ? "Saving…" : "Dismiss"}
          </button>
        </span>
      </div>
      {act.view}
      {!folded && (
        <p className="setup-count">
          Setup: {doneCount} of {items.length} done
        </p>
      )}
      <ul className="checklist">
        {items.map((i) => (
          <li key={i.id} className={i.done ? "done" : ""}>
            <span aria-hidden="true">{i.done ? "✓" : "○"}</span> {i.label}
            <span className="sr-only">{i.done ? " (done)" : " (to do)"}</span>
          </li>
        ))}
      </ul>
    </Wrap>
  );
}

export function Setup({ companies, go, onChanged, onSetupChanged }: { companies: Company[]; go: (to: string) => void; onChanged: () => void; /** BOS-4987: the sidebar's setup count reloads when a step is saved. */ onSetupChanged?: () => void }) {
  const progress = usePoll((signal) => api<Progress>("/api/setup-progress", { signal }), 0x7fffffff, "setup-progress-page");
  const [step, setStep] = useState<number | null>(null);
  const [companyId, setCompanyId] = useState<string | null>(null);
  // Saving any option in the connect step also made the funding source, so "What pays for the CEO" is skipped
  // (BOS-1495 for the setup token, BOS-2815 for every option); until an earlier load shows the checklist item done.
  const [connected, setConnected] = useState(false);
  const [chosen, setChosen] = useState<Work | null>(null);
  useEffect(() => {
    if (progress.data && step === null) {
      setStep(savedStep(Math.min(progress.data.step, STEPS.length - 1)));
      setCompanyId(progress.data.companyId);
    }
  }, [progress.data, step]);
  // Focus moves to the step's form each time the step changes (not on the first show), so keyboard and screen-reader users land on it.
  const formRef = useRef<HTMLElement>(null);
  const shown = useRef<number | null>(null);
  useEffect(() => {
    if (step !== null && shown.current !== null && shown.current !== step) formRef.current?.focus({ preventScroll: true });
    shown.current = step;
  }, [step]);
  const company = companies.find((c) => c.id === companyId) ?? (companyId ? undefined : companies[0]);
  const list = usePoll((signal) => (company ? api<ChecklistItem[]>(`/api/companies/${company.id}/setup-checklist`, { signal }) : Promise.resolve([])), 3_000, `setup-steps-${company?.id ?? "none"}`);
  const projs = usePoll((signal) => (company ? api<Project[]>(`/api/companies/${company.id}/projects`, { signal }) : Promise.resolve([] as Project[])), 15_000, `setup-work-${company?.id ?? "none"}`);
  if (step === null) return null;
  // Documents is the default. A picked purpose (with its stored "setup guide shows the git, repo and checks steps"
  // toggle) decides first, so the purpose the owner picks is what shows. A company with no purpose keeps BOS-2813's
  // answer (a project with a repo means Code, whatever was clicked), and the pick made before BOS-3256 is remembered.
  const purposeCodeSteps = company?.purpose ? (company.purposeToggles?.setupCodeSteps ?? true) : null;
  const work: Work = purposeCodeSteps !== null ? (purposeCodeSteps ? "code" : "docs") : (Array.isArray(projs.data) ? projs.data : []).some((p) => p.repoUrl) ? "code" : chosen ?? progress.data?.work ?? "docs";
  const showCodeSteps = work === "code";
  // A company with no purpose remembers the work choice in this browser (BOS-2813); the purpose is stored instead.
  const setWork = (w: Work) => {
    setChosen(w);
    if (!company?.purpose) save({ work: w });
    list.reload();
  };
  const CODE_ONLY = ["git", "checks"];
  const visible = STEPS.map((x, i) => ({ x, i })).filter(({ x }) => showCodeSteps || !CODE_ONLY.includes(x.id));
  // After any save in a step: re-read the checklist (so "Next" appears now) and the companies (the CEO's funding).
  const refresh = () => (list.reload(), onChanged(), onSetupChanged?.());
  const save = (patch: Partial<Progress>) => void api("/api/setup-progress", { method: "PUT", body: patch }).catch(() => {});
  const move = (to: number) => {
    setStep(to);
    save({ step: savedStep(to), companyId: company?.id ?? null });
    window.scrollTo({ top: 0 });
  };
  const finish = () => {
    // Leaving closes the wizard only; the checklist stays until it is all done or Dismiss is pressed on it (F20).
    save({ left: true, step: STEPS.length - 1 });
    go("board");
  };
  const s = STEPS[step]!;
  const done = (id: string) => list.data?.find((i) => i.id === id)?.done ?? false;
  const FUNDING = STEPS.findIndex((x) => x.id === "funding");
  // Going forward steps over the funding step once the connect step has done it; Back and the stepper still reach it.
  const after = (from: number) => visible.find(({ i }) => i > from)?.i ?? from + 1;
  const next = after(step) === FUNDING && connected && done("funding") ? after(FUNDING) : after(step);
  const pos = Math.max(0, visible.findIndex(({ i }) => i === step));
  const last = visible[visible.length - 1]!.i;
  return (
    <>
      <header className="page-head">
        <div>
          <p className="label">Setting up · step {pos + 1} of {visible.length}</p>
          <progress className="setup-bar" aria-label="Setup progress" max={visible.length} value={pos + 1} />
          <h1>{s.title}</h1>
          <p className="sub">{s.why}</p>
          {STEP_GUIDE[s.id] && (
            <p style={{ marginTop: 4 }}>
              <GuideLink slug={STEP_GUIDE[s.id]!.slug}>{STEP_GUIDE[s.id]!.text}</GuideLink>
            </p>
          )}
        </div>
      </header>
      <ol className="stepper" aria-label="Setup steps">
        {visible.map(({ x, i }, n) => (
          <li key={x.id} aria-current={i === step ? "step" : undefined} className={done(x.id) ? "done" : ""}>
            <button type="button" className="linkish" onClick={() => company && move(i)} disabled={!company && i > 0}>
              <span aria-hidden="true">{done(x.id) ? "✓" : n + 1}</span> {x.title}
            </button>
          </li>
        ))}
      </ol>
      <section ref={formRef} tabIndex={-1} aria-label={s.title} className="card setup-card" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        {step === 0 && (
          <CompanyStep
            company={company}
            onCreated={(id) => {
              setCompanyId(id);
              save({ companyId: id, step: 0 });
              onChanged();
              onSetupChanged?.();
              list.reload();
            }}
          />
        )}
        {step === 1 && company && <ProjectStep company={company} work={work} onWork={setWork} onChanged={refresh} />}
        {step === 2 && company && <ClaudeStep company={company} onChanged={refresh} onSaved={() => setConnected(true)} checklist={list.data ?? []} />}
        {step === 3 && company && <RunnerStep company={company} onChanged={refresh} />}
        {step === 4 && company && <GitStep company={company} onChanged={refresh} checklist={list.data ?? []} />}
        {step === 5 && company && <ChecksStep company={company} onChanged={refresh} />}
        {step === 6 && company && <FundingStep company={company} onChanged={refresh} goTo={move} saved={connected} />}
        {step === 7 && company && (
          <TicketStep
            company={company}
            projectTitle={STEPS.find((x) => x.id === "project")!.title}
            nextTitle={STEPS[next]!.title}
            stepDone={done("ticket")}
            onChanged={refresh}
            onBack={() => move([...visible].reverse().find(({ i }) => i < step)?.i ?? step - 1)}
            onGoProject={() => move(STEPS.findIndex((x) => x.id === "project"))}
            onNext={() => move(next)}
          />
        )}
        {step === 8 && company && <BeforeStep items={list.data ?? []} onFix={(id) => move(STEPS.findIndex((x) => x.id === id))} />}
        {step !== 7 && (
          <div className="setup-nav">
            {step > 0 && (
              <button type="button" className="btn" onClick={() => move([...visible].reverse().find(({ i }) => i < step)?.i ?? step - 1)}>
                Back
              </button>
            )}
            {step < last ? (
              <>
                <button type="button" className="btn primary" disabled={!company || !done(s.id)} onClick={() => move(next)}>
                  Next: {STEPS[next]!.title}
                </button>
                {!done(s.id) && (
                  <button type="button" className="linkish" disabled={!company} onClick={() => move(next)}>
                    Skip this step
                  </button>
                )}
              </>
            ) : (
              <button type="button" className="btn primary" onClick={finish}>
                Leave setup for now
              </button>
            )}
            {step === 0 && (
              <button type="button" className="linkish" onClick={finish}>
                Skip setup for now
              </button>
            )}
          </div>
        )}
      </section>
    </>
  );
}
