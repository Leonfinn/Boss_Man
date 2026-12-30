// The runner's OpenCode session prune makes one VACUUM per database, holding new OpenCode runs while
// it works (BOS-616). Past its cap the runner kills it and lets the runs go (BOS-622); this turns that
// report into one CEO card per runner per day, so a VACUUM that keeps failing is seen by a person.
import type { RunnerEvent } from "@boss-man/shared";
import type { AlertInput } from "./alert-ladder.js";

type Cut = Omit<Extract<RunnerEvent, { type: "runner.opencode_vacuum_cut" }>, "type">;

const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

export function opencodeVacuumAlerts(deps: { alert: (input: AlertInput) => Promise<unknown> }) {
  return {
    async onCut(runner: { id: string; companyId: string }, cut: Cut, at: Date) {
      const which = cut.agentHome ? "a fenced agent's own OpenCode database" : "the runner's OpenCode database";
      const minutes = Math.max(1, Math.round(cut.heldSeconds / 60));
      await deps.alert({
        companyId: runner.companyId,
        kind: "opencode_vacuum_cut",
        from: "ceo",
        why: "a runner housekeeping problem: only the CEO or an infra engineer can look into it",
        question:
          `The runner's clean-up of old OpenCode history ran too long and was stopped. It was shrinking ${which} (${gb(cut.bytes)}) and had held every new OpenCode run for ${minutes} min. ` +
          `Nothing is lost: OpenCode runs are going again, the half-done clean-up was undone, and old sessions are still removed, but the file doesn't shrink yet. ` +
          `The runner tries again tomorrow. If this card comes back, the runner's disk is probably slow or nearly full: look at Settings → Server and runner → Runner. ` +
          `To turn the clean-up off instead, set BOSSMAN_OPENCODE_SESSION_DAYS=0, BOSSMAN_OPENCODE_MAX_DB_GB=0 and BOSSMAN_OPENCODE_TOTAL_MAX_GB=0.`,
        dedupeKey: `opencode-vacuum:${runner.id}:${at.toISOString().slice(0, 10)}`,
      });
    },
  };
}
