// Boss Man's v1 data model (docs/02-architecture.md). Every company-owned row carries
// company_id; cross-company links exist only through engagements.
import { sql } from "drizzle-orm";
import { DEFAULT_REVIEW_POLICY, DEFAULT_WATCHDOG, PERMISSION_JUDGE_MODES, FENCE_MODES, type AddonReport, type ChatgptSaved, type RetroFinding, type SandboxReport, type RunFence, type ReviewPolicy, type Criterion, type WatchdogSettings, type DeviceMeasures, type TraceBody, PURPOSE_IDS, type PurposeToggles } from "@boss-man/shared";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  customType,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";

const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const micros = (name: string) => bigint(name, { mode: "number" });

/**
 * BOS-3269: what an import left the owner to finish, stored on the company, so the "Finish moving in" list can tick
 * each step from live facts instead of the import raising a separate card. Secrets carry their name and env name only,
 * never a value. Empty lists mean that step had nothing to do (already ticked).
 */
export type ImportWishes = {
  /** Secrets the owner must type in again: a global secret by this name, granted as envName to this company. */
  secrets: Array<{ name: string; envName: string; agents: string[] }>;
  /** Imported agents that need a funding source; they are matched by id, and a name kept for the lines. */
  funding: { agents: Array<{ id: string; name: string }> };
  /** Imported agents to unpause once their model and instructions are checked; matched by id, name kept for the lines. */
  unpause: { agents: Array<{ id: string; name: string }> };
  /** Private or stack network addresses the company's services need, by the service's name; done when its row is trusted. */
  network: Array<{ name: string; address: string }>;
  /** Tickets the import parked in Backlog; done when each has left Backlog. */
  parkedTickets: Array<{ id: string; title: string; ref: string | null }>;
  /** Steps the owner chose to skip; a skipped step never holds the list open (BOS-3269 review). */
  skipped?: string[];
};

// ---------- Owner and sessions ----------

export const owners = pgTable("owners", {
  id: id(),
  username: text("username").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  createdAt: createdAt(),
});

