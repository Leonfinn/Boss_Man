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
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, companies, decisions, fundingSources } from "../db/schema.js";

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

export function ceoStartCauseService(
  db: Db,
  deps: {
    /** scheduler.ceoRunBlock: why the CEO can't run (`usage`, `refused`, `google`), or null. */
    ceoRunBlock: (companyId: string) => Promise<"usage" | "refused" | "google" | null>;
    /** setup.startBlock: the existing "can this start" answer (BOS-2814/BOS-5074). */
    startBlock: (companyId: string) => Promise<{ items?: Array<{ id: string; label?: string; reason?: string }>; ceoBlocked?: boolean; accountsConnected?: boolean } | null>;
  },
) {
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
      // Only a CEO that cannot start at all opens a card: no account chosen is fine while it can still start.
      if (!block || !block.ceoBlocked) return null;
      // BOS-4886's own sign-in card already tells the owner when a ChatGPT sign-in lapsed; don't open a second.
      const [chatgptCard] = await db
        .select({ id: decisions.id })
        .from(decisions)
        .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), eq(decisions.dedupeKey, `chatgpt-signin:${companyId}`)));
      if (chatgptCard) return null;
      const who = ceoWho(ceo.name);
      // BOS-5088 (Soo's card 4): a ChatGPT plan that is connected to the CEO but not signed in is not "no working
      // account"; the owner already has the account and just needs to sign in under Settings → Funding.
      if (ceo.fundingSourceId != null && /^ChatGPT sign-in needed:/i.test(block.items?.find((i) => i.id === "claude")?.reason ?? "")) {
        const [source] = await db.select({ name: fundingSources.name }).from(fundingSources).where(eq(fundingSources.id, ceo.fundingSourceId));
        const account = source?.name ?? "Your ChatGPT plan";
        return {
          code: "chatgpt_plan",
          question: card(
            who,
            `${cap(who)} can't work: ${account} isn't signed in to ChatGPT.`,
            `Tasks at ${company.name} are waiting because ${possessive(who)} work is paid for by this plan. Go to Settings → Funding and find ${account}. Tick "Agents may use my ChatGPT plan when I'm not here", then press Continue with ChatGPT.`,
          ),
        };
      }
      // Accounts are connected but none is chosen for the CEO: the next step is to choose, not to connect one.
      if (ceo.fundingSourceId == null && block.accountsConnected) {
        return {
          code: "funding",
          question: card(
            who,
            `${cap(who)} can't work: no account chosen.`,
            `Tasks at ${company.name} are waiting because no account is chosen to pay for ${possessive(who)} work. Open the Dashboard, press Finish setting up in the red bar, then choose an account.`,
          ),
        };
      }
      return {
        code: "account",
        question: card(
          who,
          `${cap(who)} can't work: no working account.`,
          `Tasks at ${company.name} are waiting because there is no working account to pay for ${possessive(who)} work. Open the Dashboard, press Finish setting up in the red bar, then connect an account.`,
        ),
      };
    },
  };
}
