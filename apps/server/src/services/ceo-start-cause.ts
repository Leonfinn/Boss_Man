// BOS-5088: what stops the CEO starting that only the owner can fix, so a failure card parked with the
// CEO still reaches the owner. The cause codes are the shared "can this start" codes (BOS-5074,
// packages/shared/src/start-holds.ts) and the words are Soo's page
// engineering/copy/bos-5088-words-for-the-card-when-the-ceo-cant-work.
//
// The agent fence and network guard are left out: they have their own owner cards (fence-default.ts).
// Google sign-in and a lapsed ChatGPT sign-in have their own cards; pauses the owner chose open no card;
// a usage limit and anything Boss Man is still retrying clears by itself, and a refused token or key has
// the account_limit owner card. A ChatGPT plan connected to the CEO but not signed in gets Soo's own
// card 4 here (before the general no-account cards), as the account is already there to sign in to.
import { and, desc, eq, isNull } from "drizzle-orm";
import { claudePackFaultSentence, type StartHold } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, decisions, fundingSources, runnerConnections, runners, settings } from "../db/schema.js";
import { DEPLOY_HEALTHY_MS, handRunKey } from "./runner-watch.js";

/** One cause from the shared start answer that stops the CEO and needs the owner. */
export type CeoStartCause = {
  /** The shared start-hold code (e.g. "account", "funding", "claude_code"). */
  code: string;
  /** True while Boss Man is retrying the cause by itself (BOS-5077): not yet the owner's. */
  retrying?: boolean;
  /** The card's finished words: heading, body, then the closing line. */
  question: string;
};

/** The CEO's name in a sentence: "the CEO" for the default name, else the name the owner gave it. */
const ceoWho = (name: string | null | undefined) => (name && name !== "CEO" ? name : "the CEO");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const possessive = (s: string) => (s.endsWith("s") ? `${s}'` : `${s}'s`);

const card = (who: string, heading: string, body: string) => `${heading}\n\n${body}\n\nThis card closes by itself once ${who} can work again.`;

/** The holds that stop a CEO but are not an owner card from BOS-5088: the fence and guard have their own cards (BOS-5076). */
const OWN_GATE_CODES = new Set(["fence", "guard", "unproven", "all_paused", "company_paused", "agent_paused", "update", "wrapup"]);

