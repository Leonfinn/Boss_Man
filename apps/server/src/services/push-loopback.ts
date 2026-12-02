/**
 * `push-loopback` (DR-085, BOS-3246, case D5): after each phone push, read the message back from the same ntfy topic by its id.
 * Not found two minutes later, on two pushes in a row, means the push service is accepting pushes it does not keep: the
 * owner's phone would get nothing and "ntfy accepted the last push" (addons.ts) would still say so.
 *
 * What this proves, and what it does not: the push service stored the message and serves it. It does NOT prove the phone
 * showed it; nothing on the phone reports back, so that part is left out (and the fault words say so).
 *
 * If the server cannot read its own topic (the publish token may be write-only: 401/403), the status becomes "can't read" and
 * the kind stays off, instead of a fault that would always be true. Works with any ntfy server (`id` filter on the poll read).
 */
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { settings } from "../db/schema.js";
import type { AdapterDetector, Candidate } from "./ledger-types.js";

export const PUSH_LOOPBACK_KEY = "push_loopback";
/** How long after a push it is read back: ntfy has stored it in far less; two minutes is the design's figure. */
export const READBACK_AFTER_MS = 2 * 60_000;
/** A push that could not be read back (the server did not answer) for this long is dropped without a verdict. */
const GIVE_UP_MS = 30 * 60_000;
const KEEP = 20;
/** Pushes in a row not found before a fault. */
export const MISSES_IN_A_ROW = 2;

export type PushEntry = { id: string; sentAt: string; result: "pending" | "found" | "missing" | "dropped" };
export type PushLoopbackState = { pushes: PushEntry[]; /** Set once when a read was refused; the kind stays off while it is set and the settings still name the same server. */ cantRead?: { at: string; status: number; server: string } };

export type NtfyTarget = { url: string; topic: string; token: string | null };

export function pushLoopbackService(db: Db, deps: { ntfy: () => Promise<NtfyTarget | null>; fetch?: typeof fetch; now?: () => Date; log?: (m: string) => void }): AdapterDetector & {
  /** Called by notifications.ts push() with the id ntfy answered with. Best effort: never throws. */
  recordSent: (id: string | null, at: Date) => Promise<void>;
  state: () => Promise<PushLoopbackState>;
} {
  const doFetch = deps.fetch ?? fetch;

  async function read(): Promise<PushLoopbackState> {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, PUSH_LOOPBACK_KEY));
    const v = row?.value as Partial<PushLoopbackState> | undefined;
    return { pushes: Array.isArray(v?.pushes) ? v.pushes : [], ...(v?.cantRead ? { cantRead: v.cantRead } : {}) };
  }
  const write = async (value: PushLoopbackState) => {
    await db.insert(settings).values({ key: PUSH_LOOPBACK_KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
  };

  /** One read of the topic for one message id: found, missing, "cant" (refused), or "unknown" (no answer: try again later). */
  async function readBack(target: NtfyTarget, id: string): Promise<"found" | "missing" | "unknown" | { refused: number }> {
    const base = new URL(target.url);
    if (!base.pathname.endsWith("/")) base.pathname += "/";
    base.search = "";
    base.hash = "";
    const url = `${base.toString()}${encodeURIComponent(target.topic)}/json?poll=1&since=all&id=${encodeURIComponent(id)}`;
    let res: Response;
    try {
      res = await doFetch(url, { headers: target.token ? { authorization: `Bearer ${target.token}` } : {}, signal: AbortSignal.timeout(10_000) });
    } catch {
      return "unknown";
    }
    if (res.status === 401 || res.status === 403) return { refused: res.status };
    if (!res.ok) return "unknown";
    const text = await res.text().catch(() => null);
    if (text === null) return "unknown";
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const m = JSON.parse(line) as { id?: string; event?: string };
        if (m.event === "message" && m.id === id) return "found";
      } catch {
        // not a message line
      }
    }
    return "missing";
  }

  return {
    // The read is one small request per push; the ledger's minute pass is as often as a 2-minute deadline needs.
    async recordSent(id, at) {
      if (!id) return;
      try {
        const s = await read();
        await write({ ...s, pushes: [...s.pushes, { id, sentAt: at.toISOString(), result: "pending" as const }].slice(-KEEP) });
      } catch (err) {
        deps.log?.(`push loopback: not recorded: ${(err as Error).message}`);
      }
    },

    state: read,

    async find(t, home): Promise<Candidate[]> {
      const target = await deps.ntfy();
      if (!target) return [];
      const s = await read();
      // A refusal is remembered against the server it came from: a changed address or token tries again.
      if (s.cantRead && s.cantRead.server === target.url) return [];
      let changed = false;
      let next: PushLoopbackState = { pushes: s.pushes };
      for (const p of s.pushes) {
        if (p.result !== "pending" || t.getTime() - Date.parse(p.sentAt) < READBACK_AFTER_MS) continue;
        const r = await readBack(target, p.id);
        if (typeof r === "object") {
          next = { pushes: next.pushes, cantRead: { at: t.toISOString(), status: r.refused, server: target.url } };
          changed = true;
          break;
        }
        if (r === "unknown") {
          if (t.getTime() - Date.parse(p.sentAt) > GIVE_UP_MS) {
            next = { ...next, pushes: next.pushes.map((x) => (x.id === p.id ? { ...x, result: "dropped" as const } : x)) };
            changed = true;
          }
          continue;
        }
        next = { ...next, pushes: next.pushes.map((x) => (x.id === p.id ? { ...x, result: r === "found" ? ("found" as const) : ("missing" as const) } : x)) };
        changed = true;
      }
      if (changed) await write(next);
      if (next.cantRead) return [];
      const settled = next.pushes.filter((p) => p.result === "found" || p.result === "missing");
      const last = settled.slice(-MISSES_IN_A_ROW);
      if (last.length < MISSES_IN_A_ROW || !last.every((p) => p.result === "missing")) return [];
      return [{ companyId: home, subject: "push", ref: { ids: last.map((p) => p.id) }, startedAt: new Date(last[0]!.sentAt), dueAt: new Date(Date.parse(last[last.length - 1]!.sentAt) + READBACK_AFTER_MS) }];
    },

    /** Over when the newest settled push was found, or phone push is no longer set up. */
    async met(): Promise<string | null> {
      if (!(await deps.ntfy())) return "phone push is not set up any more";
      const s = await read();
      const last = s.pushes.filter((p) => p.result === "found" || p.result === "missing").slice(-1)[0];
      return last?.result === "found" ? "the newest push was found on the push service" : null;
    },
  };
}
