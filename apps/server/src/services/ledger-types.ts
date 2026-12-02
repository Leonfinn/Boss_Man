// What the stuck-work ledger's adapter kinds exchange with stuck-ledger.ts (DR-085, BOS-3246). An adapter kind keeps no
// rows in `expectations`: its detector reads the facts where they already live (GitHub, the settings row of the pushes, the
// check workers) and hands the ledger a Candidate for each wait that is past its deadline.

/** One wait past its deadline. `subject` and `ref` are all the kind's `met` needs later (they are stored on the fault card). */
export type Candidate = { companyId: string; subject: string; ref: Record<string, unknown>; startedAt: Date; dueAt: Date };

/**
 * `find`: the waits overdue now (`home` is the company that runs Boss Man itself, for what belongs to the server and not to
 * a project). `met`: why a wait that was found is over (a plain reason), or null while it still is.
 * `everyMs`: the least time between two `find` calls (the ledger passes every minute; a read of GitHub needs far fewer).
 */
export type AdapterDetector = {
  everyMs?: number;
  find: (t: Date, home: string) => Promise<Candidate[]>;
  met: (subject: string, ref: Record<string, unknown>, companyId: string, t: Date) => Promise<string | null>;
};

/** The kinds that read other tables each pass instead of keeping `expectations` rows. */
export const ADAPTER_KINDS = ["schedule-missed", "skipped-streak", "push-loopback", "worker-not-connected"] as const;
export type AdapterKind = (typeof ADAPTER_KINDS)[number];
