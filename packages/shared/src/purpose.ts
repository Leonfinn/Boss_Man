// A company's purpose (BOS-3256): one choice the owner makes in the setup guide, changeable in Settings.
// It is only a preset: it fills the company's toggle list once, and every toggle can then be changed on its own
// and is kept as the owner left it. A company with no purpose keeps every toggle at today's behaviour, so an
// existing company reads "not set" and nothing changes for it.

import { REVIEWS_FIRST } from "./agent-templates.js";

export const PURPOSE_IDS = ["code", "documents", "homelab", "media"] as const;
/** "not set" is an existing company; it is never stored as a preset and every toggle then keeps today's behaviour. */
export type Purpose = (typeof PURPOSE_IDS)[number];
export type PurposeSetting = Purpose | null;

export type PurposeInfo = { id: Purpose; label: string; summary: string };
export const PURPOSES: readonly PurposeInfo[] = [
  { id: "code", label: "Code on git", summary: "Agents change software in a git repository, with checks before it merges." },
  { id: "documents", label: "Documents and wiki", summary: "Agents research and write; their results live in the company's wiki." },
  { id: "homelab", label: "Homelab and operations", summary: "Agents change the machines and services you run at home, carefully." },
  { id: "media", label: "Media (preview)", summary: "Agents prepare writing and designs; large files are handed over as links for now." },
];

export const purposeLabel = (p: PurposeSetting): string => PURPOSES.find((x) => x.id === p)?.label ?? "Not set";

/**
 * The B table of the BOS-3229 spec, one row per toggle. "On" / "Off" is the value a purpose presets; the owner
 * can change any row afterwards. The hire form's role order is a list of role titles, longest first.
 */
export const PURPOSE_TOGGLES = [
  /** Section 9 finding 10: the setup guide shows the git, repo and checks steps. */
  "setupCodeSteps",
  /** T9-T14, T18: the roles the Hire form leads with. */
  "hireRolesFirst",
  /** Section 9 finding 9 (BOS-3261 builds the wording); the preset is the flag. */
  "documentsCloseWithoutRepo",
  /** R10, finding 4: the usability gate applies to no-code feature tickets. */
  "usabilityGateNoCode",
  /** R4, R5, R6, R8 in the starter rules (BOS-3259). */
  "codeRules",
  /** K3-K6 lesson skills (BOS-3259). */
  "codeLessonSkills",
  /** Section 10: change control, inventory, monitoring (a later ticket). */
  "homelabSkills",
  /** T6: infra and adversarial reviews on high and critical work (BOS-3261). */
  "infraReviewOffered",
  /** I16: decision records in the wiki (a later ticket). */
  "decisionRecords",
  /** S12, S14 (S12/S14 already work; the preset is the flag). */
  "mergeTrain",
] as const;
export type PurposeToggle = (typeof PURPOSE_TOGGLES)[number];

export type PurposeToggles = {
  /** The setup guide shows the git, repo and checks steps. */
  setupCodeSteps: boolean;
  /** The roles the Hire form leads with, by template title ("Engineer", "QA", ...). */
  hireRolesFirst: string[];
  /** A ticket in a project with no repo can close without a code review (the review-name ticket builds the wording). */
  documentsCloseWithoutRepo: boolean;
  /** The usability gate applies to no-code feature tickets too. */
  usabilityGateNoCode: boolean;
  /** Starter rules carry the code rules (scratch copies, branches, gate faults, checks). */
  codeRules: boolean;
  /** Starter lesson skills for code work. */
  codeLessonSkills: boolean;
  /** Starter skills for running a homelab: change control, inventory, monitoring. */
  homelabSkills: boolean;
  /** Infra and adversarial reviews are offered on high and critical work (off until a reviewer is hired). */
  infraReviewOffered: boolean;
  /** Decision records are kept in the wiki. */
  decisionRecords: boolean;
  /** Approved work joins a merge train, waiting for GitHub CI. */
  mergeTrain: boolean;
};

/** What a company has today: every toggle at the behaviour it had before purposes existed, so an unset purpose changes nothing. */
export const DEFAULT_TOGGLES: PurposeToggles = {
  setupCodeSteps: true,
  hireRolesFirst: [],
  documentsCloseWithoutRepo: false,
  usabilityGateNoCode: true,
  codeRules: false,
  codeLessonSkills: false,
  homelabSkills: false,
  infraReviewOffered: false,
  decisionRecords: false,
  mergeTrain: false,
};

const onlyToggles = (t: Partial<PurposeToggles>): PurposeToggles => ({ ...DEFAULT_TOGGLES, ...t });

