import { useEffect, useRef, useState, type ReactNode } from "react";
import { AddToShortcuts } from "../pinned-pages";
import type { Company } from "../api";
import { NoCompany } from "../components/NoCompany";
import { CompanyReviews } from "../components/ReviewPolicy";
import { SeeAlso } from "../components/SeeAlso";
import { hashQuery } from "../hooks";

import { Section, useAction } from "./settings/shared";
import { PurposeSetting } from "./settings/Purpose";
import { RecommendedSetup } from "./settings/RecommendedSetup";
import { Runner } from "./settings/Runner";
import { Credentials } from "./settings/Credentials";
import { ToolServers, DeployTargets, PenpotSettings } from "./settings/Tools";
import { Funding, ProjectBudgets } from "./settings/Funding";
import { BudgetLimits, FundingCards, WorkOutsideTickets } from "./Funding";
import { ProjectsPage, ProjectRow, ProjectBrief, ArchiveProject } from "./settings/Projects";
import { Watchdog } from "./settings/Watchdog";
import { WorkOutsideTicketsSettings } from "./settings/WorkOutside";
import { CeoApprovals, CompanyPause, GoalCheck,StandingRules, Chapters, AdviceTimeout, WorkflowRetros, TicketPrefix, PermissionJudgeSetting, AutoTempCleanupSetting } from "./settings/Team";
import { FenceSetting, SecondOpinionSetting, NudgeCap, RunTimeLimit } from "./settings/Permissions";
import { WakeModels } from "./settings/WakeModels";
import { WorkspaceDisk, RunLimits, WipLimits, CheckQueueSetting, EmailSetting, MainCiSetting, PrivateDetails, StopAllWork, SelfDeploy, ServerHealth, UpdateImpact } from "./settings/System";
import { ServerPanel, ThisHost, NetguardAllow } from "./settings/ThisHost";
import { ServerCompany } from "./settings/ServerCompany";
import { Devices } from "./settings/Devices";
import { Account } from "./settings/Account";
import { NotificationSettings } from "./settings/Notifications";
import { ExportCompany, ImportCompany } from "./settings/Transfer";
import { DeleteCompany } from "./settings/DeleteCompany";

export { Section, useAction } from "./settings/shared";
export { Runner } from "./settings/Runner";
export { Credentials } from "./settings/Credentials";
export { ToolServers, DeployTargets } from "./settings/Tools";
export { Funding, ProjectBudgets } from "./settings/Funding";
export { ProjectsPage, ProjectRow, ProjectBrief, ArchiveProject } from "./settings/Projects";
export { Watchdog } from "./settings/Watchdog";
export { WorkOutsideTicketsSettings } from "./settings/WorkOutside";
export { GoalCheck, StandingRules, Chapters, AdviceTimeout, WorkflowRetros, TicketPrefix, PermissionJudgeSetting, AutoTempCleanupSetting } from "./settings/Team";
export { FenceSetting, SecondOpinionSetting, NudgeCap, RunTimeLimit } from "./settings/Permissions";
export { WorkspaceDisk, RunLimits, WipLimits, CheckQueueSetting, EmailSetting, PrivateDetails, StopAllWork, SelfDeploy, TrialLines, useNow, UpdateImpact } from "./settings/System";
export { ServerPanel, ThisHost, NetguardAllow, deployerScriptLine } from "./settings/ThisHost";
export { Devices } from "./settings/Devices";
export { Account } from "./settings/Account";
export { ExportCompany, ImportCompany } from "./settings/Transfer";

