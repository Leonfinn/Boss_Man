// BOS-3269: "Finish moving in", the one ordered list an import leaves the owner instead of a handful of separate cards.
// The steps are worked out from what is actually set up (a secret typed in again, funding, unpausing, network access,
// releasing parked tickets), so each ticks itself the next time the page loads. Only companies imported after this
// change carry `importedAt`; every other company gets null here and keeps whatever cards it already had.
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, companies, companyNetworkExtras, mcpServers, projects, secretGrants, secrets, tickets } from "../db/schema.js";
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
  funding: "Agents",
  unpause: "Agents",
  network: "Settings → This server → This host → Network guard",
  tickets: "Board",
};

/**
 * The five-step list for a company the import left with things to finish. Null when the company wasn't imported after
 * this change (so an older company never grows a new list), or it is unknown.
 */
export async function importChecklist(db: Db, companyId: string): Promise<ImportChecklist | null> {
  const [c] = await db.select({ id: companies.id, name: companies.name, importedAt: companies.importedAt, wishes: companies.importWishes, dismissedAt: companies.importChecklistDismissedAt }).from(companies).where(eq(companies.id, companyId));
  // No list for a company that wasn't imported after this change, or one whose owner has hidden it (BOS-3269 review).
  if (!c || !c.importedAt || c.dismissedAt) return null;
  // A company imported before this change has no wishes stored; the flag alone is enough to say there is no list.
  const w: ImportWishes = c.wishes ?? { secrets: [], funding: { agents: [] }, unpause: { agents: [] }, network: [], parkedTickets: [] };
  const skipped = new Set(w.skipped ?? []);

  // (1) Secrets: a global secret by that name, granted as the env name to this company. Values are never read here.
  // A secret not yet typed in doesn't exist at import, so it stays open until it is granted; a secret the owner won't
  // use, or grants under another env name, is left with the step's Skip or the list's Hide control.
  const grants = w.secrets.length ? await db.select({ secretName: secrets.name, envName: secretGrants.envName }).from(secretGrants).innerJoin(secrets, eq(secrets.id, secretGrants.secretId)).where(eq(secretGrants.companyId, companyId)) : [];
  const typed = new Set(grants.map((g) => `${g.secretName}\u0000${g.envName}`));
  const secretOpen = w.secrets.filter((s) => !typed.has(`${s.name}\u0000${s.envName}`));
  const secretLines = w.secrets.map((s) => `${s.name} (as ${s.envName}${s.agents.length ? `, for ${s.agents.join(", ")}` : ""})`);

  // (2) Funding and (3) unpause: match the live agent rows by id, so a rename doesn't lose them. An agent that was
  // deleted or retired is treated as done: the owner has chosen it out of the team, so its step shouldn't hold the list.
  const wishIds = [...new Set([...w.funding.agents, ...w.unpause.agents].map((a) => a.id))];
  const rows = wishIds.length ? await db.select({ id: agents.id, paused: agents.paused, fundingSourceId: agents.fundingSourceId, retiredAt: agents.retiredAt }).from(agents).where(and(eq(agents.companyId, companyId), inArray(agents.id, wishIds))) : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const noFunding = w.funding.agents.filter((a) => {
    const r = byId.get(a.id);
    return r && !r.retiredAt && !r.fundingSourceId;
  });
  const stillPaused = w.unpause.agents.filter((a) => {
    const r = byId.get(a.id);
    return r && !r.retiredAt && r.paused !== false;
  });

  // (4) Network: each private or stack address the company's services need is trusted, so the guard keeps it. A row is
  // trusted when the import's tick set `allowPrivate` on it (BOS-708), or the owner has since allowed the same host:port
  // under Settings → This host → Network guard → Extra addresses (BOS-3267): the import tick only sets the flag once, so an
  // address allowed later in Settings would otherwise leave this step open until the owner pressed Skip (BOS-3322).
  const netNames = w.network.map((n) => n.name);
  const [toolRows, projRows, extraRows] = netNames.length
    ? await Promise.all([
        db.select({ name: mcpServers.name, allowPrivate: mcpServers.allowPrivate }).from(mcpServers).where(eq(mcpServers.companyId, companyId)),
        db.select({ name: projects.name, allowPrivate: projects.allowPrivate }).from(projects).where(eq(projects.companyId, companyId)),
        db.select({ address: companyNetworkExtras.address, allowPrivate: companyNetworkExtras.allowPrivate }).from(companyNetworkExtras).where(eq(companyNetworkExtras.companyId, companyId)),
      ])
    : [[], [], []];
  const trusted = new Set([...toolRows.filter((t) => t.allowPrivate).map((t) => `tool\u0000${t.name}`), ...projRows.filter((p) => p.allowPrivate).map((p) => `git\u0000${p.name}`)]);
  // An extra the owner added is trusted for the guard only when it resolved to a private address (the launcher's rule);
  // match the host:port case-insensitively, as the guard does.
  const allowedExtras = new Set(extraRows.filter((x) => x.allowPrivate).map((x) => x.address.toLowerCase()));
  const netOpen = w.network.filter((n) => !trusted.has(`tool\u0000${n.name}`) && !trusted.has(`git\u0000${n.name}`) && !allowedExtras.has(n.address.toLowerCase()));

  // (5) Parked tickets: each has left Backlog (the owner or the CEO moved it on). A ticket the owner deleted is done.
  const parked = w.parkedTickets.length ? await db.select({ id: tickets.id, systemState: tickets.systemState }).from(tickets).where(and(eq(tickets.companyId, companyId), inArray(tickets.id, w.parkedTickets.map((t) => t.id)))) : [];
  const parkedState = new Map(parked.map((t) => [t.id, t.systemState]));
  const stillParked = w.parkedTickets.filter((t) => parkedState.get(t.id) === "backlog");

  const steps: ImportStep[] = [
    { id: "secrets", title: TITLES.secrets, path: PATHS.secrets, done: skipped.has("secrets") || secretOpen.length === 0, lines: secretLines },
    { id: "funding", title: TITLES.funding, path: PATHS.funding, done: skipped.has("funding") || noFunding.length === 0, lines: w.funding.agents.map((a) => a.name) },
    { id: "unpause", title: TITLES.unpause, path: PATHS.unpause, done: skipped.has("unpause") || stillPaused.length === 0, lines: w.unpause.agents.map((a) => a.name) },
    { id: "network", title: TITLES.network, path: PATHS.network, done: skipped.has("network") || netOpen.length === 0, lines: w.network.map((n) => `${n.name} (${n.address})`) },
    { id: "tickets", title: TITLES.tickets, path: PATHS.tickets, done: skipped.has("tickets") || stillParked.length === 0, lines: w.parkedTickets.map((t) => (t.ref ? `${t.ref}: ${t.title}` : t.title)) },
  ];
  return { name: c.name, steps, done: steps.filter((s) => s.done).length, total: steps.length };
}