/** The B table, purpose by purpose. "Off" is left out so it reads as the default. */
export const PURPOSE_PRESETS: Record<Purpose, PurposeToggles> = {
  code: onlyToggles({
    setupCodeSteps: true,
    hireRolesFirst: ["Senior Developer", "QA", "Security Reviewer", "Release Manager"],
    documentsCloseWithoutRepo: false,
    usabilityGateNoCode: true,
    codeRules: true,
    codeLessonSkills: true,
    homelabSkills: false,
    infraReviewOffered: false,
    decisionRecords: true,
    mergeTrain: false,
  }),
  documents: onlyToggles({
    setupCodeSteps: false,
    hireRolesFirst: ["Writer", "Researcher"],
    documentsCloseWithoutRepo: true,
    usabilityGateNoCode: true,
    codeRules: false,
    codeLessonSkills: false,
    homelabSkills: false,
    infraReviewOffered: false,
    decisionRecords: false,
    mergeTrain: false,
  }),
  homelab: onlyToggles({
    setupCodeSteps: false,
    hireRolesFirst: ["Senior Infrastructure Engineer"],
    documentsCloseWithoutRepo: true,
    usabilityGateNoCode: true,
    codeRules: false,
    codeLessonSkills: false,
    homelabSkills: true,
    infraReviewOffered: false,
    decisionRecords: true,
    mergeTrain: false,
  }),
  media: onlyToggles({
    setupCodeSteps: false,
    hireRolesFirst: ["Designer", "Writer"],
    documentsCloseWithoutRepo: true,
    usabilityGateNoCode: true,
    codeRules: false,
    codeLessonSkills: false,
    homelabSkills: false,
    infraReviewOffered: false,
    decisionRecords: false,
    mergeTrain: false,
  }),
};

/** The toggle values a purpose fills in when it is picked. A copy each time, so changing one never changes the table. */
export const presetToggles = (p: Purpose): PurposeToggles => ({ ...PURPOSE_PRESETS[p], hireRolesFirst: [...PURPOSE_PRESETS[p].hireRolesFirst] });

/** The label each toggle has in Settings, and what changing it does, in plain words. */
export const TOGGLE_INFO: Record<PurposeToggle, { label: string; help: string }> = {
  setupCodeSteps: { label: "Setup guide: the git, repo and checks steps", help: "Shows the git token and checks steps while the setup guide runs." },
  hireRolesFirst: { label: "Hire form: the roles it leads with", help: "These roles are listed first in the Hire form." },
  documentsCloseWithoutRepo: { label: "Work with no repo: review before closing", help: "Needs a review before a ticket in a project with no repo can close." },
  usabilityGateNoCode: { label: "Usability gate on tickets with no code", help: "Checks that a feature works in real use, even when it changes nothing in a repo." },
  codeRules: { label: "Starter rules: the code rules", help: "Starter rules cover scratch copies, branches, gate faults and checks." },
  codeLessonSkills: { label: "Starter lesson skills for code", help: "Starter skills that teach code habits." },
  homelabSkills: { label: "Homelab starter skills", help: "Starter skills for change control, inventory and monitoring." },
  infraReviewOffered: { label: "Infra and adversarial reviews on high-risk work", help: "These reviews are offered once a reviewer is hired." },
  decisionRecords: { label: "Decision records in the wiki", help: "Keeps company decisions as wiki pages." },
  mergeTrain: { label: "Merge approved work in order and wait for GitHub CI", help: "Approved work merges in the order it was approved and waits for GitHub CI." },
};

/**
 * BOS-3261: the name and the questions of the ordinary review (the "code" slot) for each purpose, from the B table.
 * A company with no purpose (null) keeps "Code review" and its original focus line, word for word.
 */
export const REVIEW_WORDING: Record<Purpose, { name: string; focus: string }> = {
  code: { name: "Code review", focus: "correctness, edge cases, tests and fit with the existing design" },
  documents: { name: "Document review", focus: "whether the facts are checked, the brief is met and the words are plain" },
  homelab: { name: "Operations change review", focus: "whether the rollback is named, what else the change touches, and whether it was checked on the real service" },
  media: { name: "Media review", focus: "whether the brief is met, the rights and sources are right and the file hand-over link works" },
};

export const reviewWording = (p: PurposeSetting | undefined): { name: string; focus: string } | null => (p ? REVIEW_WORDING[p] : null);

/** The differences between two toggle sets: what picking a purpose would change from the company as it is now. */
export function toggleChanges(from: Partial<PurposeToggles>, to: Partial<PurposeToggles>): Array<{ toggle: PurposeToggle; from: boolean | string[]; to: boolean | string[] }> {
  const out: Array<{ toggle: PurposeToggle; from: boolean | string[]; to: boolean | string[] }> = [];
  for (const key of PURPOSE_TOGGLES) {
    const a = from[key] ?? DEFAULT_TOGGLES[key];
    const b = to[key] ?? DEFAULT_TOGGLES[key];
    if (JSON.stringify(a) !== JSON.stringify(b)) out.push({ toggle: key, from: a, to: b });
  }
  return out;
}

