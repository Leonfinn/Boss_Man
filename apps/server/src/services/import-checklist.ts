// BOS-3269: "Finish moving in", the one ordered list an import leaves the owner instead of a handful of separate cards.
// The steps are worked out from what is actually set up (a secret typed in again, funding, unpausing, network access,
// releasing parked tickets), so each ticks itself the next time the page loads. Only companies imported after this
// change carry `importedAt`; every other company gets null here and keeps whatever cards it already had.
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, companies, mcpServers, projects, secretGrants, secrets, tickets } from "../db/schema.js";
import type { ImportWishes } from "../db/schema.js";

export type ImportStepId = "secrets" | "funding" | "unpause" | "network" | "tickets";

/** One step: what it is, whether it is done, the button path to do it, and the plain lines under it. */
export type ImportStep = {
  id: ImportStepId;
  title: string;
  /** The button path in the app (Settings → …), or a plain instruction when the work is outside Boss Man's screens. */
  path: string;
  done: boolean;
  /** What the step covers, in plain words; empty for a step with nothing to do. */
  lines: string[];
};

export type ImportChecklist = {
  /** The imported company's name, so the heading reads "Finish moving in: <name>". */
  name: string;
  steps: ImportStep[];
  /** How many steps are done, and how many there are, for the dashboard's progress line. */
  done: number;
  total: number;
};

const TITLES: Record<ImportStepId, string> = {
  secrets: "Type in your secrets again",
  funding: "Choose what pays for each agent",
  unpause: "Unpause the agents you want working",
  network: "Let the network reach its services",
  tickets: "Release the parked tickets",
};

const PATHS: Record<ImportStepId, string> = {
  secrets: "Settings → Secrets",
  funding: "Settings → Agents",
  unpause: "Settings → Agents",
  network: "Settings → This host → Network guard",
  tickets: "Board",
};

/**
 * The five-step list for a company the import left with things to finish. Null when the company wasn't imported after
 * this change (so an older company never grows a new list), or it is unknown.
 */
export async function importChecklist(db: Db, companyId: string): Promise<ImportChecklist | null> {
  const [c] = await db.select({ id: companies.id, name: companies.name, importedAt: companies.importedAt, wishes: companies.importWishes }).from(companies).where(eq(companies.id, companyId));
  if (!c || !c.importedAt) return null;
  // A company imported before this change has no wishes stored; the flag alone is enough to say there is no list.
  const w: ImportWishes = c.wishes ?? { secrets: [], funding: { agents: [] }, unpause: { agents: [] }, network: [], parkedTickets: [] };

  // (1) Secrets: a global secret by that name, granted as the env name to this company. Values are never read here.
  const grants = w.secrets.length ? await db.select({ secretName: secrets.name, envName: secretGrants.envName }).from(secretGrants).innerJoin(secrets, eq(secrets.id, secretGrants.secretId)).where(eq(secretGrants.companyId, companyId)) : [];
  const typed = new Set(grants.map((g) => `${g.secretName}\u0000${g.envName}`));
  const secretOpen = w.secrets.filter((s) => !typed.has(`${s.name}\u0000${s.envName}`));
  const secretLines = w.secrets.map((s) => `${s.name} (as ${s.envName}${s.agents.length ? `, for ${s.agents.join(", ")}` : ""})`);

  // (2) Funding: every agent in the package has a funding source. Read the live agent rows by name.
  const wishAgents = [...new Set([...w.funding.agents, ...w.unpause.agents])];
  const rows = wishAgents.length ? await db.select({ id: agents.id, name: agents.name, paused: agents.paused, fundingSourceId: agents.fundingSourceId }).from(agents).where(and(eq(agents.companyId, companyId), inArray(agents.name, wishAgents))) : [];
  const byName = new Map(rows.map((r) => [r.name, r]));
  const noFunding = w.funding.agents.filter((n) => !byName.get(n)?.fundingSourceId);

  // (3) Unpause: every agent the package wanted working has been started (paused is false).
  const stillPaused = w.unpause.agents.filter((n) => byName.get(n)?.paused !== false);

  // (4) Network: each private or stack address the company's services need is trusted, so the guard keeps it.
  const netNames = w.network.map((n) => n.name);
  const [toolRows, projRows] = netNames.length
    ? await Promise.all([db.select({ name: mcpServers.name, allowPrivate: mcpServers.allowPrivate }).from(mcpServers).where(eq(mcpServers.companyId, companyId)), db.select({ name: projects.name, allowPrivate: projects.allowPrivate }).from(projects).where(eq(projects.companyId, companyId))])
    : [[], []];
  const trusted = new Set([...toolRows.filter((t) => t.allowPrivate).map((t) => `tool\u0000${t.name}`), ...projRows.filter((p) => p.allowPrivate).map((p) => `git\u0000${p.name}`)]);
  const netOpen = w.network.filter((n) => !trusted.has(`tool\u0000${n.name}`) && !trusted.has(`git\u0000${n.name}`));

  // (5) Parked tickets: each has left Backlog (the owner or the CEO moved it on).
  const parked = w.parkedTickets.length ? await db.select({ id: tickets.id, title: tickets.title, systemState: tickets.systemState }).from(tickets).where(and(eq(tickets.companyId, companyId), inArray(tickets.id, w.parkedTickets.map((t) => t.id)))) : [];
  const parkedState = new Map(parked.map((t) => [t.id, t.systemState]));
  const stillParked = w.parkedTickets.filter((t) => parkedState.get(t.id) === "backlog");

  const steps: ImportStep[] = [
    { id: "secrets", title: TITLES.secrets, path: PATHS.secrets, done: secretOpen.length === 0, lines: secretLines },
    { id: "funding", title: TITLES.funding, path: PATHS.funding, done: noFunding.length === 0, lines: w.funding.agents },
    { id: "unpause", title: TITLES.unpause, path: PATHS.unpause, done: stillPaused.length === 0, lines: w.unpause.agents },
    { id: "network", title: TITLES.network, path: PATHS.network, done: netOpen.length === 0, lines: w.network.map((n) => `${n.name} (${n.address})`) },
    { id: "tickets", title: TITLES.tickets, path: PATHS.tickets, done: stillParked.length === 0, lines: w.parkedTickets.map((t) => (t.ref ? `${t.ref}: ${t.title}` : t.title)) },
  ];
  return { name: c.name, steps, done: steps.filter((s) => s.done).length, total: steps.length };
}
