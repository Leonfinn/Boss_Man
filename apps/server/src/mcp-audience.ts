// BOS-3722: the one table that says which Boss Man tools a run is offered, and what a call to one it may not use gets back.
//
// Before this, every caller was offered every tool (a ticket run: 53 tools, about 74,000 characters of tool text) and a
// tool the caller may not use was refused only when called: a CEO's run was spent on a tool refused for its role (BOS-3696,
// finding C7). Now three things read this file:
//   1. TOOL_AUDIENCE: the tools that EVERY action of is refused to some callers. `offerByAudience` leaves them out of the list
//      a run is shown, and answers a call to one with the table's own refusal, before the handler runs. The handlers keep
//      their per-action checks (a tool open to all callers with a few CEO-only actions is not in the table: it is "everyone").
//   2. PROFILE_TOOLS: the fixed lists of the Scrum Master's, the personal assistant's and a worker's chat servers.
//   3. wakeProfile: which role-specific lines a wake prompt carries (commit, record state, who it reports back to).
//   4. CODE_TEMPLATES / NON_CODE_TEMPLATES / loadsProjectInstructions (BOS-4253): which roles receive the
//      repository's developer hand-in file (CLAUDE.md / AGENTS.md / CONTEXT.md) — withheld from roles known
//      not to write code and from review wakes.
// Nothing here changes what a caller is allowed to do: each entry is a refusal the handlers already gave.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SCRUM_MASTER } from "./services/run-capabilities.js";

/**
 * Who is calling: the agent's role, the template it was hired from, its standing duty (if any), and whether it holds an
 * unfinished ticket with a branch; null when the call is not from an agent (owner chat).
 */
export type ToolCaller = { role: string; template: string | null; duty?: string | null; holdsBranchTicket?: boolean } | null;

/** Who may use a tool: any caller whose role is listed, or whose template is listed. `refusal` is what everyone else is told. */
export type Audience = {
  roles: readonly string[];
  templates?: readonly string[];
  /** Also a caller of any role that holds an unfinished ticket with a branch. */
  branchHolders?: true;
  refusal: string;
  /** A tool whose refusal depends on the action asked for (runs, security_alert) words it here; `refusal` is the fallback. */
  refusalFor?: (input: { action?: unknown }) => string | undefined;
  /**
   * The table only leaves the tool out of the list; a direct call still reaches the handler, which gives this same refusal in its
   * own order (assign_ticket: a tree-stopped run is told "outside the tree" first, which tests and agents rely on), or makes a
   * finer check than the table can (figures_reading: which files the branch changes).
   */
  listOnly?: true;
};

const CEO = ["ceo"] as const;
const CEO_OR_MANAGER = ["ceo", "manager"] as const;

const RUNS_STEER = "Only your company's CEO can steer runs.";
const RUNS_HISTORY = "Only your company's CEO or its Data & Analytics agent can read finished runs.";
const RUNS_COST = "Only your company's CEO or its Data & Analytics agent can read a run's cost records.";
const ALERT_READ = "Only the security reviewer and the CEO can read GitHub security alerts.";
const ALERT_CLOSE = "Only the security reviewer and the CEO can close GitHub security alerts.";
export const FIGURES_READING_DENIED =
  "Only your company's CEO, its Data & Analytics agent, or the assignee of a ticket whose branch changes that figures card's files can read it.";

