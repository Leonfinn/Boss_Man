// BOS-339: the "act" level of the permission judge. At act, the judge settles a routine CEO-tier card
// itself, without a human, but only in the study's band B and only when every condition below holds. The
// hard gates (band A: outward, secret, privateNet, others, kills, opaque) are never settled here, the owner
// tier and any card on the alert ladder above the CEO are never settled here, and a fenced host trusts the
// rules judge alone while an unfenced host needs the model to agree too. The hourly cap is a safety brake.
//
// This module is pure and lock-free on purpose: the wiring in decisions.ts reads the company setting through
// activeJudgeMode(), which coerces a stored "act" to "advise" while ACT_LEVEL_AVAILABLE is false, so none of
// this runs until the gate is recorded.

import { bandOf } from "./judge-report.js";
import type { SecondNote } from "./decisions.js";

/** How many cards act may settle per company in a rolling hour, before it falls back to advise for the rest. */
export const ACT_PER_HOUR = 20;

export type ActInput = {
  /** Where the card ended up: only "ceo" can act. "owner" (and anything else) never gets here. */
  tier: string;
  /** The alert ladder's current rung, when the card sits on one: anything past the CEO is the owner's. */
  ladderRung?: string;
  /** The card's stored explanation: bandOf reads band A/B from it. */
  explain: { title?: string; summary?: string; command?: string; push?: { dangerous?: boolean } } | undefined;
  /** The rules judge: act needs an outright allow; uncertain or deny never act. */
  judgeVerdict: "allow" | "deny";
  /** The model second opinion's state on this card (only asked when the rules judge allows). */
  second: SecondNote | undefined;
  /** Whether the run is actually inside the fence (run.started's `fenced`), not merely a host that could fence. */
  fenced: boolean;
};

export type ActResult = { act: true; why: string } | { act: false; why: string };

/**
 * Whether act may settle this card, and why (so the reason is testable and can go in the audit line).
 * Every check is a refusal first: a card only acts when all of them pass.
 */
export function actVerdict(i: ActInput): ActResult {
  if (i.tier !== "ceo") return { act: false, why: `tier is ${i.tier}, not the CEO's` };
  if (i.ladderRung && i.ladderRung !== "ceo") return { act: false, why: `on the ladder at ${i.ladderRung}` };
  const band = bandOf({ explain: i.explain });
  if (band === "A") return { act: false, why: "band A (a hard gate)" };
  if (band === "unknown") return { act: false, why: "band unknown (no explanation to read)" };
  // Act settles only what the judge actually saw: a shell command. A card for a tool Boss Man doesn't recognise
  // (a company tool server's tool) carries no arguments in its text, so neither judge saw what it sends (Jane, BOS-339).
  if (!i.explain?.command?.trim()) return { act: false, why: "no shell command on the card, so the judge did not see what it does" };
  if (i.judgeVerdict !== "allow") return { act: false, why: `the rules judge said ${i.judgeVerdict}` };
  if (i.fenced) return { act: true, why: "band B on a fenced run, the rules judge allowed" };
  // Unfenced: the model must be switched on and allow too. Off, failed, pending or denied all mean advise.
  const s = i.second?.state;
  if (s === undefined) return { act: false, why: "no model was asked (the model second opinion is off)" };
  if (s === "allow") return { act: true, why: "band B on an unfenced run, both judges allowed" };
  return { act: false, why: s === "deny" ? "the model denied" : `the model is ${s}` };
}

/** A rolling-hour cap per company. In memory, like permission-log's hour; it starts again when the server restarts. */
export function createActCap(opts: { perHour?: number; now?: () => Date } = {}) {
  const perHour = opts.perHour ?? ACT_PER_HOUR;
  const now = opts.now ?? (() => new Date());
  // shortcut: act's hourly count is in memory and starts again when the server restarts; lost on restart, harmless because it can only make act stricter for a moment, never looser (BOS-339).
  const hits = new Map<string, number[]>();
  const HOUR_MS = 60 * 60 * 1000;
  /** Whether this company still has room this hour, and if so, spends one (so the caller can act on a true answer). */
  function take(companyId: string): boolean {
    const cutoff = now().getTime() - HOUR_MS;
    const kept = (hits.get(companyId) ?? []).filter((t) => t > cutoff);
    if (kept.length >= perHour) {
      hits.set(companyId, kept);
      return false;
    }
    kept.push(now().getTime());
    hits.set(companyId, kept);
    return true;
  }
  /** Gives back the slot `take` spent, when the card could not be settled after all. */
  function refund(companyId: string): void {
    const list = hits.get(companyId);
    list?.pop();
  }
  return { take, refund, cap: perHour };
}