/**
 * BOS-3941: what each toggle really does for a company today, which is not always the stored value.
 * - "stored": the company's own toggle value is what the behaviour reads.
 * - "built-in": no purpose is set, so the behaviour uses its built-in setting (the stored table is not read).
 * - "merge-train-setting": the behaviour is the server-wide merge train switch (Settings → Server and runner → Limits and checks).
 * - "not-read": nothing in Boss Man reads this toggle yet; it is a recorded flag and changing it does nothing today.
 */
export type ToggleSource = "stored" | "built-in" | "merge-train-setting" | "not-read";
export type ToggleState = { value: boolean | string[]; source: ToggleSource; where: string; editable: boolean };

/** Toggles whose behaviour reads the stored value only once a purpose is set, and the built-in value used before that. */
const READ_ONLY_WITH_PURPOSE: Partial<Record<PurposeToggle, boolean | string[]>> = {
  setupCodeSteps: true,
  hireRolesFirst: [],
  documentsCloseWithoutRepo: false,
  usabilityGateNoCode: false,
};
/** Toggles no part of Boss Man reads yet (checked in the server: nothing acts on them). */
const NOT_READ_YET: readonly PurposeToggle[] = ["decisionRecords", "infraReviewOffered"];

/**
 * The state each toggle really has now. `mergeTrainOn` is the server-wide merge train switch, which is what the merge line reads;
 * pass it when the server knows it. A toggle that is not editable here says where it is changed instead.
 */
export function effectiveToggles(input: { purpose: PurposeSetting | undefined; stored: Partial<PurposeToggles> | null | undefined; mergeTrainOn: boolean | null | undefined }): Record<PurposeToggle, ToggleState> {
  const { purpose, stored, mergeTrainOn } = input;
  const out = {} as Record<PurposeToggle, ToggleState>;
  for (const k of PURPOSE_TOGGLES) {
    const own = (stored?.[k] ?? DEFAULT_TOGGLES[k]) as boolean | string[];
    if (k === "mergeTrain") {
      out[k] = {
        value: !!mergeTrainOn,
        source: "merge-train-setting",
        where: "This is one switch for the whole server, not a purpose setting. Change it under Settings → Server and runner → Limits and checks.",
        editable: false,
      };
    } else if (NOT_READ_YET.includes(k)) {
      out[k] = { value: own, source: "not-read", where: "Nothing in Boss Man acts on this yet, so changing it does nothing today.", editable: !!purpose };
    } else if (k in READ_ONLY_WITH_PURPOSE && !purpose) {
      out[k] = { value: READ_ONLY_WITH_PURPOSE[k]!, source: "built-in", where: "Purpose is not set, so Boss Man uses its built-in behaviour. Pick a purpose to change it.", editable: false };
    } else {
      out[k] = { value: own, source: "stored", where: purpose ? "Set from the purpose and changeable here." : own ? "Purpose is not set; this is the stored value. Pick a purpose to change it." : "Off until a purpose turns it on. Pick a purpose to change it.", editable: !!purpose };
    }
  }
  return out;
}

/** The values only, for comparing with a preset. */
export const effectiveValues = (states: Record<PurposeToggle, ToggleState>): PurposeToggles =>
  Object.fromEntries(PURPOSE_TOGGLES.map((k) => [k, states[k].value])) as PurposeToggles;

/**
 * What picking a purpose would change from how the company really behaves now. A toggle the purpose does not drive (the
 * merge train switch) is left out of `changes` and named in `kept`, so the list never promises a change it won't make.
 */
export function purposeChangesFrom(states: Record<PurposeToggle, ToggleState>, to: PurposeToggles): { changes: ReturnType<typeof toggleChanges>; kept: Array<{ toggle: PurposeToggle; value: boolean | string[]; where: string }> } {
  const driven = PURPOSE_TOGGLES.filter((k) => states[k].source !== "merge-train-setting");
  const changes = toggleChanges(effectiveValues(states), to).filter((c) => driven.includes(c.toggle));
  const kept = PURPOSE_TOGGLES.filter((k) => !driven.includes(k)).map((k) => ({ toggle: k, value: states[k].value, where: states[k].where }));
  return { changes, kept };
}

/** A toggle's value in plain words, for the list of changes and the Settings screen. */
export function toggleWords(value: boolean | string[]): string {
  if (Array.isArray(value)) return value.length ? value.join(", ") : "None";
  return value ? "On" : "Off";
}