export function ceoStartCauseService(
  db: Db,
  deps: {
    /** scheduler.ceoRunBlock: why the CEO can't run (`usage`, `refused`, `google`), or null. */
    ceoRunBlock: (companyId: string) => Promise<"usage" | "refused" | "google" | null>;
    /** setup.startBlock: the existing "can this start" answer (BOS-2814/BOS-5074), with its shared holds list. */
    startBlock: (companyId: string) => Promise<{ items?: Array<{ id: string; label?: string; reason?: string }>; holds?: StartHold[]; ceoBlocked?: boolean; accountsConnected?: boolean } | null>;
    /** Whether Boss Man's launcher runs this company's runner (the Start/Reconnect buttons exist only then). */
    launcherOn?: () => boolean;
    /** The launcher's view of the company's container: null means the launcher is off or knows no container for it. */
    launcherStatus?: (companyId: string) => Promise<{
      container?: { state?: string; status?: string; guard?: string; guardReason?: string } | null;
      error?: string;
    } | null>;
    now?: () => Date;
  },
) {
  const now = deps.now ?? (() => new Date());

  async function runnerCause(companyId: string, who: string, companyName: string, holds: StartHold[]): Promise<CeoStartCause | null> {
    // A routine update or wrap-up swaps or pauses the runner itself; do not blame the owner during it.
    if (holds.some((h) => h.code === "update" || h.code === "wrapup")) return { code: "runner", retrying: true, question: "" };
    // The Start/Reconnect runner buttons exist only when the launcher runs the runner. Otherwise the owner started it by hand.
    const launcherOn = deps.launcherOn?.() ?? true;
    const [hand] = await db.select({ key: settings.key }).from(settings).where(eq(settings.key, handRunKey(companyId)));
    const handRun = !launcherOn || !!hand;
    let missing = true;
    if (!handRun) {
      if (!deps.launcherStatus) return null;
      const status = await deps.launcherStatus(companyId).catch(() => null);
      if (!status || status.error) return null;
      // The network guard holds the runner paused on purpose; the runner-offline notice explains it, so no button advice here.
      if (status.container?.guardReason) return null;
      missing = status.container == null;
    }
    const [runner] = await db.select({ id: runners.id, lastSeenAt: runners.lastSeenAt, createdAt: runners.createdAt }).from(runners).where(eq(runners.companyId, companyId));
    const connections = runner
      ? await db
          .select({ droppedAt: runnerConnections.droppedAt })
          .from(runnerConnections)
          .where(eq(runnerConnections.runnerId, runner.id))
          .orderBy(desc(runnerConnections.connectedAt))
          .limit(1)
      : [];
    const everConnected = !!runner?.lastSeenAt || connections.length > 0;
    // The owner pressed Stop: no container, Stop cleared lastSeenAt, but the earlier connection stays on record.
    if (missing && runner && !runner.lastSeenAt && connections.length > 0) return null;
    // A runner started by hand that never connected has no "start it again" step: setup already asks for a runner.
    if (handRun && !everConnected) return null;
    // Only a runner that has been off longer than a routine restart or update takes gets the owner card.
    let since: Date | null;
    if (!runner) {
      const [company] = await db.select({ createdAt: companies.createdAt }).from(companies).where(eq(companies.id, companyId));
      since = company?.createdAt ?? null;
    } else if (connections.length > 0) {
      since = connections[0]!.droppedAt ?? null;
    } else {
      since = runner.lastSeenAt ?? runner.createdAt;
    }
    if (!since || now().getTime() - since.getTime() < DEPLOY_HEALTHY_MS) return { code: "runner", retrying: true, question: "" };
    if (handRun) {
      const body = `Agents work inside the runner, and Boss Man can't reach it, so tasks at ${companyName} are waiting. This runner was started by hand, so Boss Man can't start it for you. On the machine it runs on, start it again the way you did the first time. If it is already running, restart it. If you have issued a new runner token since then, save the new token there first.`;
      return { code: "runner", question: card(who, `${cap(who)} can't work: the runner isn't connected.`, body) };
    }
    const heading = missing ? `${cap(who)} can't work: the runner is off.` : `${cap(who)} can't work: the runner isn't connected.`;
    const body = missing
      ? `Agents work inside the runner, and it isn't running, so tasks at ${companyName} are waiting. Go to Settings → Server and runner → Runner and press Start runner.`
      : `Agents work inside the runner, and Boss Man can't reach it, so tasks at ${companyName} are waiting. Go to Settings → Server and runner → Runner and press Reconnect runner.`;
    return { code: "runner", question: card(who, heading, body) };
  }

  function claudeCodeCause(hold: StartHold, who: string): CeoStartCause | null {
    const variant = hold.installing ? "installing" : hold.variant;
    if (variant !== "gaveUp") {
      // Installing, waiting for the next try, or a retry still queued: Boss Man is still trying, so no owner card.
      if (variant === "installing" || variant === "waiting" || hold.nextTryAt) return { code: "claude_code", retrying: true, question: "" };
      return null;
    }
    const reason = claudePackFaultSentence(hold.kind, hold.reason);
    const attempt = typeof hold.attempt === "number" && hold.attempt >= 2 ? hold.attempt : null;
    const tried = attempt ? `Boss Man tried ${attempt} times and has stopped. ` : "";
    const installer = hold.kind === "installer" ? " If that fails too, look for a Boss Man update in Settings → Server and runner → Updates." : "";
    const body = `Claude Code is the program ${who} runs on.${reason ? ` ${reason}` : ""} ${tried}Go to Settings → Server and runner → Runner and press Try again.${installer}`;
    return { code: "claude_code", question: card(who, `${cap(who)} can't work: Claude Code isn't installed.`, body) };
  }

  return {
    async forCompany(companyId: string): Promise<CeoStartCause | null> {
      // A usage limit clears by itself and a Google stop has its own card. A refused login is covered by
      // account_limit, but the shared start answer may still report a cause (e.g. ChatGPT not signed in).
      const runBlock = await deps.ceoRunBlock(companyId);
      if (runBlock === "usage" || runBlock === "google") return null;
      const [company] = await db.select({ name: companies.name, paused: companies.paused }).from(companies).where(eq(companies.id, companyId));
      if (!company || company.paused) return null;
      const [ceo] = await db
        .select({ id: agents.id, name: agents.name, fundingSourceId: agents.fundingSourceId, paused: agents.paused })
        .from(agents)
        .where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
      // Pauses the owner chose open no card; a missing CEO has nothing to fix here.
      if (!ceo || ceo.paused) return null;
      const block = await deps.startBlock(companyId);
      if (!block) return null;
      const holds = block.holds;
      const who = ceoWho(ceo.name);
      const ceoId = ceo.id;
      const ceoFundingId = ceo.fundingSourceId;
      const companyName = company.name;
      const accountsConnected = block.accountsConnected;
      const claudeItemReason = block.items?.find((i) => i.id === "claude")?.reason ?? "";
      const accountBlocked = holds
        ? holds.some((h) => h.code === "account" && (h.agentId === ceoId || h.agentId == null) && h.ceoBlocked !== false)
        : !!block.ceoBlocked;
      // BOS-4886's own sign-in card already tells the owner when a ChatGPT sign-in lapsed; don't open a second.
      const [chatgptCard] = await db
        .select({ id: decisions.id })
        .from(decisions)
        .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), eq(decisions.dedupeKey, `chatgpt-signin:${companyId}`)));
      if (accountBlocked && chatgptCard) return null;

      const accountCause = (): CeoStartCause => {
        // Accounts are connected but none is chosen for the CEO: the next step is to choose, not to connect one.
        if (ceoFundingId == null && accountsConnected) {
          return {
            code: "funding",
            question: card(
              who,
              `${cap(who)} can't work: no account chosen.`,
              `Tasks at ${companyName} are waiting because no account is chosen to pay for ${possessive(who)} work. Open the Dashboard, press Finish setting up in the red bar, then choose an account.`,
            ),
          };
        }
        return {
          code: "account",
          question: card(
            who,
            `${cap(who)} can't work: no working account.`,
            `Tasks at ${companyName} are waiting because there is no working account to pay for ${possessive(who)} work. Open the Dashboard, press Finish setting up in the red bar, then connect an account.`,
          ),
        };
      };

      const chatgptCause = async (): Promise<CeoStartCause | null> => {
        if (ceoFundingId == null || !/^ChatGPT sign-in needed:/i.test(claudeItemReason)) return null;
        const [source] = await db.select({ name: fundingSources.name }).from(fundingSources).where(eq(fundingSources.id, ceoFundingId));
        const account = source?.name ?? "Your ChatGPT plan";
        return {
          code: "chatgpt_plan",
          question: card(
            who,
            `${cap(who)} can't work: ${account} isn't signed in to ChatGPT.`,
            `Tasks at ${companyName} are waiting because ${possessive(who)} work is paid for by this plan. Go to Settings → Funding and find ${account}. Tick "Agents may use my ChatGPT plan when I'm not here", then press Continue with ChatGPT.`,
          ),
        };
      };

      if (!holds) {
        // Older callers without the shared holds list: the account block alone, as before.
        if (!block.ceoBlocked) return null;
        return (await chatgptCause()) ?? accountCause();
      }

      for (const h of holds) {
        // A funding hold alone does not stop the CEO: a working company login can still run it.
        if (h.code === "funding") continue;
        if (h.agentId != null && h.agentId !== ceoId) continue;
        if (h.code === "account") {
          if (h.ceoBlocked === false) continue;
          return (await chatgptCause()) ?? accountCause();
        }
        if (h.code === "runner") return runnerCause(companyId, who, companyName, holds);
        if (OWN_GATE_CODES.has(h.code)) return null;
        if (h.code === "claude_code") return claudeCodeCause(h, who);
      }
      return null;
    },
  };
}
