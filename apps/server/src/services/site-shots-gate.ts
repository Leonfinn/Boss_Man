// BOS-4147: public website changes (apps/site/) need per-engine screenshots (Chromium and WebKit) at laptop and phone
// widths before moving to review, and an approving agent review is refused until that reviewer has opened them via
// open_attachment. Replaces the memory-only "Website changes" standing-rule stopgap after BOS-3783 merged a visual fault
// that was visible in an unopened screenshot.
//
// Pure: the caller reads the branch diff, the ticket's images and the reviewer's ticket_image_opens rows.
import type { WorkspaceDiff } from "@boss-man/shared";

export type SiteEngine = "chromium" | "webkit";
export type SiteWidth = "laptop" | "phone";
export type SiteSlot = `${SiteEngine}:${SiteWidth}`;

export const SITE_SLOTS: readonly SiteSlot[] = [
  "chromium:laptop",
  "chromium:phone",
  "webkit:laptop",
  "webkit:phone",
];

const SITE_PATH = /^apps\/site\//;
// The site's own tests and their setup are never published, so a branch that changes only these has nothing to photograph.
const SITE_TEST_ONLY = /^apps\/site\/(?:test\/|vitest\.config\.ts$|skipped-tests\.txt$)/;
// Treat non-alphanumerics (including underscores, hyphens and dots in filenames) as word boundaries so
// names like "chromium_laptop.png" and "webkit-phone.png" match, while "monochrome" or "microphone" do not.
const CHROMIUM_RE = /(?<![A-Za-z0-9])(?:chromium|chrome)(?![A-Za-z0-9])/i;
const WEBKIT_RE = /(?<![A-Za-z0-9])(?:webkit|safari)(?![A-Za-z0-9])/i;
const LAPTOP_RE = /(?<![A-Za-z0-9])(?:laptop|desktop)(?![A-Za-z0-9])/i;
const PHONE_RE = /(?<![A-Za-z0-9])(?:phone|mobile)(?![A-Za-z0-9])/i;
const BEFORE_RE = /(?<![A-Za-z0-9])before(?![A-Za-z0-9])/i;
const AFTER_RE = /(?<![A-Za-z0-9])after(?![A-Za-z0-9])/i;

export type SiteShotFacts = {
  id: string;
  name: string;
  caption: string | null;
  byAgent: boolean;
  /** Attached since the work under review began: the ticket's start, or the last time it was sent back for changes. */
  current: boolean;
};

export type CountingSiteShot = {
  shot: SiteShotFacts;
  slot: SiteSlot;
};

/** Paths in the branch diff under apps/site/, leaving out the site's own tests. */
export function siteFiles(d: Pick<WorkspaceDiff, "files">): string[] {
  return d.files.map((f) => f.path).filter((p) => SITE_PATH.test(p) && !SITE_TEST_ONLY.test(p));
}

/** A picture of the old page: it says "before" and not "after", so it shows nothing of the change. */
export function isBeforeShot(label: string): boolean {
  return BEFORE_RE.test(label) && !AFTER_RE.test(label);
}

/**
 * Classifies a screenshot's caption + filename into one of the four (engine, width) slots.
 * Returns null if either engine or width is missing, or if a single label names more than one engine
 * or more than one width (so one image cannot satisfy multiple slots).
 */
export function classifySiteShot(label: string): SiteSlot | null {
  const isChromium = CHROMIUM_RE.test(label);
  const isWebkit = WEBKIT_RE.test(label);
  if (isChromium === isWebkit) return null;

  const isLaptop = LAPTOP_RE.test(label);
  const isPhone = PHONE_RE.test(label);
  if (isLaptop === isPhone) return null;

  const engine: SiteEngine = isChromium ? "chromium" : "webkit";
  const width: SiteWidth = isLaptop ? "laptop" : "phone";
  return `${engine}:${width}`;
}

/** Current agent-attached images, not of the old page, that unambiguously match one of the four site slots. */
export function countingSiteShots(images: readonly SiteShotFacts[]): CountingSiteShot[] {
  const out: CountingSiteShot[] = [];
  for (const shot of images) {
    if (!shot.byAgent || !shot.current) continue;
    const label = `${shot.caption ?? ""} ${shot.name}`;
    if (isBeforeShot(label)) continue;
    const slot = classifySiteShot(label);
    if (slot) out.push({ shot, slot });
  }
  return out;
}

