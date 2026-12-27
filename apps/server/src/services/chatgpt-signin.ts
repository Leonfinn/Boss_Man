// BOS-4885: the owner's ChatGPT sign-in, seen from the server. The runner alone holds the login (apps/runner/src/chatgpt-signin.ts);
// here there is only what it says about it: a state, a fixed reason and the account's email. The address the owner pastes holds a
// one-time code: it is passed to the runner once and never stored, logged or repeated in an answer.
//
// Each company has its own runner, so each has its own sign-in, tied to the account the owner signed in from.
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";
import { CHATGPT_BLOCKED_WORDS, CHATGPT_ERRORS, CHATGPT_LOST, CHATGPT_REASON_WORDS, CHATGPT_SIGNIN_FEATURE, ChatgptReading, type ChatgptBlocked, type ChatgptRunner, type ChatgptSaved, type RunnerCommand } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { companies, fundingSources, runners as runnersTable } from "../db/schema.js";
import { record } from "./activity.js";
import type { AlertInput } from "./alert-ladder.js";
import { RunnerGone, RunnerTimeout, type runnersService } from "./runners.js";

type Row = typeof runnersTable.$inferSelect;
/** Reads and writes of one reading share the ingest transaction. */
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const START_MS = 30_000;
/** Two calls to OpenAI at 30 s each, and what waits before them. */
const FINISH_MS = 90_000;
const OTHER_MS = 60_000;

