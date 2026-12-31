// R8 and R13 of the owner-card lint (BOS-442, from the BOS-421 addendum): a card must send the owner to the
// screen that really has what it names, and must say what to put in each field it tells them to fill in.
// 3 Nov: one card sent the owner to Settings for the merge-check setting (it's on the project's Config tab), and
// another named the wrong page for adding a funding source and left the Secrets "Variable name" field unsaid.
//
// Everything here reads the owner-control list (OWNER_CONTROLS, OWNER_FIELDS, OWNER_MENU, OWNER_TABS), which a
// test keeps in step with the web app, so a rule can't drift from the screens it checks.
//
// The rules refuse only on proof: a path part that is a known screen in the wrong place, or a button or field the
// list puts only on other screens. Words the list doesn't know (a section heading such as "Updates") are passed
// over, and a button that is on every screen (Save) is never refused for its place.

import { OWNER_CONTROLS, OWNER_FIELDS, OWNER_MENU, OWNER_SECTIONS, OWNER_TABS, type OwnerScreen } from "@boss-man/shared";

/** A label as compared: lower case, words only ("Saved ✓" is "saved", "Done: mark processed" is "done mark processed"). */
export const norm = (s: string) => s.toLowerCase().replace(/’/g, "'").replace(/[^\p{L}\p{N}']+/gu, " ").trim();

/** A place in the app a step can send the owner to. `tabs` are the places under it; `projects` means any project name follows. */
type Place = { route: string; screen: OwnerScreen | null; tabs: readonly string[]; projects?: boolean; sectionKeys?: readonly string[]; /** BOS-3680: the place lists everything on it (its tabs, headings, buttons and fields), so any other word is refused even where no heading list exists. */ closed?: boolean; /** BOS-3680: the place also holds things the owner names (a project's Kanban columns), so an unlisted word passes. */ open?: boolean };

const isScreen = (s: string): s is OwnerScreen => Object.hasOwn(OWNER_CONTROLS, s);
const sectionsOf = (tabs: readonly string[], map: Record<string, readonly string[]> = OWNER_SECTIONS): string[] => tabs.flatMap((t) => map[t] ?? []);
/** Every part after a place that lists its pages must be one of them (BOS-1649); places with `sectionKeys` list them, tabs, headings, buttons and fields. */
const pagesOf = (p: Place, map: Record<string, readonly string[]> = OWNER_SECTIONS) => [...p.tabs, ...(p.sectionKeys ? sectionsOf(p.sectionKeys, map) : [])];
/** Menu entries whose label is longer than their screen's name (BOS-1494: plain words on the menu). */
const MENU_SCREEN: Record<string, OwnerScreen> = { "Scrum Master log": "Scrum Master", "Workflow report": "Workflow" };
const top = (name: string): Place => ({
  route: name,
  screen: MENU_SCREEN[name] ?? (isScreen(name) ? name : null),
  tabs: name === "Settings" ? OWNER_TABS.Settings : [],
  ...(name === "Settings" ? { sectionKeys: OWNER_TABS.Settings } : {}),
  ...(name === "Projects" ? { projects: true, sectionKeys: ["Projects"] } : {}),
});
/** A project's page: the project's name is a path part of its own ("Projects → Development → Config"). Its pages are its tabs and the Kanban lanes it opens on (BOS-3680). */
const PROJECT: Place = { route: "Projects → (the project)", screen: "Board", tabs: OWNER_TABS.Board, sectionKeys: ["Kanban"], closed: true };
/** BOS-3680: what "Edit settings" on a project's row opens: the project's fields, the GitHub watcher and any listed panel (such as Cost correction, BOS-3719). */
const ROW_FORM: Place = { route: "Projects → Edit settings", screen: "Projects", tabs: [], sectionKeys: ["Projects → Edit settings"], closed: true };
const BOARD_TAB_SCREEN: Record<string, OwnerScreen> = { Kanban: "Board", Config: "Config" };
function tab(parent: Place, name: string): Place {
  const screen = parent === PROJECT ? BOARD_TAB_SCREEN[name] ?? null : isScreen(name) ? name : null;
  // A project's Kanban columns can be renamed by the owner (Board.tsx RenameColumn), so its Kanban tab accepts any lane name.
  const kanban = parent === PROJECT && name === "Kanban";
  return { route: `${parent.route} → ${name}`, screen, tabs: [], sectionKeys: [name], ...(parent === PROJECT ? (kanban ? { open: true } : { closed: true }) : {}) };
}

/**
 * "Server and runner" is the name of a group of Settings pages, not a page (BOS-1492). Cards and notices still write
 * "Settings → Server and runner → Updates", and they stay true: the group is a place of its own whose pages are the last
 * Settings pages before "Import and export", and its buttons and fields are the ones on those pages.
 */
const SERVER_GROUP = "Server and runner";
const SERVER_AND_RUNNER: Place = {
  route: `Settings → ${SERVER_GROUP}`,
  screen: "Server and runner",
  tabs: OWNER_TABS.Settings.filter((t) => ["Updates", "Limits and checks", "Runner", "Email", "This server", "Devices and privacy"].includes(t)),
  sectionKeys: ["Updates", "Limits and checks", "Runner", "Email", "This server", "Devices and privacy"],
};

/**
 * "Company" is the heading of the last group on the Settings menu, with one page under it, "Purpose and toggles"
 * (BOS-3256; `SETTINGS_GROUPS` in pages/Settings.tsx, and pages/settings/Purpose.tsx names itself with the group
 * and the page). Like "Server and runner" it is a group, not a page, and the website guides write the path with
 * it (BOS-3760). It is not in PLACES: "Company" alone is too common a word to start a path from.
 */
const COMPANY_GROUP = "Company";
const COMPANY: Place = {
  route: `Settings → ${COMPANY_GROUP}`,
  screen: null,
  tabs: OWNER_TABS.Settings.filter((t) => t === "Purpose and toggles"),
  sectionKeys: ["Purpose and toggles"],
};

/** Every place a step can name, by its normalised name: the side menu, Setup, and the tabs of Settings and a project. */
const PLACES = (() => {
  const out = new Map<string, Place>(); // not state: local to the PLACES lookup-table builder
  for (const m of OWNER_MENU) out.set(norm(m), top(m));
  // The menu's names before BOS-1494, so a step that still says "Scrum Master" or "Workflow" finds its page.
  for (const [label, screen] of Object.entries(MENU_SCREEN)) out.set(norm(screen), top(label));
  out.set("project", top("Projects"));
  const setup: Place = { route: "Setup (Settings → Run the setup wizard)", screen: "Setup", tabs: [] };
  out.set("setup", setup);
  out.set("setup wizard", setup);
  for (const t of OWNER_TABS.Settings) out.set(norm(t), tab(top("Settings"), t));
  for (const t of OWNER_TABS.Board) out.set(norm(t), tab(PROJECT, t));
  out.set("board", PROJECT);
  out.set(norm(SERVER_GROUP), SERVER_AND_RUNNER);
  return out;
})();

/** How a refusal names a screen: by the path to it. */
const SCREEN_ROUTE: Partial<Record<OwnerScreen, string>> = {
  Board: PROJECT.route, Ticket: "a ticket's page", Run: "a run's page", "Feedback portal": "the public feedback portal", "Log in": "the log-in page",
};
function whereIs(s: OwnerScreen): string {
  if (SCREEN_ROUTE[s]) return SCREEN_ROUTE[s];
  for (const p of PLACES.values()) if (p.screen === s) return p.route;
  return s;
}
const whereAll = (screens: Iterable<OwnerScreen>) => [...new Set([...screens].map(whereIs))].join(", or ");

/** The screens each listed button and field is on, by normalised label (a "(note)" may be left off, as cards do). */
function screensByLabel(lists: Partial<Record<OwnerScreen, readonly string[]>>) {
  const out = new Map<string, Set<OwnerScreen>>(); // not state: local to screensByLabel
  for (const [screen, labels] of Object.entries(lists) as Array<[OwnerScreen, readonly string[]]>) {
    for (const l of labels) {
      const base = l.replace(/\s*…$/, "");
      for (const k of new Set([norm(base), norm(base.replace(/\s*\([^)]*\)$/, ""))])) if (k) (out.get(k) ?? out.set(k, new Set()).get(k)!).add(screen);
    }
  }
  return out;
}
const CONTROL_SCREENS = screensByLabel(OWNER_CONTROLS);
const FIELD_SCREENS = screensByLabel(OWNER_FIELDS);
const screensOf = (n: string): Set<OwnerScreen> | undefined => {
  const c = CONTROL_SCREENS.get(n);
  const f = FIELD_SCREENS.get(n);
  return c && f ? new Set([...c, ...f]) : c ?? f;
};

/** Every section heading, normalised: a path part that starts with one ends there ("→ Checks lands tickets…"). */
const SECTION_NAMES = new Set(sectionsOf(Object.keys(OWNER_SECTIONS)).map(norm));

/** Where a step sends the owner: the place, and where in the step's text it is named. */
type PlaceHit = { at: number; place: Place | null };

const ARROW = /\s*(?:→|->|⟶|»|\s>\s)\s*/;
/** A path part as written, without its quoting and the words around a name ("the Secrets tab"). */
const bare = (s: string) =>
  s.replace(/[*"“”`]/g, "").replace(/^\s*(?:the|a|your)\s+/i, "").replace(/\s+(?:tab|page|screen|section|menu|button)\s*$/i, "").trim();
/** The longest run of words at the start (or end) of `s` that names a place, button or field, up to 8 words. */
function knownRun(s: string, fromEnd: boolean, sectionNames: ReadonlySet<string> = SECTION_NAMES): string | null {
  const words = bare(s).split(/\s+/).filter(Boolean);
  for (let k = Math.min(8, words.length); k > 0; k--) {
    const run = (fromEnd ? words.slice(-k) : words.slice(0, k)).join(" ");
    const n = norm(run);
    if (PLACES.has(n) || screensOf(n) || sectionNames.has(n)) return run;
  }
  return null;
}

/** Sentences of the step's text with where each starts; a full stop only ends one before a space (so "SKILL.md" stays whole). */
const sentences = (prose: string) => [...prose.matchAll(/(?:[^.;!?\n]|[.!?](?!\s|$))+/g)].map((m) => ({ text: m[0], at: m.index }));

/**
 * R8: follow each path a step gives ("Settings → Secrets", "Projects → Development → Config") from the place before
 * it, and refuse a part that isn't there. A part that is a button or field ends the path and must be on its screen.
 */
function walkPaths(prose: string, problems: string[], projects?: readonly string[], sections: Record<string, readonly string[]> = OWNER_SECTIONS): PlaceHit[] {
  const sectionNames = sections === OWNER_SECTIONS ? SECTION_NAMES : new Set(sectionsOf(Object.keys(sections), sections).map(norm));
  const hits: PlaceHit[] = [];
  for (const s of sentences(prose)) {
    for (const chain of chainsIn(s.text, sectionNames, projects)) {
      const place = walk(chain.parts, problems, projects, sections);
      if (place !== undefined) hits.push({ at: s.at + chain.end, place });
    }
  }
  return hits;
}

/** What ends a path inside a part: "→ Updates: it should show…", "→ Server, and then…". */
const BREAK = /[,;:(]|\s(?:and|then)\s/;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * BOS-3680: the company's real project name that `raw` starts with, longest name first, and the words after it.
 * Matched against the raw path text so a name with "and", a comma, a leading "The" or a trailing "page" stays
 * whole, and ordinary words may follow it ("Development to change the setting").
 */
function projectIn(raw: string, projects?: readonly string[]): { name: string; rest: string } | null {
  if (!projects?.length) return null;
  for (const name of [...projects].sort((a, b) => b.length - a.length)) {
    const body = name.trim().split(/\s+/).filter(Boolean).map(escapeRe).join(String.raw`\s+`);
    if (!body) continue;
    const m = new RegExp("^\\s*[*\"“”`]*" + body + "(?![\\p{L}\\p{N}])", "iu").exec(raw);
    if (m) return { name, rest: raw.slice(m[0].length).replace(/^[\s*"“”`]+/, "").trim() };
  }
  return null;
}

/** BOS-3680: whether a normalised path part names one of the company's projects, with optional words after it. */
function projectNamed(n: string, projects?: readonly string[]): boolean {
  if (!projects?.length) return false;
  return projects.some((p) => {
    const k = norm(p);
    return !!k && (n === k || n.startsWith(`${k} `));
  });
}

/** BOS-3680: "Edit settings" (also with a bracketed remark or "on the Development row"). */
const ROW_FORM_PATH = /^(?:edit|hide) settings(?: on (?:the )?.+? row)?(?=$|\s)/;
/**
 * BOS-3680: "Edit settings on the <project> row" taken from the raw path text, so a project name with "and" or a comma
 * stays whole and a panel named after it is still walked ("Edit settings on the Research and Development row → Phantom panel").
 */
function rowFormIn(raw: string): { part: string; rest: string } | null {
  const m = /^\s*[*"“”`]*(?:edit|hide)\s+settings(?:\s+on\s+(?:the\s+)?.+?\brow\b)?(?:\s*\([^()]*\))?(?=$|[\s,;:(])/iu.exec(raw);
  if (!m) return null;
  return { part: m[0].replace(/^[\s*"“”`]+/, "").trim(), rest: raw.slice(m[0].length).replace(/^[\s*"“”`]+/, "").trim() };
}

/**
 * The paths in one sentence, each as its parts and where its last part starts. A sentence can hold several
 * ("Open Settings → Server and runner → Updates: it shows…, Settings → Reviews should…"): a part with a
 * comma, colon or "and" in it that isn't itself a name ends one path, and the name at its end starts the next.
 */
function chainsIn(text: string, sectionNames: ReadonlySet<string> = SECTION_NAMES, projects?: readonly string[]): Array<{ parts: string[]; end: number }> {
  const segs: Array<{ text: string; at: number }> = [];
  let from = 0;
  for (const m of text.matchAll(new RegExp(ARROW.source, "g"))) {
    segs.push({ text: text.slice(from, m.index), at: from });
    from = m.index + m[0].length;
  }
  segs.push({ text: text.slice(from), at: from });
  if (segs.length < 2) return [];
  const out: Array<{ parts: string[]; end: number }> = [];
  let cur: string[] | null = null;
  const startAt = (seg: string) => {
    const first = knownRun(seg, true, sectionNames);
    return first ? [first] : null;
  };
  cur = startAt(segs[0]!.text);
  for (let i = 1; i < segs.length; i++) {
    const seg = segs[i]!;
    const last = i === segs.length - 1;
    // BOS-3680: under Projects, match the row form and a real project name against the raw text before bare() and the BREAK split.
    const atProjects = !!cur && cur.length === 1 && (norm(cur[0]!) === "projects" || norm(cur[0]!) === "project");
    const rowForm = atProjects ? rowFormIn(seg.text) : null;
    if (rowForm) {
      if (!last && !BREAK.test(rowForm.rest)) {
        cur!.push(rowForm.part);
        continue;
      }
      out.push({ parts: [...cur!, rowForm.part], end: seg.at });
      cur = last ? null : startAt(seg.text);
      continue;
    }
    const proj = atProjects ? projectIn(seg.text, projects) : null;
    if (proj) {
      if (!last && !BREAK.test(proj.rest)) {
        cur!.push(proj.name);
        continue;
      }
      out.push({ parts: [...cur!, proj.name], end: seg.at });
      cur = last ? null : startAt(seg.text);
      continue;
    }
    // BOS-3680: a closing remark in brackets ("Edit settings (on the Development row)") is not the end of the path.
    const noRemark = seg.text.replace(/\s*\([^()]*\)\s*$/, "");
    const whole = bare(noRemark);
    if (!last && (PLACES.has(norm(whole)) || screensOf(norm(whole)) || !BREAK.test(noRemark))) {
      cur?.push(whole);
      continue;
    }
    if (cur) out.push({ parts: [...cur, knownRun(seg.text, false, sectionNames) ?? bare(seg.text.split(BREAK)[0]!)], end: seg.at });
    cur = last ? null : startAt(seg.text);
  }
  return out;
}

/** A review kind as the Reviews page names it, normalised: "security", "security review(er)", "reviews for security". Group 1 is set by "reviews for". */
const REVIEW_KIND = /^(reviews for )?(?:security|infra|infrastructure|adversarial|code)(?: review(?:er)?)?$/;

/** Follow one path from its first part; the place it reaches, null after a refusal, or undefined if it starts nowhere known. */
function walk(parts: string[], problems: string[], projects?: readonly string[], sections: Record<string, readonly string[]> = OWNER_SECTIONS): Place | null | undefined {
  const start = PLACES.get(norm(parts[0]!));
  if (!start) return undefined;
  let at: Place = start;
  for (const raw of parts.slice(1)) {
    const n = norm(raw);
    if (!n) break;
    // The Reviews page names its reviewers by kind (Security review, Infrastructure review, Adversarial review, code
    // reviewed by). "Security" is also an Outgoing email field, so without this a path to the Security reviewer was
    // refused as sitting on Server and runner (BOS-2716). "Reviews for Security" is the same page.
    const kind = REVIEW_KIND.exec(n);
    if (kind && (at.screen === "Reviews" || (at.route === "Settings" && kind[1]))) {
      if (at.route === "Settings") at = tab(at, "Reviews");
      break;
    }
    // A tab may be named by its first words ("Settings → Reviews" is Reviews and CEO), as cards shorten them.
    const child = at.tabs.find((t) => norm(t) === n) ?? at.tabs.find((t) => norm(t).startsWith(`${n} `));
    if (child) { at = tab(at, child); continue; }
    if (at.route === "Settings" && (n === norm(SERVER_GROUP) || norm(SERVER_GROUP).startsWith(`${n} `))) { at = SERVER_AND_RUNNER; continue; }
    if (at.route === "Settings" && n === norm(COMPANY_GROUP)) { at = COMPANY; continue; }
    if (at.projects) {
      // BOS-3680: with the company's project names given, a part is a project only if it is one (a made-up name is
      // refused below, like any other unknown word). "Edit settings" opens the row's form. Without names (a caller that
      // has none), any word is taken as a project, as before.
      if (ROW_FORM_PATH.test(n)) { at = ROW_FORM; continue; }
      const isProject = projectNamed(n, projects);
      const boardTab = OWNER_TABS.Board.find((t) => norm(t) === n);
      if (isProject || !projects?.length) {
        at = boardTab && !isProject ? tab(PROJECT, boardTab) : PROJECT;
        continue;
      }
      if (boardTab) { at = tab(PROJECT, boardTab); continue; }
    }
    const elsewhere = PLACES.get(n);
    if (elsewhere) {
      if (elsewhere === at) continue;
      problems.push(`sends the owner to ${at.route} → ${raw}, but ${raw} isn't under ${at.route}: it is ${elsewhere.route}. Give the path as the app shows it`);
      return null;
    }
    const secs = at.sectionKeys ? sectionsOf(at.sectionKeys, sections) : undefined;
    // A listed section heading: the path goes on from the same place. It wins over a same-named button on another
    // screen ("Done" is both a Kanban column and a ticket button, BOS-3680). Where the place lists its pages, any
    // other word is not a page there (BOS-1649). Other places have no list, so their unknown words pass.
    if (secs?.some((s) => norm(s) === n || norm(s).startsWith(`${n} `) || n.startsWith(`${norm(s)} `))) continue;
    // An open place also holds things the owner names (a renamed Kanban column), so any other word passes there.
    if (at.open) continue;
    const screens = screensOf(n);
    if (!screens) {
      if (secs?.length || at.closed) {
        const there = [...pagesOf(at, sections), ...(at.projects && projects?.length ? [`a project (${projects.join(", ")})`] : [])].join(", ") || "only its buttons and fields";
        problems.push(`sends the owner to ${at.route} → ${raw}, but there is no "${raw}" under ${at.route}. What is there: ${there}. Give a path the app shows`);
        return null;
      }
      continue;
    }
    if (at.screen && !screens.has("Any screen") && !screens.has(at.screen)) {
      problems.push(`sends the owner to ${at.route} for "${raw}", which isn't there: it is on ${whereAll(screens)}. Give the path to that screen`);
      return null;
    }
    break; // A button or field ends the path.
  }
  return at;
}

/**
 * What is wrong with the menu paths in a text (a path that ends at a page the app lacks), one refusal each; empty when every path walks
 * to a real place. Only the paths: a button or field named without one is not read. The website guides' paths are
 * checked with this (BOS-3760).
 */
export function menuPathProblems(prose: string): string[] {
  const problems: string[] = [];
  walkPaths(prose, problems);
  return problems;
}

/** Whether the text has a "Settings → …" path that walks to a real page, tab or heading (R17 counts only such a path as a how-to, BOS-1649). */
export function hasWalkingSettingsPath(prose: string): boolean {
  return walkingMenuRoot(prose, "settings") !== null;
}

/**
 * The owner-menu entry (as the menu writes it, e.g. "Wiki") that the first path in the text starts from, when that path
 * walks to a real page, tab, heading, button or field (R21, BOS-2117). `only` limits it to one entry (lower-case).
 * A path that doesn't start at the menu, or that the walker refuses, gives null.
 */
export function walkingMenuRoot(prose: string, only?: string): string | null {
  for (const s of sentences(prose)) {
    for (const chain of chainsIn(s.text)) {
      const root = norm(chain.parts[0]!);
      if (only && root !== only) continue;
      const entry = OWNER_MENU.find((m) => norm(m) === root);
      if (!entry) continue;
      const problems: string[] = [];
      if (walk(chain.parts, problems) !== undefined && !problems.length) return entry;
    }
  }
  return null;
}

const PLACE_NAMES = [...new Set([...OWNER_MENU, ...OWNER_TABS.Settings, ...OWNER_TABS.Board, "Board", "Setup", "Server and runner", "Scrum Master", "Workflow"])].sort((a, b) => b.length - a.length);
const PLACE_NOT_FIELD = /^[\s*"”`'’]*(?:field|box|input|drop-?down|check ?box|tick ?box|button)\b/i;
const PLACE_MOD = String.raw`(?:(?!(?:and|or|then|to|for|with|into|from|by|of|press|click|tap|hit)\b)[*]*[A-Za-z0-9'’-]+[*]*\s+){0,2}`;

/** A place named without an arrow: "Open Settings and…", "on the Secrets page", "under Config", "on your live Board". */
function namedPlaces(prose: string, skip: Array<[number, number]>): PlaceHit[] {
  const hits: PlaceHit[] = [];
  for (const name of PLACE_NAMES) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(String.raw`\b(?:open|go to|in|on|under|from|at)\s+(?:(?:the|a|an|your|this)\s+)?${PLACE_MOD}[*"“]*${esc}[*"”]*(?=[\s.,;:!?)'’]|$)`, "gi");
    for (const m of prose.matchAll(re)) {
      // The name itself must be written as the app writes it ("in settings" is not a screen).
      if (!m[0].includes(name) || skip.some(([a, b]) => m.index >= a && m.index < b)) continue;
      if (PLACE_NOT_FIELD.test(prose.slice(m.index + m[0].length))) continue;
      if (hits.some((h) => h.at === m.index)) continue;
      hits.push({ at: m.index, place: PLACES.get(norm(name))! });
    }
  }
  return hits;
}

/** How Boss Man's Where line names an in-app place (BOS-4093): "Boss Man, in Settings", "Boss Man, on the Board", "Boss Man, in Wiki". */
function placeLabel(p: Place): string {
  if (p.route === "Settings" || p.route.startsWith("Settings → ")) return "Boss Man, in Settings";
  if (p.route.startsWith("Projects → ")) return "Boss Man, on the Board";
  if (p.screen === "Setup") return "Boss Man, in Setup";
  return `Boss Man, in ${p.route}`;
}

/**
 * The Boss Man screen a step sends the owner to (BOS-2117, BOS-4093), for the card's "Where" line and R21.
 * Follows walking arrow paths first (a broken arrow path in a sentence never falls back to a bare name in that
 * same sentence), then recognises Boss Man screens named without an arrow (e.g. "on your live Board", "open Skills").
 */
export function appPlace(prose: string): string | null {
  const sents = sentences(prose);
  for (const s of sents) {
    for (const chain of chainsIn(s.text)) {
      const root = norm(chain.parts[0]!);
      const start = PLACES.get(root);
      if (!start) continue;
      if (start !== PROJECT && start.screen !== "Setup" && !OWNER_MENU.some((m) => norm(m) === root)) continue;
      const problems: string[] = [];
      if (walk(chain.parts, problems) && !problems.length) return placeLabel(start);
    }
  }
  const pathSpans = sents.filter((s) => ARROW.test(s.text)).map((s): [number, number] => [s.at, s.at + s.text.length]);
  const hit = namedPlaces(prose, pathSpans).sort((a, b) => a.at - b.at)[0];
  return hit?.place ? placeLabel(hit.place) : null;
}

/** The place a name at `pos` is read against: the last one named before it, or else the next one in its sentence. */
function placeFor(pos: number, hits: PlaceHit[], sents: ReturnType<typeof sentences>): PlaceHit | null {
  let best: PlaceHit | null = null;
  for (const h of hits) if (h.at <= pos && (!best || h.at > best.at)) best = h;
  if (best) return best;
  const end = sents.find((s) => pos >= s.at && pos < s.at + s.text.length);
  const after = hits.filter((h) => h.at > pos && (!end || h.at < end.at + end.text.length)).sort((a, b) => a.at - b.at);
  return after[0] ?? null;
}

/** A field the step names: its label as listed and where it is written. */
type FieldMention = { label: string; start: number; end: number };

/** The listed fields, longest first, each as a pattern over its words (so "Before merging, Boss Man will…" matches with or without the comma). */
const FIELD_PATTERNS = (() => {
  const seen = new Set<string>(); // not state: local to the FIELD_PATTERNS lookup-table builder
  const out: Array<{ label: string; words: number; first: string; re: RegExp; exact: RegExp }> = [];
  for (const labels of Object.values(OWNER_FIELDS) as ReadonlyArray<readonly string[]>) {
    for (const l of labels) {
      const base = l.replace(/\s*…$/, "");
      for (const form of new Set([base, base.replace(/\s*\([^)]*\)$/, "")])) {
        const words = form.split(/[^\p{L}\p{N}']+/u).filter(Boolean);
        const key = words.join(" ").toLowerCase();
        if (!words.length || seen.has(key)) continue;
        seen.add(key);
        const body = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(String.raw`[^\p{L}\p{N}']+`);
        const src = String.raw`(?<![\p{L}\p{N}])${body}(?![\p{L}\p{N}])`;
        out.push({ label: form, words: words.length, first: foldCase(words[0]!), re: new RegExp(src, "giu"), exact: new RegExp(`^${src}$`, "u") });
      }
    }
  }
  return out.sort((a, b) => b.label.length - a.label.length);
})();

const FILL = String.raw`fill(?:\s+in|\s+out)?|enter|type|put|paste|set|choose|pick|select|change|complete|write`;
const VERB = new RegExp(String.raw`\b(?:(${FILL})|(leave|tick|untick|turn on|turn off|switch on|switch off)|(press|click|tap|hit|open|go to))\b`, "gi");

// BOS-2124: the end-anchored tests on the text before a field, compiled once (they used to be built per match).
const QUOTE_BEFORE = /(?:\*\*|["“`'])$/;
const FILL_BEFORE_ONE = new RegExp(String.raw`\b(?:${FILL})\s+(?:the\s+)?$`, "i");
const FILL_BEFORE_MANY = new RegExp(String.raw`\b(?:${FILL})\s+(?:the\s+|a\s+|an\s+|your\s+)?$`, "i");
const PRESS_BEFORE = /\b(?:press|click|tap|hit)\s+(?:on\s+)?(?:the\s+)?[*"“`']*$/i;

/**
 * BOS-2124: the end of the text before `end` that the three tests above can reach, so each test reads a few dozen
 * characters, not everything before the field (that made the cost grow with the square of a long step). The result is
 * the same as on the whole text: a match of any of them has at most 12 characters that aren't spaces or quote marks
 * ("complete your", "click on the"), and their runs of spaces and quote marks have no limit. So the tail takes the last
 * TAIL_SOLID such characters with every space and quote mark between them, plus one character before, which `\b` reads.
 */
const TAIL_SOLID = 32;
const TAIL_FREE = /[\s*"“”`'…]/;
function tailBefore(prose: string, end: number): string {
  let i = end;
  for (let solid = 0; i > 0 && solid < TAIL_SOLID; ) if (!TAIL_FREE.test(prose[--i]!)) solid++;
  return prose.slice(Math.max(0, i - 1), end);
}

/**
 * Lower case as the "iu" flags compare letters, for the prefilter below. Under simple case folding only two letters
 * outside ASCII match an ASCII one: the Kelvin sign, which toLowerCase already makes "k", and the long s ("ſ"), which
 * it leaves alone.
 */
function foldCase(s: string): string {
  return s.toLowerCase().replace(/ſ/g, "s");
}

/**
 * The fields a step names. A field counts when its label is quoted or bold, followed by "field" or "box", written as
 * the app writes it with two words or more ("Variable name"), or right after a fill-in word ("set Kind"). A single
 * common word ("name", "value") in a sentence is not taken as a field, and a label after press/click is a button.
 */
export function fieldMentions(prose: string): FieldMention[] {
  const out: FieldMention[] = [];
  // A label whose first word isn't in the text can't match, so its regex isn't run (BOS-2124).
  const folded = foldCase(prose);
  for (const f of FIELD_PATTERNS) {
    if (!folded.includes(f.first)) continue;
    for (const m of prose.matchAll(f.re)) {
      const start = m.index;
      const end = start + m[0].length;
      if (out.some((o) => start < o.end && end > o.start)) continue;
      const before = tailBefore(prose, start);
      const after = prose.slice(end);
      const quoted = QUOTE_BEFORE.test(before) && /^…?(?:\*\*|["”`'])/.test(after);
      const fieldWord = /^[\s*"”`'…]*(?:field|box|drop-?down|menu|setting|check ?box|tick ?box)\b/i.test(after);
      const asWritten = f.exact.test(m[0]) && /^\p{Lu}/u.test(m[0]);
      const afterFill = (f.words > 1 ? FILL_BEFORE_MANY : FILL_BEFORE_ONE).test(before);
      if (PRESS_BEFORE.test(before)) continue;
      if (quoted || fieldWord || (asWritten && f.words > 1) || (afterFill && (asWritten || f.words > 1))) out.push({ label: f.label, start, end });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

const ANY_VALUE = /\bany (?:value|name|text|word|number|title)\b|\banything\b|\bwhatever you (?:like|want)\b|\b(?:doesn't|does not) matter\b|\bblank\b|\bempty\b|\bas (?:it )?is\b|\bthe default\b|\bany\b[^.;]*\bworks?\b/i;
const SOURCED = /\byou (?:copied|got|saved|made|noted|wrote down|chose)\b|\b(?:from|in) step \d+\b|\b(?:above|below)\b|\bshown (?:on|in|at)\b/i;
const LITERAL = /`[^`\n]+`|"[^"\n]+"|“[^”\n]+”|\*\*[^*\n]+\*\*/g;

/** Whether the words around a field mention give its value: "set F to X", "paste X into F", a literal, a number, "any value works". */
function valueGiven(prose: string, f: FieldMention, sentence: string): boolean {
  if (ANY_VALUE.test(sentence)) return true;
  // The clause: from the last ", " / " and " / " then " before the field to the first after it.
  const cut = /,\s|\s(?:and|then)\s|[.;!?\n]/g;
  let from = 0;
  for (const m of prose.slice(0, f.start).matchAll(cut)) from = m.index + m[0].length;
  const tail = prose.slice(f.end);
  const stop = tail.search(cut);
  const before = prose.slice(from, f.start);
  const after = stop < 0 ? tail : tail.slice(0, stop);
  if (/^[\s*"”`'…]*(?:field|box|drop-?down|menu|setting)?\s*(?:to|as|with|:|=)\s*\S/i.test(after)) return true;
  const rest = `${before} ${after}`;
  if (/\d/.test(rest) || SOURCED.test(rest)) return true;
  for (const m of rest.matchAll(LITERAL)) {
    const inner = norm(m[0]);
    if (inner && !screensOf(inner) && !PLACES.has(inner)) return true;
  }
  // "paste the token into F": what is pasted is the value, unless it is only "a name" or "a value".
  const object = new RegExp(String.raw`\b(?:${FILL})\s+(.+?)\s+(?:in|into|under|for)\s+(?:the\s+)?[*"“\`']*$`, "i").exec(before);
  if (object && !/^(?:a|an|some|any)\b/i.test(object[1]!.trim()) && norm(object[1]!) !== norm(f.label)) return true;
  return false;
}

/** The nearest action word before a field in its sentence (or, with none, the first after it): which is it? */
function actionFor(prose: string, f: FieldMention, sentence: { text: string; at: number }): "fill" | "done" | "other" | null {
  let kind: "fill" | "done" | "other" | null = null;
  for (const m of sentence.text.matchAll(VERB)) {
    const pos = sentence.at + m.index;
    if (pos >= f.start) {
      if (kind === null && pos >= f.end) return m[1] ? "fill" : m[2] ? "done" : "other";
      break;
    }
    kind = m[1] ? "fill" : m[2] ? "done" : "other";
  }
  return kind;
}

/** A button the step tells the owner to press (from R7's reading), as its normalised label and where it is named. */
export type Pressed = { label: string; at: number };

/**
 * R8 and R13 for one step's sentences. `pressed` are the listed buttons the step names (R7 found them; a card's own
 * options and keys are left out). Returns the problems for each rule, and the screen the step ends on, which R7
 * uses to list the right buttons.
 */
export function screenFindings(prose: string, pressed: Pressed[], projects?: readonly string[], sections: Record<string, readonly string[]> = OWNER_SECTIONS): ScreenFindings {
  if (sections !== OWNER_SECTIONS) return readScreens(prose, pressed, projects, sections);
  const key = `${JSON.stringify(pressed)}\u0000${JSON.stringify(projects ?? null)}\u0000${prose}`;
  let found = findingsCache.get(key);
  if (!found) {
    found = readScreens(prose, pressed, projects, sections);
    if (findingsCache.size >= FINDINGS_CACHE_MAX) findingsCache.clear();
    findingsCache.set(key, found);
  }
  // Copies, so a caller that adds to its lists can't change what the next caller with the same step is given.
  return { r8: [...found.r8], r13: [...found.r13], screen: found.screen };
}

type ScreenFindings = { r8: string[]; r13: string[]; screen: OwnerScreen | null };

// lost on restart, harmless because it only remembers a pure function of the step's text and buttons. BOS-2124: while a
// CEO setup-fix card is open, the go-live retry (release-log.ts) re-lints the same unchanged steps on every deployer
// poll, about once a minute. Bounded: emptied whenever it reaches FINDINGS_CACHE_MAX steps.
const findingsCache = new Map<string, ScreenFindings>();
const FINDINGS_CACHE_MAX = 500;

function readScreens(prose: string, pressed: Pressed[], projects?: readonly string[], sections: Record<string, readonly string[]> = OWNER_SECTIONS): ScreenFindings {
  const r8: string[] = [];
  const r13: string[] = [];
  const paths = walkPaths(prose, r8, projects, sections);
  // Split once: each field and place below used to split the whole text again (BOS-2124).
  const sents = sentences(prose);
  const pathSpans = sents.filter((s) => ARROW.test(s.text)).map((s): [number, number] => [s.at, s.at + s.text.length]);
  // Clicking a menu item or a tab ("click Config") goes there: it is a place, not a button to check.
  const clicked = pressed.filter((p) => PLACES.has(p.label)).map((p): PlaceHit => ({ at: p.at, place: PLACES.get(p.label)! }));
  const hits = [...paths, ...namedPlaces(prose, pathSpans), ...clicked];
  const fields = fieldMentions(prose);
  const named: Array<{ name: string; n: string; at: number }> = [
    ...pressed.filter((p) => !PLACES.has(p.label)).map((p) => ({ name: p.label, n: p.label, at: p.at })),
    ...fields.map((f) => ({ name: f.label, n: norm(f.label), at: f.start })),
  ];
  for (const x of named) {
    const hit = placeFor(x.at, hits, sents);
    const screen = hit?.place?.screen;
    const screens = screensOf(x.n);
    if (!hit?.place || !screen || !screens || screens.has("Any screen") || screens.has(screen)) continue;
    const problem = `sends the owner to ${hit.place.route} for "${x.name}", which isn't there: it is on ${whereAll(screens)}. Give the path to that screen`;
    if (!r8.includes(problem)) r8.push(problem);
  }
  for (const f of fields) {
    const sentence = sents.find((s) => f.start >= s.at && f.start < s.at + s.text.length) ?? { text: prose, at: 0 };
    if (actionFor(prose, f, sentence) !== "fill" || valueGiven(prose, f, sentence.text)) continue;
    const problem = `tells the owner to fill in "${f.label}" but doesn't say what to put there. Give the value (set ${f.label} to \`…\`), or say plainly that any value works`;
    if (!r13.includes(problem)) r13.push(problem);
  }
  const lastPlace = [...hits].sort((a, b) => b.at - a.at).find((h) => h.place?.screen);
  return { r8, r13, screen: lastPlace?.place?.screen ?? null };
}
