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
import { count, eq, inArray } from "drizzle-orm";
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

/** Runs the jobs for one company one after another (a failed job doesn't stop the next). */
// shortcut: per-process queue, lost on restart harmlessly (an add in flight is retried by the owner); a second server process is covered by the count re-check after the insert. Entries delete themselves when the chain drains.
const chains = new Map<string, Promise<unknown>>();
function oneAtATime<T>(key: string, job: () => Promise<T>): Promise<T> {
  const run = (chains.get(key) ?? Promise.resolve()).then(job, job);
  const tail = run.catch(() => undefined);
  chains.set(key, tail);
  void tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
  return run;
}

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
    const extrasNow = async () => (await db.select({ n: count() }).from(companyNetworkExtras).where(eq(companyNetworkExtras.companyId, id)))[0]?.n ?? 0;
    // Count check and insert run one at a time per company (two owner tabs, a retry beside another add), so two adds that each
    // fit alone can't both pass the same count. The check after the insert covers what this lock can't see: another server
    // process during an update overlap, or a tool server added to the same company at the same moment.
    const outcome = await oneAtATime(id, async () => {
      if ((await extrasNow()) + checked.addresses.length > MAX_EXTRAS_PER_COMPANY) return { refused: perCompanyMsg } as const;
      // The launcher refuses a whole list over 100 entries, so never send one (the tool servers and git hosts count too).
      if ((await launch.allowSize(id)) + checked.addresses.length > LAUNCHER_ALLOW_MAX) return { refused: wholeListMsg } as const;
      const inserted = await db
        .insert(companyNetworkExtras)
        .values(checked.addresses.map((address) => ({ companyId: id, address, note: b.note, allowPrivate: checked.allowPrivate })))
        .onConflictDoNothing()
        .returning({ id: companyNetworkExtras.id, address: companyNetworkExtras.address });
      if (inserted.length === 0) return { duplicate: true } as const;
      // Fails closed: when two adds from different processes both pass, the one that commits last sees both and takes its own back.
      const tooBig = (await extrasNow()) > MAX_EXTRAS_PER_COMPANY ? perCompanyMsg : (await launch.allowSize(id)) > LAUNCHER_ALLOW_MAX ? wholeListMsg : null;
      if (tooBig) {
        await db.delete(companyNetworkExtras).where(inArray(companyNetworkExtras.id, inserted.map((r) => r.id)));
        return { refused: tooBig } as const;
      }
      return { rows: inserted } as const;
    });
    if (outcome.refused !== undefined) return tooMany(outcome.refused);
    if (!outcome.rows) return reply.code(409).send({ error: "already_added", message: "This company already has that address." });
    const { rows } = outcome;
    await record(db, { companyId: id, kind: "settings", summary: `Owner opened ${rows.map((r) => r.address).join(", ")} for ${co.name} (network guard extra address)` });
    return reply.code(201).send({ added: rows.map((r) => r.address), sync: await syncSoon(id) });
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