const Started = z.object({ url: z.string().max(4000).regex(/^https?:\/\//), expiresAt: z.string().max(40) });
const SignedOut = z.object({ told: z.boolean().nullable(), reading: ChatgptReading });

/** The runner's own sentences the page may show as they are; anything else becomes one of ours. */
const SAYABLE = new Set<string>(Object.values(CHATGPT_ERRORS));
const TRY_AGAIN = "The runner couldn't do that. Try again.";

const hasLogin = (s: ChatgptSaved | null) => s?.state === "signed_in" || s?.state === "sign_in_again";

/** What the owner reads about a saved state, or null when it says everything by itself. */
export function chatgptWords(s: ChatgptSaved | null): string | null {
  if (s?.lost) return CHATGPT_LOST;
  return s?.reason ? CHATGPT_REASON_WORDS[s.reason] : null;
}

/**
 * Stores a runner's reading and says whether it is a lapse: a working sign-in that stopped by itself. The runner saying "nobody is
 * signed in" is one too when it was signed in and nobody removed it: its disk was lost. That state stays until the owner signs in
 * again or presses Disconnect, whatever the empty runner says after it.
 */
export async function recordChatgpt(tx: Tx, runnerId: string, reading: ChatgptReading): Promise<{ lapsed: boolean }> {
  const [row] = await tx.select({ saved: runnersTable.chatgptSignin }).from(runnersTable).where(eq(runnersTable.id, runnerId)).for("update");
  if (!row) return { lapsed: false };
  const { type: _type, ...now } = reading;
  const before = row.saved;
  const gone = now.state === "signed_out" && !now.ownerSignedOut && hasLogin(before);
  const saved: ChatgptSaved = !gone ? now : before!.state === "signed_in" ? { ...before!, state: "sign_in_again", reason: null, lost: true, readAt: now.readAt } : { ...before!, readAt: now.readAt };
  await tx.update(runnersTable).set({ chatgptSignin: saved }).where(eq(runnersTable.id, runnerId));
  return { lapsed: saved.state === "sign_in_again" && before?.state === "signed_in" };
}

/** Refused, in the owner's words. */
export type ChatgptRefusal = { status: 400 | 404 | 409 | 502; error: string };

export function chatgptSigninService(
  db: Db,
  deps: {
    runners: Pick<ReturnType<typeof runnersService>, "isConnected" | "can" | "request" | "restartedAt">;
    raise: (a: AlertInput) => Promise<unknown>;
    /** Closes the cards whose cause is gone. */
    clear: () => Promise<unknown>;
    /** Tells the owner about new and closed cards. */
    sync: () => Promise<unknown>;
    /** BOS-4886: starts wakes that were waiting for a ChatGPT sign-in or token renewal once the runner reports signed_in. */
    onSignedIn?: (companyId: string, healthy: boolean) => Promise<unknown>;
  },
) {
  const { runners } = deps;
  const reachable = (id: string) => runners.isConnected(id) && runners.can(id, CHATGPT_SIGNIN_FEATURE);

  const blocked = (r: Pick<Row, "id" | "sandbox">, fenceMode: string): ChatgptBlocked | null =>
    fenceMode === "off" ? "fence_off" : !runners.isConnected(r.id) ? "offline" : !runners.can(r.id, CHATGPT_SIGNIN_FEATURE) ? "old_runner" : r.sandbox?.level === "unavailable" ? "no_fence" : null;

  async function store(runnerId: string, companyId: string, reading: ChatgptReading) {
    const { lapsed } = await db.transaction((tx) => recordChatgpt(tx, runnerId, reading));
    await afterReading(companyId, lapsed);
  }

  /** A card when a sign-in stopped by itself, and its closing when it works again or was removed on purpose. */
  async function afterReading(companyId: string, lapsed: boolean) {
    const [r] = await db
      .select({ saved: runnersTable.chatgptSignin, account: fundingSources.name, company: companies.name })
      .from(runnersTable)
      .innerJoin(companies, eq(companies.id, runnersTable.companyId))
      .innerJoin(fundingSources, eq(fundingSources.id, runnersTable.chatgptFundingSourceId))
      .where(eq(runnersTable.companyId, companyId));
    if (lapsed && r) {
      await deps.raise({
        companyId,
        kind: "chatgpt_signin",
        from: "owner",
        question: `Boss Man is no longer signed in with ChatGPT for ${r.account} (${r.company}). ${chatgptWords(r.saved) ?? ""} Sign in again: open Settings → Funding and press Continue with ChatGPT on the ${r.account} card. Work paid from this plan is paused until you sign in again (Boss Man won't switch to a paid key by itself). This card closes by itself once you are signed in.`,
        why: "only the owner can sign in to their own ChatGPT account",
        dedupeKey: `chatgpt-signin:${companyId}`,
        clearWhen: [{ kind: "chatgptSignedIn", companyId }],
        context: { type: "question" },
      });
    } else await deps.clear();
    await deps.sync();
    if (!lapsed && r?.saved?.state === "signed_in") await deps.onSignedIn?.(companyId, !r.saved.reason);
  }

  /** The account and the runner a request is about, or why it can't be done. */
  async function find(id: string, companyId: string): Promise<{ source: typeof fundingSources.$inferSelect; runner: Row; company: typeof companies.$inferSelect } | ChatgptRefusal> {
    const [source] = await db.select().from(fundingSources).where(eq(fundingSources.id, id));
    if (!source) return { status: 404, error: "No funding source with that id." };
    if (source.kind !== "subscription" || source.provider !== "openai") return { status: 400, error: "Only an OpenAI subscription signs in with ChatGPT." };
    const [row] = await db.select({ runner: runnersTable, company: companies }).from(runnersTable).innerJoin(companies, eq(companies.id, runnersTable.companyId)).where(eq(runnersTable.companyId, companyId));
    if (!row) return { status: 404, error: "That company has no runner." };
    return { source, ...row };
  }

  async function ask(runnerId: string, build: (requestId: string) => RunnerCommand, timeoutMs: number): Promise<{ data: unknown } | ChatgptRefusal> {
    try {
      return { data: await runners.request<unknown>(runnerId, build, timeoutMs) };
    } catch (err) {
      const said = err instanceof Error ? err.message : "";
      return { status: 502, error: err instanceof RunnerGone || err instanceof RunnerTimeout || SAYABLE.has(said) ? said : TRY_AGAIN };
    }
  }

  const refuse = (why: ChatgptBlocked): ChatgptRefusal => ({ status: 409, error: CHATGPT_BLOCKED_WORDS[why] });
  /** Taking a sign-in away or asking about it needs only a runner that answers. */
  const cantReach = (runnerId: string) => (reachable(runnerId) ? null : refuse(runners.isConnected(runnerId) ? "old_runner" : "offline"));

  async function signOut(runnerId: string, companyId: string): Promise<{ told: boolean | null } | ChatgptRefusal> {
    const out = await ask(runnerId, (requestId) => ({ type: "chatgpt.signout", requestId }), OTHER_MS);
    if ("error" in out) return out;
    const r = SignedOut.safeParse(out.data);
    if (!r.success) return { status: 502, error: TRY_AGAIN };
    await store(runnerId, companyId, r.data.reading);
    return { told: r.data.told };
  }

  return {
    afterReading,

    /** Every company's runner for one account's card. */
    async list(id: string): Promise<ChatgptRunner[] | null> {
      const [source] = await db.select().from(fundingSources).where(eq(fundingSources.id, id));
      if (!source) return null;
      if (source.kind !== "subscription" || source.provider !== "openai") return [];
      const rows = await db
        .select({ runner: runnersTable, name: companies.name, fenceMode: companies.fenceMode, account: fundingSources.name })
        .from(runnersTable)
        .innerJoin(companies, eq(companies.id, runnersTable.companyId))
        .leftJoin(fundingSources, eq(fundingSources.id, runnersTable.chatgptFundingSourceId))
        .orderBy(companies.createdAt);
      return rows.map(({ runner: r, name, fenceMode, account }) => {
        const s = r.chatgptSignin;
        const other = hasLogin(s) && r.chatgptFundingSourceId !== null && r.chatgptFundingSourceId !== id ? account : null;
        // What another account's sign-in says belongs on that account's card. One that belongs to no account shows on none: its account
        // was deleted, or the database was restored from before the sign-in. The runner removes it when it next connects (onConnect).
        const mine = r.chatgptFundingSourceId === id ? s : null;
        return {
          companyId: r.companyId,
          companyName: name,
          state: mine?.state ?? "signed_out",
          words: chatgptWords(mine),
          email: mine?.email ?? null,
          consentAt: mine?.consentAt ?? null,
          renewedAt: mine?.renewedAt ?? null,
          readAt: mine?.readAt ?? null,
          otherAccount: other,
          blocked: blocked(r, fenceMode),
        };
      });
    },

    /** ChatGPT's link for the owner. The route has already refused a request without the owner's consent to unattended runs. */
    async start(id: string, o: { companyId: string; freshAccount?: boolean }): Promise<z.infer<typeof Started> | ChatgptRefusal> {
      const f = await find(id, o.companyId);
      if ("error" in f) return f;
      const why = blocked(f.runner, f.company.fenceMode);
      if (why) return refuse(why);
      const tied = f.runner.chatgptFundingSourceId;
      if (tied && tied !== id && hasLogin(f.runner.chatgptSignin)) {
        const [other] = await db.select({ name: fundingSources.name }).from(fundingSources).where(eq(fundingSources.id, tied));
        return { status: 409, error: `${f.company.name}'s runner is already signed in with ChatGPT for ${other?.name ?? "another account"}. Press Disconnect on that account first.` };
      }
      // Before the runner is asked, so a sign-in never belongs to no account.
      await db.update(runnersTable).set({ chatgptFundingSourceId: id }).where(eq(runnersTable.id, f.runner.id));
      const out = await ask(f.runner.id, (requestId) => ({ type: "chatgpt.signin.start", requestId, unattendedConsent: true, ...(o.freshAccount ? { freshAccount: true } : {}) }), START_MS);
      if ("error" in out) return out;
      const r = Started.safeParse(out.data);
      return r.success ? r.data : { status: 502, error: TRY_AGAIN };
    },

    /** The address the owner's browser ended on. */
    async finish(id: string, o: { companyId: string; address: string }): Promise<{ email: string | null } | ChatgptRefusal> {
      const f = await find(id, o.companyId);
      if ("error" in f) return f;
      const why = blocked(f.runner, f.company.fenceMode);
      if (why) return refuse(why);
      if (f.runner.chatgptFundingSourceId !== id) return { status: 409, error: CHATGPT_ERRORS.not_started };
      const out = await ask(f.runner.id, (requestId) => ({ type: "chatgpt.signin.finish", requestId, address: o.address }), FINISH_MS);
      if ("error" in out) return out;
      const r = ChatgptReading.safeParse(out.data);
      if (!r.success) return { status: 502, error: TRY_AGAIN };
      await store(f.runner.id, o.companyId, r.data);
      await record(db, { companyId: o.companyId, kind: "settings", summary: `Owner signed in with ChatGPT for ${f.source.name}` });
      return { email: r.data.email };
    },

    /** Disconnect. It works with the fence off and on a host that can't fence: taking a login away is always allowed. */
    async disconnect(id: string, companyId: string): Promise<{ told: boolean | null } | ChatgptRefusal> {
      const f = await find(id, companyId);
      if ("error" in f) return f;
      if (f.runner.chatgptFundingSourceId !== id) return { status: 409, error: CHATGPT_ERRORS.signed_out };
      const why = cantReach(f.runner.id);
      if (why) return why;
      const out = await signOut(f.runner.id, companyId);
      if (!("error" in out)) await record(db, { companyId, kind: "settings", summary: `Owner disconnected ChatGPT for ${f.source.name}` });
      return out;
    },

    async check(id: string, companyId: string): Promise<{ ok: true } | ChatgptRefusal> {
      const f = await find(id, companyId);
      if ("error" in f) return f;
      if (f.runner.chatgptFundingSourceId !== id) return { status: 409, error: CHATGPT_ERRORS.signed_out };
      const why = cantReach(f.runner.id);
      if (why) return why;
      const out = await ask(f.runner.id, (requestId) => ({ type: "chatgpt.check", requestId }), OTHER_MS);
      if ("error" in out) return out;
      const r = ChatgptReading.safeParse(out.data);
      if (!r.success) return { status: 502, error: TRY_AGAIN };
      await store(f.runner.id, companyId, r.data);
      return { ok: true };
    },

    /**
     * A runner connected. One that restarted and was signed in is asked once, because a runner whose disk was lost says nothing by
     * itself. A login whose account was deleted while the runner was away is removed now.
     */
    async onConnect(runnerId: string) {
      if (!reachable(runnerId)) return;
      const [r] = await db.select().from(runnersTable).where(eq(runnersTable.id, runnerId));
      const s = r?.chatgptSignin ?? null;
      if (!r || !hasLogin(s)) return;
      if (!r.chatgptFundingSourceId) return void (await signOut(runnerId, r.companyId));
      const restarted = runners.restartedAt(runnerId);
      if (s!.state !== "signed_in" || !restarted || new Date(s!.readAt) >= restarted) return;
      const out = await ask(runnerId, (requestId) => ({ type: "chatgpt.check", requestId }), OTHER_MS);
      const reading = "data" in out ? ChatgptReading.safeParse(out.data) : null;
      if (reading?.success) await store(runnerId, r.companyId, reading.data);
    },

    /** Why an account can't be made another kind or provider: its sign-in would be left with no card to end it from. */
    async inUse(id: string): Promise<string | null> {
      const rows = await db.select({ saved: runnersTable.chatgptSignin }).from(runnersTable).where(eq(runnersTable.chatgptFundingSourceId, id));
      return rows.some((r) => hasLogin(r.saved)) ? "This account is signed in with ChatGPT. Press Disconnect on its card first." : null;
    },

    /** Read before an account is deleted: the runners signed in for it. */
    async signedInFor(id: string): Promise<Array<{ id: string; companyId: string }>> {
      const rows = await db.select().from(runnersTable).where(eq(runnersTable.chatgptFundingSourceId, id));
      return rows.filter((r) => hasLogin(r.chatgptSignin)).map((r) => ({ id: r.id, companyId: r.companyId }));
    },

    /** After an account was deleted: its sign-ins go too. A runner that is away is signed out when it connects (onConnect). */
    async signOutAll(rows: Array<{ id: string; companyId: string }>): Promise<{ signedOut: number; later: number; message: string | null }> {
      const left = rows.length ? await db.select({ id: runnersTable.id }).from(runnersTable).where(and(inArray(runnersTable.id, rows.map((r) => r.id)), isNull(runnersTable.chatgptFundingSourceId))) : [];
      const outs = await Promise.all(rows.filter((r) => left.some((l) => l.id === r.id)).map(async (r) => (reachable(r.id) ? !("error" in (await signOut(r.id, r.companyId))) : false)));
      const later = outs.filter((ok) => !ok).length;
      return { signedOut: outs.length - later, later, message: later ? "A runner that is offline still has your ChatGPT sign-in. Boss Man removes it by itself when that runner connects again." : null };
    },
  };
}
