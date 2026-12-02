// Settings → This server → Extra addresses for a company (BOS-3267), owner session only.
//
// The owner opens one home-network host:port (a NAS API, Home Assistant, a router) for one company's runners. It goes into
// that company's allow list through the same path as its tool servers and git hosts (launcher.allowFor → PUT
// /runners/<slug>/allow), and the guard reads it again within about 15 seconds: no runner rebuild, no .env edit.
//
// Only the owner writes here. There is no tool for agents (an agent asks on a card and the owner adds it), and company
// packages carry no extras, so an import can never open an address. Every add and remove leaves an activity line with the
// address and the company, never a secret.
import { lookup as dnsLookup } from "node:dns/promises";
import { eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db } from "../db/client.js";
import { companies, companyNetworkExtras } from "../db/schema.js";
import { record } from "../services/activity.js";
import type { HostLookup, launcherService } from "../services/launcher.js";
import { checkExtraAddress, LAUNCHER_ALLOW_MAX, MAX_EXTRAS_PER_COMPANY, NOTE_MAX } from "../services/netguard-extras.js";

const IdParam = z.object({ id: z.string().uuid() });
const AddInput = z.object({
  address: z.string().max(300),
  note: z.string().trim().max(NOTE_MAX, `Keep the note to ${NOTE_MAX} characters.`).default(""),
  /** The owner's tick for an address in 172.16.0.0/12, where Docker's own networks live. */
  confirmDockerRange: z.boolean().default(false),
});

/** How long the form waits for the launcher before saying the list will follow (the sync carries on in the background). */
const SYNC_WAIT_MS = 10_000;

export function netguardExtrasRoutes(owner: FastifyInstance, deps: { db: Db; launch: ReturnType<typeof launcherService>; lookup?: HostLookup }) {
  const { db, launch } = deps;
  const lookup: HostLookup = deps.lookup ?? (async (host) => (await dnsLookup(host, { all: true })).map((r) => r.address));

  const syncSoon = async (companyId: string) => {
    const sync = launch.syncAllow(companyId);
    return Promise.race([sync, new Promise<"later">((r) => setTimeout(() => r("later"), SYNC_WAIT_MS).unref())]);
  };

  owner.get("/api/netguard-extras", async () => {
    const own = await launch.ownAllows();
    const cos = await db.select({ id: companies.id, name: companies.name }).from(companies).orderBy(companies.name);
    return { extras: own.extras, companies: cos, limits: { perCompany: MAX_EXTRAS_PER_COMPANY, noteLength: NOTE_MAX } };
  });

  owner.post("/api/companies/:id/netguard-extras", async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const b = AddInput.parse(req.body);
    const [co] = await db.select({ id: companies.id, name: companies.name }).from(companies).where(eq(companies.id, id));
    if (!co) return reply.code(404).send({ error: "not_found" });
    const checked = await checkExtraAddress(b.address, lookup);
    if (!checked.ok) return reply.code(400).send({ error: "refused", message: checked.reason });
    if (checked.needsDockerTick && !b.confirmDockerRange)
      return reply.code(409).send({ error: "needs_confirm", message: "This address is in a range Docker also uses for Boss Man's own containers (172.16.0.0 to 172.31.255.255). Tick the box to confirm it is a real device on your network, not part of Boss Man." });
    const tooMany = (message: string) => reply.code(409).send({ error: "too_many", message });
    const perCompanyMsg = `A company can have ${MAX_EXTRAS_PER_COMPANY} extra addresses at most. Remove one first.`;
    const wholeListMsg = `This company's whole network guard list can hold ${LAUNCHER_ALLOW_MAX} addresses, and adding this would pass that. Remove one first.`;
    // The company's tool servers, git hosts and Penpot, which share the launcher's limit of 100 with the extras (read before the
    // transaction: the transaction's own queries must not wait on a second connection).
    const base = await launch.allowBase(id);
    // One transaction under a per-company lock held by the database, so the count, the check and the insert are one step: two
    // adds from two tabs, or from two server processes during an update overlap, queue behind each other and the second sees the
    // first's rows. A crash or an error anywhere inside rolls the whole add back, so no rows are left over a limit.
    const outcome = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`netguard-extras:${id}`}))`);
      const existing = (await tx.select({ address: companyNetworkExtras.address }).from(companyNetworkExtras).where(eq(companyNetworkExtras.companyId, id))).map((r) => r.address);
      if (existing.length + checked.addresses.length > MAX_EXTRAS_PER_COMPANY) return { refused: perCompanyMsg } as const;
      // The launcher refuses a whole list over 100 entries, so never send one (the tool servers and git hosts count too).
      if (new Set([...base, ...existing, ...checked.addresses]).size > LAUNCHER_ALLOW_MAX) return { refused: wholeListMsg } as const;
      const inserted = await tx
        .insert(companyNetworkExtras)
        .values(checked.addresses.map((address) => ({ companyId: id, address, note: b.note, allowPrivate: checked.allowPrivate })))
        .onConflictDoNothing()
        .returning({ address: companyNetworkExtras.address });
      if (inserted.length === 0) return { duplicate: true } as const;
      // The activity line is part of the same step: an add with no line (or a line with no add) can't be left behind.
      await record(tx, { companyId: id, kind: "settings", summary: `Owner opened ${inserted.map((r) => r.address).join(", ")} for ${co.name} (network guard extra address)` });
      return { rows: inserted } as const;
    });
    if (outcome.refused !== undefined) return tooMany(outcome.refused);
    if (!outcome.rows) return reply.code(409).send({ error: "already_added", message: "This company already has that address." });
    return reply.code(201).send({ added: outcome.rows.map((r) => r.address), sync: await syncSoon(id) });
  });

  owner.delete("/api/netguard-extras/:id", async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const [row] = await db.delete(companyNetworkExtras).where(eq(companyNetworkExtras.id, id)).returning({ companyId: companyNetworkExtras.companyId, address: companyNetworkExtras.address });
    if (!row) return reply.code(404).send({ error: "not_found" });
    const [co] = await db.select({ name: companies.name }).from(companies).where(eq(companies.id, row.companyId));
    await record(db, { companyId: row.companyId, kind: "settings", summary: `Owner closed ${row.address} for ${co?.name ?? "a company"} (network guard extra address)` });
    return { removed: row.address, sync: await syncSoon(row.companyId) };
  });
}
