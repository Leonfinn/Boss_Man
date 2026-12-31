/**
 * Settings pages that share a subject (BOS-3725, from BOS-3696 C4). Five subjects are spread over several Settings
 * pages with nothing on any of them saying the others exist; this one list says which pages hold each subject, so
 * each of those pages can show a "See also" line linking to the rest.
 *
 * A place is a Settings page id (the same ids SETTINGS_PAGES uses, apps/web/src/pages/Settings.tsx) and, when the
 * subject is only one section of that page, the section's heading id on it (`-h`, the JumpLinks anchors). It may also
 * be a page that is not a Settings page but holds part of the subject (Projects, Agents, Board), given its route and
 * label, because the per-project review override, an agent's working hours and the Board's column limits live there.
 * Moving settings is out of scope: this only adds links.
 *
 * A place names a page by id, not by its screen label, so a rename (BOS-3712 and later) is one word in one place: the
 * web app reads a Settings page's label from SETTINGS_PAGES, so a "See also" link always shows the page's current name.
 */

/** The Settings page ids this module knows, so it (in shared) does not import web code. */
export type SettingsPageId =
  | "company" | "delete" | "funding" | "secrets" | "tools" | "reviews" | "team" | "watchdog" | "work-outside" | "permissions"
  | "updates" | "limits" | "runner" | "email" | "server" | "devices" | "transfer" | "account" | "notifications";

/** One place that holds a subject: a Settings page (optionally one section of it), or another screen by route. */
export type SeeAlsoPlace =
  | { page: SettingsPageId; section?: string; sectionLabel?: string }
  | { route: string; label: string };

const isSettingsPage = (p: SeeAlsoPlace): p is { page: SettingsPageId; section?: string; sectionLabel?: string } => "page" in p;

/**
 * The subjects, each with every place that holds it. A page may appear under several subjects; `seeAlsoFor` gathers
 * them and drops the page it is called for, so each page's line names the others once, with the subjects they share.
 */
export const SETTINGS_SUBJECTS = [
  {
    subject: "Reviews",
    places: [
      { page: "reviews" },
      { page: "team", section: "ceo-approvals-h", sectionLabel: "What the CEO can do without asking" },
      { page: "company", section: "purpose-toggles-h", sectionLabel: "Toggles" },
      { route: "projects", label: "Projects" },
    ],
  },
  {
    subject: "Stalled runs and alerts",
    places: [
      { page: "watchdog" },
      { page: "team", section: "run-time-limit-h", sectionLabel: "Run time limit" },
      { page: "team", section: "nudge-cap-h", sectionLabel: "Nudges" },
      { page: "notifications" },
    ],
  },
  {
    subject: "Money",
    places: [
      { page: "funding", section: "budgets-h", sectionLabel: "Caps per project" },
      { route: "projects", label: "Projects" },
    ],
  },
  {
    subject: "Capacity",
    places: [
      { page: "limits", section: "run-limits-h", sectionLabel: "Agents at once" },
      { page: "limits", section: "wip-limits-h", sectionLabel: "Work in hand and in progress" },
      { route: "agents", label: "Agents" },
      { route: "board", label: "Board" },
    ],
  },
  {
    subject: "Updates",
    places: [
      { page: "email", section: "main-ci-h", sectionLabel: "Main's CI" },
      { page: "tools", section: "deploy-targets-h", sectionLabel: "Deploy targets" },
    ],
  },
] as const satisfies ReadonlyArray<{ subject: string; places: ReadonlyArray<SeeAlsoPlace> }>;

export type SettingsSubject = (typeof SETTINGS_SUBJECTS)[number]["subject"];

/** One "See also" entry: another place that holds the same subject(s) as the page the line is on. */
export type SeeAlsoEntry = SeeAlsoPlace & {
  /** The subject(s) this place shares with the page the line is on. */
  subjects: string[];
};

const keyOf = (p: SeeAlsoPlace) => (isSettingsPage(p) ? `page:${p.page}#${p.section ?? ""}` : `route:${p.route}`);

/**
 * The "See also" line for one Settings page: every other place that shares a subject with it, one entry per page and
 * section, with the subjects they share. A page with nothing to show returns an empty list.
 */
export function seeAlsoFor(page: SettingsPageId): SeeAlsoEntry[] {
  const byKey = new Map<string, SeeAlsoEntry>();
  for (const s of SETTINGS_SUBJECTS as ReadonlyArray<{ subject: string; places: ReadonlyArray<SeeAlsoPlace> }>) {
    if (!s.places.some((p) => isSettingsPage(p) && p.page === page)) continue;
    for (const p of s.places) {
      // The page itself, and other sections of the same page, are not "elsewhere" on its own line.
      if (isSettingsPage(p) && p.page === page) continue;
      const key = keyOf(p);
      const entry = byKey.get(key) ?? { ...p, subjects: [] };
      if (!entry.subjects.includes(s.subject)) entry.subjects.push(s.subject);
      byKey.set(key, entry);
    }
  }
  return [...byKey.values()];
}

/** The subjects a Settings page is part of, in list order. */
export function subjectsFor(page: SettingsPageId): string[] {
  return (SETTINGS_SUBJECTS as ReadonlyArray<{ subject: string; places: ReadonlyArray<SeeAlsoPlace> }>)
    .filter((s) => s.places.some((p) => isSettingsPage(p) && p.page === page))
    .map((s) => s.subject);
}

/** The places that share a subject with a page, without the page itself, for a test or a screen to read. */
export function settingsPagesIn(subject: string): SettingsPageId[] {
  const s = (SETTINGS_SUBJECTS as ReadonlyArray<{ subject: string; places: ReadonlyArray<SeeAlsoPlace> }>).find((x) => x.subject === subject);
  return s ? [...new Set(s.places.filter(isSettingsPage).map((p) => p.page))] : [];
}
