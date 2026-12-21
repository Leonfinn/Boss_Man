// BOS-4235 (cock-ups review R3, 10 Dec 11:36): the facts a go-live setup step can name so Boss Man reads them back after the
// owner presses "Done". A step starts `[reread runner memory cap removed] Delete the line ...`; the marker comes off before the
// owner reads it (takeReadbacks), and setup-readback.ts reads the fact about 15 minutes after "Done". Only types are imported
// here, so owner-setup-check.ts (which decisions.ts imports) can use it without a cycle.
//
// A small table in the shape of owner-setup-when.ts: a fact is a key, a reader and the words for what was read.
import type { LauncherChecks } from "./launcher.js";
import type { LintFinding } from "./steps.js";

/** What Boss Man can read, and from where. Built in app.ts. */
export type ReadbackSources = {
  /** The launcher's GET /checks (services/launcher.ts `checks()`); null when the launcher is off or can't be reached. */
  launcherChecks: () => Promise<LauncherChecks | null>;
};
/** `took`: true = the step took effect, false = the reading still shows the old state, null = it could not be read now. */
export type Reading = { took: boolean | null; reading: string };

const gb = (b: number) => `${Math.round((b / 1024 ** 3) * 10) / 10} GB`;

/** The facts a `[reread <fact>]` marker may name, each with what it means and a reader. */
export const READBACK_FACTS: Record<string, { means: string; read: (src: ReadbackSources) => Promise<Reading> }> = {
  "runner memory cap removed": {
    means: "BOSSMAN_RUNNER_MEMORY is no longer set in the host's .env, as the runner launcher reports it (GET /checks envMemoryCap)",
    read: async (src) => {
      const lc = await src.launcherChecks().catch(() => null);
      if (!lc) return { took: null, reading: "the runner launcher did not answer" };
      // BOS-4429 put the field on the launcher's memory budget (GET /checks budget.envMemoryCap); this reads that one rather than
      // adding a second. An older launcher has no budget or no such field; "not set" is never assumed from its absence.
      const cap = lc.budget?.envMemoryCap;
      if (cap === undefined) return { took: null, reading: "the runner launcher is too old to report this setting" };
      if (cap === null) return { took: true, reading: "the runner launcher reports BOSSMAN_RUNNER_MEMORY as not set" };
      return { took: false, reading: `the runner launcher still reports BOSSMAN_RUNNER_MEMORY as set, to ${gb(cap)}, so it is still reading the old .env line` };
    },
  },
};
export const READBACK_FACT_KEYS: readonly string[] = Object.keys(READBACK_FACTS);

/** The start of a step Boss Man reads back after "Done": `[reread runner memory cap removed]`. */
export const READBACK_MARKER = /^\s*\[reread\s+([A-Za-z][A-Za-z0-9 _-]{2,80}?)\s*\]\s*/i;
/** A fact key as compared: lower case, single spaces. */
export const readbackKey = (raw: string) => raw.toLowerCase().replace(/[\s_-]+/g, " ").trim();

export type Readback = { step: number; fact: string };

/**
 * Takes the `[reread <fact>]` markers off the steps (call it after `[when]` markers are settled, so step numbers are the
 * ones the owner reads). An unknown fact is an R20 finding, like an unknown `[when]` fact, listing the known ones.
 */
export function takeReadbacks(steps: readonly string[]): { steps: string[]; readbacks: Readback[]; findings: LintFinding[] } {
  const out: string[] = [];
  const readbacks: Readback[] = [];
  const findings: LintFinding[] = [];
  steps.forEach((raw, i) => {
    const m = READBACK_MARKER.exec(raw);
    if (!m) { out.push(raw); return; }
    const key = readbackKey(m[1]!);
    if (!Object.hasOwn(READBACK_FACTS, key)) findings.push({ step: i + 1, rule: "R20", problem: `starts [reread ${m[1]}], a fact Boss Man can't read back. The facts it can read are: ${READBACK_FACT_KEYS.join("; ")}` });
    else readbacks.push({ step: i + 1, fact: key });
    out.push(raw.slice(m[0].length));
  });
  return { steps: out, readbacks, findings };
}