// The Settings menu (BOS-1019, from the approved structure in BOS-1018): 9 pages in 3 groups, each a URL of its own.
// "On wide screens it is a sticky menu column; on a phone #/settings opens on the menu itself.
import { settingsPath, type SettingsPage } from "./settings-redirect";
export type { SettingsPage } from "./settings-redirect";
export { settingsPath, settingsRedirect } from "./settings-redirect";
type SettingsEntry = { id: SettingsPage; label: string; hint: string; help: string; allCompanies?: boolean; jump?: Array<{ id: string; label: string }> };
export const SETTINGS_GROUPS: ReadonlyArray<{ label: string; items: readonly SettingsEntry[]; lead?: boolean }> = [
  {
    label: "Money and access",
    items: [
      { id: "funding", label: "Funding", hint: "Accounts agents run on, and caps", help: "The subscriptions and API accounts agents run on, so their cost and quota are tracked, and each project's caps." },
      { id: "secrets", label: "Secrets", hint: "Keys and tokens, and who gets them", help: "Every stored credential, who gets it, and when it was used." },
      { id: "account", label: "Account", hint: "Your password, and signing out other devices", help: "Change your password, and sign out every other device that is logged in.", allCompanies: true },
      { id: "notifications", label: "Notifications", hint: "How you're told, phone setup, alert destinations", help: "How Boss Man tells you: quiet hours, your phone, where alerts go, and the recent phone pushes. The feed itself is on the Notifications page.", allCompanies: true },
      { id: "tools", label: "Tools and deploys", hint: "Tool servers and deploy targets", help: "Tool servers (MCP) that give agents extra tools, and the deploy targets work can ship to." },
    ],
  },
  {
    label: "How the team works",
    items: [
      { id: "reviews", label: "Reviews", hint: "Who approves work at each risk level", help: "For each risk level, who approves a task's plan, who reviews its code, and whether you sign off before it merges. A project can override this on the Projects page." },
      {
        id: "team",
        label: "Team and CEO",
        hint: "Standing rules, the CEO, nudges, time limits",
        help: "How the team works together: its standing rules, the CEO's chapters, nudges, run time limit, workflow retros and ticket references.",
        jump: [
          { id: "standing-rules-h", label: "Standing rules" },
          { id: "chapters-h", label: "CEO chapters" },
          { id: "ceo-approvals-h", label: "What the CEO can do without asking" },
          { id: "advice-timeout-h", label: "Asking the CEO for advice" },
          { id: "nudge-cap-h", label: "Nudges" },
          { id: "run-time-limit-h", label: "Run time limit" },
          { id: "wake-models-h", label: "A cheaper model for look-only wakes" },
          { id: "retro-h", label: "Workflow retros" },
          { id: "ticket-prefix-h", label: "Ticket references" },
        ],
      },
      { id: "watchdog", label: "Watchdog", hint: "When the Scrum Master steps in", help: "The Scrum Master's watchdog: who it wakes, its limits and its safety cap." },
      { id: "work-outside", label: "Work outside tickets", hint: "Turn routine work down, and what you lose", help: "Each kind of work outside tickets (alerts, upkeep, reports) with what it cost, and whether an agent does it, Boss Man does a simpler version, or it is off." },
      {
        id: "permissions",
        label: "Permissions",
        hint: "What agents may do, and the fence",
        help: "Permission rules for what agents may do, advice on permission cards, the second opinion, and the agent fence.",
        jump: [
          { id: "rules-h", label: "Permission rules" },
          { id: "permission-judge-h", label: "Advice on permission cards" },
          { id: "second-opinion-h", label: "Second opinion" },
          { id: "fence-h", label: "Agent fence" },
        ],
      },
    ],
  },
  {
    // BOS-1492 (from BOS-1491): the old one-page "Server and runner" is split into six pages; the group takes its name,
    // so "Settings → Server and runner → Updates" and "→ Runner" stay true word for word.
    label: "Server and runner",
    items: [
      { id: "updates", label: "Updates", hint: "Stop all work, updates, the runner's update", help: "Stop all work, update this Boss Man and update the runners.", allCompanies: true },
      { id: "limits", label: "Limits and checks", hint: "Agents at once, tickets in progress, checks", help: "How many agents, tickets and checks run at once.", allCompanies: true },
      { id: "runner", label: "Runner", hint: "The runner, and the disk for agents' work", help: "The company's runner: its state, its token and add-ons, and the disk for agents' work." },
      { id: "email", label: "Email", hint: "The server that sends Boss Man's email", help: "The outgoing mail server Boss Man sends its email through.", allCompanies: true },
      { id: "server", label: "This server", hint: "Version, who looks after it, this host, the network guard", help: "This server's version and role, the company that looks after it, the facts only you can give about its host, and the network guard.", allCompanies: true },
      { id: "devices", label: "Devices and privacy", hint: "Your screens, and private details to block", help: "The screens you use Boss Man on, and details agents must never put in public text.", allCompanies: true },
      { id: "transfer", label: "Import and export", hint: "Move a company in or out as one file", help: "Move a company in or out of Boss Man as one file: a backup, a copy for another Boss Man, or a template.", allCompanies: true },
    ],
  },
  // (BOS-3256) Company is one page, so on the bare menu's wide three-column layout it takes its own row under the
  // three groups set above (the `lead` class) rather than taking a column and squeezing them. It stays last so the
  // groups the owner already knows keep their places.
  {
    label: "Company",
    lead: true,
    items: [
      {
        id: "company",
        label: "Purpose and toggles",
        hint: "What the company is for, and what that sets up",
        help: "The company's purpose, and the toggles it fills in. Each toggle can be changed on its own and is kept as you leave it.",
        jump: [
          { id: "purpose-h", label: "Purpose" },
          { id: "purpose-toggles-h", label: "Toggles" },
          { id: "recommended-setup-h", label: "Recommended setup" },
        ],
      },
      // BOS-3869: here, not under Server and runner: an eighth page there made that group scroll on the owner's 724 px tall
      // foldable when it is the open group (settings-layout.test.ts, BOS-1655).
      { id: "delete", label: "Delete a company", hint: "Remove another company and its runner for good", help: "Delete a company you no longer want: its work, its runner and its folder on the server. Your other companies are not touched.", allCompanies: true },
    ],
  },
];
export const SETTINGS_PAGES = SETTINGS_GROUPS.flatMap((g) => g.items);
const settingsEntry = (id: string | undefined) => SETTINGS_PAGES.find((p) => p.id === id);

