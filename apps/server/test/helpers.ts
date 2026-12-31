import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { agents, companies } from "../src/db/schema.js";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import type { LiveValidator } from "../src/services/secrets.js";
import type { PortalLimits } from "../src/portal.js";

export async function makeApp(opts: { liveValidator?: LiveValidator; mailTlsOptions?: import("node:tls").ConnectionOptions; portalLimits?: Partial<PortalLimits>; portalUrl?: string } = {}) {
  const { db, close } = await openPglite();
  const master = { version: 1, key: randomBytes(32) };
  const built = await buildApp({ db, master, secureCookies: false, liveValidator: opts.liveValidator, mailTlsOptions: opts.mailTlsOptions, portalLimits: opts.portalLimits, portalUrl: opts.portalUrl });
  return { ...built, db, master, close: async () => (await built.app.close(), await close()) };
}

export type TestApp = Awaited<ReturnType<typeof makeApp>>;

/** Sets up the owner and returns a cookie header for authenticated requests. */
export async function signIn(t: TestApp): Promise<{ cookie: string }> {
  const res = await t.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  if (res.statusCode !== 201) throw new Error(`setup failed: ${res.statusCode} ${res.body}`);
  const c = res.cookies.find((x) => x.name === "bm_session");
  if (!c) throw new Error("no session cookie");
  return { cookie: `bm_session=${c.value}` };
}

/** The owner approves a ticket: the request returns 202 at once, so wait for the landing to finish and fold its outcome into the answer. */
export async function approveAndWait(req: (method: "GET" | "POST", url: string, payload?: unknown) => Promise<{ statusCode: number; json: () => any }>, ticketId: string) {
  const res = await req("POST", `/api/tickets/${ticketId}/review`, { verdict: "approved" });
  if (res.statusCode !== 202) return res;
  for (let i = 0; i < 200; i++) {
    const { landing } = (await req("GET", `/api/tickets/${ticketId}/landing`)).json();
    if (landing?.state === "finished") return { statusCode: 202, json: () => ({ ...res.json(), outcome: landing.outcome, message: landing.text, landing }) };
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("landing never finished");
}

/**
 * Names (or un-names) an agent as a security reviewer in its company's Settings > Reviews, at the
 * critical tier only so other tiers' tickets don't gain a security review. The skill add flow's
 * Security Reviewer is any agent named there (BOS-198).
 */
export async function nameSecurityReviewer(db: TestApp["db"], agentId: string, on = true) {
  const [a] = await db.select({ companyId: agents.companyId }).from(agents).where(eq(agents.id, agentId));
  const [c] = await db.select({ policy: companies.reviewPolicy }).from(companies).where(eq(companies.id, a!.companyId));
  const { security: _, ...rest } = c!.policy.critical.kinds ?? {};
  await db.update(companies).set({ reviewPolicy: { ...c!.policy, critical: { ...c!.policy.critical, kinds: on ? { ...rest, security: agentId } : rest } } }).where(eq(companies.id, a!.companyId));
}

/**
 * The shared test team (BOS-4237): one active, one paused and one retired agent in one company, with their ids.
 * Retirement sets `retiredAt` and `paused`, the shape retire leaves behind. Every agent-list test uses this team,
 * so a list that shows agents but forgets the `currentAgents(companyId)` filter leaks the retired one and fails.
 */
export async function seedTeam(
  db: TestApp["db"],
  companyId: string,
  overrides: { active?: Partial<typeof agents.$inferInsert>; paused?: Partial<typeof agents.$inferInsert>; retired?: Partial<typeof agents.$inferInsert> } = {},
): Promise<{ active: string; paused: string; retired: string }> {
  const [active] = await db.insert(agents).values({ companyId, name: "Active Hand", role: "worker", agentKind: "claude", ...overrides.active } as never).returning({ id: agents.id });
  const [paused] = await db.insert(agents).values({ companyId, name: "On Break", role: "worker", agentKind: "claude", paused: true, ...overrides.paused } as never).returning({ id: agents.id });
  const [retired] = await db.insert(agents).values({ companyId, name: "Gone Away", role: "worker", agentKind: "claude", paused: true, retiredAt: new Date(), ...overrides.retired } as never).returning({ id: agents.id });
  return { active: active!.id, paused: paused!.id, retired: retired!.id };
}

/**
 * The one check every agent-list test shares (BOS-4237): the list carries the active and paused agents of the
 * shared team, and leaves the retired one out. `idsOf` turns a list row into its agent id.
 */
export function expectCurrentTeamOnly<T>(rows: T[], team: { active: string; paused: string; retired: string }, idsOf: (row: T) => string | null, listName: string, opts: { paused?: boolean } = {}): void {
  const ids = rows.map(idsOf);
  if (ids.includes(team.retired)) throw new Error(`${listName} shows the retired agent from the shared test team; it must read through currentAgents(companyId).`);
  const expected = opts.paused === false ? [["active", team.active]] as const : [["active", team.active], ["paused", team.paused]] as const;
  for (const [what, id] of expected) {
    if (!ids.includes(id)) throw new Error(`${listName} leaves out the ${what} agent from the shared test team; it must read through currentAgents(companyId).`);
  }
}

