// BOS-5088: what stops the CEO starting that only the owner can fix, so a failure card parked with the
// CEO still reaches the owner. The cause codes are the shared "can this start" codes (BOS-5074,
// packages/shared/src/start-holds.ts) and the words are Soo's page
// engineering/copy/bos-5088-words-for-the-card-when-the-ceo-cant-work.
//
// The agent fence and network guard are left out: they have their own owner cards (fence-default.ts).
// Google sign-in has its own card; pauses the owner chose open no card; a usage limit and anything
// Boss Man is still retrying clears by itself, and a refused token has the account_limit owner card.
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, companies } from "../db/schema.js";

/** One cause from the shared start answer that stops the CEO and needs the owner. */
export type CeoStartCause = {
  /** The shared start-hold code (e.g. "account", "funding", "claude_code"). */
  code: string;
  /** True while Boss Man is retrying the cause by itself (BOS-5077): not yet the owner's. */
  retrying?: boolean;
  /** The card's finished words: heading, body, then the closing line. */
  question: string;
};

const CLOSING = "This card closes by itself once the CEO can work again.";

const card = (heading: string, body: string) => `${heading}\n\n${body}\n\n${CLOSING}`;

export function ceoStartCauseService(
  db: Db,
  deps: {
    /** scheduler.ceoRunBlock: why the CEO can't run (`usage`, `refused`, `google`), or null. */
    ceoRunBlock: (companyId: string) => Promise<"usage" | "refused" | "google" | null>;
    /** setup.startBlock: the existing "can this start" answer (BOS-2814/BOS-5074). */
    startBlock: (companyId: string) => Promise<{ items?: Array<{ id: string }>; ceoBlocked?: boolean } | null>;
  },
) {
  return {
    async forCompany(companyId: string): Promise<CeoStartCause | null> {
      // A usage limit or Google stop clears by itself or has its own card; a refused token has account_limit.
      if ((await deps.ceoRunBlock(companyId)) !== null) return null;
      const [company] = await db.select({ name: companies.name, paused: companies.paused }).from(companies).where(eq(companies.id, companyId));
      if (!company || company.paused) return null;
      const [ceo] = await db
        .select({ id: agents.id, fundingSourceId: agents.fundingSourceId, paused: agents.paused })
        .from(agents)
        .where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
      // Pauses the owner chose open no card; a missing CEO has nothing to fix here.
      if (!ceo || ceo.paused) return null;
      const block = await deps.startBlock(companyId);
      if (!block) return null;
      const noFunding = ceo.fundingSourceId == null || (block.items ?? []).some((i) => i.id === "funding");
      if (noFunding) {
        return {
          code: "funding",
          question: card(
            "The CEO can't work: no account chosen",
            `${company.name}'s tasks are waiting because no account is chosen to pay for the CEO's work. Open the Dashboard, press Finish setting up in the red bar, then choose an account.`,
          ),
        };
      }
      if (block.ceoBlocked) {
        return {
          code: "account",
          question: card(
            "The CEO can't work: no working account",
            `${company.name}'s tasks are waiting because there is no working account to pay for the CEO's work. Open the Dashboard, press Finish setting up in the red bar, then connect an account.`,
          ),
        };
      }
      return null;
    },
  };
}