/** Every tool that is refused, for every action, to the callers not named. A tool not listed here is offered to all. */
export const TOOL_AUDIENCE: Readonly<Record<string, Audience>> = {
  company_settings: { roles: CEO, refusal: "Only the CEO reads the company's saved Settings." },
  permission_report: { roles: CEO, refusal: "Only the CEO reads the permission report." },
  model_prices: { roles: CEO, refusal: "Only the CEO responsible for this server can decide a held price." },
  model_options: { roles: CEO, refusal: "Only your company's CEO can read the model choices." },
  propose_hire: { roles: CEO, refusal: "Only your company's CEO can hire." },
  propose_team: { roles: CEO, refusal: "Only your company's CEO can propose a team." },
  propose_model_change: { roles: CEO, refusal: "Only your company's CEO can propose a model change." },
  propose_rule: { roles: CEO, refusal: "Only your company's CEO can propose rules." },
  agent_instructions: { roles: CEO, refusal: "Only your company's CEO can read other agents' instructions." },
  update_instructions: { roles: CEO, refusal: "Only your company's CEO can change instructions." },
  rename_agent: { roles: CEO, refusal: "Only your company's CEO can rename an agent." },
  set_agent_picture: { roles: CEO, refusal: "Only your company's CEO can set an agent's picture." },
  handoff: { roles: CEO, refusal: "Only your company's CEO writes chapter handoffs." },
  pa_verdict: { roles: CEO, refusal: "Only your company's CEO marks the PA's answers." },
  standing_rules: { roles: CEO, refusal: "Only your company's CEO can change the standing rules." },
  notes: { roles: CEO, refusal: "Notes are only for your company's CEO for now. To suggest one, use request_note." },
  set_ticket_risk: { roles: CEO_OR_MANAGER, refusal: "Only your company's CEO or a manager can rate a ticket's risk." },
  roadmap: { roles: CEO_OR_MANAGER, templates: ["product-manager"], refusal: "Only your company's CEO, a manager or a product manager can change the roadmap." },
  assign_ticket: { roles: CEO_OR_MANAGER, refusal: "Only your company's CEO or a manager can assign tickets to colleagues.", listOnly: true },
  // Every action of runs is refused to anyone but the CEO and the Data & Analytics agent; which words depend on the action (the handler's own checks for the Data & Analytics agent stay).
  runs: {
    roles: CEO,
    templates: ["data-analytics"],
    refusal: RUNS_STEER,
    refusalFor: ({ action }) => (action === "history" || action === "wakes" || action === "repeat_watch" || action === "kinds" ? RUNS_HISTORY : action === "cost" ? RUNS_COST : RUNS_STEER),
  },
  security_alert: { roles: CEO, templates: ["security-reviewer"], refusal: ALERT_READ, refusalFor: ({ action }) => (action === "close" ? ALERT_CLOSE : ALERT_READ) },
  github_reply: { roles: CEO, templates: ["support"], refusal: "Only the Support agent and the CEO can answer on GitHub." },
  figures_reading: { roles: CEO, templates: ["data-analytics"], branchHolders: true, refusal: FIGURES_READING_DENIED, listOnly: true },
};

/** Whether this caller is offered the tool, and may call it. Tools not in the table are for everyone. */
export function mayUseTool(tool: string, who: ToolCaller): boolean {
  const a = TOOL_AUDIENCE[tool];
  if (!a) return true;
  return !!who && (a.roles.includes(who.role) || (!!who.template && !!a.templates?.includes(who.template)) || (!!a.branchHolders && !!who.holdsBranchTicket));
}

/** The refusal for a caller who may not use the tool, or null when they may. */
export function toolRefusal(tool: string, who: ToolCaller, input: { action?: unknown } = {}): string | null {
  if (mayUseTool(tool, who)) return null;
  const a = TOOL_AUDIENCE[tool];
  return a ? (a.refusalFor?.(input) ?? a.refusal) : null;
}

/** The tools a caller is offered out of a list of registered names. */
export const offeredTools = (names: readonly string[], who: ToolCaller): string[] => names.filter((n) => mayUseTool(n, who));

/** The fixed tool lists of the servers that are not offered by who is calling. */
export const PROFILE_TOOLS = {
  /** The Scrum Master's tools (BOS-58): reads, ticket_reply, and the watchdog tool with its few actions. Nothing that changes a ticket's state, risk, priority or work. */
  scrumMaster: new Set(["tickets", "wiki", "whats_new", "list_my_work", "board", "ticket_reply", "open_attachment", "watchdog", "network_guard_addresses"]) as ReadonlySet<string>,
  /** The personal assistant's tools (R87): all reads. Anything else is never registered for it. */
  assistant: new Set(["tickets", "decisions", "list_my_work", "wiki", "whats_new", "board", "network_guard_addresses"]) as ReadonlySet<string>,
  /** An ordinary agent's owner chat: the ticket tools its runs have for its own tickets (BOS-1300). */
  chatWorker: new Set(["ticket_reply", "schedule_check", "clear_check", "attach_image", "network_guard_addresses"]) as ReadonlySet<string>,
};