/**
 * The starter team (BOS-3258): four roles every new company is offered on one card after its purpose, plus the
 * purpose's own extra roles from the B table row "Starter team adds". A `template` is a role template id; a role with
 * no template is a plain agent the server fills in (the second reader and the Wiki Maintainer). `secondReader` marks the
 * role named in the review policy so medium-risk work no longer goes to the CEO. `duty` is the duty stored on the agent,
 * so a plain role with no template is still recognised as already hired when the card reloads (BOS-3258).
 */
export type StarterRole = {
  id: "scrum-master" | "product-manager" | "second-reader" | "wiki-maintainer" | "senior-developer" | "security-reviewer" | "writer" | "infra-engineer" | "designer";
  name: string;
  /** The hire template the role is hired from; absent for the second reader and the Wiki Maintainer. */
  template?: string;
  /** What the role does, in plain words for the card. */
  why: string;
  /** The role's standing instructions; absent for a role hired from a template (the template's own are used). */
  instructions?: string;
  /** True for the role the review policy names for code on medium-risk work. */
  secondReader?: boolean;
  /** The duty stored on the agent, so a plain role with no template (the second reader) is recognised as hired. */
  duty?: string;
};

/** The duty the plain second reader carries, so the starter-team card finds it already hired on a later visit. */
export const SECOND_READER_DUTY = "second_reader";

/** The four roles every new company is offered first, in the order the card lists them. */
export const STARTER_TEAM_BASE: readonly StarterRole[] = [
  { id: "scrum-master", name: "Scrum Master", template: "scrum-master", why: "Posts short updates and spots work that is stuck." },
  { id: "product-manager", name: "Product Manager", template: "product-manager", why: "Turns ideas into well-formed tickets in priority order." },
  { id: "second-reader", name: "Second reviewer", why: "Reads medium-risk work so it no longer waits for the CEO.", secondReader: true, duty: SECOND_READER_DUTY },
  { id: "wiki-maintainer", name: "Wiki Maintainer", why: "Keeps the wiki tidy and files what finished work produced.", duty: "wiki" },
];

/**
 * The B table row "Starter team adds": the extra roles each purpose brings on top of the four above. A second reader
 * for Code is the senior developer template; for the others it is a plain reviewer with the purpose's review wording,
 * so only Code names a template here. Media stays a preview: it adds the Designer and Writer.
 */
export const PURPOSE_STARTER_ROLES: Record<Purpose, readonly StarterRole[]> = {
  code: [
    { id: "senior-developer", name: "Senior Developer", template: "senior-dev", why: "Reviews risky or complex work and builds the hardest pieces." },
    { id: "security-reviewer", name: "Security Reviewer", template: "security-reviewer", why: "Reviews changes for security before they ship." },
  ],
  documents: [{ id: "writer", name: "Writer", template: "writer", why: "Writes and edits the documents and pages the team produces." }],
  homelab: [{ id: "infra-engineer", name: "Infrastructure Engineer", template: "senior-infra", why: "Owns the machines, services, backups and deploys you run." }],
  media: [
    { id: "designer", name: "Designer", template: "designer", why: "Designs screens and flows and writes clear UI copy." },
    { id: "writer", name: "Writer", template: "writer", why: "Writes and edits the words that go with the work." },
  ],
};

/**
 * The whole starter team for a purpose: the four base roles then the purpose's extra roles. For Code the base "second
 * reviewer" becomes the Senior Developer template (it is that role anyway), so the card shows it once, named as the
 * Senior Developer, and the review policy points at it. Other purposes keep a plain second reader.
 */
export function starterRolesFor(purpose: Purpose): StarterRole[] {
  const extra = PURPOSE_STARTER_ROLES[purpose];
  const base = STARTER_TEAM_BASE.filter((r) => !(purpose === "code" && r.id === "second-reader"));
  // Code's senior developer is the second reader too, so the card words it that way and never lists it twice.
  const extraWithReader = purpose === "code" ? extra.map((r) => (r.id === "senior-developer" ? { ...r, secondReader: true, why: `${r.why} Also reads medium-risk work so it no longer waits for the CEO.` } : r)) : extra;
  // For purposes other than Code the plain second reader carries the purpose's own review wording (BOS-3261), so it
  // reads documents, operations changes or media work as that purpose asks, not as a code review.
  const baseWithInstructions = base.map((r) => (r.id === "second-reader" ? { ...r, instructions: `You are the second reader for this company. You review medium-risk work so it no longer waits for the CEO. Look at ${REVIEW_WORDING[purpose].focus}.\n${REVIEWS_FIRST}` } : r));
  return [...baseWithInstructions, ...extraWithReader];
}

/** BOS-5127 (N2): purposes whose new companies give the CEO the "copy and documents go to the Writer" line when a Writer is hired. */
export const purposeGetsWriterCeoLine = (purpose: string | null | undefined): boolean => purpose === "documents" || purpose === "media";