/** Which of the four required (engine, width) slots are missing from the ticket's counting images. */
export function missingSiteSlots(images: readonly SiteShotFacts[]): SiteSlot[] {
  const present = new Set(countingSiteShots(images).map((c) => c.slot));
  return SITE_SLOTS.filter((slot) => !present.has(slot));
}

export function slotLabel(slot: SiteSlot): string {
  switch (slot) {
    case "chromium:laptop":
      return "Chromium at laptop width";
    case "chromium:phone":
      return "Chromium at phone width";
    case "webkit:laptop":
      return "WebKit at laptop width";
    case "webkit:phone":
      return "WebKit at phone width";
  }
}

function fileList(files: readonly string[]): string {
  return files.slice(0, 6).join(", ") + (files.length > 6 ? ` (+${files.length - 6} more)` : "");
}

function shotDescriptor(shot: Pick<SiteShotFacts, "name" | "caption">): string {
  return shot.caption ? `${shot.name} (${shot.caption})` : shot.name;
}

/** Refusal at set_ticket_state → review when an apps/site/ change lacks any of the 4 per-engine screenshots. */
export function siteShotsMoveRefusal(input: { files: readonly string[]; images: readonly SiteShotFacts[] }): string | null {
  if (!input.files.length) return null;
  const missing = missingSiteSlots(input.images);
  if (!missing.length) return null;

  const countingCount = countingSiteShots(input.images).length;
  const ignored = input.images.length - countingCount;
  const ignoredNote =
    ignored > 0
      ? ` (${ignored} picture${ignored === 1 ? "" : "s"} attached didn't count: each must be attached by an agent since this ticket started or was last sent back for changes, show the changed page (not one labelled "before"), and name exactly one engine and one width.)`
      : "";

  return [
    `This branch changes the public website (${fileList(input.files)}), which needs per-engine screenshots attached before review (no noVisualChange bypass).`,
    `Missing: ${missing.map(slotLabel).join("; ")}.${ignoredNote}`,
    `Render the page in both Chromium and WebKit at laptop and phone widths, then attach all four with attach_image using captions or filenames that each name one engine (chromium/chrome or webkit/safari) and one width (laptop/desktop or phone/mobile) — for example "Chromium laptop", "Chromium phone", "WebKit laptop", "WebKit phone". On the runner, playwright screenshot -b webkit takes the WebKit ones.`,
  ].join("\n\n");
}

/** Refusal at review.submit (approved) when an apps/site/ ticket lacks required shots or the reviewer hasn't opened them. */
export function siteShotsReviewRefusal(input: {
  files: readonly string[];
  images: readonly SiteShotFacts[];
  openedIds: ReadonlySet<string>;
}): string | null {
  if (!input.files.length) return null;
  const missing = missingSiteSlots(input.images);
  if (missing.length) {
    return [
      `This branch changes the public website (${fileList(input.files)}), but the ticket is missing required per-engine screenshots: ${missing.map(slotLabel).join("; ")}.`,
      `Pictures from before the ticket was last sent back for changes, or labelled "before", don't count. Request changes and ask the author to attach Chromium and WebKit screenshots of the changed page at laptop and phone widths.`,
    ].join("\n\n");
  }

  const counting = countingSiteShots(input.images);
  const unopened = counting.filter((c) => !input.openedIds.has(c.shot.id));
  if (!unopened.length) return null;

  const lines = unopened.map(
    (c) => `- [${slotLabel(c.slot)}] ${shotDescriptor(c.shot)} — call open_attachment id="${c.shot.id}"`,
  );
  return [
    `This branch changes the public website (${fileList(input.files)}). You haven't opened all of its per-engine screenshots yet, so your approval is refused:`,
    lines.join("\n"),
    `Open each screenshot with open_attachment, inspect it for visual or layout faults, then submit your review again.`,
  ].join("\n\n");
}

export const SITE_SHOTS_REVIEW_GUIDANCE =
  "Website changes (apps/site/): open every attached Chromium and WebKit laptop/phone screenshot with open_attachment before approving — Boss Man refuses an approval until you have opened them.";