/**
 * What a wake prompt tells a run to do, by the kind of run it is (BOS-3713 made the review wake differ; this is the one place
 * it is decided): a reviewer's folder is a copy of the branch, so it commits nothing, records no ticket state and opens no tickets.
 */
export type WakeProfile = { commitsWork: boolean; recordsState: boolean; runsChecks: boolean; reportsBackAs: "worker" | "reviewer" };
export const wakeProfile = (reviewing: boolean): WakeProfile =>
  reviewing
    ? { commitsWork: false, recordsState: false, runsChecks: false, reportsBackAs: "reviewer" }
    : { commitsWork: true, recordsState: true, runsChecks: true, reportsBackAs: "worker" };

/**
 * BOS-4253 (trim 2 from BOS-3708): hire templates whose role changes code and hands work in on a branch.
 */
export const CODE_TEMPLATES: ReadonlySet<string> = new Set(["engineer", "senior-dev", "senior-infra", "qa"]);

/**
 * BOS-4253 (trim 2 from BOS-3708): hire templates whose role is known not to write code on a branch.
 * Withholding the repository's developer hand-in / instruction files (CLAUDE.md, AGENTS.md, CONTEXT.md)
 * only from roles known not to write code keeps Blank hires, template-less proposals, and imported
 * developers working without losing repository check and test rules.
 */
export const NON_CODE_TEMPLATES: ReadonlySet<string> = new Set([
  "product-manager",
  "security-reviewer",
  "adversarial-reviewer",
  "researcher",
  "writer",
  "data-analytics",
  "support",
  "scrum-master",
  "assistant",
  "release-manager",
  "designer",
]);

/**
 * Whether a run should load the repository's developer hand-in / project instruction files (BOS-4253).
 * Withholds them from callers known not to write code: non-agent callers, review wakes, CEO, managers,
 * the named non-code templates, and standing duties (wiki, assistant, second_reader, etc.) — except a
 * developer on a code template whom the owner picked as Scrum Master in Settings, whose coding runs still
 * need the file. Workers with no template and no duty (Blank hires, template-less hires, imported agents)
 * load the file so they never silently lose repository check and test rules.
 */
export function loadsProjectInstructions(who: ToolCaller, reviewing = false): boolean {
  if (!who || reviewing) return false;
  if (who.role !== "worker") return false;
  if (who.template && NON_CODE_TEMPLATES.has(who.template)) return false;
  if (who.duty) return who.duty === SCRUM_MASTER && !!who.template && CODE_TEMPLATES.has(who.template);
  return true;
}

type ListHandler = (request: unknown, extra: unknown) => Promise<{ tools: Array<{ name: string }> }>;

/**
 * Wraps `registerTool` on a server before any tool is registered: a call to a tool in TOOL_AUDIENCE the caller may not use is
 * answered with the table's refusal (the handler never runs), and the tool is left out of the list the run is shown. Every
 * tool not in the table registers and lists exactly as before.
 */
export function offerByAudience<S extends McpServer>(server: S, who: ToolCaller): S {
  const register = server.registerTool.bind(server);
  let listed = false;
  server.registerTool = ((name: string, config: never, cb: (...a: unknown[]) => unknown) => {
    const refused = !mayUseTool(name, who) && !TOOL_AUDIENCE[name]?.listOnly;
    const refuse = async (input?: { action?: unknown }) => ({ content: [{ type: "text" as const, text: toolRefusal(name, who, input ?? {}) ?? "Refused." }], isError: true });
    const tool = register(name, config, (refused ? refuse : cb) as never);
    // The SDK builds its tools/list handler on the first registration; replace it once with one that leaves out what this caller can't use.
    if (!listed) {
      const handlers = (server.server as unknown as { _requestHandlers?: Map<string, ListHandler> })._requestHandlers;
      const original = handlers?.get("tools/list");
      // Fail fast: if the SDK moves this private map, every tool would be listed to every caller without a word.
      if (!original) throw new Error("offerByAudience: the MCP SDK no longer builds tools/list where this expects it; update mcp-audience.ts.");
      listed = true;
      handlers!.set("tools/list", async (request, extra) => {
        const r = await original(request, extra);
        return { ...r, tools: r.tools.filter((t) => mayUseTool(t.name, who)) };
      });
    }
    return tool;
  }) as never;
  return server;
}
