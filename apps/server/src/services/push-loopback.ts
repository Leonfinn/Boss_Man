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
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { settings } from "../db/schema.js";
import type { AdapterDetector, Candidate } from "./ledger-types.js";

export const PUSH_LOOPBACK_KEY = "push_loopback";
/** How long after a push it is read back: ntfy has stored it in far less; two minutes is the design's figure. */
export const READBACK_AFTER_MS = 2 * 60_000;
/** A push that could not be read back (the server did not answer) for this long is dropped without a verdict. */
const GIVE_UP_MS = 30 * 60_000;
/** A push this old is not read any more: the push service keeps messages for a limited time, so a "not found" would prove nothing. */
const STALE_MS = 6 * 60 * 60_000;
const KEEP = 20;
/** Pushes in a row not found before a fault. */
export const MISSES_IN_A_ROW = 2;

/** `server` and `topic` are where ntfy accepted the push: it is read back from there, whatever the settings say later. */
export type PushEntry = { id: string; sentAt: string; result: "pending" | "found" | "missing" | "dropped"; server?: string; topic?: string };
export type PushLoopbackState = {
  pushes: PushEntry[];
  /** Set when a read was refused. The kind stays off while it is set and the server address and token are the ones that were refused (`credential` is a short one-way fingerprint, never the token). */
  cantRead?: { at: string; status: number; server: string; credential?: string };
};

export type NtfyTarget = { url: string; topic: string; token: string | null };

/** The address of a server as the push entries record it: one spelling, so a trailing slash is not a change. */
const serverOf = (url: string) => url.replace(/\/+$/, "");
/** A short one-way fingerprint of the address and token, so a replaced token is noticed without keeping the token. */
const credentialOf = (t: NtfyTarget) => createHash("sha256").update(`${serverOf(t.url)}\n${t.token ?? ""}`).digest("hex").slice(0, 16);

export function pushLoopbackService(db: Db, deps: { ntfy: () => Promise<NtfyTarget | null>; fetch?: typeof fetch; now?: () => Date; log?: (m: string) => void }): AdapterDetector & {
  /** Called by notifications.ts push() with the id ntfy answered with. Best effort: never throws. */
  recordSent: (id: string | null, at: Date) => Promise<void>;
  state: () => Promise<PushLoopbackState>;
} {
  const doFetch = deps.fetch ?? fetch;

  const normalise = (value: unknown): PushLoopbackState => {
    const v = value as Partial<PushLoopbackState> | undefined;
    return { pushes: Array.isArray(v?.pushes) ? v.pushes : [], ...(v?.cantRead ? { cantRead: v.cantRead } : {}) };
  };
  async function read(): Promise<PushLoopbackState> {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, PUSH_LOOPBACK_KEY));
    return normalise(row?.value);
  }
  /**
   * One read-modify-write of the stored state, under a row lock inside a transaction. Two pushes accepted together (or the
   * detector settling a push while another is recorded) each see the other's write instead of overwriting it.
   */
  async function update(fn: (s: PushLoopbackState) => PushLoopbackState): Promise<PushLoopbackState> {
    return db.transaction(async (tx) => {
      await tx.insert(settings).values({ key: PUSH_LOOPBACK_KEY, value: { pushes: [] } }).onConflictDoNothing();
      const [row] = await tx.select({ value: settings.value }).from(settings).where(eq(settings.key, PUSH_LOOPBACK_KEY)).for("update");
      const next = fn(normalise(row?.value));
      await tx.update(settings).set({ value: next }).where(eq(settings.key, PUSH_LOOPBACK_KEY));
      return next;
    });
  }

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
        // Where ntfy took the push is kept with it: a later change of server or topic must not move where it is read from.
        const target = await deps.ntfy();
        const entry: PushEntry = { id, sentAt: at.toISOString(), result: "pending", ...(target ? { server: serverOf(target.url), topic: target.topic } : {}) };
        await update((s) => ({ ...s, pushes: [...s.pushes, entry].slice(-KEEP) }));
      } catch (err) {
        deps.log?.(`push loopback: not recorded: ${(err as Error).message}`);
      }
    },

    state: read,

    async find(t, home): Promise<Candidate[]> {
      const target = await deps.ntfy();
      if (!target) return [];
      const s = await read();
      const server = serverOf(target.url);
      const credential = credentialOf(target);
      // A refusal is remembered against the address and token it came from: a replaced token or a changed address tries again.
      if (s.cantRead && s.cantRead.server === server && s.cantRead.credential === credential) return [];
      // Each push is judged on its own: the verdicts are merged into the stored list afterwards, so a push recorded while the
      // reads were going is kept.
      const verdicts = new Map<string, PushEntry["result"]>();
      let refused: number | null = null;
      let answered = false;
      for (const p of s.pushes) {
        const age = t.getTime() - Date.parse(p.sentAt);
        if (p.result !== "pending" || age < READBACK_AFTER_MS) continue;
        // Too old to prove anything, or taken by a server whose address we no longer hold a token for: dropped, no verdict.
        if (age > STALE_MS || (p.server !== undefined && p.server !== server)) {
          verdicts.set(p.id, "dropped");
          continue;
        }
        const r = await readBack({ url: target.url, topic: p.topic ?? target.topic, token: target.token }, p.id);
        if (typeof r === "object") {
          refused = r.refused;
          break;
        }
        if (r === "unknown") {
          if (age > GIVE_UP_MS) verdicts.set(p.id, "dropped");
          continue;
        }
        answered = true;
        verdicts.set(p.id, r);
      }
      let next = s;
      if (verdicts.size || refused !== null || (answered && s.cantRead)) {
        next = await update((cur) => {
          const pushes = cur.pushes.map((x) => {
            const v = verdicts.get(x.id);
            return v && x.result === "pending" ? { ...x, result: v } : x;
          });
          if (refused !== null) return { pushes, cantRead: { at: t.toISOString(), status: refused, server, credential } };
          // A read that was answered with the new address or token ends the "can't read" state.
          return { pushes, ...(cur.cantRead && !answered ? { cantRead: cur.cantRead } : {}) };
        });
      }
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
