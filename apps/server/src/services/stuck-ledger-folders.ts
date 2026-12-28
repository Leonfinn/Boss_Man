/**
 * DR-085 (BOS-3548): the folder-ceiling check of the stuck-work ledger.
 *
 * On 4 Dec the OpenCode folder was 75 GB against a predicted 17 GB and nobody noticed: the prediction was for one file, not the
 * folder the Server health disk card measures, and no check read it a week later. Each folder now has a ceiling in
 * packages/shared/src/folder-ceilings.ts (set by the ticket that adds its clean-up). The disk pass records what it sees
 * (folder-ceilings.ts) and this reads it every minute:
 *
 * - a folder with a ceiling that has stayed above it for 24 hours, or
 * - a folder with no ceiling that grew on each of the last 7 days (by at least 1 GB in all),
 *
 * raises one CEO fault, keyed per folder (`folder-over-ceiling:<folder>`). It closes by itself when the folder is back under its
 * ceiling or has stopped growing. An adapter kind like funding-figure-mismatch: no deadline row. The episode is the stretch the
 * folder stays flagged, not the card: once raised, an answered card does not start a new one until the folder has been clear.
 * Imports only types from the ledger, so the ledger can add its rule without a cycle.
 */
import { FOLDER_CEILINGS, OVER_CEILING_HOURS } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import type { ClearWhen } from "./alert-clearing.js";
import { folderLabel } from "./disk-breakdown.js";
import { flaggedFolders, readRaised, writeRaised, type FolderFlag } from "./folder-ceilings.js";
import type { ExpectRow, ExpectRule } from "./stuck-ledger.js";

export const FOLDER_KINDS = ["folder-over-ceiling"] as const;
export type FolderKind = (typeof FOLDER_KINDS)[number];

const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
const hhmm = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

/** What a row's `subjectRef` carries: the flag at the time it was raised. */
type FolderRef = { flag: FolderFlag };

/** The CEO's words for a flagged folder: what the card measured, the ceiling, and where to read or change it. */
export function folderFaultWords(flag: FolderFlag): string {
  const name = folderLabel(flag.key);
  const entry = (FOLDER_CEILINGS as Record<string, (typeof FOLDER_CEILINGS)[keyof typeof FOLDER_CEILINGS] | undefined>)[flag.key];
  const cleanUp = entry?.cleanUp ? ` Its clean-up: ${entry.cleanUp}.` : " Nothing cleans this folder up yet.";
  if (flag.mode === "over") {
    return `The "${name}" folder on the server's disk is ${gb(flag.bytes)}, over its ceiling of ${gb(flag.ceiling)}, and has been since ${hhmm(flag.since)} (${flag.hours} hours; the fault waits ${OVER_CEILING_HOURS}). Settings → Server health shows it beside the ceiling.${cleanUp} Find out what grew and why the clean-up did not hold it, then open a ticket: the clean-up, or a new ceiling in packages/shared/src/folder-ceilings.ts if the size is expected (a ticket's predicted size must name this whole folder, see docs/36-folder-ceilings.md). This closes by itself when the folder is back under its ceiling.`;
  }
  return `The "${name}" folder on the server's disk has grown on each of the last ${flag.days} days in a row, by ${gb(flag.growthBytes)} in all (now ${gb(flag.bytes)}), and it has no ceiling.${cleanUp} Find out what is growing and open a ticket for a clean-up, with the folder's ceiling set in packages/shared/src/folder-ceilings.ts (a ticket's predicted size must name this whole folder, see docs/36-folder-ceilings.md). This closes by itself once the folder stops growing or a ceiling is set and it is under it.`;
}

export const FOLDER_RULES: Record<FolderKind, ExpectRule> = {
  // An event, not a wait: the disk pass records the folders, the ledger pass raises it and the closer withdraws it.
  "folder-over-ceiling": {
    dueAfterMin: 0,
    actByMin: 60,
    source: "adapter",
    closesWhen: "the folder is back under its ceiling or has stopped growing",
    met: async () => "a folder over its ceiling is a reading, not a wait to end",
    // The CEO decides who cleans it up (an infrastructure ticket, usually).
    fixer: async () => null,
    blocksOwner: async () => false,
    faultKey: (row) => `folder-over-ceiling:${row.subject}`,
    async words(_db, row) {
      const ref = row.subjectRef as Partial<FolderRef> | null;
      // A bare reference (the guard test's placeholder) still reads as words.
      return ref?.flag ? folderFaultWords(ref.flag) : "A Boss Man folder is over its ceiling or has been growing for days.";
    },
    clearWhen: (row): ClearWhen => ({ kind: "folderUnderCeiling", key: row.subject }),
  },
};

/** A fault to raise for a folder: the ledger's raiseFault does the card (passed in to avoid a runtime cycle). */
export type FolderFault = { companyId: string; kind: "folder-over-ceiling"; key: string; ticketId: null; evidence: string; fixerAgentId: null; blocksOwner: false; clearWhen: ClearWhen };

/**
 * One pass, every minute: raises the CEO's fault for each folder that is flagged and has none yet in this stretch, and forgets
 * the folders that are clear again. Raised in the company that runs Boss Man (`home`): the disk is the install's, not a company's.
 * Cheap when nothing is flagged (two stored rows read).
 */
export async function folderCeilingFaults(
  db: Db,
  at: Date,
  deps: {
    home: () => Promise<string | null>;
    raise: (f: FolderFault) => Promise<{ id: string } | null | undefined | unknown>;
    openFault: (companyId: string, key: string) => Promise<{ id: string } | null>;
    capped: (companyId: string, t: Date) => Promise<boolean>;
    tally: (companyId: string, kind: string, at: Date, add: { checked: number; found: number; raised: number }) => Promise<void>;
  },
): Promise<number> {
  const flagged = await flaggedFolders(db, at);
  const raised = await readRaised(db);
  let dirty = false;
  for (const key of Object.keys(raised)) {
    // Clear again: the next time it is flagged is a new stretch and gets a new fault.
    if (!flagged.some((f) => f.key === key)) {
      delete raised[key];
      dirty = true;
    }
  }
  let count = 0;
  const home = flagged.length ? await deps.home() : null;
  if (home) {
    const rule = FOLDER_RULES["folder-over-ceiling"];
    for (const flag of flagged) {
      if (raised[flag.key]) continue;
      const row: ExpectRow = { id: null, companyId: home, kind: "folder-over-ceiling", subject: flag.key, subjectRef: { flag } satisfies FolderRef, startedAt: at, dueAt: at };
      const key = rule.faultKey(row);
      const wasOpen = await deps.openFault(home, key);
      // Folding into an already-open card creates no new fault, so it never checks or trips the 20-an-hour cap.
      if (!wasOpen && (await deps.capped(home, at))) continue;
      const card = await deps.raise({ companyId: home, kind: "folder-over-ceiling", key, ticketId: null, evidence: await rule.words(db, row), fixerAgentId: null, blocksOwner: false, clearWhen: rule.clearWhen(row) as ClearWhen });
      // Marked only when a card came back, so a refused raise is tried again on the next pass.
      if (card) {
        raised[flag.key] = at.toISOString();
        dirty = true;
        if (!wasOpen) count++;
      }
      await deps.tally(home, "folder-over-ceiling", at, { checked: 1, found: 1, raised: card && !wasOpen ? 1 : 0 });
    }
  }
  if (dirty) await writeRaised(db, raised);
  return count;
}