export const sessions = pgTable("sessions", {
  // SHA-256 of the cookie token; the token itself is never stored.
  tokenHash: text("token_hash").primaryKey(),
  ownerId: uuid("owner_id").notNull().references(() => owners.id, { onDelete: "cascade" }),
  createdAt: createdAt(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

// ---------- Companies, agents, runners ----------

export const companies = pgTable("companies", {
  id: id(),
  name: text("name").notNull().unique(),
  mission: text("mission"),
  /** Company kill switch (R30): no new runs start while set. */
  paused: boolean("paused").notNull().default(false),
  /** An engagement this company agrees to provide waits for the owner's approval (R23). */
  ownerApprovesEngagements: boolean("owner_approves_engagements").notNull().default(true),
  /** Workspace disk cap (R54); null means the instance default. */
  diskCapBytes: bigint("disk_cap_bytes", { mode: "number" }),
  /** Who approves plans, who reviews code and whether the owner signs off, per risk tier. */
  reviewPolicy: jsonb("review_policy").$type<ReviewPolicy>().notNull().default(DEFAULT_REVIEW_POLICY),
  /** Days after a feature is released before the owner is asked whether it moved its goal. */
  goalCheckDays: integer("goal_check_days").notNull().default(14),
  /** The company's purpose (BOS-3256): a preset that fills its toggles. Null is "not set", and every toggle keeps today's behaviour. */
  purpose: text("purpose", { enum: PURPOSE_IDS }),
  /** The toggles as the owner left them (BOS-3256); null until a purpose is picked, which fills them from the B table. */
  purposeToggles: jsonb("purpose_toggles").$type<PurposeToggles>(),
  /** Most nudges the company's agents may send each other in an hour (BOS-73); past it they write on the ticket instead. */
  nudgesPerHour: integer("nudges_per_hour").notNull().default(30),
  /** Most minutes one run may go before the server stops it (BOS-846); null means no limit. */
  maxRunMinutes: integer("max_run_minutes"),
  /** BOS-1489: hold new starts (a Ready ticket is not started) while this many approved merges wait in the merge line; null is off. */
  holdStartsMergesWaiting: integer("hold_starts_merges_waiting"),
  /** BOS-1489: ...while this many quick checks are queued in the check queue; null is off. */
  holdStartsQuickChecksQueued: integer("hold_starts_quick_checks_queued"),
  /** BOS-2196: ...while this many cards need the owner (the Dashboard's Needs you figure); null is off. Urgent, live-fix and CEO tickets pass. */
  holdStartsOwnerWaiting: integer("hold_starts_owner_waiting"),
  /** Minutes the CEO has to act on a decision the owner asked for advice on, before it goes back to the owner. */
  adviceTimeoutMinutes: integer("advice_timeout_minutes").notNull().default(120),
  /** Company-wide rules every agent reads at the start of every run (BOS-353); set by the owner or the CEO, capped in code. */
  standingRules: text("standing_rules"),
  /** Who last changed the standing rules ("owner" or the CEO's name), and when. */
  standingRulesBy: text("standing_rules_by"),
  standingRulesAt: timestamp("standing_rules_at", { withTimezone: true }),
  /**
   * How the rules judge advises on permission cards (BOS-337): off, watch (only logs next to the answer) or advise
   * (sets the suggested button). BOS-339 adds act: it settles routine CEO-tier band-B cards itself. Act is built but
   * locked off (ACT_LEVEL_AVAILABLE=false) until its safety gate is recorded, and any stored act then reads as advise.
   */
  permissionJudge: text("permission_judge", { enum: PERMISSION_JUDGE_MODES }).notNull().default("watch"),
  /** A cleanup that only deletes plain entries directly in /tmp is allowed by the rules with no card (BOS-1453). On by default; off sends it to the CEO first as before. */
  autoTempCleanup: boolean("auto_temp_cleanup").notNull().default(true),
  /**
   * The agent fence (BOS-325): off, watch (fenced, refusals logged) or enforce (locked until BOS-323).
   * New companies start at watch (DR-049 point 3, BOS-940); companies made before then kept their mode.
   */
  fenceMode: text("fence_mode", { enum: FENCE_MODES }).notNull().default("watch"),
  /**
   * When the owner last chose the fence mode (Settings or the fence card, BOS-940); null while the mode is
   * only the default. Only an unchosen mode is ever changed by Boss Man (fence-default.ts), and only an
   * unchosen Off gets the card.
   */
  fenceModeChosenAt: timestamp("fence_mode_chosen_at", { withTimezone: true }),
  /**
   * The runner platform (kernel, Docker version, OS type) last seen for the owner's choice to run without the fence
   * (DR-049 point 1, BOS-5083). Kept updated across routine same-machine updates; null for a deliberate Off chosen while
   * the fence was proven working (`fenceOffWhileWorking`).
   */
  fenceOffFingerprint: text("fence_off_fingerprint"),
  /** True only when the owner chose fenceMode="off" while the runner's fence was proven working (BOS-5083). */
  fenceOffWhileWorking: boolean("fence_off_while_working").notNull().default(false),
  /** Stable host key (`<32-hex hostId>|<osType>`) the owner's fence-off choice is pinned to (BOS-5083). */
  fenceOffHostId: text("fence_off_host_id"),
  /** When the owner chose to run agents without the network guard, and on which runner host/platform (DR-049 point 1, BOS-5083). */
  guardOffChosenAt: timestamp("guard_off_chosen_at", { withTimezone: true }),
  guardOffFingerprint: text("guard_off_fingerprint"),
  guardOffHostId: text("guard_off_host_id"),
  /** BOS-5076: the owner answered "Keep agents stopped"; while set, nothing asks again. Cleared once the lock works or the owner chooses to run without it. */
  fenceKeptStoppedAt: timestamp("fence_kept_stopped_at", { withTimezone: true }),
  guardKeptStoppedAt: timestamp("guard_kept_stopped_at", { withTimezone: true }),
  /** BOS-5083: why Boss Man is asking the owner again ("stopped_working" | "different_machine" | "platform_changed_no_host_id"). */
  fenceAskReason: text("fence_ask_reason"),
  guardAskReason: text("guard_ask_reason"),
  /** The Scrum Master watchdog's switch and limits (BOS-58), edited by the owner. */
  watchdog: jsonb("watchdog").$type<WatchdogSettings>().notNull().default(DEFAULT_WATCHDOG),
  /** Set when the watchdog hit its hourly cap and switched itself off; cleared when the owner switches it back on. */
  watchdogTrippedAt: timestamp("watchdog_tripped_at", { withTimezone: true }),
  watchdogTrippedReason: text("watchdog_tripped_reason"),
  /** Written by the sweep only, so it never overwrites the owner's settings. */
  watchdogLastSweepAt: timestamp("watchdog_last_sweep_at", { withTimezone: true }),
  /** Spare-capacity rules (BOS-659): when the sweep first found the company under-used while work waits; null once it is busy again. */
  watchdogSpareAt: timestamp("watchdog_spare_at", { withTimezone: true }),
  /** ...and when it last told the CEO about it, so it says so once per quiet stretch. */
  watchdogSpareAlertedAt: timestamp("watchdog_spare_alerted_at", { withTimezone: true }),
  /** Tickets are referred to as PREFIX-number (e.g. HOL-12); one sequence per company, handed out by a database trigger. */
  ticketPrefix: text("ticket_prefix"),
  nextTicketNumber: integer("next_ticket_number").notNull().default(1),
  /**
   * BOS-3269: set when the company came in through an import after this change. Null for every company made
   * another way and for every import from before it, so those companies get no "Finish moving in" list.
   */
  importedAt: timestamp("imported_at", { withTimezone: true }),
  /**
   * BOS-3269: what the import left the owner to finish, for the "Finish moving in" list (services/import-checklist.ts).
   * Secrets are listed by name and env name only, never a value.
   */
  importWishes: jsonb("import_wishes").$type<ImportWishes>(),
  /**
   * BOS-3269: when the owner hid the "Finish moving in" list. Set, the list is gone for good and no step can keep it
   * on the dashboard (review asked for a way to finish or dismiss it).
   */
  importChecklistDismissedAt: timestamp("import_checklist_dismissed_at", { withTimezone: true }),
  /**
   * BOS-3730: the used-up hold of the company's default Claude login, for its Claude agents with no "Paid from" account.
   * The same four fields and meaning as funding_sources' (BOS-3701, services/account-used-up.ts): such runs record no
   * funding source, so the hold lives on the company whose login they use.
   */
  usedUpUntil: timestamp("used_up_until", { withTimezone: true }),
  usedUpSince: timestamp("used_up_since", { withTimezone: true }),
  usedUpResetKnown: boolean("used_up_reset_known").notNull().default(false),
  usedUpWindow: text("used_up_window"),
  createdAt: createdAt(),
});

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" });

export const agentRole = pgEnum("agent_role", ["ceo", "manager", "worker"]);

export const agents = pgTable(
  "agents",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    role: agentRole("role").notNull(),
    reportsTo: uuid("reports_to"),
    /** ACP agent kind: "claude", "codex", or another registered adapter. */
    agentKind: text("agent_kind").notNull(),
    /** A pinned model ID applied at launch (spike S2: ACP refuses unlisted models). */
    model: text("model"),
    /** How hard the model thinks (low…max), set through the agent's ACP "thought_level" option; null keeps the adapter's default. */
    thinking: text("thinking"),
    fundingSourceId: uuid("funding_source_id").references(() => fundingSources.id, { onDelete: "set null" }),
    /** A paused agent isn't started; its work waits until the owner unpauses it. */
    paused: boolean("paused").notNull().default(false),
    /** Starred agents are linked under Chat in the sidebar. */
    starred: boolean("starred").notNull().default(false),
    /** BOS-2200: when the agent may be started on new work ({ days 0-6, start/end "HH:MM", timeZone }); null is always. */
    workingHours: jsonb("working_hours").$type<{ days: number[]; start: string; end: string; timeZone: string }>(),
    /** A standing job Boss Man gives the agent: "wiki" keeps the company wiki in order (R73). */
    duty: text("duty"),
    /**
     * Deprecated (BOS-198): the old agent-page mark as one kind's reviewer. Nothing writes it now;
     * migration 0094 moved every use into the review policy, and it is read only for a leftover
     * "marked" cell. Kept one release so a rollback has it; drop it after.
     */
    reviewKind: text("review_kind"),
    /** Job title (e.g. "Scrum Master"), the template it was hired from, and its standing instructions (R62). */
    title: text("title"),
    template: text("template"),
    instructions: text("instructions"),
    /** When the owner last uploaded a picture for the agent (agent_avatars); null shows the template's portrait. */
    avatarAt: timestamp("avatar_at", { withTimezone: true }),
    /** A retired agent no longer works; its history and runs stay. */
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    /** How far this agent's brief has been delivered (R83): advances when a run is launched, not when the brief is built. */
    briefSeenAt: timestamp("brief_seen_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    // One CEO per company (R18).
    uniqueIndex("agents_one_ceo_per_company").on(t.companyId).where(sql`${t.role} = 'ceo'`),
    uniqueIndex("agents_one_duty_per_company").on(t.companyId, t.duty).where(sql`${t.duty} is not null and ${t.retiredAt} is null`),
  ],
);

/** Every change to an agent, by the owner or by the CEO, with what it was before (R62). */
export const agentChanges = pgTable(
  "agent_changes",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    /** Who made it: null for the owner, else the agent (the CEO). */
    byAgentId: uuid("by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    /** hired, retired, rehired, name, title, instructions, model, funding, funding_linked (an account Boss Man chose itself, BOS-4727), paused, or undo. */
    field: text("field").notNull(),
    before: jsonb("before"),
    after: jsonb("after"),
    undoneAt: timestamp("undone_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("agent_changes_agent_time").on(t.agentId, t.createdAt)],
);

export const runners = pgTable("runners", {
  id: id(),
  companyId: uuid("company_id").notNull().unique().references(() => companies.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull(),
  imageVersion: text("image_version"),
  /** The git commit the runner image was built from (BOS-764), from its last hello; null for an image built before it was recorded. */
  imageCommit: text("image_commit"),
  /** The tools checks run with and their fingerprint (BOS-1570), from its last hello; null from an image built before it. */
  toolchain: jsonb("toolchain").$type<{ fingerprint: string; tools: Record<string, string> }>(),
  /** Versions of the harnesses in the runner image, from its last hello (BOS-305); null until it reports them. */
  harnessVersions: jsonb("harness_versions").$type<Record<string, string>>(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
  /** The boot id from the runner's last hello (BOS-352); a different id means the runner restarted. */
  bootId: text("boot_id"),
  /** Kept for older databases: when a restart last pulled parked checks forward. No longer written (BOS-1075). */
  bootPulledAt: timestamp("boot_pulled_at", { withTimezone: true }),
  /** Disk use of the runner's workspaces from its last clean-up pass (R54). */
  diskUsedBytes: bigint("disk_used_bytes", { mode: "number" }),
  diskCheckedAt: timestamp("disk_checked_at", { withTimezone: true }),
  /** BOS-3455: the whole size of each folder the runner keeps on the host's disk, from its last report that had them (null until then),
   * with the total size of the disk those folders are on, so the server counts them only when that is the server's own data disk. */
  diskFolders: jsonb("disk_folders").$type<{
    totalBytes: number | null;
    folders: { key: "workspaces" | "runnerData" | "claude" | "opencode"; bytes: number; inDockerVolume: boolean; insideKey?: "workspaces" | "runnerData" | "claude" | "opencode"; inside?: { name: string; bytes: number }[] }[];
    /** BOS-3475: the runner's OpenCode databases as of its last clean-up pass (a type change only: the column is jsonb). */
    opencodeDatabases?: { databases: number; bytes: number; freeBytes: number; notIncremental: number; sessions: number; oldestDays: number | null; largestBytes: number };
    /** BOS-4721: when the folder sizes were read (a report without folders keeps them, so diskCheckedAt may be newer); absent on rows saved before this was kept. */
    foldersReadAt?: string;
  }>(),
  /**
   * BOS-4051: each ticket's kept scratch size (BOSSMAN_SCRATCH) from the runner's last report that had them (null until then), so
   * the next run on a ticket over the ceiling is told how big its folder is. The whole list goes with the disk report.
   */
  diskScratch: jsonb("disk_scratch").$type<{ ticketId: string; bytes: number }[]>(),
  /** BOS-4561: this company's own ticket copy sizes from its runner's last disk report, biggest first and capped at WORKSPACE_DISK_TICKET_LIMIT, with the total count found; null until a report arrives. */
  diskTickets: jsonb("disk_tickets").$type<{ total: number; tickets: { ticketId: string; bytes: number }[] }>(),
  /** The runner's last report on its add-ons (docs/12); null until it reports one. */
  addons: jsonb("addons").$type<AddonReport[]>(),
  /** What the runner can fence agents with, from its start-up self-test (BOS-321); null until it reports. */
  sandbox: jsonb("sandbox").$type<SandboxReport>(),
  sandboxCheckedAt: timestamp("sandbox_checked_at", { withTimezone: true }),
  /**
   * BOS-3379: whether Google's agy on this runner last said it was signed in ("signed_in", "signed_out" or "unknown"),
   * and when; null until its first reading. The sign-in lives in this runner's own volume, so a company's Google work
   * waits on its own runner's state, not on another company's.
   */
  agySigninState: text("agy_signin_state"),
  agySigninCheckedAt: timestamp("agy_signin_checked_at", { withTimezone: true }),
  /** BOS-4616: why this runner is not starting Google's agy at all, whatever its sign-in; null while it does. The sign-in state above keeps its last real answer. */
  agyStopReason: text("agy_stop_reason"),
  /** BOS-4885: what this runner last said about its ChatGPT sign-in; null until it says anything. The login itself is only ever on the runner. */
  chatgptSignin: jsonb("chatgpt_signin").$type<ChatgptSaved>(),
  /** BOS-4885: the account the owner signed this runner in for. */
  chatgptFundingSourceId: uuid("chatgpt_funding_source_id").references((): AnyPgColumn => fundingSources.id, { onDelete: "set null" }),
  createdAt: createdAt(),
});

/** Every event a runner has delivered, stored once per (runner, seq) (R31). */
export const runnerEvents = pgTable(
  "runner_events",
  {
    id: id(),
    runnerId: uuid("runner_id").notNull().references(() => runners.id, { onDelete: "cascade" }),
    seq: bigint("seq", { mode: "number" }).notNull(),
    type: text("type").notNull(),
    payload: jsonb("payload").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("runner_events_runner_seq").on(t.runnerId, t.seq),
    // A run's transcript is read by the run id inside the event (R43).
    index("runner_events_run").on(sql`(${t.payload}->>'runId')`, t.seq),
    // BOS-4258: the cost-repair quota check reads the resumed-session events only before the quota cutoff (20 Nov); without
    // this the readout scanned every runner event of the last 60 days on each open of the owner's panel.
    index("runner_events_type_time").on(t.type, t.occurredAt),
    // BOS-4755: the daily age/size prune finds and deletes the oldest rows without scanning the whole table.
    index("runner_events_occurred_at").on(t.occurredAt),
  ],
);

/**
 * Every permission decision (BOS-2185): the rule that matched, what it decided and who answered the
 * card. Kept 60 days, then pruned in the daily clean-up. No foreign keys: the history outlives a
 * deleted run or agent. The title is redacted before it is stored; raw tool input never is.
 */
export const permissionDecisions = pgTable(
  "permission_decisions",
  {
    id: id(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    companyId: uuid("company_id").notNull(),
    runId: uuid("run_id").notNull(),
    agentId: uuid("agent_id"),
    ticketId: uuid("ticket_id"),
    title: text("title"),
    kind: text("kind"),
    rule: text("rule").notNull(),
    position: integer("position").notNull(),
    outcome: text("outcome").notNull(),
    tier: text("tier").notNull(),
    decisionId: uuid("decision_id"),
    answeredBy: text("answered_by"),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
  },
  (t) => [index("permission_decisions_run").on(t.runId, t.at), index("permission_decisions_at").on(t.at), index("permission_decisions_card").on(t.decisionId)],
);

/**
 * How many times applying one event of a runner has failed transiently (BOS-606), kept apart from the
 * event row because a retry rolls that row back and the count must survive it. An event that keeps
 * failing with no code is stored, marked and acked after a few tries so it can't stall the stream.
 * The row is removed once the event lands or is skipped.
 */
export const runnerEventAttempts = pgTable(
  "runner_event_attempts",
  {
    runnerId: uuid("runner_id").notNull().references(() => runners.id, { onDelete: "cascade" }),
    seq: bigint("seq", { mode: "number" }).notNull(),
    tries: integer("tries").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.runnerId, t.seq] })],
);

// ---------- Work structure ----------

// DR-080 (BOS-3108): "watching" is added by migration 0217 alone; no migration may use it (docs/10-migrations.md rule 5),
// so the Watching columns and the move of today's merged watches run as a boot/sweep job (services/watching-state.ts).
export const systemState = pgEnum("system_state", ["backlog", "ready", "in_progress", "blocked", "watching", "review", "done"]);

export const projects = pgTable("projects", {
  id: id(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  /** The project's git repo (R38). When set, each ticket works in its own worktree and branch. */
  repoUrl: text("repo_url"),
  /** The branch new tickets start from, and that approved tickets merge into (R46). */
  defaultBranch: text("default_branch").notNull().default("main"),
  /** How approved work lands (R59): "merge" straight into the default branch, or "pull_request" on the host. */
  landing: text("landing").notNull().default("merge"),
  /** The git host ("github" or "gitea") and its API base, detected from the repo address (R59). */
  gitHost: text("git_host"),
  gitApiBase: text("git_api_base"),
  /** The owner (or an import they ticked) let this project's git host reach a private address, so the network guard keeps it (BOS-708). */
  allowPrivate: boolean("allow_private").notNull().default(false),
  /** A check that must pass in a ticket's worktree before it can be merged and done (R47). */
  verifyCommand: text("verify_command"),
  /** An extra, slower check run before merging high and critical risk tickets (R48). */
  deepVerifyCommand: text("deep_verify_command"),
  /** Whether the default branch passes its check: green, red or unknown. Set by the merge gate (BOS-316). While red, only fixes for main are checked. */
  mainState: text("main_state").notNull().default("unknown"),
  mainStateSince: timestamp("main_state_since", { withTimezone: true }),
  /** The commit on the default branch that the gate last found red (or green). */
  mainStateCommit: text("main_state_commit"),
  /** BOS-4943: the git tree of mainStateCommit when known from a non-carried merge or main check; null otherwise. */
  mainStateTree: text("main_state_tree"),
  /** Default spend ceiling per ticket across all its runs (R53). */
  ticketCostCapMicros: micros("ticket_cost_cap_micros"),
  /** Starred projects show under Projects in the sidebar. */
  starred: boolean("starred").notNull().default(false),
  /** Money this project may spend per UTC calendar month; at the cap no new runs start for its tickets. */
  monthlyCapMicros: micros("monthly_cap_micros"),
  /** Overrides the company's review policy for this project's tickets; null uses the company's. */
  reviewPolicy: jsonb("review_policy").$type<ReviewPolicy>(),
  /** An archived project is hidden from menus and agents and takes no new tickets; its tickets and history stay. */
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  /** True for a project made after BOS-3467: the brief upkeep loop opens its first brief ticket itself. Projects that existed before it are false and keep the owner's button. */
  briefAuto: boolean("brief_auto").notNull().default(true),
  /** BOS-4243, BOS-4370: whether Boss Man sends this project's work to GitHub for CI: "every_merge" (merges wait on a GitHub run), "review_only" (only a branch that changes CI or image files gets a run, before review), "before_release" (no run at a merge or before review; the gate runs the full check instead) or "off" (the default). */
  githubCi: text("github_ci").notNull().default("off"),
  /** BOS-4241: hourly cap on GitHub writes (push, branch delete, re-run, cancel) per token; null uses the default (40). */
  githubWritesPerHour: integer("github_writes_per_hour"),
  createdAt: createdAt(),
});

export const workflowColumns = pgTable("workflow_columns", {
  id: id(),
  projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  systemState: systemState("system_state").notNull(),
  position: integer("position").notNull(),
  wipLimit: integer("wip_limit"),
});

export const objectives = pgTable("objectives", {
  id: id(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  projectId: uuid("project_id").references(() => projects.id, { onDelete: "set null" }),
  title: text("title").notNull(),
  priority: integer("priority").notNull().default(2),
  status: text("status").notNull().default("active"),
  createdAt: createdAt(),
});

export const krMethod = pgEnum("kr_method", ["manual", "agent", "check"]);

export const keyResults = pgTable("key_results", {
  id: id(),
  objectiveId: uuid("objective_id").notNull().references(() => objectives.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  target: real("target"),
  current: real("current"),
  unit: text("unit"),
  method: krMethod("method").notNull().default("manual"),
  checkSpec: jsonb("check_spec"),
});

/** Every value a key result has been given, with when and who (BOS-2458). byKind: owner, agent or check. */
export const keyResultReadings = pgTable(
  "key_result_readings",
  {
    id: id(),
    keyResultId: uuid("key_result_id").notNull().references(() => keyResults.id, { onDelete: "cascade" }),
    value: real("value").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    byKind: text("by_kind").notNull(),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
  },
  (t) => [index("key_result_readings_kr_at").on(t.keyResultId, t.at)],
);

export const roadmapHorizon = pgEnum("roadmap_horizon", ["now", "next", "later"]);

export const milestones = pgTable("milestones", {
  id: id(),
  objectiveId: uuid("objective_id").notNull().references(() => objectives.id, { onDelete: "cascade" }),
  title: text("title").notNull(),
  targetDate: date("target_date"),
  /** Pinned to Now, Next or Later on the roadmap; null places it from its date and work. */
  horizon: roadmapHorizon("horizon"),
  /** BOS-2581: the owner wants the CEO to plan a remedy when it turns At risk or Late. Off unless the owner turns it on. */
  ceoManagesRisk: boolean("ceo_manages_risk").notNull().default(false),
  /** BOS-2627: the CEO's one-line plan for a managed milestone that is At risk or Late, shown under its reason line. Cleared when it leaves those states. */
  ceoPlan: text("ceo_plan"),
});

/**
 * BOS-4925: a milestone's record over time. kind is created (the milestone was made), date_set (its first date),
 * date_change (old date, new date, who, when, reason), done (the day it was marked done, with last_finished_at kept
 * apart from it), reopened (it stopped being done), joined or left (a ticket entered or left its scope). Backfilled
 * figures carry estimated: true and are never shown as fact.
 */
export const milestoneHistory = pgTable(
  "milestone_history",
  {
    id: id(),
    milestoneId: uuid("milestone_id").notNull().references(() => milestones.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    ticketId: uuid("ticket_id").references(() => tickets.id, { onDelete: "set null" }),
    at: timestamp("at", { withTimezone: true }).notNull(),
    oldDate: date("old_date"),
    newDate: date("new_date"),
    /** owner, agent, system or ceo (a historical role from a review, without an agent id). */
    actorKind: text("actor_kind").notNull().default("system"),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    reason: text("reason"),
    /** For a done event: when its last ticket finished; `at` is when the milestone actually became done. */
    lastFinishedAt: timestamp("last_finished_at", { withTimezone: true }),
    estimated: boolean("estimated").notNull().default(false),
  },
  (t) => [index("milestone_history_ms_at").on(t.milestoneId, t.at)],
);

/** BOS-4925: the tickets and points a milestone had the day its date was set or changed. */
export const milestoneScopes = pgTable(
  "milestone_scopes",
  {
    id: id(),
    milestoneId: uuid("milestone_id").notNull().references(() => milestones.id, { onDelete: "cascade" }),
    at: timestamp("at", { withTimezone: true }).notNull(),
    /** date_set, date_change or backfill. */
    kind: text("kind").notNull(),
    tickets: jsonb("tickets").$type<Array<{ id: string; ref: string; size: number | null }>>().notNull().default(sql`'[]'::jsonb`),
    ticketCount: integer("ticket_count").notNull(),
    totalPoints: integer("total_points").notNull(),
    estimated: boolean("estimated").notNull().default(false),
  },
  (t) => [index("milestone_scopes_ms_at").on(t.milestoneId, t.at)],
);

/** BOS-4925: which tickets are in a milestone now, so every join and leave is recorded as it happens. */
export const milestoneMembers = pgTable(
  "milestone_members",
  {
    milestoneId: uuid("milestone_id").notNull().references(() => milestones.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
    estimated: boolean("estimated").notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.milestoneId, t.ticketId] }), index("milestone_members_ticket").on(t.ticketId)],
);

export const riskTier = pgEnum("risk_tier", ["trivial", "low", "medium", "high", "critical"]);

export const tickets = pgTable(
  "tickets",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    body: text("body"),
    systemState: systemState("system_state").notNull().default("backlog"),
    /** Set when systemState is done. */
    outcome: text("outcome"),
    columnId: uuid("column_id").references(() => workflowColumns.id, { onDelete: "set null" }),
    milestoneId: uuid("milestone_id").references(() => milestones.id, { onDelete: "set null" }),
    keyResultId: uuid("key_result_id").references(() => keyResults.id, { onDelete: "set null" }),
    /** Set on the provider's tickets that do work for an engagement; their runs are charged back (R26). */
    engagementId: uuid("engagement_id").references((): AnyPgColumn => engagements.id, { onDelete: "set null" }),
    assigneeAgentId: uuid("assignee_agent_id").references(() => agents.id, { onDelete: "set null" }),
    /** The agent that created it through MCP, so a repeated call after a resume returns the same ticket. */
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    assignedToOwner: boolean("assigned_to_owner").notNull().default(false),
    dueDate: date("due_date"),
    /** The ticket's git branch and the commit it started from, reported by the runner (R38). */
    branch: text("branch"),
    baseCommit: text("base_commit"),
    /** The merge commit on the target branch once the ticket's branch is merged (R46). */
    mergeCommit: text("merge_commit"),
    /** When it merged, and whether the merge changed runner code (BOS-1021); null touches = not known. */
    mergedAt: timestamp("merged_at", { withTimezone: true }),
    touchesRunner: boolean("touches_runner"),
    /** Whether the merge changed the runner-update path (BOS-1467); null = not known (merged before this, or no file list). */
    touchesRunnerUpdate: boolean("touches_runner_update"),
    /** Whether the merge changed only tests, docs and CI, so nothing has to go live (BOS-1609); null = not known (counts as needing a deploy). */
    deploysNothing: boolean("deploys_nothing"),
    /** What its after-merge checks still wait for ("server" | "runner" | "both" | "own" | "later") and since when (BOS-1021, BOS-3681): null = not waiting. */
    goLiveWait: text("go_live_wait"),
    goLiveWaitSince: timestamp("go_live_wait_since", { withTimezone: true }),
    /** For a company that puts its own work live (BOS-1345): when its CEO marked the merge live, and the evidence given (a sha or a note). */
    liveMarkedAt: timestamp("live_marked_at", { withTimezone: true }),
    /** BOS-1586: when the merge went live (the go-live wait ended). Null when none was recorded; readers fall back to mergedAt. A host report older than this proves nothing about the new code. */
    liveAt: timestamp("live_at", { withTimezone: true }),
    /** BOS-1907: what a merged ticket still watches for after go-live (one line) and until when. Null date: 14 days after go-live (watchEndsAt, shared). */
    watchingFor: text("watching_for"),
    watchUntil: timestamp("watch_until", { withTimezone: true }),
    /** BOS-2288: the event (WATCH_TRIGGERS) that wakes this watching ticket's assignee; null = daily re-read. */
    watchTrigger: text("watch_trigger"),
    /** BOS-3707: with no watchTrigger, one line on what Boss Man can't see that this watch waits for; only such a watch gets the daily re-read. */
    watchOutside: text("watch_outside"),
    /** BOS-3707: when the assignee of a watch with neither a trigger nor an outside reason was asked once to name one or end it. */
    watchAskedAt: timestamp("watch_asked_at", { withTimezone: true }),
    liveEvidence: text("live_evidence"),
    /** The merge commit the checks ran on and that was pushed, when the gate checks the merged result (BOS-313). */
    checkedCommit: text("checked_commit"),
    /** The pull request approved work is waiting in (R59), and why it isn't merged yet. */
    pullRequestUrl: text("pull_request_url"),
    pullRequestNumber: integer("pull_request_number"),
    pullRequestNote: text("pull_request_note"),
    /** The commit that was reviewed: the host merges only this head, never later pushes. */
    pullRequestHead: text("pull_request_head"),
    /** The head commit and check result the agent was last told about ("sha:failed"), so each is told once (R86). */
    pullRequestCi: text("pull_request_ci"),
    /**
     * R52 (BOS-1911): a ticket asked for in an owner chat is reported back in that chat. The agent whose chat run created or
     * changed it, and when; null for a ticket that did not come from chat (existing rows stay off).
     */
    reportInChatAgentId: uuid("report_in_chat_agent_id").references((): AnyPgColumn => agents.id, { onDelete: "set null" }),
    reportInChatAt: timestamp("report_in_chat_at", { withTimezone: true }),
    /** Set when it closed (or handed out follow-ups) and the chat has not been told yet; cleared once a chat reply names it or Boss Man's own line is posted. */
    chatReportDueAt: timestamp("chat_report_due_at", { withTimezone: true }),
    /** A watcher (R80): an agent that reports this ticket's progress to the owner every so often. Off when null. */
    watcherAgentId: uuid("watcher_agent_id").references((): AnyPgColumn => agents.id, { onDelete: "set null" }),
    watchEveryMinutes: integer("watch_every_minutes"),
    /** When the watcher was last asked for a report on this ticket. */
    watchedAt: timestamp("watched_at", { withTimezone: true }),
    /** The ticket's facts as of the last report, so the watcher runs only when something changed (R85). */
    watchFingerprint: text("watch_fingerprint"),
    /** The stopped state of this ticket's tree the watcher was last woken for; null while the tree is moving. */
    watchStoppedFp: text("watch_stopped_fp"),
    /** Spend ceiling across all of this ticket's runs (R53); falls back to the project's default. */
    costCapMicros: micros("cost_cap_micros"),
    /** Risk tier (R48): who reviews it, how deep the checks go, staging first. Null is medium. */
    risk: riskTier("risk"),
    /** Plan-first (R40): the agent starts in plan mode until its plan is approved. */
    planFirst: boolean("plan_first").notNull().default(false),
    /** Relative size, 1, 2, 3, 5 or 8 (docs/19 part 6), set by whoever creates the task; null is unsized. */
    size: integer("size"),
    /** The CEO's order for this ticket's reviews (slots by name); null or empty means all at once. */
    reviewOrder: jsonb("review_order").$type<string[]>(),
    plan: text("plan"),
    planApprovedAt: timestamp("plan_approved_at", { withTimezone: true }),
    /** The feature request this ticket delivers, if any. */
    featureId: uuid("feature_id").references((): AnyPgColumn => features.id, { onDelete: "set null" }),
    /** The task this is a sub-task of (one level only); the parent waits on it. */
    parentTicketId: uuid("parent_ticket_id").references((): AnyPgColumn => tickets.id, { onDelete: "set null" }),
    /**
     * BOS-1794: this ticket is the check for one after-merge criterion of another ticket (split out once that one merged).
     * When this one closes, its pass or fail is written on that ticket's criterion (checksCriterion, 1-based) and its assignee woken.
     */
    checksTicketId: uuid("checks_ticket_id").references((): AnyPgColumn => tickets.id, { onDelete: "set null" }),
    checksCriterion: integer("checks_criterion"),
    /** Monitor: wake the assignee at monitor_at to re-check monitor_note; monitor_attempts of monitor_max checks used. Not in the version trigger. */
    monitorAt: timestamp("monitor_at", { withTimezone: true }),
    monitorNote: text("monitor_note"),
    monitorAttempts: integer("monitor_attempts").notNull().default(0),
    monitorMax: integer("monitor_max").notNull().default(5),
    /** When a runner restart happened while this check was waiting (BOS-352, BOS-1075); the wake at its booked time says so, then this is cleared. */
    monitorRestartAt: timestamp("monitor_restart_at", { withTimezone: true }),
    /** BOS-4173: the one-line `outside` reason given to a time-only `schedule_check`; carried onto the wake when `monitorDue` fires, null for event waits and Boss Man's own timers. */
    monitorOutside: text("monitor_outside"),
    customFields: jsonb("custom_fields").notNull().default({}),
    /** The ticket's acceptance criteria (1 to 10 non-empty ones); a plain string is checked at review, `{ text, after: "merge" }` once the work is live. Empty means none. */
    acceptanceCriteria: jsonb("acceptance_criteria").$type<Criterion[]>().notNull().default([]),
    /** The files the branch changed when its diff was last read for a landing (BOS-1411): the plan-overlap warning reads them, so it needs no runner call. */
    diffFiles: jsonb("diff_files").$type<string[]>().notNull().default([]),
    /** Research, wiki, docs or deploy-only work: an empty diff is expected, so review and landing don't insist on a change. */
    noCode: boolean("no_code").notNull().default(false),
    /** What the owner has to do once this is live, in plain words by button path (DR-011); the setup card is raised from it at go-live. */
    ownerSetup: text("owner_setup"),
    /** The CEO's reason for letting these setup steps past a card-check finding (DR-052, lintOverride). Set with the
     * steps and cleared whenever they change without one, so it only ever covers the text it was given for. */
    ownerSetupOverride: text("owner_setup_override"),
    /** BOS-1650: one line on what the setup changes for the owner; the go-live card opens with it. Null on tickets written before it existed (the card says "not given"). */
    ownerSetupWhy: text("owner_setup_why"),
    /** BOS-1650: one line on what happens if the owner skips the setup ("nothing breaks" is an answer). */
    ownerSetupIfSkipped: text("owner_setup_if_skipped"),
    /** The owner setup card raised when this went live (DR-011), so it's withdrawn on a switch-back and never doubled. */
    ownerSetupDecisionId: uuid("owner_setup_decision_id").references((): AnyPgColumn => decisions.id, { onDelete: "set null" }),
    /** Owner-marked urgent work: it always passes the subscription quota hold (BOS-227). */
    urgent: boolean("urgent").notNull().default(false),
    /** BOS-2485: a standing, repeated job that stays on the board for good; only a label, no behaviour. */
    recurring: boolean("recurring").notNull().default(false),
    /** BOS-3263: a regular job's schedule (shared `RecurSchedule`); null on a ticket with only the label. Checked on the way in, never read blind. */
    recurSchedule: jsonb("recur_schedule"),
    /** BOS-3263: the next time the minute sweep reopens the ticket; null when there is no schedule. Kept while paused, recomputed on resume. */
    recurNextAt: timestamp("recur_next_at", { withTimezone: true }),
    /** BOS-3263: the schedule is paused: nothing reopens until it is resumed. */
    recurPaused: boolean("recur_paused").notNull().default(false),
    /** BOS-1516: the owner's "Priority 1" switch. It is the urgent mark plus this flag (set by the owner only); tiers read `urgent`, only the merge page reads this. */
    urgentByOwner: boolean("urgent_by_owner").notNull().default(false),
    /**
     * "Fixes live" (BOS-639): one sentence naming the live symptom this ticket fixes, e.g. "server freezes
     * as memory climbs". Set by hand (CEO, author or reviewer), never guessed from priority or urgency.
     * A deploy card whose range carries a marked merge leads with it and pages the owner once.
     */
    fixesLive: text("fixes_live"),
    /**
     * "Fixes the merge check" (BOS-1173): while this ticket is open and its fix isn't in force, the merge check is
     * known to be broken for reasons no branch caused. Other approved work in the project waits on it in "Passed,
     * held" instead of running the check and being sent back. Set by the CEO or a manager (update_ticket).
     */
    fixesMergeCheck: boolean("fixes_merge_check").notNull().default(false),
    /** Bumped by a database trigger whenever state, assignee, title, body, risk or plan-first changes (R81). */
    version: integer("version").notNull().default(1),
    /** What the agent said when it last moved the ticket (R85). Not in the version trigger, so it never bumps it. */
    stateNote: text("state_note"),
    stateNoteAt: timestamp("state_note_at", { withTimezone: true }),
    /** When an agent last posted on this ticket, a reply or a state note (BOS-314). */
    lastPostAt: timestamp("last_post_at", { withTimezone: true }),
    /** When an owner action made the state note possibly out of date (BOS-123). */
    stateNoteStaleAt: timestamp("state_note_stale_at", { withTimezone: true }),
    /**
     * BOS-4466: when the ticket was first started (it first reached In progress, or went straight to Review). Set by a database
     * trigger on every write path, never by the caller, and cleared when the ticket is done (so a reopened one starts again). A
     * ticket with this set and not merged or done is "work in hand", whatever column it sits in: the one count the start limits read.
     */
    firstStartedAt: timestamp("first_started_at", { withTimezone: true }),
    /**
     * BOS-4466: who marked this ticket urgent or as fixing a live fault, when that mark may take one of the kept places past the
     * work-in-hand limit: "owner" or "ceo". Null for an agent's own mark (or none). A trigger clears it when the mark changes
     * in a write that did not stamp `keptMarkAt`, so a writer that forgets it fails closed. Written only by `services/kept-mark.ts`.
     */
    keptMarkBy: text("kept_mark_by"),
    /** BOS-4466: when the owner or CEO made the mark `keptMarkBy` names; every such write stamps it (the trigger reads it). */
    keptMarkAt: timestamp("kept_mark_at", { withTimezone: true }),
    /** BOS-4466: this ticket took a kept place when it started. Written by the start move and cleared by the trigger when the ticket is done. */
    keptPlace: boolean("kept_place").notNull().default(false),
    /** When the agent's WIP limit first held this ticket in Ready (BOS-1180). A field, not note text, so a state note can't erase it; cleared when the ticket leaves Ready. */
    wipHeldAt: timestamp("wip_held_at", { withTimezone: true }),
    /**
     * "Next up" (BOS-1908): set with `wip_held_at` when a start was held only because the assignee is running another ticket.
     * One per agent. The scheduler starts it when that run ends; cleared whenever the ticket leaves Ready or is held for another reason.
     */
    nextUpAt: timestamp("next_up_at", { withTimezone: true }),
    /**
     * "Being checked" (BOS-1906): set while a ticket handed in to review waits for its quick check. It is in review, but no review
     * round is open and no reviewer is woken until the check passes (then the slots open) or fails (it goes back to In progress).
     * Cleared on any move out of review.
     */
    checkHoldAt: timestamp("check_hold_at", { withTimezone: true }),
    /**
     * "Held before review" (BOS-3884): set while finished work waits in review behind a same-files hold (overlap-hold.ts):
     * approved work in the merge line changes the same files, so no review round opens until that merges. The ticket stays
     * in Review (it is finished, so never in Blocked) with its waits-on link; cleared when its reviews open or it leaves review.
     */
    reviewHeldAt: timestamp("review_held_at", { withTimezone: true }),
    /** What the owner did that made it so (BOS-1192), e.g. `the owner answered "Approve BOS-1095?"`. */
    stateNoteStaleReason: text("state_note_stale_reason"),
    /** Its number in the company's sequence (shown as PREFIX-number); set by a database trigger on insert unless given. */
    number: integer("number"),
    /** When system_state last changed; set by a database trigger, so every write path counts (BOS-58). */
    stateChangedAt: timestamp("state_changed_at", { withTimezone: true }).notNull().defaultNow(),
    /** Optional "blocked until" time and reason (BOS-59); the same trigger clears both when the ticket leaves blocked. */
    blockedUntil: timestamp("blocked_until", { withTimezone: true }),
    blockedUntilReason: text("blocked_until_reason"),
    /** The branch head the missed-work sweep last saw, and when it changed (BOS-612): a new commit is progress, a run start is not. */
    progressHead: text("progress_head"),
    progressAt: timestamp("progress_at", { withTimezone: true }),
    /** The CEO's plan for this ticket and its deadline (BOS-612): the stuck alert stays quiet until the deadline plus a grace, then raises one card. */
    ceoPlan: text("ceo_plan"),
    ceoPlanDeadline: timestamp("ceo_plan_deadline", { withTimezone: true }),
    /** When the "plan deadline passed" card was raised, so it comes once per plan. */
    ceoPlanAlertedAt: timestamp("ceo_plan_alerted_at", { withTimezone: true }),
    createdAt: createdAt(),
    lastActivityAt: timestamp("last_activity_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("tickets_company_state").on(t.companyId, t.systemState),
    uniqueIndex("tickets_company_number").on(t.companyId, t.number),
    check("tickets_size_scale", sql`${t.size} is null or ${t.size} in (1, 2, 3, 5, 8)`),
    // Read on every scheduler pass (watchDue and monitorDue, every 5 s). BOS-407.
    index("tickets_watcher").on(t.watcherAgentId).where(sql`${t.watcherAgentId} is not null`),
    index("tickets_monitor_at").on(t.monitorAt).where(sql`${t.monitorAt} is not null`),
    // BOS-4466: the work-in-hand count reads this on every start.
    index("tickets_in_hand").on(t.companyId, t.assigneeAgentId).where(sql`${t.firstStartedAt} is not null and ${t.mergedAt} is null and ${t.systemState} <> 'done'`),
  ],
);

/**
 * BOS-2653: every merge of a ticket, not just its latest (tickets.mergeCommit). A ticket reopened and merged again
 * keeps its first merge here, so merge order (allMergeOrder) can still place a version built from it, and a runner
 * change in the first merge still counts. Written by the gate's merge and the missed-merges sweep; null runner facts
 * = files not known (counted as "can't tell", never as server-only).
 */
export const ticketMerges = pgTable(
  "ticket_merges",
  {
    id: id(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id, { onDelete: "cascade" }),
    commit: text("commit").notNull(),
    mergedAt: timestamp("merged_at", { withTimezone: true }).notNull(),
    touchesRunner: boolean("touches_runner"),
    touchesRunnerUpdate: boolean("touches_runner_update"),
    deploysNothing: boolean("deploys_nothing"),
  },
  (t) => [uniqueIndex("ticket_merges_ticket_commit").on(t.ticketId, t.commit), index("ticket_merges_company").on(t.companyId, t.mergedAt)],
);

// ---------- Decisions and engagements ----------

export const decisionKind = pgEnum("decision_kind", ["question", "approval", "permission", "stale_blocker", "stalled_run", "engagement", "budget", "skill"]);
export const decisionTier = pgEnum("decision_tier", ["ceo", "owner"]);
export const decisionStatus = pgEnum("decision_status", ["open", "answered", "withdrawn"]);

export const decisions = pgTable("decisions", {
  id: id(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  kind: decisionKind("kind").notNull(),
  question: text("question").notNull(),
  options: jsonb("options").notNull().default([]),
  /** Required for every decision an agent raises (R20). */
  recommendedOption: text("recommended_option").notNull(),
  /** BOS-3849: the one-line reason for the recommended answer (at most 160 characters), shown as "Why: …" under its button. Null = none saved; the card looks as before. */
  recommendedWhy: text("recommended_why"),
  raisedByAgentId: uuid("raised_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
  tier: decisionTier("tier").notNull().default("owner"),
  /** With tier "ceo": the agent (a plan approver per the review policy) this is put to instead of the CEO; the CEO can still answer. */
  forAgentId: uuid("for_agent_id").references(() => agents.id, { onDelete: "set null" }),
  status: decisionStatus("status").notNull().default("open"),
  answer: text("answer"),
  /** Collapses repeats, e.g. one stale-blocker row per blocker. */
  dedupeKey: text("dedupe_key").unique(),
  /** What answering it resumes, e.g. { runnerId, runId, requestId } for a permission. */
  context: jsonb("context").notNull().default({}),
  createdAt: createdAt(),
  answeredAt: timestamp("answered_at", { withTimezone: true }),
  /** BOS-5038: since when an open card's linked tickets differ from when it was raised, and how, in plain words; null while nothing changed (card-facts.ts). */
  staleAt: timestamp("stale_at", { withTimezone: true }),
  staleReason: text("stale_reason"),
  /**
   * Retired by BOS-3984: these six columns belonged to the card re-check (BOS-123, BOS-1193) and no code reads or
   * writes them. They stay because the release before this one still selects them, and an update can switch back to it
   * (docs/10-migrations.md, expand/contract); a later migration can drop them.
   */
  recheckStage: text("recheck_stage"),
  recheckStageAt: timestamp("recheck_stage_at", { withTimezone: true }),
  recheckedAt: timestamp("rechecked_at", { withTimezone: true }),
  recheckedByAgentId: uuid("rechecked_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
  recheckNote: text("recheck_note"),
  recheckCount: integer("recheck_count").notNull().default(0),
  /**
   * BOS-2555: the answer was information the card asked the owner for (a log, a screenshot, a value), so its
   * outcome must be reported back to them. The words that marked it (kept so the card says why), and when the
   * report was expected by; null for every other card. Cleared once the report reaches the owner's chat.
   */
  infoAskWhy: text("info_ask_why"),
  infoAskDueAt: timestamp("info_ask_due_at", { withTimezone: true }),
  /**
   * BOS-2555 stage 2: the time the owner was told nobody has reported back yet. The raiser still has the first window to
   * report; the CEO is woken at this deadline if the report never came.
   */
  infoAskNaggedAt: timestamp("info_ask_nagged_at", { withTimezone: true }),
  /**
   * BOS-2594: once the first result has reached the owner, later non-interim replies from the raiser or the CEO on the card's
   * ticket are mirrored into their chat until this time (24 h after the first result). Null when the loop never opened, or
   * when the raiser closed it (ticket_reply closesOwnerLoop).
   */
  infoAskFollowUntil: timestamp("info_ask_follow_until", { withTimezone: true }),
},
  // The open queue is read on the dashboard, brief and ladder, and the notifications sweep scans status (BOS-407).
  // Every hot read also names the company, so the two go together (BOS-546); status alone still serves the sweeps that cross companies.
  // BOS-4264: a finished ticket's report reads the owner's newest answer on it, scoped to the company and ordered by time.
  // BOS-4262: shared-gate-fault lookups, probes and own-refusal updates scan only these rows instead of all historical decisions.
  (t) => [
    index("decisions_status").on(t.status),
    index("decisions_company_status").on(t.companyId, t.status),
    index("decisions_company_answered_at").on(t.companyId, t.answeredAt).where(sql`${t.status} = 'answered'`),
    index("decisions_shared_gate_fault")
      .on(t.companyId, t.createdAt)
      .where(sql`(${t.context}->>'decisionsKind') in ('alert:fault', 'alert:fault_owner') and ${t.context}->'fault'->>'kind' = 'shared-gate-fault'`),
  ],
);

export const engagementStatus = pgEnum("engagement_status", [
  "requested",
  "countered",
  "accepted",
  "rejected",
  "in_progress",
  "delivered",
  "signed_off",
]);

export const engagements = pgTable(
  "engagements",
  {
    id: id(),
    requesterCompanyId: uuid("requester_company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    requesterProjectId: uuid("requester_project_id").references(() => projects.id, { onDelete: "set null" }),
    providerCompanyId: uuid("provider_company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    scope: text("scope").notNull(),
    deliverables: text("deliverables"),
    acceptanceCriteria: jsonb("acceptance_criteria").notNull().default([]),
    budgetCapMicros: micros("budget_cap_micros"),
    status: engagementStatus("status").notNull().default("requested"),
    /** The provider's proposed changes while status is countered. */
    counterTerms: jsonb("counter_terms"),
    /** What the provider handed over: a summary plus git refs, artifact links or instructions. */
    delivery: jsonb("delivery"),
    /**
     * BOS-4301: an agreed later date. While it is in the future the idle-engagement sweep stays quiet on
     * this engagement (e.g. a check running until a set day), set through the engagement tool by either side.
     */
    quietUntil: timestamp("quiet_until", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [check("engagements_distinct_companies", sql`${t.requesterCompanyId} <> ${t.providerCompanyId}`)],
);

export const engagementMessages = pgTable("engagement_messages", {
  id: id(),
  engagementId: uuid("engagement_id").notNull().references(() => engagements.id, { onDelete: "cascade" }),
  fromCompanyId: uuid("from_company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  /** What the message records: a plain message, or a step such as "accepted" or "delivered". */
  kind: text("kind").notNull().default("message"),
  body: text("body").notNull(),
  createdAt: createdAt(),
});

export const ticketDependencies = pgTable(
  "ticket_dependencies",
  {
    id: id(),
    blockedTicketId: uuid("blocked_ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    blockerTicketId: uuid("blocker_ticket_id").references(() => tickets.id, { onDelete: "cascade" }),
    blockerEngagementId: uuid("blocker_engagement_id").references(() => engagements.id, { onDelete: "cascade" }),
    blockerDecisionId: uuid("blocker_decision_id").references(() => decisions.id, { onDelete: "cascade" }),
    /** When a ticket blocker counts as finished: its merge commit on main ("merged") or its done state ("done", BOS-989). */
    until: text("until", { enum: ["merged", "done"] }).notNull().default("done"),
    /** BOS-3480: why an "until done" link waits on a ticket with an after-merge watch of a day or more (one line). */
    untilReason: text("until_reason"),
    /** BOS-3480: when the waiting ticket's assignee was woken once, at the blocker's merge, to confirm an "until done" link. */
    doneConfirmWokenAt: timestamp("done_confirm_woken_at", { withTimezone: true }),
    /** BOS-4383: who made the link: "manual" (a person or agent), "overlap_hold" / "remerge_hold" (Boss Man's own ordering holds), or null when the maker is unknown (made before this column and no hold record claims it, or an older server's link kept when unsure). Hold links from before the column are stamped by the attribution sweep step (attributeLegacyHoldLinks) from their hold record. */
    origin: text("origin"),
    /** BOS-4383: when the link was made; null on links that predate this column. */
    createdAt: timestamp("created_at", { withTimezone: true }),
  },
  (t) => [
    check(
      "ticket_dependencies_one_blocker",
      sql`num_nonnulls(${t.blockerTicketId}, ${t.blockerEngagementId}, ${t.blockerDecisionId}) = 1`,
    ),
    index("ticket_dependencies_blocked").on(t.blockedTicketId),
    index("ticket_dependencies_blocker").on(t.blockerTicketId),
  ],
);

/**
 * BOS-2855: a check ticket (one with checksTicketId) that also settles another build's after-merge criterion, folded in
 * because both wait on the same event ("the next release") or the same criterion. Its own criterion ownCriterion (1-based)
 * is that build's criterion; when it closes, that one verdict is written on ticketId's criterion, so each build still gets
 * its own pass or fail. The check's original tie (checksTicketId/checksCriterion) reads the criteria no row here claims.
 */
export const checkTicketLinks = pgTable(
  "check_ticket_links",
  {
    id: id(),
    checkTicketId: uuid("check_ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    ownCriterion: integer("own_criterion").notNull(),
    ticketId: uuid("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    criterion: integer("criterion").notNull(),
    /** True when the fold added ownCriterion to the check; false when it was already there (a follow-up carrying the same criterion). The original tie never reads an added one. */
    appended: boolean("appended").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("check_ticket_links_check").on(t.checkTicketId), index("check_ticket_links_ticket").on(t.ticketId), uniqueIndex("check_ticket_links_one").on(t.checkTicketId, t.ticketId, t.criterion)],
);

// ---------- Scheduling (R30) ----------

/** Instance-wide settings, e.g. the global kill switch and launch limits. */
export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
});

export const wakeStatus = pgEnum("wake_status", ["queued", "deferred", "launched", "dropped", "steered"]);

/** Requests to start an agent. Durable, so a restart doesn't lose queued work. */
export const wakes = pgTable(
  "wakes",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id").references(() => tickets.id, { onDelete: "set null" }),
    reason: text("reason").notNull(),
    /** Extra context for the prompt, e.g. a decision's answer. */
    note: text("note"),
    /** Higher launches first. */
    priority: integer("priority").notNull().default(2),
    /** How many wake-ups led to this one; capped to stop loops. */
    causationDepth: integer("causation_depth").notNull().default(0),
    causedByRunId: uuid("caused_by_run_id"),
    /** The agent whose run caused this wake, for the self-wake limit. */
    causedByAgentId: uuid("caused_by_agent_id"),
    status: wakeStatus("status").notNull().default("queued"),
    statusReason: text("status_reason"),
    notBefore: timestamp("not_before", { withTimezone: true }),
    /** DR-099: when its company's share of a subscription first held it; null when it never did. Kept whatever holds it next, so its note is never dropped as out of date. */
    shareHeldAt: timestamp("share_held_at", { withTimezone: true }),
    runId: uuid("run_id"),
    /** Recovery (R42): the interrupted run this wake picks up from. */
    resumeRunId: uuid("resume_run_id"),
    /** Set when this wake carries out an approved deploy; that run alone gets the target's secrets. */
    deployId: uuid("deploy_id").references((): AnyPgColumn => deploys.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    launchedAt: timestamp("launched_at", { withTimezone: true }),
    /** BOS-3703: the notes a "ceo batch" wake gathers (ceo-batch.ts BatchItem), oldest first; null on every other wake. Its size is the batch size shown in runs history. */
    batchItems: jsonb("batch_items").$type<Array<{ reason: string; ticketId: string | null; ticketRef: string | null; ticketTitle: string | null; fromAgent: string | null; note: string; at: string }>>(),
    /** BOS-4173: for a schedule_check / monitor wake, whether it was "time-only" ("check due") or "event" ("event arrived"); null for other wakes and rows written before this. */
    waitKind: text("wait_kind").$type<"time-only" | "event">(),
    /** BOS-4173: for a time-only schedule_check wake, the one-line `outside` reason given when booked; null when none was given or on any other wake. */
    waitOutside: text("wait_outside"),
  },
  // BOS-3869: deleting a company cascades tickets → wakes through ticket_id; without this index every ticket scans every wake.
  (t) => [index("wakes_status_priority").on(t.status, t.priority), index("wakes_run_id").on(t.runId), index("wakes_ticket").on(t.ticketId)],
);

// ---------- Runs, funding and cost ----------

/** Per-run bearer tokens for the Boss Man MCP server; scoped to one company and agent. */
export const runTokens = pgTable("run_tokens", {
  tokenHash: text("token_hash").primaryKey(),
  runId: uuid("run_id").notNull(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  agentId: uuid("agent_id").references(() => agents.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
});

export const runs = pgTable("runs", {
  id: id(),
  /** The funding source this run was started on, when the scheduler chose one from the owner's list of subscriptions (BOS-383). */
  fundingSourceId: uuid("funding_source_id").references(() => fundingSources.id, { onDelete: "set null" }),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
  ticketId: uuid("ticket_id").references(() => tickets.id, { onDelete: "set null" }),
  engagementId: uuid("engagement_id").references(() => engagements.id, { onDelete: "set null" }),
  acpSessionId: text("acp_session_id"),
  /** "chat" for an owner chat run: board tools only, no workspace (v1.1). */
  /** Tokens over the run's turns, when the agent reports them (R67). */
  inputTokens: bigint("input_tokens", { mode: "number" }),
  outputTokens: bigint("output_tokens", { mode: "number" }),
  cachedReadTokens: bigint("cached_read_tokens", { mode: "number" }),
  cachedWriteTokens: bigint("cached_write_tokens", { mode: "number" }),
  /** Peak anonymous resident memory over the run, in bytes (BOS-4036): the agent program itself and separately the programs it started. */
  peakAgentMemoryBytes: bigint("peak_agent_memory_bytes", { mode: "number" }),
  peakChildrenMemoryBytes: bigint("peak_children_memory_bytes", { mode: "number" }),
  /**
   * BOS-4618: per-run OpenCode store-counted mark from run.ended. True when every token figure came from OpenCode's
   * own session store (complete except the one title call), false when a turn fell back to the reply's last-call figure
   * (store read failed or a reopened session had no starting reading), or the run was cut off before its last turn was
   * counted (agent died, memory stop, restart, or the server ended it), null when the runner sent none (older runner).
   */
  opencodeStoreCounted: boolean("opencode_store_counted"),
  /**
   * The cost sanity check made when the run ended (BOS-1866): its recorded cost against its own tokens at list price.
   * "ok", "out_of_band", or "skipped:<reason>" (no list price for the model, no cost recorded, ...); null = not checked.
   */
  costCheck: text("cost_check"),
  purpose: text("purpose"),
  /**
   * BOS-4547: whether this run was given the company's tool servers, decided once by the scheduler when it made the run
   * (runCapabilities().skillsAndToolServers). The server hands a run the logins of the company's tool servers only when
   * this is true; null (a run from before this column), false or no run row all mean "hand none over" (secrets.resolveCompanyEnv).
   */
  toolServersGiven: boolean("tool_servers_given"),
  /**
   * BOS-2088: the run started while an update held other work, because its ticket is urgent or fixes a live problem
   * (wake-classes.ts duringUpdate). No update waits for it (runner-busy.ts updateWaitCountsRun): the swap cuts it off and
   * the interrupted-run recovery resumes it afterwards.
   */
  passedUpdateHold: boolean("passed_update_hold").notNull().default(false),
  /**
   * What started the run, in plain words, for runs with no ticket: "nudge", "wiki upkeep",
   * "owner_chat" and so on (the wake's reason). It may name a ticket the run was about
   * without being on it (a nudge that passed one); that link is `runTicketId`.
   * The scheduler stores it for every run it launches, ticket runs included (BOS-118); only the run list hid it for runs on a
   * ticket until BOS-3441. `runs wakes` reads it, falling back to the reason on the run's wake row (`wakes.run_id`).
   */
  origin: text("origin"),
  /**
   * BOS-3441: whether the run changed anything, worked out when it ended from its own records (run-changes.ts): a ticket move,
   * a reply, a nudge, a card raised or answered, a commit, a wiki write, a check request, a review. Null: the run has not
   * ended, ended before this was kept, or its end was never recorded. False is a run that only looked.
   */
  changedAnything: boolean("changed_anything"),
  /**
   * BOS-3705: the kind of change the run made (run-changes.ts RunChange) at its end; "note" for a run whose only records
   * are a ticket reply, a chat answer or a state note, which counts as look-only. Null when the run has no reading.
   */
  changeKind: text("change_kind"),
  /**
   * BOS-4735: whether the run's ticket was held when the run started, and by which kind of hold (merge-held-wakes.ts HoldKind):
   * "none", "before_review" (behind a same-files merge) or "waiting_to_merge" (approved). Null: no ticket, or started before this was kept.
   */
  holdAtStart: text("hold_at_start"),
  /** The hold in plain words ("waits on BOS-12"); null when it wasn't held. */
  holdDetail: text("hold_detail"),
  /** The ticket the run was about, when it wasn't formally on it (a nudge naming one). */
  runTicketId: uuid("run_ticket_id").references(() => tickets.id, { onDelete: "set null" }),
  /** The CEO chapter this run belongs to, if any. */
  chapterId: uuid("chapter_id").references((): AnyPgColumn => ceoChapters.id, { onDelete: "set null" }),
  /** How full the session's context was when last reported, in tokens. */
  contextUsed: integer("context_used"),
  contextSize: integer("context_size"),
  /**
   * BOS-3708: the input size of the run's first model call, as the harness reported it (the first
   * usage_update's context "used", which is the prompt it sent). Null when the harness reported no
   * context figure. Kept per run so the opening size can be compared by role, harness and model.
   */
  firstCallInputTokens: integer("first_call_input_tokens"),
  model: text("model"),
  /**
   * BOS-3726: this run was queued on a cheaper model chosen for its wake kind (wake-models.ts) instead of the agent's own
   * model. If such a run then does work beyond look-and-route on a ticket, the next run on that ticket uses the agent's own
   * model again. False for an ordinary run (the default: nothing changes until a wake model is set).
   */
  steppedDown: boolean("stepped_down").notNull().default(false),
  /**
   * BOS-3726 round 4: the chosen step model this run was launched on. `model` is overwritten by the runner's report (for
   * example OpenCode Infinite ids are rewritten), so failure pauses match this column to the saved choice's model.
   */
  stepModel: text("step_model"),
  /**
   * BOS-3726 round 3: the ticket branch head when this stepped-down run was launched, so a commit is credited only when
   * it moved during the run. Null when not recorded (ordinary runs); "?" when the head was unreadable; "" when the ticket
   * had no branch yet (or the runner said so); "-" when no commit was possible (no repo, or a chat, reply-lane or watch run).
   */
  startHead: text("start_head"),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  /** When the runner last reported anything for this run; a long silence is a stall (R32). */
  lastEventAt: timestamp("last_event_at", { withTimezone: true }),
  /**
   * BOS-4404: the setup step the runner last said this run was on before it started (run.setup: secrets, workspace, agent
   * start, tools check, session open, options) and when it said so. The never-started sweep leaves a run alone while these
   * stay fresh, and names the step when it ends one. Null for a run whose runner sends no setup reports (an older runner).
   */
  setupStep: text("setup_step"),
  setupAt: timestamp("setup_at", { withTimezone: true }),
  outcome: text("outcome"),
  /** When the owner asked to stop the run; the sweep ends it if the runner never confirms. */
  cancelRequestedAt: timestamp("cancel_requested_at", { withTimezone: true }),
  /** Why Boss Man itself stopped the run, e.g. "run time limit (90 min)" (BOS-846); becomes the outcome "stopped: <reason>". */
  stopReason: text("stop_reason"),
  /** When the run last posted on its ticket (a reply or a state note); silence is measured from it (BOS-314). */
  lastPostAt: timestamp("last_post_at", { withTimezone: true }),
  /** When Boss Man asked the silent run for a status, so it is asked once (BOS-314). */
  silentSteeredAt: timestamp("silent_steered_at", { withTimezone: true }),
  /**
   * BOS-4407 (DR-095 section 6): the fence this run got and its real folders, as its own runner reported them on run.started
   * and capped at that runner's start-up test (capRunFence). A run from an older runner that sent no level is stored as
   * level "none". Null until the run has started. Nothing reads it for routing yet.
   */
  fence: jsonb("fence").$type<RunFence>(),
}, (t) => [
    index("runs_ticket_open").on(t.ticketId, t.endedAt),
    // BOS-3869: deleting a company cascades tickets → runs through run_ticket_id (and ticket_id); keeps the cascade fast.
    index("runs_run_ticket").on(t.runTicketId),
    // The hot reads (BOS-407): who is working now, a ticket's runs, each agent's latest run and the recent list.
    index("runs_live").on(t.companyId).where(sql`${t.endedAt} is null`),
    index("runs_ticket_started").on(t.ticketId, t.startedAt),
    index("runs_agent_started").on(t.agentId, t.startedAt.desc()),
    index("runs_ended").on(t.endedAt.desc()).where(sql`${t.endedAt} is not null`),
  ],
);

export const fundingKind = pgEnum("funding_kind", ["api_credit", "subscription", "usage_credits", "api_payg"]);
export const provider = pgEnum("provider", ["anthropic", "openai", "bedrock", "foundry", "gateway", "openrouter", "ollama", "synthetic", "google"]);
/** What routine work does when a subscription window passes its hold threshold (BOS-227). */
export const quotaOverageMode = pgEnum("quota_overage_mode", ["pause", "urgent", "all"]);

export const fundingSources = pgTable("funding_sources", {
  id: id(),
  name: text("name").notNull().unique(),
  kind: fundingKind("kind").notNull(),
  provider: provider("provider").notNull(),
  /** For api_credit: the monthly grant, e.g. $200 on Max 20x. */
  monthlyGrantMicros: micros("monthly_grant_micros"),
  /** Any cycle start; cycles repeat monthly from it. */
  cycleAnchor: timestamp("cycle_anchor", { withTimezone: true }),
  /** The credential agents on this source use. */
  secretId: uuid("secret_id").references(() => secrets.id, { onDelete: "set null" }),
  /** Position in the owner's ordered list of Claude subscriptions (1 = preferred). Null: not part of the list (BOS-383). */
  fallbackRank: integer("fallback_rank"),
  /** Subscription utilisation at which routine work is held (0.8–1, default 0.95). */
  quotaHoldAt: real("quota_hold_at").notNull().default(0.95),
  /** Whether extra usage may be spent, and for which work: pause (default), urgent, or all. */
  quotaOverage: quotaOverageMode("quota_overage").notNull().default("pause"),
  /** Window names (as the adapter reports them) that never trigger the hold. Empty means all of them can. */
  quotaDisabledWindows: jsonb("quota_disabled_windows").$type<string[]>().notNull().default([]),
  /** DR-099: whether companies may borrow what others don't use of their shares; false is "Keep it until the reset". */
  lendShares: boolean("lend_shares").notNull().default(true),
  /** The owner was told the current hold started; cleared when it lifts. */
  quotaHeldNotified: boolean("quota_held_notified").notNull().default(false),
  /** The owner was told credits are in use; cleared when overage stops. */
  quotaOverageNotified: boolean("quota_overage_notified").notNull().default(false),
  /**
   * BOS-3379, a Google subscription only: whether Google's agy tool on the runner last said it was signed in
   * ("signed_in", "signed_out" or "unknown"), and when. Null on every other source and before the first reading.
   * The sign-in itself stays in agy's own file on the runner; nothing of it is stored here.
   */
  signinState: text("signin_state"),
  signinCheckedAt: timestamp("signin_checked_at", { withTimezone: true }),
  /** BOS-4616, a Google subscription only: why no runner starts Google's agy; null while any signed-in runner does. */
  signinStopReason: text("signin_stop_reason"),
  /**
   * BOS-3701: the provider refused a run on this source for a usage limit. New wakes for its agents wait until this
   * time (the reset the provider gave), or, when it gave none, until the next probe (30 minutes, then doubling up to
   * 12 hours, BOS-4630). After it passes, the held wakes start spread out. Null: never used up, or a clean run since ended the hold.
   */
  usedUpUntil: timestamp("used_up_until", { withTimezone: true }),
  /** When the current used-up period began: one alert per source per period. Null once the hold has ended. */
  usedUpSince: timestamp("used_up_since", { withTimezone: true }),
  /** Whether usedUpUntil is the provider's own reset time (true) or the next probe time (false). */
  usedUpResetKnown: boolean("used_up_reset_known").notNull().default(false),
  /** The limit the refusal named, in words ("the weekly limit"). */
  usedUpWindow: text("used_up_window"),
  /**
   * BOS-4729: when this source's key or provider last changed to a different account. A run, quota event or refusal
   * that started before this belongs to the old account and must not write its readings or holds back.
   */
  accountChangedAt: timestamp("account_changed_at", { withTimezone: true }),
  createdAt: createdAt(),
  // BOS-3379: at most one Google source (Antigravity terms 6(c)). Not a partial unique index: the 'google' enum value can't be
  // named in the release that adds it (docs/10-migrations.md rule 5), so saves take funding.saveGoogle's lock instead.
});

/**
 * BOS-3485: a model's price as the provider publishes it, read by Boss Man (services/model-prices.ts), one row per
 * provider and model key (`priceKey` in packages/shared). Prices are US dollars per million tokens. Not company-owned:
 * a published price is the same for every company. `status`: "applied" (in use), "pending" (a lookup failed and will
 * be retried at `nextTryAt`), "failed" (every retry failed: the screens read "no price known" and the CEO was told).
 * `held*` is a newer price that moved by more than 2x and waits for the CEO; the applied price keeps being used.
 * A pending or failed row has no price yet (null prices).
 */
export const modelPrices = pgTable(
  "model_prices",
  {
    id: id(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    status: text("status").notNull().default("pending"),
    inputPerM: doublePrecision("input_per_m"),
    outputPerM: doublePrecision("output_per_m"),
    cacheReadPerM: doublePrecision("cache_read_per_m"),
    cacheWritePerM: doublePrecision("cache_write_per_m"),
    /** The address the price was read from, and what kind of source it is ("own page", "api" or "community catalogue"). */
    sourceUrl: text("source_url"),
    sourceKind: text("source_kind"),
    /** When this price was first read at its current value, and when it was last read at all (the daily refresh). */
    fetchedAt: timestamp("fetched_at", { withTimezone: true }),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    /** A price that moved by more than 2x, held for the CEO (null when nothing is held). */
    heldInputPerM: doublePrecision("held_input_per_m"),
    heldOutputPerM: doublePrecision("held_output_per_m"),
    heldCacheReadPerM: doublePrecision("held_cache_read_per_m"),
    heldCacheWritePerM: doublePrecision("held_cache_write_per_m"),
    heldSourceUrl: text("held_source_url"),
    heldAt: timestamp("held_at", { withTimezone: true }),
    heldProposalId: uuid("held_proposal_id"),
    /** When the CEO was told about the held figure; null while nobody has been, so the next daily read tries again. */
    heldToldAt: timestamp("held_told_at", { withTimezone: true }),
    /** A held price the CEO chose not to apply: the same figure is not held again by the next daily read. */
    rejectedInputPerM: doublePrecision("rejected_input_per_m"),
    rejectedOutputPerM: doublePrecision("rejected_output_per_m"),
    rejectedCacheReadPerM: doublePrecision("rejected_cache_read_per_m"),
    rejectedCacheWritePerM: doublePrecision("rejected_cache_write_per_m"),
    attempts: integer("attempts").notNull().default(0),
    nextTryAt: timestamp("next_try_at", { withTimezone: true }),
    failureToldAt: timestamp("failure_told_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("model_prices_provider_model").on(t.provider, t.model), index("model_prices_status_next_try").on(t.status, t.nextTryAt)],
);

/**
 * DR-099: the percentage of a subscription's weekly allowance the owner gave each company. No row means no share, so a
 * new company starts with none and a deleted company's share goes with it. services/funding-shares.ts keeps the total at
 * 100 or less.
 */
export const fundingShares = pgTable(
  "funding_shares",
  {
    fundingSourceId: uuid("funding_source_id")
      .notNull()
      .references(() => fundingSources.id, { onDelete: "cascade" }),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    percent: integer("percent").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.fundingSourceId, t.companyId] }),
    index("funding_shares_company_idx").on(t.companyId),
    check("funding_shares_percent", sql`${t.percent} between 0 and 100`),
  ],
);

export const costBasis = pgEnum("cost_basis", ["list_estimate", "billed"]);

export const costEvents = pgTable(
  "cost_events",
  {
    id: id(),
    runId: uuid("run_id").references(() => runs.id, { onDelete: "set null" }),
    fundingSourceId: uuid("funding_source_id").notNull().references(() => fundingSources.id, { onDelete: "cascade" }),
    /**
     * The company whose agent did the work. Null once that company is deleted (BOS-3869): the row is kept so money already
     * spent still counts against a shared funding source's limits; funding screens name it "Deleted company".
     */
    companyId: uuid("company_id").references(() => companies.id, { onDelete: "set null" }),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "set null" }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    /** What Boss Man itself spent on a call that is not an agent run (BOS-3334): "Wiki search embeddings", "Permission second opinion", and so on. Null for a run's cost. */
    caller: text("caller"),
    engagementId: uuid("engagement_id").references(() => engagements.id, { onDelete: "set null" }),
    /** Charge-back (R26): engagement work is charged to the requester's company and project. */
    chargedCompanyId: uuid("charged_company_id").references(() => companies.id, { onDelete: "set null" }),
    chargedProjectId: uuid("charged_project_id").references(() => projects.id, { onDelete: "set null" }),
    model: text("model"),
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    cacheReadTokens: integer("cache_read_tokens"),
    cacheWriteTokens: integer("cache_write_tokens"),
    costMicros: micros("cost_micros").notNull(),
    /**
     * The figure this row held before the BOS-3206 repair re-priced it from tokens; null on a row the repair never
     * touched. Copied by the same UPDATE that changes costMicros, so putting it back undoes the repair.
     */
    costMicrosRecorded: micros("cost_micros_recorded"),
    basis: costBasis("basis").notNull().default("list_estimate"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("cost_events_source_time").on(t.fundingSourceId, t.occurredAt),
    // BOS-3441: "runs wakes" adds up a window's cost per run; without this every such read scans the whole table.
    index("cost_events_run").on(t.runId).where(sql`${t.runId} is not null`),
  ],
);

/**
 * Subscription quota readings per (funding source, window). Pruned daily after 30 days (BOS-4164),
 * keeping the newest row per (funding_source_id, window) for quiet accounts; long-term weekly peaks
 * live in `funding_window_summaries`.
 */
export const quotaSamples = pgTable(
  "quota_samples",
  {
    id: id(),
    fundingSourceId: uuid("funding_source_id").notNull().references(() => fundingSources.id, { onDelete: "cascade" }),
    window: text("window").notNull(),
    utilization: real("utilization").notNull(),
    /**
     * The level this sample held before the BOS-3206 repair lowered it; null on a sample the repair never touched. A
     * marker rather than a plain old value so the repair can also tell it already ran (it lowers again otherwise).
     */
    utilizationRecorded: real("utilization_recorded"),
    resetsAt: timestamp("resets_at", { withTimezone: true }),
    status: text("status"),
    overageInUse: boolean("overage_in_use").notNull().default(false),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("quota_samples_source_window_time").on(t.fundingSourceId, t.window, t.observedAt)],
);

/**
 * BOS-4470: real clashes the trial merge found between a held ticket's branch and an approved ticket ahead of it in the
 * merge queue (trial-clash.ts). One row per open clash of a pair: a repeat test changes nothing, and a clean test or a
 * merge of either ticket sets cleared_at. Holds paths and ticket ids only, never file contents: at most 20 paths of 240
 * characters per row (TRIAL_MERGE_FILES_MAX, TRIAL_MERGE_PATH_MAX). Rows cleared over 90 days ago are deleted daily, and
 * the CEO is alerted once if the table passes 10 MB (branch-clashes.ts).
 */
export const branchClashes = pgTable(
  "branch_clashes",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    otherTicketId: uuid("other_ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    files: text("files").array().notNull(),
    foundAt: timestamp("found_at", { withTimezone: true }).notNull().defaultNow(),
    clearedAt: timestamp("cleared_at", { withTimezone: true }),
  },
  (t) => [index("branch_clashes_ticket").on(t.ticketId, t.clearedAt), index("branch_clashes_other").on(t.otherTicketId, t.clearedAt), index("branch_clashes_cleared").on(t.clearedAt)],
);

/**
 * One reading of Synthetic's own quota endpoint (BOS-239), per funding source. The newest row for a
 * source is the current reading; older ones are the trend inside a period and are pruned after 30 days.
 */
export const providerQuotaReadings = pgTable(
  "provider_quota_readings",
  {
    id: id(),
    fundingSourceId: uuid("funding_source_id").notNull().references(() => fundingSources.id, { onDelete: "cascade" }),
    /** The secret it was read with, so another account's reading is never shown (BOS-4715). Null when that key isn't known or was deleted: the row stays, so the next read sees the account changed and ends its hold. */
    secretId: uuid("secret_id").references(() => secrets.id, { onDelete: "set null" }),
    used: integer("used").notNull(),
    limit: integer("limit_limit").notNull(),
    renewsAt: timestamp("renews_at", { withTimezone: true }),
    /** When the reading was taken from Synthetic (not when it was read from this table). */
    takenAt: timestamp("taken_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("provider_quota_readings_source_time").on(t.fundingSourceId, t.takenAt)],
);

/**
 * The whole reading of a provider that reports this cycle's balance (BOS-4260, Ollama Cloud), stored with the
 * row so every figure the card shows survives a cached read and a restart. Null figures stay null rather than
 * becoming 0, and a real 0 stays 0.
 */
export type ProviderAccountReadingDetail = {
  remainingMicros: number | null;
  allowanceMicros: number | null;
  spentMicros: number | null;
  periodStart: string | null;
  periodEnd: string | null;
  purchasedMicros: number | null;
  windowSpentMicros: number | null;
  windowRequests: number | null;
};

/**
 * One read of a provider's own usage endpoint with the key from Secrets (BOS-3337), per funding source:
 * the newest row is the figure shown beside Boss Man's own count on the Funding card. The key is never
 * stored; only the provider's numbers are. Pruned after 30 days like Synthetic's readings.
 */
export const providerUsageReadings = pgTable(
  "provider_usage_readings",
  {
    id: id(),
    fundingSourceId: uuid("funding_source_id").notNull().references(() => fundingSources.id, { onDelete: "cascade" }),
    /** What the figure measures: "key" (one API key, all time) or "account" (whole account, all time or this cycle). */
    scope: text("scope").notNull(),
    usedMicros: bigint("used_micros", { mode: "number" }).notNull(),
    /** The key's spending limit, only when the provider reported one. */
    limitMicros: bigint("limit_micros", { mode: "number" }),
    /** BOS-4260: the full account reading (period, purchased credit, 7-day usage) on an "account" balance row; null on older rows. */
    detail: jsonb("detail").$type<ProviderAccountReadingDetail>(),
    /** When the reading was taken from the provider (not when it was read from this table). */
    takenAt: timestamp("taken_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("provider_usage_readings_source_time").on(t.fundingSourceId, t.takenAt)],
);

/**
 * The daily readback's result per funding source and UTC day (BOS-3545): Boss Man's own figure beside the provider's for
 * the same day, and whether they agree. The Funding card shows the newest; the mismatch card's closer reads it, so the
 * provider is called once a day, not on every sweep. `verdict` is "agree", "gap" or "unread" (no figure could be read
 * that day: no key, the call failed, the day not yet published). Removed with its source.
 *
 * Size: one row a day per source, 365 rows a year each, under 1 KB a row, so under 400 KB a year per source. Never pruned:
 * ten sources reach 40 MB only after ten years.
 */
export const fundingReadbacks = pgTable(
  "funding_readbacks",
  {
    id: id(),
    fundingSourceId: uuid("funding_source_id").notNull().references(() => fundingSources.id, { onDelete: "cascade" }),
    /** The UTC day compared, YYYY-MM-DD. */
    day: text("day").notNull(),
    verdict: text("verdict").notNull(),
    /** The two figures in plain words, as the card and the fault show them. */
    words: text("words").notNull(),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("funding_readbacks_source_day").on(t.fundingSourceId, t.day)],
);

/** A warning the owner already had about a provider's quota, so the same one isn't repeated (BOS-239). */
export const providerQuotaWarnings = pgTable(
  "provider_quota_warnings",
  {
    fundingSourceId: uuid("funding_source_id").notNull().references(() => fundingSources.id, { onDelete: "cascade" }),
    /** The period the warning is for, e.g. the renewal time, so a new period warns again. */
    period: text("period").notNull(),
    /** 80 or 100. */
    threshold: integer("threshold").notNull(),
    warnedAt: timestamp("warned_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.fundingSourceId, t.period, t.threshold] })],
);

/**
 * One row per funding source, usage window and reset: the highest use seen in that window and its limit.
 * Kept past the 30-day pruning of raw readings, for the "Last 8 weeks" fold on Settings → Funding.
 * `resets_at` is the reset that ends the window, rounded to the hour so a few seconds' jitter in
 * the reported time is one window.
 */
export const fundingWindowSummaries = pgTable(
  "funding_window_summaries",
  {
    fundingSourceId: uuid("funding_source_id").notNull().references(() => fundingSources.id, { onDelete: "cascade" }),
    window: text("window").notNull(),
    resetsAt: timestamp("resets_at", { withTimezone: true }).notNull(),
    /** Highest share used, 0 to 1 and over. */
    peakUtilization: real("peak_utilization").notNull(),
    /**
     * The peak this summary held before the BOS-3206 repair lowered it; null on a summary the repair never touched.
     * Kept so the lowering has an undo and a second run leaves it alone.
     */
    peakUtilizationRecorded: real("peak_utilization_recorded"),
    /** The provider's own limit when it states one (Synthetic); null for windows reported as a share only. */
    limitValue: integer("limit_value"),
  },
  (t) => [primaryKey({ columns: [t.fundingSourceId, t.window, t.resetsAt] })],
);

/** A stretch when new work was held because this source's usage limit was nearly used up. endedAt null: still held. */
export const fundingQuotaHolds = pgTable(
  "funding_quota_holds",
  {
    id: id(),
    fundingSourceId: uuid("funding_source_id").notNull().references(() => fundingSources.id, { onDelete: "cascade" }),
    window: text("window").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (t) => [index("funding_quota_holds_source_time").on(t.fundingSourceId, t.startedAt)],
);

/** "instance" covers every company (R53); its scope_id is the nil UUID. */
export const budgetScope = pgEnum("budget_scope", ["company", "project", "agent", "instance"]);
export const budgetWindow = pgEnum("budget_window", ["lifetime", "calendar_month", "billing_cycle", "rolling_days"]);
export const budgetOnLimit = pgEnum("budget_on_limit", ["ask", "pause"]);

export const budgetPolicies = pgTable("budget_policies", {
  id: id(),
  scopeKind: budgetScope("scope_kind").notNull(),
  scopeId: uuid("scope_id").notNull(),
  /** Null: counts spend from every funding source. */
  fundingSourceId: uuid("funding_source_id").references(() => fundingSources.id, { onDelete: "cascade" }),
  windowKind: budgetWindow("window_kind").notNull(),
  rollingDays: integer("rolling_days"),
  limitMicros: micros("limit_micros").notNull(),
  onLimit: budgetOnLimit("on_limit").notNull(),
  warnAt: real("warn_at").notNull().default(0.9),
  createdAt: createdAt(),
});

// ---------- Secrets, grants, deploy targets, policy ----------

export const secrets = pgTable("secrets", {
  id: id(),
  name: text("name").notNull().unique(),
  kind: text("kind").notNull(),
  /** base64(iv | tag | ciphertext) under a per-secret data key. */
  ciphertext: text("ciphertext").notNull(),
  /** The data key, wrapped by the master key: base64(iv | tag | ciphertext). */
  wrappedKey: text("wrapped_key").notNull(),
  masterKeyVersion: integer("master_key_version").notNull().default(1),
  hint: text("hint").notNull(),
  version: integer("version").notNull().default(1),
  /**
   * The day the token stops working, when its owner told Boss Man (BOS-2825). Null for a kind that doesn't
   * expire predictably and for every token saved before this column existed, so those get no reminder.
   */
  expiresAt: date("expires_at"),
  createdAt: createdAt(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const deployTargetKind = pgEnum("deploy_target_kind", ["ssh", "docker", "git"]);

export const deployTargets = pgTable("deploy_targets", {
  id: id(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  kind: deployTargetKind("kind").notNull(),
  endpoint: text("endpoint").notNull(),
  isProduction: boolean("is_production").notNull().default(false),
  rules: jsonb("rules").notNull().default({}),
  createdAt: createdAt(),
});

export const deployStatus = pgEnum("deploy_status", ["pending_approval", "approved", "rejected", "running", "succeeded", "failed"]);

/** A request to ship something to a deploy target (R14, R15). Production targets wait for the owner. */
export const deploys = pgTable("deploys", {
  id: id(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  targetId: uuid("target_id").notNull().references(() => deployTargets.id, { onDelete: "cascade" }),
  agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
  ticketId: uuid("ticket_id").references(() => tickets.id, { onDelete: "set null" }),
  /** What to ship: a git ref, image tag or release name. */
  ref: text("ref").notNull(),
  notes: text("notes"),
  status: deployStatus("status").notNull().default("pending_approval"),
  /** The run that carries the deploy out; only it receives the target's secrets. */
  runId: uuid("run_id").references(() => runs.id, { onDelete: "set null" }),
  outcome: text("outcome"),
  /** The full sha `ref` resolved to when the deploy was asked for (DR-033); null when it isn't a git ref or couldn't be read. */
  commit: text("commit"),
  /** The deploy tag (DR-033): the target's tag name, the remote's sha before and after the move, when, and how it went. */
  tagName: text("tag_name"),
  tagFrom: text("tag_from"),
  tagTo: text("tag_to"),
  tagAt: timestamp("tag_at", { withTimezone: true }),
  /** "pending", "moved", "unchanged", or "skipped: <why>" / "failed: <git's text>". Null: the target has no tag, or the deploy hasn't finished. */
  tagResult: text("tag_result"),
  /** BOS-2329: set when the owner asked to ship an earlier successful deploy's commit again; points at that deploy. Null for every ordinary deploy. */
  redeployOf: uuid("redeploy_of").references((): AnyPgColumn => deploys.id, { onDelete: "set null" }),
  createdAt: createdAt(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
});

export const secretGrants = pgTable(
  "secret_grants",
  {
    id: id(),
    secretId: uuid("secret_id").notNull().references(() => secrets.id, { onDelete: "cascade" }),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    /** The environment variable the runner sets, e.g. CLAUDE_CODE_OAUTH_TOKEN. */
    envName: text("env_name").notNull(),
    deployTargetId: uuid("deploy_target_id").references(() => deployTargets.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("secret_grants_company_env").on(t.companyId, t.envName)],
);

/** Limits a grant to these agents. A grant with no rows here goes to every agent in the company. */
export const secretGrantAgents = pgTable(
  "secret_grant_agents",
  {
    grantId: uuid("grant_id").notNull().references(() => secretGrants.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.grantId, t.agentId] })],
);

export const secretAccessLog = pgTable("secret_access_log", {
  id: id(),
  grantId: uuid("grant_id").references(() => secretGrants.id, { onDelete: "set null" }),
  secretId: uuid("secret_id").notNull(),
  companyId: uuid("company_id").notNull(),
  runId: uuid("run_id"),
  purpose: text("purpose").notNull(),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
});

export const policyOutcome = pgEnum("policy_outcome", ["allow", "ceo", "owner", "deny"]);

export const policyRules = pgTable("policy_rules", {
  id: id(),
  /** Null: applies to every company. */
  companyId: uuid("company_id").references(() => companies.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  trigger: text("trigger").notNull(),
  condition: jsonb("condition").notNull().default({}),
  outcome: policyOutcome("outcome").notNull(),
  position: integer("position").notNull().default(0),
  /** Who made the rule, when and from which card (BOS-294). Null on rules made before these were recorded. */
  createdAt: timestamp("created_at", { withTimezone: true }),
  createdBy: text("created_by"),
  sourceDecisionId: uuid("source_decision_id").references(() => decisions.id, { onDelete: "set null" }),
  /** BOS-2188: when a timed allow stops matching. Null = never expires (every rule made before this existed). */
  expiresAt: timestamp("expires_at", { withTimezone: true }),
});

// ---------- Loop guards (R49, R50) ----------

/** Every review verdict on a ticket, so repeated findings and endless rounds can be spotted. */
export const ticketReviews = pgTable("ticket_reviews", {
  id: id(),
  ticketId: uuid("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
  reviewer: text("reviewer").notNull(),
  verdict: text("verdict").notNull(),
  comments: jsonb("comments").notNull().default([]),
  /** One per comment: path plus normalised text, to recognise the same finding again. */
  fingerprints: jsonb("fingerprints").notNull().default([]),
  createdAt: createdAt(),
});

/**
 * One required review of a ticket in one round (a round is one trip into review). Parallel by
 * default; a higher seq waits until every lower seq has approved or been overruled.
 */
export const reviewRequests = pgTable(
  "review_requests",
  {
    id: id(),
    ticketId: uuid("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    /** "code" (the tier's reviewer) or an extra kind. */
    kind: text("kind").notNull(),
    reviewerAgentId: uuid("reviewer_agent_id").references(() => agents.id, { onDelete: "set null" }),
    round: integer("round").notNull(),
    seq: integer("seq").notNull().default(0),
    /** pending, approved, changes_requested, overruled, or skipped (never ran because an earlier review failed). */
    status: text("status").notNull().default("pending"),
    notes: text("notes"),
    comments: jsonb("comments").notNull().default([]),
    overruledByAgentId: uuid("overruled_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    overruleReason: text("overrule_reason"),
    /** The branch head the verdict was given on (BOS-1173), so a return to review on that same head keeps the pass. Null when the runner couldn't say, and on rows from before. */
    head: text("head"),
    /** The branch head this reviewer's last `review diff` served (BOS-1567). Submit refuses an approval if the branch moved since, so the stamped head is one the reviewer read. Null: no diff read yet, or rows from before. */
    readHead: text("read_head"),
    /** BOS-4661: hand-written files the reviewer's last `review diff` showed were cut or left out. Null: no diff read recorded, or a row from before this column. */
    readOmitted: jsonb("read_omitted").$type<string[]>(),
    createdAt: createdAt(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("review_requests_slot").on(t.ticketId, t.round, t.kind),
    // BOS-3441: the run-end reading looks up "did this reviewer decide a review since the run started".
    index("review_requests_reviewer_decided").on(t.reviewerAgentId, t.decidedAt),
  ],
);

/**
 * BOS-4656: the base, head and diff-text hash a reviewer run's first `review diff` page read, so every later page
 * (offset or path) is guaranteed to come from that exact diff. The runner includes uncommitted files, so the text can
 * change while base and head do not; diffHash catches that too. If the diff changed, the branch moved, the base can no
 * longer be read, or another run replaced the pin, the page is refused and the reviewer starts again from page 1,
 * which replaces this row. staleBase keeps BOS-2986's warning on later pages.
 */
export const reviewDiffPins = pgTable(
  "review_diff_pins",
  {
    id: id(),
    ticketId: uuid("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    reviewerAgentId: uuid("reviewer_agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    runId: uuid("run_id").notNull(),
    baseCommit: text("base_commit").notNull(),
    head: text("head").notNull(),
    diffHash: text("diff_hash").notNull(),
    staleBase: text("stale_base"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("review_diff_pins_slot").on(t.ticketId, t.reviewerAgentId)],
);

/**
 * A reviewer's "passed, but hold the merge" (BOS-808). The review itself stays approved; nothing merges while a hold
 * is open. Kept apart from ticket_dependencies so a held ticket is never shown as "Blocked by" nor released by the
 * blocker sweep. One open hold per ticket.
 */
export const reviewHolds = pgTable(
  "review_holds",
  {
    id: id(),
    ticketId: uuid("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    /** The reviewer's slot that carried the pass, so a cancel can put it back to pending. */
    reviewRequestId: uuid("review_request_id").references(() => reviewRequests.id, { onDelete: "set null" }),
    reviewerAgentId: uuid("reviewer_agent_id").references(() => agents.id, { onDelete: "set null" }),
    reason: text("reason").notNull(),
    /** The date the hold ends, if it has one. */
    releaseAt: timestamp("release_at", { withTimezone: true }),
    /** open, released (merge went on) or cancelled (the pass was withdrawn). */
    status: text("status").notNull().default("open"),
    closedBy: text("closed_by"),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    /** When the reviewer was woken to re-check, once every wait had closed. */
    wokenAt: timestamp("woken_at", { withTimezone: true }),
    /** BOS-2870: the holder was woken a second time, an hour after the first, because the hold was still open. */
    remindedAt: timestamp("reminded_at", { withTimezone: true }),
    /** BOS-2870: two hours after the first wake the hold was still open, so a card went up (to the CEO, or the owner when the CEO holds it). */
    escalatedAt: timestamp("escalated_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("review_holds_one_open").on(t.ticketId).where(sql`${t.status} = 'open'`), index("review_holds_ticket").on(t.ticketId)],
);

/** What a hold waits on: one ticket or one decision per row. */
export const reviewHoldWaits = pgTable(
  "review_hold_waits",
  {
    id: id(),
    holdId: uuid("hold_id").notNull().references(() => reviewHolds.id, { onDelete: "cascade" }),
    blockerTicketId: uuid("blocker_ticket_id").references(() => tickets.id, { onDelete: "cascade" }),
    blockerDecisionId: uuid("blocker_decision_id").references(() => decisions.id, { onDelete: "cascade" }),
  },
  (t) => [check("review_hold_waits_one_blocker", sql`num_nonnulls(${t.blockerTicketId}, ${t.blockerDecisionId}) = 1`), index("review_hold_waits_hold").on(t.holdId)],
);

/**
 * One row per ticket state change, written by the same database trigger that keeps state_changed_at,
 * so every write path counts (docs/19-workflow-retros.md).
 */
// shortcut: history starts at deploy; older tickets have only the activity log. Upgrade if a retro needs them.
export const ticketTransitions = pgTable(
  "ticket_transitions",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    /** Null for the first state of a new ticket. */
    fromState: text("from_state"),
    toState: text("to_state").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("ticket_transitions_company_at").on(t.companyId, t.at), index("ticket_transitions_ticket_at").on(t.ticketId, t.at)],
);

/** One row per CI or verify result on a commit; tickets.pull_request_ci keeps only the latest CI result. */
export const checkResults = pgTable(
  "check_results",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    sha: text("sha"),
    /** ci, verify or deep_verify. */
    kind: text("kind").notNull(),
    passed: boolean("passed").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    detail: text("detail"),
  },
  (t) => [index("check_results_ticket_at").on(t.ticketId, t.at), index("check_results_company_at").on(t.companyId, t.at)],
);

/**
 * A check worker (DR-060, BOS-1435): a runner image started with BOSSMAN_ROLE=check-worker on any Docker host, which takes
 * check jobs when the company runner's slots are full. Deliberately not a `runners` row: a runner holds secrets, merges and
 * agent runs, and runners.company_id is unique. A worker's token opens only /api/check-worker/connect, which carries check
 * messages and nothing else. Its slots are shared across every company it may serve.
 */
export const checkWorkers = pgTable("check_workers", {
  id: id(),
  name: text("name").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  /** The companies whose checks it may run; empty means none. */
  companyIds: jsonb("company_ids").$type<string[]>().notNull().default([]),
  /** The owner's slot count for this machine (1 to MAX_CHECK_SLOTS); the worker's own reported count can only lower it. */
  slots: integer("slots").notNull().default(1),
  /** BOS-1602: what kinds of check this machine takes: "both", "merge" (merge checks only) or "checks" (pre-review checks only). */
  takes: text("takes").notNull().default("both"),
  /** BOS-1602: how many of its slots only ever run merge checks (with takes "both"); 0 = none kept. */
  mergeKept: integer("merge_kept").notNull().default(0),
  /** Per-check caps for this host, sent with each job (BOSSMAN_CHECK_THREADS / BOSSMAN_CHECK_MEMORY_MB); null leaves the image default. */
  checkThreads: integer("check_threads"),
  checkMemoryMb: integer("check_memory_mb"),
  enabled: boolean("enabled").notNull().default(true),
  /** From the worker's last hello. Shown to the owner; a job goes to it when its toolchain matches the runner's (BOS-1570), or, for an image that reports none, when imageCommit equals the runner's (DR-042). */
  imageCommit: text("image_commit"),
  /** The tools it checks with and their fingerprint (BOS-1570), from its last hello. */
  toolchain: jsonb("toolchain").$type<{ fingerprint: string; tools: Record<string, string> }>(),
  imageVersion: text("image_version"),
  reportedSlots: integer("reported_slots"),
  /** BOS-2217: the memory the machine reports it has for checks, in MB (its container limit, or the host's memory when unlimited); null from an older worker. */
  reportedMemoryMb: integer("reported_memory_mb"),
  features: jsonb("features").$type<string[]>(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
  createdAt: createdAt(),
});

/**
 * The server-owned check queue (DR-003, BOS-316). One row per requested check; the runner runs it in a process it owns,
 * outside any agent session. kind: merge (the gate's one full check) or pre_review (an author's or reviewer's quick or full check).
 * state: queued, running, passed, failed, stuck (with a reason), cancelled (with a reason). A job never leaves the queue without a reason.
 */
export const checkJobs = pgTable(
  "check_jobs",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    /** quick or full: how wide the check is. A passed full check satisfies a quick request on the same tree. */
    scope: text("scope").notNull().default("full"),
    commit: text("commit").notNull(),
    tree: text("tree").notNull(),
    /** BOS-4943: the merge-queue base commit (prep.targetSha, HEAD^1 of the prepared merge commit) for merge jobs built by prepare(); null for pre-review jobs, lifted pre-review jobs, and older rows. */
    mergeBase: text("merge_base"),
    /** BOS-4943: the git tree of mergeBase when stacked on a merge-queue member (train.treeOf(base)); null on main (where main's commit SHA is already stable) or for un-narrowed jobs, so restart rebuilds of identical code still reuse the job. */
    mergeBaseTree: text("merge_base_tree"),
    state: text("state").notNull().default("queued"),
    /** 0 urgent, 1 normal (see check-gate.ts checkPriority); lower goes first within a kind. */
    priority: integer("priority").notNull().default(1),
    /** True for a ticket that fixes a red main: it goes before every other job while main is red. */
    fixesMain: boolean("fixes_main").notNull().default(false),
    /** BOS-1384: when the owner (or the CEO) moved this merge to the front; the latest move is served first, below a fix for main. */
    frontAt: timestamp("front_at", { withTimezone: true }),
    /** Who moved it, by name, for the reason shown beside the place. */
    frontBy: text("front_by"),
    /** The agent to wake with the result. */
    requestedBy: uuid("requested_by").references(() => agents.id, { onDelete: "set null" }),
    runnerId: uuid("runner_id").references(() => runners.id, { onDelete: "set null" }),
    /** BOS-1435: the check worker a running job was sent to (runner_id is then null); null for a runner's job. */
    workerId: uuid("worker_id").references(() => checkWorkers.id, { onDelete: "set null" }),
    command: text("command"),
    exitCode: integer("exit_code"),
    /** Why the job is stuck or cancelled, or how it ended. Set whenever the state is stuck or cancelled. */
    reason: text("reason"),
    logTail: text("log_tail"),
    /** BOS-1923: how many slots (this machine's) were busy when the job started, itself not counted; null for a job from before. */
    busyAtStart: integer("busy_at_start"),
    /** BOS-1923: each step's seconds as JSON [{name, seconds}], read from the output on the machine; emptied after FULL_LOG_RETENTION_DAYS. */
    stages: text("stages"),
    /** BOS-4026: each squeezed test file's outcome as JSON [{file, result}], read from SQUEEZE lines on the machine; emptied after FULL_LOG_RETENTION_DAYS. */
    squeeze: text("squeeze"),
    /** BOS-1923: true once the full check (check-all) ran after the quick one; null when the machine didn't say. */
    ranFull: boolean("ran_full"),
    /** BOS-2218: the machine an out-of-memory retry must not start on while another machine is up: "runner" or a check worker's id. Null for every other job. */
    avoidMachine: text("avoid_machine"),
    /** The job's place in the check queue: BOS-1328 may carry an earlier merge job's time so a re-queued merge keeps its place. */
    queuedAt: timestamp("queued_at", { withTimezone: true }).notNull().defaultNow(),
    /** BOS-4327: when this row was actually enqueued (fresh on every new job), so queue-growth does not count earlier runs kept in queuedAt. */
    enqueuedAt: timestamp("enqueued_at", { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    lastOutputAt: timestamp("last_output_at", { withTimezone: true }),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (t) => [
    index("check_jobs_state_queued").on(t.state, t.queuedAt),
    index("check_jobs_ticket").on(t.ticketId, t.queuedAt),
    index("check_jobs_project_tree").on(t.projectId, t.tree),
    index("check_jobs_worker_state").on(t.workerId, t.state),
    // BOS-3441: the run-end reading looks up "did this agent request a check since the run started".
    index("check_jobs_requester_queued").on(t.requestedBy, t.queuedAt),
  ],
);

/**
 * The whole log of a failed check job (BOS-1228), cut to FULL_LOG_MAX and redacted before it is stored. Kept apart from
 * check_jobs so the queue rows stay small; deleted after FULL_LOG_RETENTION_DAYS (the check sweep) or with the job.
 */
export const checkJobLogs = pgTable(
  "check_job_logs",
  {
    jobId: uuid("job_id").primaryKey().references(() => checkJobs.id, { onDelete: "cascade" }),
    log: text("log").notNull(),
    chars: integer("chars").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("check_job_logs_created").on(t.createdAt)],
);

/** A workflow retro (docs/19-workflow-retros.md part 2): the period it looked at and, once the agent saves them, its ranked findings. */
export const retros = pgTable(
  "retros",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    /** The period: from the last retro's end (or the company's start) to when this one started. */
    since: timestamp("since", { withTimezone: true }).notNull(),
    until: timestamp("until", { withTimezone: true }).notNull(),
    doneCount: integer("done_count").notNull(),
    /** Null until save_retro; then the ranked list of findings. */
    findings: jsonb("findings").$type<RetroFinding[]>(),
    savedAt: timestamp("saved_at", { withTimezone: true }),
  },
  (t) => [index("retros_company_started").on(t.companyId, t.startedAt)],
);

/** One proposed change to how the team works, from a retro (part 3). Part 4 adds the kept and reverted statuses. */
export const workflowChanges = pgTable(
  "workflow_changes",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    retroId: uuid("retro_id").notNull().references(() => retros.id, { onDelete: "cascade" }),
    /** One of WORKFLOW_LEVERS. */
    lever: text("lever").notNull(),
    targetAgentId: uuid("target_agent_id").references(() => agents.id, { onDelete: "set null" }),
    targetRole: text("target_role"),
    summary: text("summary").notNull(),
    /** What the setting was when proposed, so Revert can put it back; and what Apply sets. */
    before: jsonb("before"),
    after: jsonb("after"),
    /** One of WORKFLOW_METRICS, the scope it is measured over ({role} | {agentId} | {from, to, kind}) and its value when proposed. */
    metric: text("metric").notNull(),
    metricScope: jsonb("metric_scope").notNull().default({}),
    baseline: real("baseline"),
    /** Ticket ids. */
    evidence: jsonb("evidence").$type<string[]>().notNull().default([]),
    approver: text("approver").$type<"ceo" | "owner">().notNull(),
    decisionId: uuid("decision_id").references(() => decisions.id, { onDelete: "set null" }),
    /** Why the decision went the way it did, and the wiki page (optionally a section, slug#Heading) that explains it (BOS-216). */
    reason: text("reason"),
    reasonLink: text("reason_link"),
    /** Who applied or skipped it. Older changes have none. */
    decidedBy: text("decided_by").$type<"ceo" | "owner">(),
    status: text("status").$type<"proposed" | "applied" | "skipped" | "kept" | "reverted">().notNull().default("proposed"),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
    checkDueAt: timestamp("check_due_at", { withTimezone: true }),
    /** Part 4: what the check measured (value, when, how many relevant tickets or handoffs, whether the 30-day cap raised it) and the Keep / Revert decision. */
    result: jsonb("result").$type<{ value: number | null; measuredAt: string; sample: number; capped: boolean }>(),
    checkDecisionId: uuid("check_decision_id").references(() => decisions.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("workflow_changes_company").on(t.companyId, t.createdAt), index("workflow_changes_retro").on(t.retroId)],
);

/** Normalised failures (run errors, failed checks), to spot an agent going round in circles. */
export const failureSignatures = pgTable(
  "failure_signatures",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id").references(() => tickets.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    signature: text("signature").notNull(),
    sample: text("sample").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("failure_signatures_lookup").on(t.ticketId, t.signature, t.createdAt),
    index("failure_signatures_company_recent").on(t.companyId, t.createdAt),
  ],
);

/**
 * BOS-3671: check failures whose cause an agent found, so the next ticket that fails the same way is told the cause and fix on
 * its bounce ("Seen before"). The signature is the failed step and what failed there (known-failure-signature.ts). At most 500 per
 * company; a row not matched in 90 days is dropped.
 */
export const knownFailures = pgTable(
  "known_failures",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    signature: text("signature").notNull(),
    cause: text("cause").notNull(),
    fix: text("fix").notNull(),
    /** The ticket whose failure was diagnosed. */
    foundTicketId: uuid("found_ticket_id").references(() => tickets.id, { onDelete: "set null" }),
    recordedByAgentId: uuid("recorded_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    /** When a failed check last matched it (or when it was recorded): the 90-day drop and the 500-row cap go by this. */
    lastMatchedAt: timestamp("last_matched_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("known_failures_signature").on(t.companyId, t.signature), index("known_failures_last_matched").on(t.companyId, t.lastMatchedAt)],
);

/** Agent-to-agent nudges (R86), kept for the pair rate limit and ping-pong detection. */
export const nudges = pgTable(
  "nudges",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    fromAgentId: uuid("from_agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    toAgentId: uuid("to_agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id").references(() => tickets.id, { onDelete: "cascade" }),
    /** What was said, for the owner's alert when two agents loop. */
    why: text("why"),
    /** The wake this nudge delivered. Its run says who nudged and why (BOS-118). */
    wakeId: uuid("wake_id").references(() => wakes.id, { onDelete: "set null" }),
    /** Dropped as a ping-pong: not delivered, and not counted again. */
    dropped: boolean("dropped").notNull().default(false),
    createdAt: createdAt(),
  },
  // A run's origin asks which nudge delivered its wake (BOS-407).
  (t) => [index("nudges_pair").on(t.fromAgentId, t.toAgentId, t.createdAt), index("nudges_wake").on(t.wakeId)],
);

// ---------- Notifications (R44) ----------

export const notifyLevel = pgEnum("notify_level", ["note", "flag", "page", "ask"]);

/** What the owner is told, at what level, and where the evidence is. */
export const notifications = pgTable(
  "notifications",
  {
    id: id(),
    companyId: uuid("company_id").references(() => companies.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    /** The level asked for, and the level it was delivered at after quiet hours and caps. */
    requested: notifyLevel("requested").notNull(),
    level: notifyLevel("level").notNull(),
    demotedBy: text("demoted_by"),
    title: text("title").notNull(),
    body: text("body"),
    /** Where the evidence is, as a link in the app, e.g. #/runs/<id>. */
    link: text("link").notNull(),
    /** A decision this tells the owner about; one notification per decision. */
    decisionId: uuid("decision_id").unique().references(() => decisions.id, { onDelete: "cascade" }),
    pushedAt: timestamp("pushed_at", { withTimezone: true }),
    /** BOS-3724: when the latest phone-push attempt was made (accepted or refused), so health and weekly figures read the latest attempt on a reused row. */
    pushAttemptedAt: timestamp("push_attempted_at", { withTimezone: true }),
    pushError: text("push_error"),
    /** Why this one counted as urgent enough for the phone (BOS-1097); null when it never pushed. */
    pushReason: text("push_reason"),
    /** When the push was cleared from the phone after its card settled (BOS-1097). */
    pushClearedAt: timestamp("push_cleared_at", { withTimezone: true }),
    /** Why a clear did not happen, e.g. the ntfy server is too old to clear (BOS-1097). */
    pushClearNote: text("push_clear_note"),
    readAt: timestamp("read_at", { withTimezone: true }),
    /** BOS-3724: how many times Boss Man reminded the owner of this open card. A reminder updates this row instead of adding a flag. */
    remindedCount: integer("reminded_count").notNull().default(0),
    remindedAt: timestamp("reminded_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("notifications_agent_time").on(t.agentId, t.createdAt),
    index("notifications_time").on(t.createdAt),
    index("notifications_surfaced_time").on(sql`coalesce(${t.remindedAt}, ${t.createdAt})`),
    // Every /api/notifications GET marks the unread ones for settled decisions (BOS-407).
    index("notifications_unread_decision").on(t.decisionId).where(sql`${t.readAt} is null`),
  ],
);

/**
 * Other places to send alerts (BOS-2199): a Slack, Discord or plain webhook address. The address is a secret
 * (`secretId`, encrypted in the secrets store); nothing here holds it. Off until the owner adds one.
 */
export const alertDestinations = pgTable("alert_destinations", {
  id: id(),
  type: text("type").notNull(),
  name: text("name").notNull(),
  secretId: uuid("secret_id").references(() => secrets.id, { onDelete: "set null" }),
  /** Which alert kinds go here: decision_waiting, merge_stuck, spend_alert, run_failed, daily_summary. */
  kinds: jsonb("kinds").$type<string[]>().notNull(),
  /** The owner ticked "this is on my own network": private addresses are allowed. */
  allowPrivate: boolean("allow_private").notNull().default(false),
  enabled: boolean("enabled").notNull().default(true),
  /** The newest failure as the owner reads it ("404", "timed out"): never the address. */
  lastFailureNote: text("last_failure_note"),
  lastFailedAt: timestamp("last_failed_at", { withTimezone: true }),
  /** When the unbroken run of failures began; cleared by a success. Three days switches the destination off. */
  failingSince: timestamp("failing_since", { withTimezone: true }),
  createdAt: createdAt(),
});

/** One retry per failed send, a minute later; durable so a restart doesn't lose it (BOS-2199). */
export const alertRetries = pgTable("alert_retries", {
  id: id(),
  destinationId: uuid("destination_id").notNull().references(() => alertDestinations.id, { onDelete: "cascade" }),
  payload: jsonb("payload").notNull(),
  dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
});

/**
 * Single-use links behind a phone push's Approve button (BOS-243). Only the SHA-256 of the token is
 * kept; the token itself lives only in the push. `decisionRev` pins the card as it was when the push
 * went out, so a rewritten card refuses the tap. At most one live token per decision.
 */
export const approveTokens = pgTable(
  "approve_tokens",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    decisionId: uuid("decision_id").notNull().references(() => decisions.id, { onDelete: "cascade" }),
    /** The option a tap submits: the card's recommended option when the push went out, never anything else. */
    answer: text("answer").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    decisionRev: text("decision_rev").notNull(),
    createdAt: createdAt(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    usedAt: timestamp("used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("approve_tokens_live").on(t.decisionId).where(sql`${t.usedAt} is null and ${t.revokedAt} is null`), index("approve_tokens_company_expires").on(t.companyId, t.expiresAt)],
);

/** Taps on the phone Approve endpoint, for its rate limit (BOS-243). Kept a day. */
export const phoneActionHits = pgTable(
  "phone_action_hits",
  {
    id: id(),
    ip: text("ip").notNull(),
    companyId: uuid("company_id").references(() => companies.id, { onDelete: "cascade" }),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("phone_action_hits_ip_at").on(t.ip, t.at), index("phone_action_hits_company_at").on(t.companyId, t.at)],
);

/**
 * CEO continuity (v1.1). A CEO works in chapters: one long agent session with a directive
 * frozen at the start, so prompt caching holds. A chapter closes at 70% context, after 7
 * days, or when the owner asks; the CEO writes a handoff that opens the next one.
 */
export const ceoChapters = pgTable(
  "ceo_chapters",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    number: integer("number").notNull(),
    /** Frozen for the chapter: identity, mission, objectives and how to work. */
    directive: text("directive").notNull(),
    /** The previous chapter's handoff, given at the start of this one. */
    handoffIn: text("handoff_in"),
    acpSessionId: text("acp_session_id"),
    contextUsed: integer("context_used"),
    contextSize: integer("context_size"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    /** The owner asked for a new chapter; it closes at the CEO's next run. */
    rollRequestedAt: timestamp("roll_requested_at", { withTimezone: true }),
    /** Set while the closing run writes its handoff. */
    closingRunId: uuid("closing_run_id"),
    endReason: text("end_reason"),
    /** For the next chapter: written by the CEO, or put together by Boss Man if it didn't. */
    handoff: text("handoff"),
    handoffBy: text("handoff_by"),
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("ceo_chapters_agent_number").on(t.agentId, t.number),
    uniqueIndex("ceo_chapters_one_open").on(t.agentId).where(sql`${t.endedAt} is null`),
  ],
);

export const chatRole = pgEnum("chat_role", ["owner", "assistant", "system"]);

/** The owner chat (v1.1): plain language in, tickets and links on the board out. */
export const ownerChatMessages = pgTable(
  "owner_chat_messages",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    /** Whose conversation it is in (R70): the CEO, or any agent the owner messages directly. */
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "cascade" }),
    role: chatRole("role").notNull(),
    text: text("text").notNull(),
    /** The run that answered (assistant) or was asked (owner). */
    runId: uuid("run_id").references(() => runs.id, { onDelete: "set null" }),
    /** BOS-2555: the information-request card this system line reports the result of, so each card gets one line. */
    infoAskCardId: uuid("info_ask_card_id"),
    /**
     * BOS-3866: when the chat-push sweep has dealt with this message. Null on a new message the owner might
     * need to hear about; set once it was pushed, or found to be a reply to an owner message so no push was due.
     */
    pushHandledAt: timestamp("push_handled_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("owner_chat_company_time").on(t.companyId, t.createdAt),
    index("owner_chat_agent_time").on(t.agentId, t.createdAt),
    // BOS-3441: the run-end reading looks up "did this run answer in the chat" by run id.
    index("owner_chat_run").on(t.runId).where(sql`${t.runId} is not null`),
  ],
);

/**
 * The Thinking trace shown above one agent reply (BOS-1368): the steps it took, in order, and the
 * header numbers. Set once when the reply is saved, so a stored trace never grows; a reply with no
 * steps has no row. Only the owner's chat reads it, and text was redacted and clipped before it was
 * kept here.
 */
export const ownerChatTraces = pgTable(
  "owner_chat_traces",
  {
    messageId: uuid("message_id")
      .primaryKey()
      .references(() => ownerChatMessages.id, { onDelete: "cascade" }),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "cascade" }),
    runId: uuid("run_id").references(() => runs.id, { onDelete: "set null" }),
    trace: jsonb("trace").$type<TraceBody>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("owner_chat_traces_created").on(t.createdAt)],
);

/**
 * An agent's lasting notes (BOS-85): corrections and preferences the owner gave in chat, shown
 * in every later chat and run. Kept apart from the owner's standing instructions. Only the CEO
 * writes them for now; keyed by agent so others can later.
 */
export const agentNotes = pgTable(
  "agent_notes",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    text: text("text").notNull(),
    /** What the owner said, quoted; for an accepted request, the requester's reason. */
    why: text("why").notNull(),
    /** Where it came from: `chat` (saved from the owner chat), `ticket` (saved in a run from the owner's message on `ticketId`, BOS-95), `owner` (Agents page) or `request` (another agent asked, the CEO accepted). */
    source: text("source").notNull(),
    /** For `request`: who asked, and on which ticket; for `ticket`, the ticket the owner wrote on. */
    requestedByAgentId: uuid("requested_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    ticketId: uuid("ticket_id").references(() => tickets.id, { onDelete: "set null" }),
    runId: uuid("run_id").references(() => runs.id, { onDelete: "set null" }),
    /** Optional day (YYYY-MM-DD) after which the note shows "review due" (BOS-1170). */
    reviewBy: date("review_by", { mode: "string" }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("agent_notes_agent").on(t.agentId, t.createdAt)],
);

export const noteRequestStatus = pgEnum("note_request_status", ["pending", "accepted", "declined"]);

/** Another agent asking the CEO to keep a note (BOS-85): only the CEO's accept writes one. */
export const noteRequests = pgTable(
  "note_requests",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    /** The CEO it's for. */
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    requestedByAgentId: uuid("requested_by_agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    text: text("text").notNull(),
    why: text("why").notNull(),
    status: noteRequestStatus("status").notNull().default("pending"),
    declineReason: text("decline_reason"),
    noteId: uuid("note_id").references(() => agentNotes.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (t) => [index("note_requests_agent_status").on(t.agentId, t.status), index("note_requests_requester_time").on(t.requestedByAgentId, t.createdAt)],
);

/** What the PA did with each owner question (R87): posted, or escalated to the CEO with why; the CEO may mark it right or wrong. */
export const paAnswers = pgTable(
  "pa_answers",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    chatMessageId: uuid("chat_message_id").notNull().references(() => ownerChatMessages.id, { onDelete: "cascade" }),
    question: text("question").notNull(),
    reply: text("reply"),
    cites: jsonb("cites").$type<Array<{ kind: "ticket" | "decision" | "run"; id: string }>>().notNull().default([]),
    /** "posted" or "escalated:<reason>". */
    outcome: text("outcome").notNull(),
    /** Picked for the CEO's audit list. */
    sampled: boolean("sampled").notNull().default(false),
    /** The copy of an escalated question in the CEO's chat, and when its answer was passed back. */
    ceoMessageId: uuid("ceo_message_id").references(() => ownerChatMessages.id, { onDelete: "set null" }),
    ceoRepliedAt: timestamp("ceo_replied_at", { withTimezone: true }),
    verdict: text("verdict"),
    verdictNote: text("verdict_note"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("pa_answers_one_per_message").on(t.chatMessageId), index("pa_answers_company_time").on(t.companyId, t.createdAt)],
);

export const ticketMessageAuthor = pgEnum("ticket_message_author", ["owner", "agent", "system"]);

/** A ticket's conversation (R65): the owner and the agents working it talk on the ticket. */
export const ticketMessages = pgTable(
  "ticket_messages",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    author: ticketMessageAuthor("author").notNull(),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    /** The run that wrote it (agent), or that it was sent into or woke (owner). */
    runId: uuid("run_id").references(() => runs.id, { onDelete: "set null" }),
    text: text("text").notNull(),
    /** How an owner message reached an agent: into a live run, as a new run, or not yet. */
    delivery: text("delivery"),
    createdAt: createdAt(),
  },
  (t) => [
    index("ticket_messages_ticket_time").on(t.ticketId, t.createdAt),
    // BOS-3441: the run-end reading looks up "did this run reply" by run id.
    index("ticket_messages_run").on(t.runId).where(sql`${t.runId} is not null`),
  ],
);

/**
 * An owner message on a ticket that is waiting for an answer (BOS-425). One row per message; it
 * stays open until an agent replies on the ticket, the owner's message needs no reply, or the
 * CEO has answered on the target's behalf. `state` is what the ticket shows under the message.
 */
export const ownerReplies = pgTable(
  "owner_replies",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    messageId: uuid("message_id").notNull().references(() => ticketMessages.id, { onDelete: "cascade" }),
    /** Who the owner wrote to: the agent working the ticket, or the one they picked. */
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    /** How it reached them: "delivered" into a live run or woken now, or "queued" behind their other work. */
    state: text("state").notNull(),
    /** The run it went into, if any. */
    runId: uuid("run_id").references(() => runs.id, { onDelete: "set null" }),
    /** Reminders sent so far: 1 the top-priority one after a run ended without a reply, then the 5 and 10 minute ones. */
    reminders: integer("reminders").notNull().default(0),
    /** Set when it is not the target but a stand-in who answered, or who was asked to (the CEO, or the Scrum Master). */
    standInAgentId: uuid("stand_in_agent_id").references(() => agents.id, { onDelete: "set null" }),
    /** The CEO/SM alert raised at 10 minutes, if any (BOS-425). */
    alertDecisionId: uuid("alert_decision_id").references(() => decisions.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    /** Set when an agent replied on the ticket (the message is answered), or the CEO answered for the target. */
    clearedAt: timestamp("cleared_at", { withTimezone: true }),
    clearedBy: text("cleared_by"),
  },
  (t) => [index("owner_replies_open").on(t.companyId, t.clearedAt, t.createdAt)],
);

// ---------- Feature requests ----------

export const featureStatus = pgEnum("feature_status", ["idea", "considering", "planned", "in_progress", "released", "declined"]);
export const importance = pgEnum("importance", ["nice_to_have", "important", "critical"]);
export const noteSource = pgEnum("note_source", ["owner", "chat", "agent", "portal", "email", "import"]);
export const noteState = pgEnum("note_state", ["unprocessed", "processed", "archived"]);

/** Per company: how features are prioritised, whether the CEO triages feedback, and the portal. */
export const feedbackSettings = pgTable("feedback_settings", {
  companyId: uuid("company_id").primaryKey().references(() => companies.id, { onDelete: "cascade" }),
  /** How much demand counts against the criteria, 0 to 10. */
  demandWeight: integer("demand_weight").notNull().default(3),
  ceoTriage: boolean("ceo_triage").notNull().default(false),
  portalEnabled: boolean("portal_enabled").notNull().default(false),
  /** The secret part of the portal's link. Rotating it ends the old link. */
  portalToken: text("portal_token").unique(),
  portalTitle: text("portal_title"),
  portalIntro: text("portal_intro"),
  /** Where the portal's "← Back to …" links go: an https address on the owner's own site (BOS-967). */
  portalBackUrl: text("portal_back_url"),
  /** The words after "← Back to "; empty means the portal's heading. */
  portalBackText: text("portal_back_text"),
  /** The logo beside the portal heading: png, jpeg or webp bytes, checked on upload. */
  portalLogo: bytea("portal_logo"),
  portalLogoType: text("portal_logo_type"),
  /** BOS-1388: posts, comments and votes count only after the visitor clicks an emailed link. Off by default. */
  confirmByEmail: boolean("confirm_by_email").notNull().default(false),
  /** How long an emailed link works, in hours. */
  confirmLinkHours: integer("confirm_link_hours").notNull().default(24),
  /** How long a confirmed browser may post without confirming again, in days. */
  rememberAddressDays: integer("remember_address_days").notNull().default(90),
  /** BOS-1680: the portal's public address with no secret part (the bare BOSSMAN_PORTAL_URL) opens this company's portal. At most one company; the owner turns it on. */
  portalAtBareAddress: boolean("portal_at_bare_address").notNull().default(false),
});

/** BOS-1388: a browser that confirmed an address. Hashes only: the cookie holds the secret, never this table. */
export const portalConfirmedAddresses = pgTable(
  "portal_confirmed_addresses",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    emailHash: text("email_hash").notNull(),
    secretHash: text("secret_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("portal_confirmed_secret").on(t.secretHash), index("portal_confirmed_expires").on(t.expiresAt)],
);

/** A criterion features are scored on, 0 to 5, e.g. "Fits the mission". */
export const featureDrivers = pgTable("feature_drivers", {
  id: id(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  weight: integer("weight").notNull().default(1),
  position: integer("position").notNull().default(0),
});

export const featureAreas = pgTable("feature_areas", {
  id: id(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  position: integer("position").notNull().default(0),
});

export const features = pgTable(
  "features",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    areaId: uuid("area_id").references(() => featureAreas.id, { onDelete: "set null" }),
    /** A subfeature's parent. One level only. */
    parentId: uuid("parent_id").references((): AnyPgColumn => features.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description"),
    status: featureStatus("status").notNull().default("idea"),
    /** 1 (tiny) to 5 (huge); null until someone sizes it. */
    effort: integer("effort"),
    /** A person's ranking, 1 (most important) to 5; null until ranked. Separate from the computed priority. */
    rank: integer("rank"),
    /** Pinned to the Now / Next / Later roadmap column; null places it from its status and work. */
    horizon: roadmapHorizon("horizon"),
    /** Driver id to score, 0 to 5. */
    driverScores: jsonb("driver_scores").notNull().default({}),
    milestoneId: uuid("milestone_id").references(() => milestones.id, { onDelete: "set null" }),
    /** Linked to a whole objective instead of one of its milestones. */
    objectiveId: uuid("objective_id").references(() => objectives.id, { onDelete: "set null" }),
    /** BOS-1516: the owner's "Priority 1" switch on a feature: its open tickets (and new ones) carry the owner's urgent mark. */
    priorityOne: boolean("priority_one").notNull().default(false),
    portalVisible: boolean("portal_visible").notNull().default(false),
    /** Marked "keep off the portal (sensitive)" by the owner, CEO or PM; the default never overrides it. */
    keepOffPortal: boolean("keep_off_portal").notNull().default(false),
    /** Why someone chose to keep the feature off the portal, in their own words; null when nobody said why. */
    keepOffReason: text("keep_off_reason"),
    /** A plain-language summary for readers outside the team; null until written. */
    publicSummary: text("public_summary"),
    /** The title visitors see on the feedback portal; null falls back to the summary's first line (BOS-991). */
    publicTitle: text("public_title"),
    /** Off by default; nothing is published anywhere until a later public roadmap uses it. */
    showPublicly: boolean("show_publicly").notNull().default(false),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    /**
     * BOS-3632: when someone set this feature's status by hand (updateFeature). Automatic syncing waits until a
     * delivery ticket is added, linked, goes live or changes state after this, so a manual reopen or move to Planned
     * is not undone by the minute sweep while a finished, live feature still gets released.
     */
    statusSetAt: timestamp("status_set_at", { withTimezone: true }),
    /**
     * BOS-2686: when the feature first went live. The first ticket that delivers it is live once it is done and live,
     * or once this is set. Tickets on the feature from before this are delivery work; one created after it is a
     * follow-up, which shows on the feature but neither holds it nor reopens it.
     */
    liveBaselineAt: timestamp("live_baseline_at", { withTimezone: true }),
    /** When to ask whether the released feature moved its goal. Set once, on the first release, and never again. */
    goalCheckDueAt: timestamp("goal_check_due_at", { withTimezone: true }),
    /** Set when that question has been put to the owner. */
    goalCheckRaisedAt: timestamp("goal_check_raised_at", { withTimezone: true }),
    /** The owner's answer: Keep, Change or Drop. */
    goalCheckAnswer: text("goal_check_answer"),
    goalCheckAnsweredAt: timestamp("goal_check_answered_at", { withTimezone: true }),
  },
  (t) => [index("features_company").on(t.companyId, t.status)],
);

/** The people (or other companies) feedback comes from. */
export const feedbackCustomers = pgTable(
  "feedback_customers",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    email: text("email"),
    segment: text("segment"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("feedback_customers_name").on(t.companyId, sql`lower(${t.name})`)],
);

/** A piece of feedback, as it arrived. Passages of it are linked to features as insights. */
export const feedbackNotes = pgTable(
  "feedback_notes",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    title: text("title"),
    text: text("text").notNull(),
    source: noteSource("source").notNull().default("owner"),
    customerId: uuid("customer_id").references(() => feedbackCustomers.id, { onDelete: "set null" }),
    state: noteState("state").notNull().default("unprocessed"),
    /** From outside: the portal, or relayed by an agent. Agents see it marked as untrusted. */
    untrusted: boolean("untrusted").notNull().default(false),
    createdByAgentId: uuid("created_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    /** The portal visitor who sent it, so a repeat vote updates rather than adds. */
    portalVoter: text("portal_voter"),
    /** Who the note is, out in the world (BOS-1393): the GitHub watcher's id for an issue, discussion or comment, so a repeat fetch never files it twice. */
    externalId: text("external_id"),
    /** BOS-1388: set while the visitor has not yet clicked the emailed link (SHA-256 of the link's token). Such a
     * note is hidden from everyone and counts for nothing; confirming clears it. Null means counted. */
    confirmTokenHash: text("confirm_token_hash"),
    confirmExpiresAt: timestamp("confirm_expires_at", { withTimezone: true }),
    /** The address and name the visitor gave, kept only until they confirm (then they move to the customer, if a name was given). */
    confirmEmail: text("confirm_email"),
    confirmName: text("confirm_name"),
    createdAt: createdAt(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
  },
  (t) => [
    index("feedback_notes_company_state").on(t.companyId, t.state, t.createdAt),
    uniqueIndex("feedback_notes_confirm_token").on(t.confirmTokenHash),
    uniqueIndex("feedback_notes_external_id").on(t.companyId, t.externalId).where(sql`${t.externalId} is not null`),
  ],
);

/**
 * The GitHub watcher's setting and cursor, one row per project (BOS-1393). Off by default. The token is a
 * secret granted to the company as GITHUB_WATCH_TOKEN, never stored here. The cursors live here, in the
 * database, so a restart or a server takeover carries on where the last pass stopped.
 */
export const githubWatches = pgTable("github_watches", {
  projectId: uuid("project_id").primaryKey().references(() => projects.id, { onDelete: "cascade" }),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  /** "owner/name" on github.com. */
  repo: text("repo"),
  /** Minutes between passes: 60 unless the owner says otherwise (BOS-1393); never below 15 (the service and the route both clamp it). */
  intervalMinutes: integer("interval_minutes").notNull().default(60),
  watchIssues: boolean("watch_issues").notNull().default(true),
  watchDiscussions: boolean("watch_discussions").notNull().default(true),
  /** Logins whose posts are skipped (the owner's own, Boss Man's account), compared without case. */
  skipLogins: jsonb("skip_logins").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  /** Everything updated up to here has been filed (issues and their comments; discussions and theirs). Null: not yet synced. */
  issuesCursor: timestamp("issues_cursor", { withTimezone: true }),
  /** Issue comments are a separate stream on GitHub (repo-wide, by update time), so they have their own cursor. */
  commentsCursor: timestamp("comments_cursor", { withTimezone: true }),
  discussionsCursor: timestamp("discussions_cursor", { withTimezone: true }),
  /** "ok", "error" or "backoff"; the plain reason is in lastError. */
  status: text("status").notNull().default("idle"),
  lastError: text("last_error"),
  failures: integer("failures").notNull().default(0),
  backoffUntil: timestamp("backoff_until", { withTimezone: true }),
  lastRunAt: timestamp("last_run_at", { withTimezone: true }),
  lastNewNotes: integer("last_new_notes").notNull().default(0),
  /** BOS-1929: also open a ticket for each open Dependabot and secret-scanning alert (no owner step: on by default). */
  watchAlerts: boolean("watch_alerts").notNull().default(true),
  /** Why the token can't read the alerts (the missing permission), or null. Set once per episode so the card is raised once. */
  alertsError: text("alerts_error"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** BOS-1929: the ticket opened for a GitHub security alert. One row per alert, so the same alert never gets a second ticket. */
export const githubAlertTickets = pgTable(
  "github_alert_tickets",
  {
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    /** "dependabot:<number>" or "secret:<number>" (numbers are per repo). */
    alertKey: text("alert_key").notNull(),
    ticketId: uuid("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    /** The repo the alert number belongs to (BOS-1960). Read/close are refused when the watcher now points elsewhere. Null only for a row with no repo to backfill from. */
    repo: text("repo"),
    /** BOS-2055: "pkg:<ecosystem>:<name>" for a Dependabot alert grouped by package, "backlog" for a first-sync summary; null for older single-alert tickets. Several rows may share one ticket. */
    groupKey: text("group_key"),
    /** Set once the alert was seen closed on GitHub and the ticket was closed. */
    closedAt: timestamp("closed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("github_alert_tickets_alert").on(t.projectId, t.alertKey)],
);

/** A link from (a passage of) a note to a feature, with how much it matters to them. */
export const insights = pgTable(
  "insights",
  {
    id: id(),
    noteId: uuid("note_id").notNull().references(() => feedbackNotes.id, { onDelete: "cascade" }),
    featureId: uuid("feature_id").notNull().references(() => features.id, { onDelete: "cascade" }),
    importance: importance("importance").notNull().default("important"),
    highlight: text("highlight"),
    /** "the owner", an agent's name, or "portal". */
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("insights_note_feature").on(t.noteId, t.featureId), index("insights_feature").on(t.featureId)],
);

// ---------- Wiki and what tickets produce (R69) ----------

/** The company's wiki: Markdown pages the owner and agents write and keep up to date. */
export const wikiPages = pgTable(
  "wiki_pages",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    /** The page's address: its folders and name, lower-case and hyphenated ("research/agent-landscape"); unique within the company. */
    slug: text("slug").notNull(),
    /** The folders it sits in, as written ("Research/Competitors"); empty at the top level. */
    folder: text("folder").notNull().default(""),
    title: text("title").notNull(),
    body: text("body").notNull(),
    /** The ticket the page was first written for, if any. */
    ticketId: uuid("ticket_id").references(() => tickets.id, { onDelete: "set null" }),
    /** Owner-approved lessons for every project in the company (BOS-3462), with the date each was approved (BOS-3517). Owner-set only, like a brief's Lessons. */
    companyLessons: jsonb("company_lessons").$type<Array<string | { text: string; approvedAt: string }>>().notNull().default(sql`'[]'::jsonb`),
    /** Who last changed it: an agent, or the owner when null. */
    updatedByAgentId: uuid("updated_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    /** Set when the page was deleted (BOS-2197): it waits in the Deleted pages list for 30 days, then the daily clean-up removes it. Null = live. */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    /** Who deleted it: an agent, or the owner when null (only meaningful with deletedAt). */
    deletedByAgentId: uuid("deleted_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
  },
  (t) => [
    uniqueIndex("wiki_pages_company_slug").on(t.companyId, t.slug),
    index("wiki_pages_deleted_at").on(t.deletedAt),
    // Full-text search (wiki.search); the query must use this exact expression to hit the index.
    index("wiki_pages_fts").using("gin", sql`to_tsvector('english', ${t.title} || ' ' || ${t.body})`),
  ],
);

/** Every saved version of a page, newest last, so a change can be seen and undone. */
export const wikiRevisions = pgTable(
  "wiki_revisions",
  {
    id: id(),
    pageId: uuid("page_id").notNull().references(() => wikiPages.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    body: text("body").notNull(),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    runId: uuid("run_id").references(() => runs.id, { onDelete: "set null" }),
    /**
     * BOS-3684: the ticket this version was written for: the ticketId the writer passed, else the ticket of the run it
     * was written in. Null for a version written outside a ticket (owner, chat) and for old versions whose run had none.
     * The page view reads "Created by" and "Updated by" from it, so a page names its ticket without the writer typing it.
     */
    ticketId: uuid("ticket_id").references(() => tickets.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    index("wiki_revisions_page_time").on(t.pageId, t.createdAt),
    // BOS-3441: the run-end reading looks up "did this run write a page" by run id.
    index("wiki_revisions_run").on(t.runId).where(sql`${t.runId} is not null`),
  ],
);

/** Per company: optional semantic wiki search. Off by default; the API key is a secret in the encrypted store. */
export const wikiSemanticSettings = pgTable("wiki_semantic_settings", {
  companyId: uuid("company_id").primaryKey().references(() => companies.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  baseUrl: text("base_url").notNull().default("https://openrouter.ai/api/v1"),
  model: text("model").notNull().default("google/gemini-embedding-001"),
  dims: integer("dims").notNull().default(768),
  secretId: uuid("secret_id").references(() => secrets.id, { onDelete: "set null" }),
  /**
   * Also use the same provider and key for meaning search over the owner's past answers (BOS-1593). Off by
   * default and ticked apart from the wiki, because it sends the owner's chat and ticket messages to the provider.
   */
  ownerAnswers: boolean("owner_answers").notNull().default(false),
  /**
   * Also use the same provider and key for meaning search over tickets and the CEO's earlier advice (BOS-2116).
   * Off by default and ticked apart from the wiki, because it sends ticket text and the CEO's replies to the provider.
   */
  ticketMeaning: boolean("ticket_meaning").notNull().default(false),
});

/**
 * Embeddings of tickets (title, body, state note) and of the CEO's earlier advice to the owner (BOS-2116).
 * kind: ticket, advice_chat (a CEO chat reply) or advice_comment (a CEO ticket comment). textHash makes an
 * edited ticket re-embed; rows for another model or dims are ignored by search and re-embedded.
 */
export const meaningEmbeddings = pgTable(
  "meaning_embeddings",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    sourceId: uuid("source_id").notNull(),
    textHash: text("text_hash").notNull(),
    model: text("model").notNull(),
    dims: integer("dims").notNull(),
    embedding: vector("embedding", { dimensions: 768 }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("meaning_embeddings_source").on(t.kind, t.sourceId), index("meaning_embeddings_company").on(t.companyId)],
);

/**
 * One embedding per owner answer (BOS-1593): an answered card, an owner ticket message, an owner chat
 * message or a lasting note, named by kind and source id. Only written while the company has meaning
 * search for owner answers on; a copy of nothing but numbers, so the sources stay the record.
 */
export const ownerAnswerEmbeddings = pgTable(
  "owner_answer_embeddings",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    /** card, ticket_reply, chat or note (services/owner-answers.ts). */
    kind: text("kind").notNull(),
    sourceId: uuid("source_id").notNull(),
    model: text("model").notNull(),
    dims: integer("dims").notNull(),
    embedding: vector("embedding", { dimensions: 768 }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("owner_answer_embeddings_source").on(t.kind, t.sourceId), index("owner_answer_embeddings_company").on(t.companyId)],
);

/** One embedding per wiki section. Searched exactly (no index); add an HNSW index on embedding with vector_cosine_ops when sections number in the hundreds of thousands. */
export const wikiSectionEmbeddings = pgTable(
  "wiki_section_embeddings",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    pageId: uuid("page_id").notNull().references(() => wikiPages.id, { onDelete: "cascade" }),
    sectionPath: text("section_path").notNull(),
    /** sha256 of model, dims, path and text: unchanged means no need to embed again. */
    contentHash: text("content_hash").notNull(),
    model: text("model").notNull(),
    dims: integer("dims").notNull(),
    embedding: vector("embedding", { dimensions: 768 }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("wiki_section_embeddings_page_path").on(t.pageId, t.sectionPath), index("wiki_section_embeddings_company").on(t.companyId)],
);

export const artifactKind = pgEnum("artifact_kind", ["wiki_page", "repo_file", "url"]);

/** What a ticket produced: a wiki page, a file in the repo, or a link, shown on the ticket. */
export const ticketArtifacts = pgTable(
  "ticket_artifacts",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    kind: artifactKind("kind").notNull(),
    title: text("title").notNull(),
    wikiPageId: uuid("wiki_page_id").references(() => wikiPages.id, { onDelete: "cascade" }),
    /** repo_file: the path in the repo, and the branch or commit it's on. */
    path: text("path"),
    ref: text("ref"),
    url: text("url"),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    runId: uuid("run_id").references(() => runs.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    index("ticket_artifacts_ticket").on(t.ticketId),
    uniqueIndex("ticket_artifacts_one_page").on(t.ticketId, t.wikiPageId),
    // BOS-3441: the run-end reading looks up "did this run attach something" by run id.
    index("ticket_artifacts_run").on(t.runId).where(sql`${t.runId} is not null`),
  ],
);

/** A short log of what changed in a company, for the brief every agent gets at a wake (R83). */
export const activity = pgTable(
  "activity",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    /** Who did it; null for the owner or Boss Man. */
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    ticketId: uuid("ticket_id").references(() => tickets.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    summary: text("summary").notNull(),
    /**
     * The full record behind a summary that has to be shortened, such as both sides of a skill edit
     * (BOS-178). Null when the summary says all there is.
     */
    detail: jsonb("detail").$type<Record<string, unknown> | null>(),
  },
  (t) => [
    index("activity_company_at").on(t.companyId, t.at),
    // BOS-3869: deleting a company cascades tickets → activity through ticket_id; without this index every ticket scans activity.
    index("activity_ticket").on(t.ticketId),
    // A ticket's merge-line timeline (BOS-769): each event reads the ticket's last row to close an open hold.
    index("activity_merge_line").on(t.ticketId, t.at).where(sql`${t.kind} = 'merge_line'`),
    // A run's cost read asks whether a cost event was lost (BOS-3313), by the run id inside the detail.
    index("activity_run_cost_lost").on(t.companyId, sql`(${t.detail}->>'runId')`).where(sql`${t.kind} = 'run_cost_lost'`),
    // BOS-3889: the re-merge pending marks and their ends, read by every sweep pass (endRemergePending) with no time cutoff.
    index("activity_remerge_pending").on(t.ticketId, t.kind, t.at).where(sql`${t.kind} in ('remerge_pending', 'remerge_pending_ended')`),
    // BOS-3889: the yield links a clash send-back made, checked by every sweep pass (releaseStrandedRemergeYields).
    index("activity_remerge_yield").on(t.ticketId).where(sql`${t.kind} = 'overlap_hold' and ${t.detail}->>'remerge' = 'true'`),
    // BOS-4548: the run repeat watch asks whether a live run was already marked, by the run id inside the detail.
    index("activity_repeat_watch").on(t.companyId, sql`(${t.detail}->>'runId')`).where(sql`${t.kind} = 'run_repeat_watch'`),
    // BOS-4289: undelivered nudges and chain-cut wakes, read by every sweep pass (alertUndeliveredQuestions) and per-run prompts.
    index("activity_undelivered_message").on(t.companyId, t.at).where(sql`${t.kind} = 'undelivered_message'`),
    // BOS-4383: attributeLegacyHoldLinks reads a ticket's hold and dependency rows to stamp old links without a maker.
    index("activity_hold_links").on(t.ticketId, t.at).where(sql`${t.kind} in ('overlap_hold', 'dependency')`),
  ],
);

// ---------- Scrum Master watchdog (BOS-58) ----------

/**
 * One row per episode of a rule tripping on a ticket: opened when it first trips, closed when it
 * clears. due_at is when it may next be handed to anyone, so a handled ticket isn't re-flagged
 * until its limit passes again. Read by the activity view, health indicator and daily summary.
 */
export const watchdogFlags = pgTable(
  "watchdog_flags",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    /** One of WATCHDOG_RULES. */
    rule: text("rule").notNull(),
    /** open or closed. */
    status: text("status").notNull().default("open"),
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull().defaultNow(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull().defaultNow(),
    lastFlaggedAt: timestamp("last_flagged_at", { withTimezone: true }),
    /** Times handed to the Scrum Master. */
    flagCount: integer("flag_count").notNull().default(0),
    snoozedUntil: timestamp("snoozed_until", { withTimezone: true }),
    snoozeReason: text("snooze_reason"),
    /** Snoozes in a row in this episode; after two, the next time it is due it goes to the CEO. */
    snoozeCount: integer("snooze_count").notNull().default(0),
    escalatedAt: timestamp("escalated_at", { withTimezone: true }),
    /** Hand-offs in a row with nothing happening on the ticket in between; each doubles the wait before the next (BOS-121). */
    backoffSteps: integer("backoff_steps").notNull().default(0),
    /** The facts when it last tripped: idleMs, limitMs, runId, runOutcome, decisionId, holds, bounces. */
    detail: jsonb("detail").notNull().default({}),
  },
  (t) => [
    uniqueIndex("watchdog_flags_one_open").on(t.ticketId, t.rule).where(sql`${t.status} = 'open'`),
    index("watchdog_flags_company").on(t.companyId, t.status),
  ],
);

/** Everything the watchdog and the Scrum Master did, each with a one-line reason and what undo needs. */
export const watchdogActions = pgTable(
  "watchdog_actions",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id").references(() => tickets.id, { onDelete: "set null" }),
    flagId: uuid("flag_id").references(() => watchdogFlags.id, { onDelete: "set null" }),
    /** The Scrum Master; null when Boss Man did it (a sweep wake, an owner reminder, a trip). */
    actorAgentId: uuid("actor_agent_id").references(() => agents.id, { onDelete: "set null" }),
    /** The Scrum Master's run that did it. */
    actorRunId: uuid("actor_run_id"),
    /** One of WATCHDOG_ACTIONS. */
    kind: text("kind").notNull(),
    targetAgentId: uuid("target_agent_id").references(() => agents.id, { onDelete: "set null" }),
    reason: text("reason").notNull(),
    before: jsonb("before"),
    after: jsonb("after"),
    undoable: boolean("undoable").notNull().default(false),
    undoneAt: timestamp("undone_at", { withTimezone: true }),
    undoneByActionId: uuid("undone_by_action_id"),
    createdAt: createdAt(),
  },
  (t) => [
    index("watchdog_actions_company_at").on(t.companyId, t.createdAt),
    index("watchdog_actions_ticket").on(t.ticketId),
    // BOS-3441: the run-end reading looks up "did this run act as Scrum Master" by run id.
    index("watchdog_actions_run").on(t.actorRunId).where(sql`${t.actorRunId} is not null`),
  ],
);

// ---------- Skills (R71) ----------

export const skillSource = pgEnum("skill_source", ["written", "link", "upload", "retro", "builtin"]);

/**
 * A company's skill library: Agent Skills folders (a SKILL.md and any supporting files) that
 * agents load when relevant. Added from a GitHub link (pinned to a commit), written in Boss
 * Man, or uploaded.
 */
export const skills = pgTable(
  "skills",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    /** The folder name agents see: lower-case letters, digits and hyphens. */
    name: text("name").notNull(),
    description: text("description").notNull(),
    source: skillSource("source").notNull(),
    /** Where a linked skill came from, and the commit it's pinned to. */
    sourceUrl: text("source_url"),
    sourceRef: text("source_ref"),
    /** Skills added together from one link form a pack (e.g. "obra/superpowers"), given and updated as one. */
    pack: text("pack"),
    packUrl: text("pack_url"),
    /** The folder's files, SKILL.md first; content is base64 so scripts and images survive. */
    files: jsonb("files").$type<Array<{ path: string; content: string }>>().notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    /** Runner add-ons the skill needs (docs/12); it is left out of runs whose runner lacks one. */
    requiresAddons: jsonb("requires_addons").$type<string[]>(),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("skills_company_name").on(t.companyId, t.name)],
);

export type SkillFinding = { file: string; lineStart: number; lineEnd: number; title: string; severity: "critical" | "high" | "medium" | "low"; confidence: "confirmed" | "likely"; behaviour: string; harm: string; fix: string; blocks: boolean };

/** A skill the CEO proposes (own draft or internet link). Nothing here is in the library until the owner decides; the install step is the only writer to skills. */
export const skillProposals = pgTable(
  "skill_proposals",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    source: text("source").$type<"draft" | "link" | "retro">().notNull(),
    sourceUrl: text("source_url"),
    /** For a link: the commit the files were read at. Install re-reads this exact commit, never a branch. */
    pinnedRef: text("pinned_ref"),
    /** The reviewed bytes (base64), kept so install writes exactly what the reviewer saw. */
    files: jsonb("files").$type<Array<{ path: string; content: string }>>().notNull(),
    /** sha256 hex per file path, and over the whole sorted set. */
    fileHashes: jsonb("file_hashes").$type<Record<string, string>>().notNull(),
    bundleHash: text("bundle_hash").notNull(),
    why: text("why").notNull(),
    proposedAgentIds: jsonb("proposed_agent_ids").$type<string[]>().notNull().default([]),
    proposedByAgentId: uuid("proposed_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    /** Set: this proposal is a new version of that installed skill. */
    replacesSkillId: uuid("replaces_skill_id").references(() => skills.id, { onDelete: "set null" }),
    /** Fingerprint of the skill this replaces when the proposal was made: install refuses if it was edited since. */
    replacesBundleHash: text("replaces_bundle_hash"),
    /** Worked out by the system from the files, never taken from the CEO. */
    hasScripts: boolean("has_scripts").notNull(),
    scriptFiles: jsonb("script_files").$type<string[]>().notNull().default([]),
    reviewRequired: boolean("review_required").notNull(),
    /**
     * Who checks the skill before the owner decides (BOS-3260), fixed by propose() from the company's setup and never
     * taken from a caller: the Security Reviewer, the CEO (a company with no Security Reviewer, a skill the CEO did not
     * write), or nobody (the CEO wrote it and there is no Security Reviewer: the owner decides with the checklist).
     */
    reviewBy: text("review_by").$type<"reviewer" | "ceo" | "owner">().notNull().default("reviewer"),
    status: text("status").$type<"proposed" | "in_review" | "awaiting_owner" | "installed" | "rejected" | "stale" | "expired">().notNull().default("proposed"),
    reviewTicketId: uuid("review_ticket_id").references(() => tickets.id, { onDelete: "set null" }),
    verdict: text("verdict").$type<"recommend" | "conditions" | "advise_against">(),
    verdictSummary: text("verdict_summary"),
    findings: jsonb("findings").$type<SkillFinding[]>(),
    conditions: jsonb("conditions").$type<string[]>(),
    /** Bundle hash the verdict was given for; must equal bundleHash to count. */
    reviewedBundleHash: text("reviewed_bundle_hash"),
    decisionId: uuid("decision_id").references(() => decisions.id, { onDelete: "set null" }),
    decidedBy: text("decided_by"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    overridden: boolean("overridden").notNull().default(false),
    overriddenBy: text("overridden_by"),
    overriddenAt: timestamp("overridden_at", { withTimezone: true }),
    installedSkillId: uuid("installed_skill_id").references(() => skills.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // One open proposal per name.
    uniqueIndex("skill_proposals_open_name").on(t.companyId, t.name).where(sql`status in ('proposed','in_review','awaiting_owner')`),
  ],
);

/** Which agents have which skills, and who gave them. */
export const agentSkills = pgTable(
  "agent_skills",
  {
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    skillId: uuid("skill_id").notNull().references(() => skills.id, { onDelete: "cascade" }),
    /** The owner, or the CEO (an agent id). */
    assignedByAgentId: uuid("assigned_by_agent_id").references(() => agents.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.agentId, t.skillId] })],
);

/** Extra MCP servers a company's agents can use. The token stays in the secret store: secret_env names the granted secret. */
export const mcpServers = pgTable(
  "mcp_servers",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    url: text("url").notNull(),
    transport: text("transport").$type<"http" | "sse">().notNull(),
    headerName: text("header_name").notNull().default("Authorization"),
    /** {secret} is replaced by the runner with the value of secret_env. */
    headerValue: text("header_value").notNull().default("Bearer {secret}"),
    secretEnv: text("secret_env"),
    /** The owner let this entry resolve to a private address on purpose (an import tick, or a host they added that lives on the LAN), so the network guard keeps it (BOS-708). */
    allowPrivate: boolean("allow_private").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("mcp_servers_company_name").on(t.companyId, t.name)],
);

/**
 * BOS-3267: an extra home-network address (host:port) the owner opened for one company's runners, beside the tool servers
 * and git hosts Boss Man opens by itself. One row per host:port. Owner-written only, never part of a company package.
 */
export const companyNetworkExtras = pgTable(
  "company_network_extras",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    /** host:port, as the launcher takes it (checked by services/netguard-extras.ts). */
    address: text("address").notNull(),
    /** The owner's own words on what it is ("TrueNAS API"), 80 characters at most. */
    note: text("note").notNull().default(""),
    /** The address resolved to private addresses only when it was added, so the guard keeps them for it (the tool server rule, BOS-708). */
    allowPrivate: boolean("allow_private").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("company_network_extras_company_address").on(t.companyId, t.address)],
);

/** The picture the owner uploaded for an agent: png, jpeg or webp bytes, checked on upload. Kept apart so agent rows stay small. */
/** Images attached to a ticket, such as a tester's screenshots (PNG, JPEG or WebP, checked by their bytes). */
export const ticketImages = pgTable(
  "ticket_images",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    /** Null for an image the owner pasted into a chat or a new task's description before it existed. */
    ticketId: uuid("ticket_id").references(() => tickets.id, { onDelete: "cascade" }),
    /** The file name it was saved under, e.g. issue-003-step-2.png. */
    name: text("name").notNull(),
    caption: text("caption"),
    type: text("type").notNull(),
    size: integer("size").notNull(),
    bytes: bytea("bytes").notNull(),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("ticket_images_ticket").on(t.ticketId)],
);

/**
 * BOS-4147: which agent opened which attachment via open_attachment, so an approving review of an apps/site/
 * change can be refused until that reviewer has actually opened the per-engine screenshots.
 */
export const ticketImageOpens = pgTable(
  "ticket_image_opens",
  {
    imageId: uuid("image_id").notNull().references(() => ticketImages.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    openedAt: timestamp("opened_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.imageId, t.agentId] }),
    index("ticket_image_opens_company_agent").on(t.companyId, t.agentId),
  ],
);

export const agentAvatars = pgTable("agent_avatars", {
  agentId: uuid("agent_id").primaryKey().references(() => agents.id, { onDelete: "cascade" }),
  bytes: bytea("bytes").notNull(),
  type: text("type").notNull(),
  /** The ticket image the CEO picked (BOS-265): copies are shared by it, so agents sharing a picture keep one copy. Null for one the owner uploaded. */
  imageId: uuid("image_id").references(() => ticketImages.id, { onDelete: "set null" }),
});

// ---------- Device profiles (BOS-641) ----------

/**
 * The owner's own browsers measure their screens (width, height, the real 100vh/100dvh/100svh/lvh,
 * visual viewport, pixel ratio, touch, standalone mode) and report them here, so a layout ticket is
 * checked at the real device, not a guessed emulated size. One row per signed-in browser, replaced
 * on each report through its fingerprint. Only screen facts are kept: no personal data.
 */
export const deviceProfiles = pgTable(
  "device_profiles",
  {
    id: id(),
    ownerId: uuid("owner_id").notNull().references(() => owners.id, { onDelete: "cascade" }),
    /** Kept by the browser in local storage, so a second report replaces its row. */
    fingerprint: text("fingerprint").notNull(),
    label: text("label").notNull(),
    browser: text("browser").notNull(),
    /** Each reading's measured units, load and after the first scroll, in report order. */
    readings: jsonb("readings").$type<DeviceMeasures[]>().notNull(),
    reportedAt: timestamp("reported_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("device_profiles_owner_fingerprint").on(t.ownerId, t.fingerprint), index("device_profiles_owner").on(t.ownerId)],
);

/**
 * The owner's per-login preferences (BOS-2689, shared with BOS-2669): one row per owner, saved on the
 * server so a choice follows the login to every browser and survives updates and restarts. A missing row
 * means every default, so nothing is written until the owner changes something.
 */
export const ownerPreferences = pgTable(
  "owner_preferences",
  {
    ownerId: uuid("owner_id")
      .primaryKey()
      .references(() => owners.id, { onDelete: "cascade" }),
    /** The single-letter-key switch (BOS-2671 3d); on until turned off. */
    singleLetterKeys: boolean("single_letter_keys").notNull().default(true),
    /** BOS-2669 part 3: the pages the owner pinned to the menu, in their order. Each is a page id from the shared
     * list, plus the owner's own name for it if they gave one. Read through the shared ShortcutEntry, which marks a
     * page this build no longer has instead of dropping it. The column may hold an early row's bare ids; the service
     * reads those back as a shortcut with no name. */
    pinnedPages: jsonb("pinned_pages").$type<{ id: string; name?: string }[]>().notNull().default(sql`'[]'::jsonb`),
    /** BOS-2690 (BOS-2671 3e): the one-time keyboard tip has been seen for this login; off until it is. */
    keyboardTipSeen: boolean("keyboard_tip_seen").notNull().default(false),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
);

/** One row per runner-update hold (BOS-2408): what it was, each swap try, notable moments, and how it ended. Kept after the hold's settings row is gone, so a restart can't erase why an update waited. */
export const updateHolds = pgTable(
  "update_holds",
  {
    id: id(),
    /** The hold's own `since`: one hold, one row. */
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    kind: text("kind").notNull(),
    reason: text("reason").notNull(),
    deadline: timestamp("deadline", { withTimezone: true }),
    minutes: integer("minutes"),
    /** Each swap attempt: runner slug, try number, when, the error, and the outcome. */
    swapTries: jsonb("swap_tries").$type<{ slug: string; n: number; at: string; outcome: string; error?: string }[]>().notNull().default(sql`'[]'::jsonb`),
    /** Short timestamped moments (at most 200): wait on nothing nameable, owner answers, force, cap. */
    events: jsonb("events").$type<{ at: string; text: string }[]>().notNull().default(sql`'[]'::jsonb`),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    endOk: boolean("end_ok"),
    endTitle: text("end_title"),
    endBody: text("end_body"),
    /** The hold's swapped and failed maps as they stood at the end. */
    finalState: jsonb("final_state").$type<{ swapped?: Record<string, string>; failed?: Record<string, string> }>(),
  },
  (t) => [uniqueIndex("update_holds_started").on(t.startedAt)],
);

/**
 * BOS-3111 (DR-080 C): one row per ticket waiting on one event. `eventKey` is the shared eventKey() of the watch's words,
 * or a WATCH_TRIGGERS name. When the event fires, every row's ticket is woken once with the event's detail.
 */
export const eventSubscriptions = pgTable(
  "event_subscriptions",
  {
    id: id(),
    eventKey: text("event_key").notNull(),
    ticketId: uuid("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    /** The watch's words when it subscribed. */
    watchingFor: text("watching_for"),
    createdAt: createdAt(),
    lastFiredAt: timestamp("last_fired_at", { withTimezone: true }),
    lastDetail: text("last_detail"),
  },
  (t) => [uniqueIndex("event_subscriptions_key_ticket").on(t.eventKey, t.ticketId), index("event_subscriptions_ticket").on(t.ticketId)],
);

/**
 * DR-076 A (BOS-2554): a system offer held while an owner ask about the same action is open. Boss Man opens one when a
 * server or runner update ends failed, half-done or switched back; while it holds, no card for that update is put on
 * the owner's queue. Released by an agent (`retry_safe` or `do_not_retry`, with text for the owner) or, past
 * `releaseBy`, as `unknown`. Ended by a later successful update of the same subject, or a newer hold. Rows are kept.
 */
export const ownerHolds = pgTable(
  "owner_holds",
  {
    id: id(),
    /** "server_deploy" | "runner_update". */
    subject: text("subject").notNull(),
    /** The host's own words for the failure. */
    reason: text("reason").notNull(),
    /** The commit the failed update was for, and how it ended ("failed", "partial", "rolled_back"). */
    commit: text("commit").notNull(),
    result: text("result").notNull(),
    /** The ticket diagnosing it and an agent card linked to it (DR-076 B), when known. */
    ticketId: uuid("ticket_id").references(() => tickets.id, { onDelete: "set null" }),
    decisionId: uuid("decision_id").references(() => decisions.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    releaseBy: timestamp("release_by", { withTimezone: true }).notNull(),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    /** An agent's name, or "timeout". */
    releasedBy: text("released_by"),
    /** "retry_safe" | "do_not_retry" | "unknown". */
    outcome: text("outcome"),
    ownerText: text("owner_text"),
    /** A later successful update of this subject, or a newer hold, ended it. */
    endedAt: timestamp("ended_at", { withTimezone: true }),
    /** BOS-2609: when Boss Man woke the diagnosis ticket's assignee (or the CEO, with no ticket), and when it woke the CEO again because no run had started 15 minutes later. */
    wokenAt: timestamp("woken_at", { withTimezone: true }),
    chasedAt: timestamp("chased_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("owner_holds_one_current").on(t.subject).where(sql`${t.endedAt} is null`)],
);

/** BOS-2380: one reading of the database's size per day (UTC), so the 7-day growth in the server health box survives a restart. */
export const serverSizeReadings = pgTable("server_size_readings", {
  day: text("day").primaryKey(),
  dbBytes: bigint("db_bytes", { mode: "number" }).notNull(),
  /** BOS-2918: the data disk's used and total bytes that day (null on rows from before, or when statfs could not be read). */
  diskUsedBytes: bigint("disk_used_bytes", { mode: "number" }),
  diskTotalBytes: bigint("disk_total_bytes", { mode: "number" }),
  /** BOS-2919: Docker's disk use that day, from the host report's `docker system df` totals: each category's size and
   * reclaimable bytes (null on rows from before, or when the host did not report Docker that day). */
  dockerImagesBytes: bigint("docker_images_bytes", { mode: "number" }),
  dockerImagesReclaimableBytes: bigint("docker_images_reclaimable_bytes", { mode: "number" }),
  dockerBuildCacheBytes: bigint("docker_build_cache_bytes", { mode: "number" }),
  dockerBuildCacheReclaimableBytes: bigint("docker_build_cache_reclaimable_bytes", { mode: "number" }),
  dockerVolumesBytes: bigint("docker_volumes_bytes", { mode: "number" }),
  dockerVolumesReclaimableBytes: bigint("docker_volumes_reclaimable_bytes", { mode: "number" }),
  dockerContainersBytes: bigint("docker_containers_bytes", { mode: "number" }),
  dockerContainersReclaimableBytes: bigint("docker_containers_reclaimable_bytes", { mode: "number" }),
  /** BOS-2919 criterion 3: Boss Man's own ticket workspaces on the runner that day, from its last disk report (null on
   * rows from before, or when no runner reported one that day). Part of the same biggest-7-day-grower comparison. */
  workspacesBytes: bigint("workspaces_bytes", { mode: "number" }),
  /** BOS-3455: the other parts of the used figure that day, by key (runner folders and the daily backups, in bytes), so the card can show
   * each one's 7-day change. Null on rows from before, or when none was measured that day. */
  parts: jsonb("parts").$type<Record<string, number>>(),
  /** BOS-3476: the database's ten biggest tables that day (name to bytes, data and indexes), so the card can show which table grew in 7 days
   * and nobody has to read the live database or a screenshot for it. One row a day, ten numbers: under 1 MB a year. Null on rows from before. */
  tables: jsonb("tables").$type<Record<string, number>>(),
  recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
});

/** BOS-2459: each time a runner's socket was up. droppedAt is null while it is up; endedHow says why it ended. Pruned after 30 days. */
export const runnerConnections = pgTable(
  "runner_connections",
  {
    id: id(),
    runnerId: uuid("runner_id").notNull().references(() => runners.id, { onDelete: "cascade" }),
    connectedAt: timestamp("connected_at", { withTimezone: true }).notNull().defaultNow(),
    droppedAt: timestamp("dropped_at", { withTimezone: true }),
    /** "dropped" | "stopped" (the owner stopped it) | "server restart"; null while connected. */
    endedHow: text("ended_how"),
  },
  (t) => [index("runner_connections_runner_connected").on(t.runnerId, t.connectedAt)],
);

/**
 * DR-085 (BOS-3245): the stuck-work ledger's deadlines. One row per wait Boss Man expects to end: the kind
 * (stuck-ledger.ts EXPECT_RULES), what it is about (`subject`, e.g. the waiting ticket's id), when it started (a
 * stored event time, never the server's start) and when it is due. At the due time the rule's `met` is checked:
 * met stamps `metAt`, not met raises one fault card and stamps `faultId`. Writing the same start twice is a no-op
 * (the unique index), so the event-time write and the ledger's own reconcile can both write it.
 */
export const expectations = pgTable(
  "expectations",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    subject: text("subject").notNull(),
    /** What started the wait, e.g. { blockerTicketId, event: "merged" }. */
    subjectRef: jsonb("subject_ref").notNull().default({}),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    metAt: timestamp("met_at", { withTimezone: true }),
    faultId: uuid("fault_id").references(() => decisions.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("expectations_one_start").on(t.companyId, t.kind, t.subject, t.startedAt),
    index("expectations_open_due").on(t.dueAt).where(sql`${t.metAt} is null and ${t.faultId} is null`),
  ],
);

/**
 * BOS-3450 (design BOS-3438 9.4): "wake me when X". schedule_check's `waitFor` stores one row here instead of a timed re-check.
 * Code reads the named event from its own records every pass (event-waits.ts) and wakes the agent when it is there; the
 * time given is `deadline_at`, and the ledger kind `event-wait-overdue` raises one fault if the row is still open then.
 * A row is open until `closed_at` is set: the event came (closed_reason starts "event"), or the agent replaced or cleared
 * the wait, or the ticket stopped being theirs.
 */
export const eventWaits = pgTable(
  "event_waits",
  {
    id: id(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    ticketId: uuid("ticket_id").notNull().references(() => tickets.id, { onDelete: "cascade" }),
    /** The agent that waits, and is woken. */
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    /** reply | state_change | merge | check_result | card_answered. */
    event: text("event").notNull(),
    /** What the event names: { fromAgentId?, from?, ticketId?, state?, decisionId? }. */
    spec: jsonb("spec").notNull().default({}),
    note: text("note").notNull(),
    /** Only events recorded after this count. */
    since: timestamp("since", { withTimezone: true }).notNull(),
    deadlineAt: timestamp("deadline_at", { withTimezone: true }).notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    closedReason: text("closed_reason"),
    createdAt: createdAt(),
  },
  (t) => [index("event_waits_open").on(t.ticketId).where(sql`${t.closedAt} is null`)],
);

/** DR-085 (BOS-3245): per kind and UTC day, what the ledger checked, found, raised, and what the CEO closed as not a fault. */
export const detectorTallies = pgTable(
  "detector_tallies",
  {
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    day: date("day").notNull(),
    checked: integer("checked").notNull().default(0),
    found: integer("found").notNull().default(0),
    raised: integer("raised").notNull().default(0),
    closedNotFault: integer("closed_not_fault").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.companyId, t.kind, t.day] })],
);

/**
 * DR-085 (BOS-3249): one stored reading a day of a work pile Boss Man watches for slow growth: how many tickets are Blocked,
 * Watching, or In progress with no run (kind = "blocked" | "watching" | "in-progress-no-run"). Once a day the first pass of
 * the day writes the reading (later passes update it); trend-up compares it with the same kind 7 days earlier. Kept in the
 * database so a restart or a takeover never loses the week-ago figure the way an in-memory one would.
 */
export const stuckCounts = pgTable(
  "stuck_counts",
  {
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    /** "blocked" | "watching" | "in-progress-no-run". */
    kind: text("kind").notNull(),
    day: date("day").notNull(),
    value: integer("value").notNull(),
  },
  (t) => [primaryKey({ columns: [t.companyId, t.kind, t.day] })],
);

/**
 * BOS-4245: hourly counts of GitHub calls the server makes, per company, project, token secret name (never the value),
 * kind (push, branch_delete, rerun, cancel, read) and result (ok, refused, rate_limited). Kept 90 days by a daily prune
 * job. Size ceiling: at most ~24 x 5 x 3 rows a day per project, under 20 MB in total after 90 days; the daily prune
 * raises a CEO alert card if the table passes 20 MB.
 */
export const githubCallCounts = pgTable(
  "github_call_counts",
  {
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    /** Project UUID, or empty string when a GitHub call has no project (keeps the composite primary key non-null). */
    projectId: text("project_id").notNull().default(""),
    /** UTC hour start, truncated to the hour (e.g. 2026-12-12T10:00:00.000Z). */
    hour: timestamp("hour", { withTimezone: true }).notNull(),
    /** Secret name (e.g. GIT_TOKEN, GIT_CI_TOKEN, GITHUB_WATCH_TOKEN, anonymous). Never a token value. */
    tokenName: text("token_name").notNull(),
    /** push | branch_delete | rerun | cancel | read. */
    kind: text("kind").notNull(),
    /** ok | refused | rate_limited. */
    result: text("result").notNull(),
    count: integer("count").notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.companyId, t.projectId, t.hour, t.tokenName, t.kind, t.result] }),
    index("github_call_counts_hour_idx").on(t.hour),
    index("github_call_counts_company_hour_idx").on(t.companyId, t.hour),
  ],
);