/**
 * "Find a setting": which pages and jump entries match the words typed. Every word must appear (any case) in the
 * page's label, hint or help, or in one jump entry's label. A jump match is returned so it can be shown under its page.
 */
export function findSettings(query: string): Map<SettingsPage, Array<{ id: string; label: string }>> | null {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  const has = (text: string) => words.every((w) => text.toLowerCase().includes(w));
  const out = new Map<SettingsPage, Array<{ id: string; label: string }>>();
  for (const p of SETTINGS_PAGES) {
    const jumps = (p.jump ?? []).filter((j) => has(j.label));
    if (jumps.length > 0 || has(`${p.label} ${p.hint} ${p.help}`)) out.set(p.id, jumps);
  }
  return out;
}

/** "On this page" jump links: Tab reaches each one, and Enter moves focus to the section's heading. */
function JumpLinks({ items: all }: { items: NonNullable<SettingsEntry["jump"]> }) {
  // A section that is hidden (Updates when self-deploy is off) or still loading has no heading to jump to, so its
  // link is left out until it appears (BOS-1063).
  const [present, setPresent] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => {
    const read = () => {
      const next = new Set(all.filter((j) => document.getElementById(j.id)).map((j) => j.id));
      setPresent((old) => (old && old.size === next.size && [...next].every((i) => old.has(i)) ? old : next));
    };
    read();
    const watch = typeof MutationObserver === "function" ? new MutationObserver(read) : null;
    watch?.observe(document.body, { childList: true, subtree: true });
    return () => watch?.disconnect();
  }, [all]);
  const items = present ? all.filter((j) => present.has(j.id)) : all;
  if (items.length === 0) return null;
  return (
    <nav aria-label="On this page" className="set-jump">
      <span className="muted">On this page:</span>
      <ul>
        {items.map((j) => (
          <li key={j.id}>
            <a
              href={`#${j.id}`}
              onClick={(e) => {
                // The app routes on the URL hash, so letting the browser follow "#checks-h" would replace the route
                // (#/settings/c1/system) with an unknown one and fall back to the dashboard (BOS-1063). Scroll instead.
                e.preventDefault();
                document.getElementById(j.id)?.scrollIntoView?.({ behavior: "smooth", block: "start" });
                document.getElementById(j.id)?.focus?.({ preventScroll: true });
              }}
            >
              {j.label}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/**
 * Which Settings page was last shown in this app ("company" | … | "" for the menu), kept across the shell's rebuilds
 * (BOS-3806). Undefined until the first Settings page draws: that first draw is a landing, not a page change.
 */
let lastSettingsPage: string | undefined;
/** Forget which Settings page was last shown, so the next draw is a landing (used by tests; the app never needs it). */
export function resetSettingsPageMemory() {
  lastSettingsPage = undefined;
}

/**
 * The Settings page shell: the menu of pages and the page itself. Each item is a page with its own URL, so the
 * menu is a list of links, not a tablist (BOS-1018 §3). Below 900 px the address `#/settings` opens the menu and a
 * page shows "‹ Settings" at the top.
 */
export function Settings({ companies, companyId, tab, go, onChanged, children }: { companies: Company[]; companyId: string | undefined; tab: string | undefined; go: (to: string) => void; onChanged: () => void; children?: ReactNode }) {
  const company = companies.find((c) => c.id === companyId) ?? companies[0];
  const current = settingsEntry(tab);
  const heading = useRef<HTMLHeadingElement>(null);
  const menuHeading = useRef<HTMLHeadingElement>(null);
  // Focus goes to the page's title when the page changes (BOS-1018 §3), and to the menu's own title when the address
  // is the bare Settings menu (the "‹ Settings" back link). The shell rebuilds this page on every Settings address
  // change (`PageGuard key={route}`), so a memory inside the component starts empty each time and the move used never
  // to run (BOS-3806). The memory is kept for the whole app instead (`lastSettingsPage`, module-level): the first draw
  // of a freshly right address is a landing, not a change, and leaves focus where the browser put it; every later
  // change moves focus to the new title. A link that lands on the page's own address, or a reload, resets nothing.
  const here = current?.id ?? ""; // "" is the menu
  useEffect(() => {
    const changed = lastSettingsPage !== here;
    const landing = lastSettingsPage === undefined;
    lastSettingsPage = here;
    if (landing || !changed) return;
    (current ? heading.current : menuHeading.current)?.focus?.({ preventScroll: false });
  }, [here]);
  const [query, setQuery] = useState("");
  const found = findSettings(query);
  // A click on a matching jump entry opens its page; once the page has drawn, scroll to the section.
  const pendingJump = useRef<string | null>(null);
  // A "See also" link (BOS-3725) carries the section in `?at=`: open that page and scroll to the section on arrival.
  useEffect(() => {
    const at = hashQuery().get("at");
    if (at && current && !pendingJump.current) pendingJump.current = at;
  }, [current]);
  useEffect(() => {
    const id = pendingJump.current;
    if (!id || !current) return;
    let tries = 0;
    const timer = setInterval(() => {
      const el = document.getElementById(id);
      if (el || ++tries > 20) {
        clearInterval(timer);
        pendingJump.current = null;
        el?.scrollIntoView?.({ behavior: "smooth", block: "start" });
        el?.focus?.({ preventScroll: true });
      }
    }, 100);
    return () => clearInterval(timer);
  }, [current]);
  const wizard = (
    <button type="button" className="btn" onClick={() => go("setup")}>
      Run the setup wizard
    </button>
  );
  const menu = (
    <nav aria-label="Settings" className={current ? "set-nav" : "set-nav set-nav-index"}>
      <div className="set-find">
        <label className="label">
          Find a setting
          <input
            type="search"
            placeholder="Name, hint or help text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); setQuery(""); } }}
          />
        </label>
        {found && found.size === 0 && (
          <p className="muted" role="status">
            No setting matches "{query.trim()}".{" "}
            <button type="button" className="linkish" onClick={() => setQuery("")}>
              Clear
            </button>
          </p>
        )}
      </div>
      {SETTINGS_GROUPS.filter((g) => !found || g.items.some((p) => found.has(p.id))).map((g) => (
        <div key={g.label} className={`${g.items.some((p) => p.id === current?.id) ? "set-group set-group-current" : current ? "set-group set-group-other" : "set-group"}${g.lead ? " set-group-lead" : ""}`}>
          <h2 id={`set-group-${g.label.replace(/\W+/g, "-").toLowerCase()}`} className="set-group-label">
            {g.label}
          </h2>
          {/* BOS-1655: on a short window the groups you are not in fold to this one row (CSS only); it opens the group's first page. */}
          {current && !g.items.some((p) => p.id === current.id) ? (
            <a className="set-group-fold" href={`#/${settingsPath(company?.id, g.items[0]!.id)}`}>
              <span>{g.label}</span>
              <span className="set-item-chevron" aria-hidden="true">›</span>
            </a>
          ) : null}
          <ul aria-labelledby={`set-group-${g.label.replace(/\W+/g, "-").toLowerCase()}`}>
            {g.items.filter((p) => !found || found.has(p.id)).map((p) => (
              <li key={p.id}>
                <a href={`#/${settingsPath(company?.id, p.id)}`} aria-current={current?.id === p.id ? "page" : undefined} onClick={() => { if (p.id === current?.id) heading.current?.focus?.({ preventScroll: false }); }}>
                  <span className="set-item-label">{p.label}</span>
                  <span className="set-item-hint">{p.hint}</span>
                  <span className="set-item-chevron" aria-hidden="true">›</span>
                </a>
                {found && (found.get(p.id) ?? []).length > 0 && (
                  <ul className="set-find-jumps" aria-label={`Matches in ${p.label}`}>
                    {found.get(p.id)!.map((j) => (
                      <li key={j.id}>
                        <a
                          href={`#/${settingsPath(company?.id, p.id)}`}
                          onClick={(e) => {
                            pendingJump.current = j.id;
                            if (p.id === current?.id) {
                              e.preventDefault();
                              document.getElementById(j.id)?.scrollIntoView?.({ behavior: "smooth", block: "start" });
                              document.getElementById(j.id)?.focus?.({ preventScroll: true });
                              pendingJump.current = null;
                            }
                          }}
                        >
                          {j.label}
                        </a>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}
      <div className="set-wizard">{wizard}</div>
    </nav>
  );
  const line = !company ? (
    <NoCompany>
      , or{" "}
      <button type="button" className="linkish" onClick={() => go("setup")}>
        run the setup wizard
      </button>
      .
    </NoCompany>
  ) : null;
  const panels: Record<SettingsPage, ReactNode> = {
    company: company ? (
      <div key={company.id} style={{ display: "contents" }}>
        <PurposeSetting company={company} onChanged={onChanged} />
        <RecommendedSetup company={company} onChanged={onChanged} />
      </div>
    ) : (
      line
    ),
    funding: (
      <>
        {company ? (
          <div key={company.id} style={{ display: "contents" }}>
            <Funding company={company} onChanged={onChanged} inSettings />
            <FundingCards />
            <WorkOutsideTickets company={company} />
            <ProjectBudgets company={company} />
            <BudgetLimits companies={companies} />
          </div>
        ) : (
          line
        )}
        <p className="muted" style={{ fontSize: 14 }}>
          Runs going now are on the <a href="#/runs">Runs page</a>.
        </p>
      </>
    ),
    secrets: <div className="embedded-page">{children}</div>,
    tools: company ? (
      <div key={company.id} style={{ display: "contents" }}>
        <ToolServers company={company} />
        <PenpotSettings company={company} />
        <DeployTargets company={company} />
      </div>
    ) : (
      line
    ),
    reviews: company ? (
      <div key={company.id} style={{ display: "contents" }}>
        <Section id="reviews-h" title="Reviews">
          <p className="muted" style={{ fontSize: 14 }}>
            For each risk level, choose who approves a task's plan, who reviews its code, and whether you sign off before it merges. A project can override this on the Projects page.
          </p>
          <CompanyReviews companyId={company.id} agents={company.agents} />
        </Section>
        <GoalCheck company={company} onChanged={onChanged} />
      </div>
    ) : (
      line
    ),
    team: company ? (
      <div key={company.id} style={{ display: "contents" }}>
        <CompanyPause company={company} onChanged={onChanged} />
        <StandingRules company={company} onChanged={onChanged} />
        <Chapters company={company} />
        <CeoApprovals company={company} />
        <AdviceTimeout company={company} onChanged={onChanged} />
        <NudgeCap company={company} onChanged={onChanged} />
        <RunTimeLimit company={company} onChanged={onChanged} />
        <WakeModels company={company} />
        <WorkflowRetros company={company} />
        <TicketPrefix company={company} onChanged={onChanged} />
      </div>
    ) : (
      line
    ),
    watchdog: company ? <Watchdog key={company.id} company={company} /> : line,
    "work-outside": company ? <WorkOutsideTicketsSettings key={company.id} company={company} /> : line,
    permissions: company ? (
      <div key={company.id} style={{ display: "contents" }}>
        <div className="embedded-page">{children}</div>
        <PermissionJudgeSetting company={company} onChanged={onChanged} />
        <AutoTempCleanupSetting company={company} onChanged={onChanged} />
        <SecondOpinionSetting company={company} />
        <FenceSetting company={company} onChanged={onChanged} />
      </div>
    ) : (
      line
    ),
    updates: (
      <>
        <SelfDeploy go={go} />
        <StopAllWork />
        <UpdateImpact companyId={company?.id} />
        <ServerHealth />
      </>
    ),
    limits: (
      <>
        <RunLimits updatesHref={companyId ? `#/${settingsPath(companyId, "updates")}` : undefined} />
        <WipLimits company={company ?? undefined} onChanged={onChanged} />
        <CheckQueueSetting companyId={companyId ?? undefined} />
      </>
    ),
    runner: company ? (
      <div key={company.id} style={{ display: "contents" }}>
        <Runner company={company} />
        <WorkspaceDisk company={company} onChanged={onChanged} />
      </div>
    ) : (
      line
    ),
    email: (
      <>
        <EmailSetting />
        <MainCiSetting />
      </>
    ),
    server: (
      <>
        <ServerPanel />
        <ServerCompany />
        <ThisHost />
        <NetguardAllow />
      </>
    ),
    devices: (
      <>
        <Devices />
        <PrivateDetails />
      </>
    ),
    account: <Account companyId={company?.id ?? companyId} />,
    notifications: <NotificationSettings companies={companies} companyId={company?.id} />,
    transfer: (
      <>
        {company ? <ExportCompany key={company.id} company={company} /> : line}
        <ImportCompany go={go} onChanged={onChanged} />
      </>
    ),
    delete: <DeleteCompany companies={companies} current={company ?? undefined} onChanged={onChanged} />,
  };
  if (!current) {
    // The menu itself (BOS-1018 §3): the phone's opening screen, and where a bare #/settings lands.
    return (
      <>
        <header className="page-head">
          <div>
            <h1 ref={menuHeading} tabIndex={-1}>Settings</h1>
            <p className="sub">How {company?.name ?? "this company"} and this Boss Man are set up. Projects and their repos are on the Projects page.</p>
          </div>
          <div className="set-head-wizard">{wizard}</div>
        </header>
        {menu}
      </>
    );
  }
  return (
    <>
      <header className="page-head">
        <div>
          <a className="set-back" href="#/settings" onClick={(e) => { e.preventDefault(); go("settings"); }}>
            ‹ Settings
          </a>
          <h1 ref={heading} tabIndex={-1}>
            {current.label}
            {current.allCompanies && <span className="tag set-scope">All companies</span>}
          </h1>
          <AddToShortcuts settingsPage={current.id} />
          <p className="sub">{current.help}</p>
        </div>
        <div className="set-head-wizard">{wizard}</div>
      </header>
      <div className="set-layout">
        {menu}
        <div className="set-page">
          <SeeAlso page={current.id} companyId={company?.id} labelOf={(id) => settingsEntry(id)?.label ?? id} />
          {current.jump && <JumpLinks items={current.jump} />}
          <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>{panels[current.id]}</div>
        </div>
      </div>
    </>
  );
}
