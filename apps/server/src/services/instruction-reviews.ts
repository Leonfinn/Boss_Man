// BOS-3670: a connected project's own agent instruction files (CLAUDE.md, AGENTS.md, agent settings, skills folders) are
// listed and read by the Security Reviewer before agents load them, and the owner answers one card (Allow or Block).
//
// What this keeps, per project, in one `settings` row (key instruction-review:<projectId>), so a restart, an update or a
// second server changes nothing and no table is added:
//   covered: the last set of files the owner answered on (Allow or Block), or the set Boss Man found when the project was
//            already connected ("baseline": today's behaviour, never held) or one Boss Man itself merged.
//   open:    the one review in flight (waiting for the reviewer, then for the owner), never more than one per project.
//   seen:    main's commit last read, so an unchanged main costs nothing.
// A run on the project loads the files only when nothing is open and the last answer was not Block (holdFor).
// Nothing times out and nothing becomes Allow by itself: the project stays held until the owner answers.
import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { INSTRUCTION_ALLOW, INSTRUCTION_BLOCK, INSTRUCTION_BLOCKED_WORDS, INSTRUCTION_FILE_MAX_BYTES, INSTRUCTION_HELD_WORDS, INSTRUCTION_HOLD_KINDS, INSTRUCTION_MAX_FILES, INSTRUCTION_REVIEW_CHECKLIST, INSTRUCTION_REVIEW_STANDARD, INSTRUCTION_TOTAL_MAX_BYTES, type InstructionFilesResult } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, decisions, projects, runners as runnersTable, settings, ticketMerges, ticketMessages, tickets, type SkillFinding } from "../db/schema.js";
import { record } from "./activity.js";
import { byLoad, securityReviewers } from "./review-policy.js";
import { SkillError } from "./skills.js";
import { UNTRUSTED_NOTICE, checkVerdict, numbered, type CreateTicket, type VerdictInput } from "./skill-proposals.js";
import type { runnersService } from "./runners.js";

/** How many of main's newest commits one read looks through for a change to these files. */
export const INSTRUCTION_LOG_MAX = 50;
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
/** The fingerprint of no files at all. */
export const EMPTY_BUNDLE = sha256("");

export type StoredFile = { path: string; mode: string; blob: string; size: number; content?: string };
export type Verdict = "recommend" | "conditions" | "advise_against";
export type OpenReview = {
  id: string;
  source: "connect" | "main";
  /** Main's commit the files were read at. */
  commit: string;
  bundleHash: string;
  files: StoredFile[];
  createdAt: string;
  /** Who reads it: a Security Reviewer, or nobody (the owner decides with the checklist). Unset until chosen. */
  reviewBy?: "reviewer" | "owner";
  reviewTicketId?: string | null;
  reviewerId?: string | null;
  reviewerName?: string | null;
  status: "in_review" | "awaiting_owner";
  decisionId?: string | null;
  verdict?: Verdict;
  verdictSummary?: string;
  findings?: SkillFinding[];
  conditions?: string[];
  reviewedBundleHash?: string;
};
export type Covered = {
  reviewId: string | null;
  /** allow and block are the owner's answers; baseline is a set nobody was asked about (a project connected before this existed, an empty set, or Boss Man's own merge). */
  answer: "allow" | "block" | "baseline";
  by: string;
  at: string;
  commit: string;
  bundleHash: string;
  files: Array<{ path: string; size: number }>;
  verdict?: Verdict;
  verdictSummary?: string;
  findingCount?: number;
};
export type ReviewState = {
  rev: number;
  covered: Covered | null;
  open: OpenReview | null;
  seen: string | null;
  /** The repository was just connected or changed and has not been read yet: the next read is a connect, never a baseline. */
  connectPending?: boolean;
};
/** When this feature first looked at any project. A project made before it keeps today's behaviour; one made after is a new connection. */
const CUTOFF_KEY = "instruction-review-cutoff";

export const stateKey = (projectId: string) => `instruction-review:${projectId}`;
const VERDICT_WORDS: Record<Verdict, string> = { recommend: "recommend", conditions: "recommend with conditions", advise_against: "advise against" };

/** Fingerprint of a set of files: path, mode and git's own blob id of each, sorted. A changed byte, a new mode or a new file changes it. */
export function bundleHashOf(files: Array<Pick<StoredFile, "path" | "mode" | "blob">>): string {
  return sha256(files.map((f) => `${f.path}\0${f.mode}\0${f.blob}\n`).sort().join(""));
}

/** What a run on the project does about the files. */
export type Hold = { held: false } | { held: true; why: "review" | "blocked"; reviewId: string };

export type ScanResult = { kind: "skipped"; why: string } | { kind: "unchanged" } | { kind: "baseline"; files: number } | { kind: "opened"; reviewId: string } | { kind: "boss-merge" } | { kind: "cleared" };

type Project = { id: string; companyId: string; name: string; repoUrl: string | null; defaultBranch: string; createdAt?: Date };
export type Deps = {
  /** Reads the project's main from the company's runner; null when it can't be asked (no runner, or one without the feature). */
  read: (p: Project, o: { withContent: boolean }) => Promise<InstructionFilesResult | null>;
  /** Makes the Security Reviewer's task. Absent: the owner decides without a review (the checklist). */
  createTicket?: CreateTicket;
  /** Closes a review task that is no longer needed. */
  closeReview?: (ticketId: string, note: string, outcome: "completed" | "cancelled") => Promise<unknown>;
  now?: () => Date;
};

/** The reader that asks the company's runner (workspace.instructionFiles); null when the runner is away or too old. */
export function runnerReader(db: Db, runners: Pick<ReturnType<typeof runnersService>, "isConnected" | "can" | "request">): Deps["read"] {
  return async (p, o) => {
    const [runner] = await db.select({ id: runnersTable.id }).from(runnersTable).where(eq(runnersTable.companyId, p.companyId));
    if (!runner || !runners.isConnected(runner.id) || !runners.can(runner.id, "instruction-files")) return null;
    return (
      (await runners
        .request<InstructionFilesResult>(runner.id, (requestId) => ({ type: "workspace.instructionFiles", requestId, projectId: p.id, target: p.defaultBranch, max: INSTRUCTION_LOG_MAX, ...(o.withContent ? { withContent: true } : {}) }), 60_000)
        .catch(() => null)) ?? null
    );
  };
}

const lineCount = (text: string) => text.replace(/\n$/, "").split("\n").length;
const fenceOf = (text: string) => "`".repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map((m) => m.length + 1)));

/** The review task's text: the files with numbered lines, untrusted, and what to call to give the verdict. */
export function reviewBody(p: { name: string; review: Pick<OpenReview, "id" | "source" | "commit" | "bundleHash" | "files"> }): string {
  const order = [...p.review.files].sort((a, b) => a.path.localeCompare(b.path));
  let used = 0;
  const shown: string[] = [];
  const notShown: string[] = [];
  for (const f of order) {
    const bytes = f.content === undefined ? null : Buffer.from(f.content, "base64");
    const text = bytes && !bytes.includes(0) ? bytes.toString("utf8") : null;
    if (text === null || used + bytes!.length > INSTRUCTION_TOTAL_MAX_BYTES) {
      notShown.push(`${f.path} (${f.size} bytes, git id ${f.blob})`);
      continue;
    }
    used += bytes!.length;
    const fence = fenceOf(text);
    shown.push(`### ${f.path}  (${lineCount(text)} lines, ${f.size} bytes)\n${fence}\n${numbered(text)}\n${fence}`);
  }
  return [
    UNTRUSTED_NOTICE.replace("the proposer or fetched from the internet", "people who write to the project's repository").replace(" and the reason given", ""),
    `Security review of the agent instruction files in the project **${p.name}** (review ${p.review.id}), read from main at commit ${p.review.commit.slice(0, 12)} (${p.review.source === "connect" ? "found when the project was connected" : "changed on main by a commit Boss Man did not merge"}). No agent on this project loads these files until the owner answers.`,
    INSTRUCTION_REVIEW_STANDARD,
    `Files: ${p.review.files.length}. Bundle hash: ${p.review.bundleHash}`,
    "Give your verdict with the skills tool, action instruction_verdict, passing this review id as proposalId and the bundle hash above, a verdict (recommend / recommend with conditions / advise against), a short summary, conditions, and findings. Each finding names a file and a line range (the numbers below). A verdict that cites a file or lines that do not exist is refused.",
    "",
    "## Files",
    ...shown,
    ...(notShown.length ? ["", "## Not shown here (not text, or over the size cap). Read the text ones with the skills tool, action instruction_file; they are part of the bundle hash.", ...notShown.map((n) => `- ${n}`)] : []),
  ].join("\n\n");
}

export function instructionReviewsService(db: Db, deps: Deps) {
  const now = deps.now ?? (() => new Date());

  async function load(projectId: string): Promise<ReviewState | null> {
    const [r] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, stateKey(projectId)));
    return (r?.value as ReviewState | undefined) ?? null;
  }
  /** One compare-and-set write: it lands only if nobody saved since `prev` was read. */
  async function save(projectId: string, prev: ReviewState | null, next: Omit<ReviewState, "rev">): Promise<boolean> {
    const value = { ...next, rev: (prev?.rev ?? 0) + 1 };
    if (!prev) return (await db.insert(settings).values({ key: stateKey(projectId), value }).onConflictDoNothing().returning({ key: settings.key })).length > 0;
    return (await db.update(settings).set({ value }).where(and(eq(settings.key, stateKey(projectId)), sql`${settings.value}->>'rev' = ${String(prev.rev)}`)).returning({ key: settings.key })).length > 0;
  }
  /** Reads, changes and writes the state, trying again when another writer got in first. `change` returns null to leave it. */
  async function patch(projectId: string, change: (s: ReviewState | null) => Omit<ReviewState, "rev"> | null): Promise<ReviewState | null> {
    for (let i = 0; i < 6; i++) {
      const prev = await load(projectId);
      const next = change(prev);
      if (!next) return prev;
      if (await save(projectId, prev, next)) return { ...next, rev: (prev?.rev ?? 0) + 1 };
    }
    throw new Error("The instruction-file review for this project is being changed by something else; try again.");
  }
  async function projectOf(projectId: string): Promise<Project | null> {
    const [p] = await db.select({ id: projects.id, companyId: projects.companyId, name: projects.name, repoUrl: projects.repoUrl, defaultBranch: projects.defaultBranch, createdAt: projects.createdAt }).from(projects).where(eq(projects.id, projectId));
    return p ?? null;
  }
  /** The moment this feature first looked at any project (written once, by whichever pass comes first). */
  async function cutoff(): Promise<Date> {
    await db.insert(settings).values({ key: CUTOFF_KEY, value: { at: now().toISOString() } }).onConflictDoNothing();
    const [r] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, CUTOFF_KEY));
    return new Date((r!.value as { at: string }).at);
  }
  const filesOf = (list: InstructionFilesResult["files"]): StoredFile[] => {
    let used = 0;
    return list.slice(0, INSTRUCTION_MAX_FILES).map((f) => {
      const size = f.content ? Buffer.byteLength(f.content, "base64") : 0;
      if (!f.content || f.size > INSTRUCTION_FILE_MAX_BYTES || used + size > INSTRUCTION_TOTAL_MAX_BYTES) return { path: f.path, mode: f.mode, blob: f.blob, size: f.size };
      used += size;
      return { path: f.path, mode: f.mode, blob: f.blob, size: f.size, content: f.content };
    });
  };
  const listOf = (files: Array<{ path: string; size: number }>) => files.map((f) => ({ path: f.path, size: f.size }));

  /**
   * The commits' shas among these that the merge gate itself pushed: only those are explained away. A merge the missed-merges
   * sweep recorded, or a ticket's mergeCommit, is not enough: both can come from a commit whose message anyone with push
   * access copied from Boss Man's own (Jane, BOS-3670). The cost is that a real gate merge whose answer was lost and found
   * later by the sweep opens a review; the owner can Allow it in one tap.
   */
  async function bossMerged(companyId: string, shas: string[]): Promise<Set<string>> {
    if (!shas.length) return new Set();
    const low = shas.map((s) => s.toLowerCase());
    const rows = await db.select({ commit: ticketMerges.commit }).from(ticketMerges).where(and(eq(ticketMerges.companyId, companyId), eq(ticketMerges.gatePushed, true), inArray(ticketMerges.commit, low)));
    return new Set(rows.map((r) => r.commit.toLowerCase()));
  }

  /** Takes a review's card off the owner's queue and closes its task, when it is replaced or no longer needed. */
  async function retire(open: OpenReview, note: string) {
    if (open.decisionId) await db.update(decisions).set({ status: "withdrawn", dedupeKey: null, answeredAt: now() }).where(and(eq(decisions.id, open.decisionId), eq(decisions.status, "open")));
    if (open.reviewTicketId && deps.closeReview) await deps.closeReview(open.reviewTicketId, note, "cancelled").catch(() => undefined);
  }

  /** The owner's card for the open review: the verdict (or the checklist), the files, Allow and Block. One per review. */
  async function toOwner(projectId: string): Promise<void> {
    const s = await load(projectId);
    const open = s?.open;
    if (!s || !open || open.decisionId) return;
    const p = await projectOf(projectId);
    if (!p) return;
    const unreviewed = open.reviewBy !== "reviewer" || !open.verdict || open.reviewedBundleHash !== open.bundleHash;
    const advise = !unreviewed && open.verdict === "advise_against";
    const names = open.files.slice(0, 6).map((f) => f.path).join(", ");
    const more = open.files.length > 6 ? ` and ${open.files.length - 6} more` : "";
    const where = open.source === "connect" ? "in the repository when it was connected" : `changed on main in a commit Boss Man did not merge (${open.commit.slice(0, 12)})`;
    const review = unreviewed
      ? `NOT REVIEWED: ${open.reviewBy === "owner" ? "no Security Reviewer was available to read them" : "the review did not finish"}. Check them yourself: ${INSTRUCTION_REVIEW_CHECKLIST.map((l, i) => `${i + 1}. ${l}`).join(" ")}`
      : `Security review${open.reviewerName ? ` by ${open.reviewerName}` : ""}: ${VERDICT_WORDS[open.verdict!]}. ${open.verdictSummary ?? ""}${open.conditions?.length ? ` Conditions: ${open.conditions.join("; ")}.` : ""}${open.findings?.length ? ` ${open.findings.length} finding(s); the project's settings page lists each file and line.` : ""}`;
    const question = `${advise ? "WARNING, the Security Reviewer advises against these files. " : ""}The project "${p.name}" has its own agent instruction files ${where}: ${open.files.length} file${open.files.length === 1 ? "" : "s"} (${names}${more}). ${INSTRUCTION_HELD_WORDS} Allow loads them in every run on this project. Block keeps them out: ${INSTRUCTION_BLOCKED_WORDS} ${review}`;
    const [row] = await db
      .insert(decisions)
      .values({ companyId: p.companyId, kind: "question", tier: "owner", question, options: [INSTRUCTION_ALLOW, INSTRUCTION_BLOCK], recommendedOption: advise || unreviewed ? INSTRUCTION_BLOCK : INSTRUCTION_ALLOW, dedupeKey: `instruction-review:${open.id}`, context: { type: "instruction_review", reviewId: open.id, projectId } })
      .onConflictDoNothing()
      .returning({ id: decisions.id });
    const [existing] = row ? [row] : await db.select({ id: decisions.id }).from(decisions).where(and(eq(decisions.dedupeKey, `instruction-review:${open.id}`), eq(decisions.status, "open")));
    if (!existing) return;
    await patch(projectId, (cur) => (cur?.open?.id === open.id ? { ...cur, open: { ...cur.open, status: "awaiting_owner", decisionId: existing.id } } : null));
    await record(db, { companyId: p.companyId, ticketId: open.reviewTicketId ?? null, kind: "instruction_review.awaiting_owner", summary: `The owner is asked about the instruction files in ${p.name}. ${review}` });
  }

  /** Picks a Security Reviewer and makes its task, or sends the files to the owner unreviewed when nobody can read them. */
  async function startReview(projectId: string): Promise<void> {
    const s = await load(projectId);
    const open = s?.open;
    const p = await projectOf(projectId);
    if (!s || !open || !p || open.status !== "in_review") return;
    if (!open.reviewBy) {
      const named = (await securityReviewers(db, p.companyId)).filter((a) => !a.paused);
      // The review itself is a run on the held project, so a reviewer whose program can't leave the files out would wait for
      // the very answer its verdict leads to. Such a reviewer is passed over; with no other, the owner gets the checklist.
      const able = named.length ? await db.select({ id: agents.id }).from(agents).where(and(inArray(agents.id, named.map((a) => a.id)), inArray(agents.agentKind, [...INSTRUCTION_HOLD_KINDS]))) : [];
      const pool = named.filter((a) => able.some((x) => x.id === a.id));
      const reviewer = deps.createTicket ? ((await byLoad(db, pool))[0] ?? null) : null;
      // Claimed first, so two passes never pick two reviewers; the task is made next and written back.
      const claimed = await patch(projectId, (cur) => (cur?.open?.id === open.id && !cur.open.reviewBy ? { ...cur, open: { ...cur.open, reviewBy: reviewer ? "reviewer" : "owner", reviewerId: reviewer?.id ?? null, reviewerName: reviewer?.name ?? null } } : null));
      if (claimed?.open?.id !== open.id) return;
      if (!reviewer) return void (await toOwner(projectId));
    }
    const cur = (await load(projectId))?.open;
    if (!cur || cur.id !== open.id || cur.reviewBy !== "reviewer" || cur.reviewTicketId || !deps.createTicket || !cur.reviewerId) return;
    const t = await deps.createTicket(projectId, { title: `Security review: instruction files in the project ${p.name}`, body: reviewBody({ name: p.name, review: cur }), assigneeAgentId: cur.reviewerId, state: "ready", risk: "high", planFirst: false, noCode: true, createdByAgentId: null });
    await patch(projectId, (c) => (c?.open?.id === cur.id ? { ...c, open: { ...c.open, reviewTicketId: t.id } } : null));
    await record(db, { companyId: p.companyId, ticketId: t.id, kind: "instruction_review.review_requested", summary: `Security review of the instruction files in ${p.name} sent to ${cur.reviewerName ?? "the Security Reviewer"}.` });
  }

  /** Opens one review for the files on main now, replacing any review still open (one open card per project, never a pile). */
  async function openReview(p: Project, source: "connect" | "main", list: InstructionFilesResult): Promise<ScanResult> {
    const full = (await deps.read(p, { withContent: true })) ?? list;
    const head = full.head ?? list.head!;
    const files = filesOf(full.files);
    const bundleHash = bundleHashOf(full.files);
    const review: OpenReview = { id: randomUUID(), source, commit: head, bundleHash, files, createdAt: now().toISOString(), status: "in_review" };
    let replaced: OpenReview | null = null;
    let same = false;
    await patch(p.id, (cur) => {
      replaced = null;
      same = false;
      // The files read now are already what is open or what was answered: nothing new to ask.
      if (cur?.open?.bundleHash === bundleHash) return (same = true), { ...cur, seen: head };
      if (!cur?.open && cur?.covered?.bundleHash === bundleHash) return (same = true), { ...cur, seen: head };
      replaced = cur?.open ?? null;
      return { covered: cur?.covered ?? null, open: review, seen: head };
    });
    if (same) return { kind: "unchanged" };
    if (replaced) {
      await retire(replaced, "Replaced by a newer review of the project's instruction files.");
      await record(db, { companyId: p.companyId, kind: "instruction_review.superseded", summary: `A newer change to the instruction files in ${p.name} replaced the review still open.` });
    }
    await record(db, { companyId: p.companyId, kind: "instruction_review.opened", summary: `${files.length} agent instruction file${files.length === 1 ? "" : "s"} in ${p.name} (${source === "connect" ? "found when it was connected" : `changed on main in commit ${head.slice(0, 12)}, which Boss Man did not merge`}) are held for review: ${files.slice(0, 5).map((f) => f.path).join(", ")}${files.length > 5 ? ", …" : ""}.`, detail: { reviewId: review.id, bundleHash } });
    await startReview(p.id);
    return { kind: "opened", reviewId: review.id };
  }

  const svc = {
    /**
     * Reads main's instruction files and decides whether the owner must be asked. `connect`: the project was connected (or
     * its repository changed): any files not answered on are put up for review. `main`: main moved; a project Boss Man has
     * never read keeps today's behaviour (what is there now becomes its baseline, no card), a change made only by Boss Man's
     * own merges is accepted (BOS-1094 covers those), and any other change to the files opens a review.
     */
    async scan(projectId: string, requested: "connect" | "main"): Promise<ScanResult> {
      const p = await projectOf(projectId);
      if (!p?.repoUrl) return { kind: "skipped", why: "no repository" };
      const list = await deps.read(p, { withContent: false });
      if (!list?.head) return { kind: "skipped", why: "main could not be read" };
      const hash = bundleHashOf(list.files);
      const state = await load(projectId);
      const baseline = (cur: ReviewState | null, by: string): Omit<ReviewState, "rev"> => ({ covered: { reviewId: null, answer: "baseline", by, at: now().toISOString(), commit: list.head!, bundleHash: hash, files: listOf(list.files) }, open: cur?.open ?? null, seen: list.head });
      // A project Boss Man never read, made before this feature looked at any project, keeps today's behaviour: what is there
      // now becomes its baseline, with no card and no hold, until its files next change on main. One made after, or one whose
      // repository was just connected or changed, is a new connection: its files are put up for review.
      let connect = requested === "connect" || !!state?.connectPending;
      if (!state && !connect) {
        if (!p.createdAt || p.createdAt <= (await cutoff())) {
          await patch(projectId, (cur) => (cur ? null : baseline(null, "existing project")));
          return { kind: "baseline", files: list.files.length };
        }
        connect = true;
      }
      const source: "connect" | "main" = connect ? "connect" : "main";
      // No files: nothing to ask. A review still open is withdrawn (the files are gone), and a Block no longer applies.
      if (!list.files.length) {
        let gone: OpenReview | null = null;
        await patch(projectId, (cur) => {
          gone = cur?.open ?? null;
          if (cur && !cur.open && cur.covered?.bundleHash === EMPTY_BUNDLE && cur.seen === list.head) return null;
          return baseline({ ...(cur as ReviewState), open: null }, "no instruction files");
        });
        if (gone) await retire(gone, "The files are gone from main.");
        return { kind: "cleared" };
      }
      // The files are back to a set the owner already answered on: the review still open is for nothing, and that answer stands.
      if (state?.open && state.covered?.bundleHash === hash && state.covered.answer !== "baseline") {
        let gone: OpenReview | null = null;
        await patch(projectId, (cur) => {
          gone = cur?.open && cur.covered?.bundleHash === hash ? cur.open : null;
          return gone ? { ...cur!, open: null, seen: list.head, connectPending: false } : null;
        });
        if (gone) {
          await retire(gone, "The files went back to a set the owner already answered on.");
          await record(db, { companyId: p.companyId, kind: "instruction_review.superseded", summary: `The instruction files in ${p.name} went back to a set the owner already answered on; the review still open was withdrawn.` });
        }
        return { kind: "unchanged" };
      }
      if (state && source === "main" && state.seen === list.head) {
        await svc.reconcile(projectId);
        return { kind: "unchanged" };
      }
      if (source === "main" && state) {
        if (state.open?.bundleHash === hash || (!state.open && state.covered?.bundleHash === hash)) {
          await patch(projectId, (cur) => (cur ? { ...cur, seen: list.head } : null));
          await svc.reconcile(projectId);
          return { kind: "unchanged" };
        }
        // The files changed. Only Boss Man's own merges touched them since main was last read: accepted, as BOS-1094 reviews
        // those. Any commit that is not a recorded Boss Man merge, or no explaining commit at all, is an outside change.
        const at = state.seen ? list.commits.findIndex((c) => c.sha === state.seen) : -1;
        const touched = (at >= 0 ? list.commits.slice(0, at) : list.commits).filter((c) => c.touched);
        const boss = await bossMerged(p.companyId, touched.map((c) => c.sha));
        if (!state.open && state.covered && touched.length > 0 && touched.every((c) => boss.has(c.sha))) {
          await patch(projectId, (cur) => (cur && !cur.open ? { ...cur, covered: { ...state.covered!, commit: list.head!, bundleHash: hash, files: listOf(list.files), at: now().toISOString() }, seen: list.head } : null));
          return { kind: "boss-merge" };
        }
      }
      if (source === "connect" && state && !state.open && state.covered?.bundleHash === hash) {
        await patch(projectId, (cur) => (cur ? { ...cur, seen: list.head, connectPending: false } : null));
        return { kind: "unchanged" };
      }
      return openReview(p, source, list);
    },

    /**
     * The project's repository was just connected or changed: the next read is a connect, whatever the project's age, and the
     * old reading no longer applies. Written at once, before main is read, so a runner that is away at that moment can't
     * turn a new connection into an existing project.
     */
    async markConnecting(projectId: string): Promise<void> {
      await patch(projectId, (cur) => ({ covered: cur?.covered ?? null, open: cur?.open ?? null, seen: null, connectPending: true }));
    },

    /**
     * Brings an open review forward without reading main: picks the reviewer or makes the task if that was lost, falls back to
     * the owner with the checklist when the review task was closed without a verdict, and raises the card again if it is gone.
     */
    async reconcile(projectId: string): Promise<void> {
      const s = await load(projectId);
      const open = s?.open;
      if (!open) return;
      if (open.status === "in_review") {
        if (!open.reviewBy || (open.reviewBy === "reviewer" && !open.reviewTicketId)) return startReview(projectId);
        if (open.reviewBy === "reviewer" && open.reviewTicketId) {
          const [t] = await db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, open.reviewTicketId));
          // The task was closed with no verdict, or is gone: the owner decides with the checklist rather than the files staying held for good.
          if (!t || t.state === "done") {
            await patch(projectId, (cur) => (cur?.open?.id === open.id && cur.open.status === "in_review" && !cur.open.verdict ? { ...cur, open: { ...cur.open, reviewBy: "owner" } } : null));
            return toOwner(projectId);
          }
        }
        if (open.reviewBy === "owner") return toOwner(projectId);
        return;
      }
      if (open.decisionId) {
        const [d] = await db.select({ status: decisions.status }).from(decisions).where(eq(decisions.id, open.decisionId));
        // The card is gone without an answer: raise it again.
        if (d?.status === "withdrawn" || !d) {
          await patch(projectId, (cur) => (cur?.open?.id === open.id ? { ...cur, open: { ...cur.open, decisionId: null } } : null));
          return toOwner(projectId);
        }
      } else return toOwner(projectId);
    },

    /**
     * What a run on the project does about the files. It settles the owner's answer first (read from the card itself), so
     * Allow takes effect at the very next run with no other step. Held while a review is open and after a Block.
     */
    async holdFor(projectId: string): Promise<Hold> {
      let s = await load(projectId);
      if (!s) return { held: false };
      const open = s.open;
      if (open?.decisionId) {
        const [d] = await db.select({ status: decisions.status, answer: decisions.answer, answeredAt: decisions.answeredAt }).from(decisions).where(eq(decisions.id, open.decisionId));
        const answer = d?.status === "answered" ? (d.answer === INSTRUCTION_ALLOW ? "allow" : d.answer === INSTRUCTION_BLOCK ? "block" : null) : null;
        if (answer) {
          const p = await projectOf(projectId);
          s = (await patch(projectId, (cur) => (cur?.open?.id === open.id ? { ...cur, covered: { reviewId: open.id, answer, by: "the owner", at: (d!.answeredAt ?? now()).toISOString(), commit: open.commit, bundleHash: open.bundleHash, files: listOf(open.files), verdict: open.verdict, verdictSummary: open.verdictSummary, findingCount: open.findings?.length }, open: null } : null))) ?? s;
          if (p) await record(db, { companyId: p.companyId, ticketId: open.reviewTicketId ?? null, kind: "instruction_review.decided", summary: `The owner chose "${answer === "allow" ? INSTRUCTION_ALLOW : INSTRUCTION_BLOCK}" for the instruction files in ${p.name}.` });
        }
      }
      if (s.open) return { held: true, why: "review", reviewId: s.open.id };
      if (s.covered?.answer === "block") return { held: true, why: "blocked", reviewId: s.covered.reviewId ?? "blocked" };
      return { held: false };
    },

    /**
     * The one line a ticket gets when a run on it starts without the project's own instructions: once per ticket and review,
     * never again for the same hold. Returns whether it was written.
     */
    async noteHeld(ticketId: string, projectId: string, hold: Extract<Hold, { held: true }>): Promise<boolean> {
      const [t] = await db.select({ companyId: tickets.companyId }).from(tickets).where(eq(tickets.id, ticketId));
      if (!t) return false;
      const key = `instruction-held:${ticketId}:${hold.reviewId}`;
      const told = await db.insert(settings).values({ key, value: true }).onConflictDoNothing().returning({ key: settings.key });
      if (!told.length) return false;
      await db.insert(ticketMessages).values({
        companyId: t.companyId,
        ticketId,
        author: "system",
        text: hold.why === "review" ? "This project's own instruction files (CLAUDE.md, AGENTS.md, agent settings and skills) are held for the owner's review, so this run started without them." : "The owner blocked this project's own instruction files (CLAUDE.md, AGENTS.md, agent settings and skills), so runs start without them.",
      });
      return true;
    },

    /** Whether a ticket is the Security Reviewer's task for an open review (its own runs need no "held" line). */
    async isReviewTask(projectId: string, ticketId: string): Promise<boolean> {
      return (await load(projectId))?.open?.reviewTicketId === ticketId;
    },

    /** The Security Reviewer's verdict on the exact files of the open review, from the reviewer who holds its task. */
    async recordVerdict(companyId: string, reviewerId: string | null, reviewId: string, v: VerdictInput): Promise<{ projectName: string }> {
      const found = await svc.find(companyId, reviewId);
      if (!found) throw new SkillError(404, "There's no open instruction-file review with that id.");
      const { projectId, open, project } = found;
      if (!reviewerId || !(await securityReviewers(db, companyId)).some((a) => a.id === reviewerId)) throw new SkillError(403, "Only the Security Reviewer can give a verdict.");
      if (open.status !== "in_review" || open.reviewBy !== "reviewer") throw new SkillError(409, "This review isn't waiting for a verdict.");
      if (open.reviewerId !== reviewerId) throw new SkillError(403, "This review was sent to another reviewer.");
      checkVerdict({ files: open.files.filter((f) => f.content !== undefined).map((f) => ({ path: f.path, content: f.content! })), bundleHash: open.bundleHash }, v);
      const saved = await patch(projectId, (cur) => (cur?.open?.id === open.id && cur.open.status === "in_review" ? { ...cur, open: { ...cur.open, verdict: v.verdict, verdictSummary: v.summary.trim().slice(0, 2000), findings: v.findings ?? [], conditions: (v.conditions ?? []).map((c) => c.trim()).filter(Boolean), reviewedBundleHash: v.bundleHash } } : null));
      if (saved?.open?.reviewedBundleHash !== v.bundleHash) throw new SkillError(409, "This review changed while you were writing; read it again.");
      await record(db, { companyId, ticketId: open.reviewTicketId ?? null, agentId: reviewerId, kind: "instruction_review.reviewed", summary: `Verdict on the instruction files in ${project.name}: ${VERDICT_WORDS[v.verdict]}. ${v.summary}` });
      if (open.reviewTicketId && deps.closeReview) await deps.closeReview(open.reviewTicketId, `Verdict given: ${VERDICT_WORDS[v.verdict]}. The owner has been asked.`, "completed").catch(() => undefined);
      await toOwner(projectId);
      return { projectName: project.name };
    },

    /** The open review with this id (the reviewer's tools read it), with the project it belongs to. */
    async find(companyId: string, reviewId: string): Promise<{ projectId: string; open: OpenReview; project: Project } | null> {
      const rows = await db.select({ key: settings.key, value: settings.value }).from(settings).where(sql`${settings.key} like 'instruction-review:%' and ${settings.value}->'open'->>'id' = ${reviewId}`);
      for (const r of rows) {
        const projectId = r.key.slice("instruction-review:".length);
        const project = await projectOf(projectId);
        if (project && project.companyId === companyId) return { projectId, open: (r.value as ReviewState).open!, project };
      }
      return null;
    },

    /** One file of an open review as the reviewer reads it: numbered lines, or a note that it isn't text. */
    async fileText(companyId: string, reviewId: string, path: string): Promise<{ text: string | null; size: number; blob: string } | null> {
      const found = await svc.find(companyId, reviewId);
      const f = found?.open.files.find((x) => x.path === path);
      if (!f) return null;
      const bytes = f.content === undefined ? null : Buffer.from(f.content, "base64");
      return { text: bytes && !bytes.includes(0) ? bytes.toString("utf8") : null, size: f.size, blob: f.blob };
    },

    /** What the project's settings page shows: where the files stand, what the reviewer said, and what the owner answered. */
    async view(projectId: string) {
      const hold = await svc.holdFor(projectId);
      const s = await load(projectId);
      if (!s) return { status: "not_checked" as const, held: false, files: [] as Array<{ path: string; size: number }> };
      const o = s.open;
      const c = s.covered;
      const base = { held: hold.held };
      if (o) {
        return {
          ...base,
          status: o.status === "awaiting_owner" ? ("waiting_for_owner" as const) : ("waiting_for_review" as const),
          source: o.source,
          commit: o.commit,
          files: listOf(o.files),
          verdict: o.verdict ? VERDICT_WORDS[o.verdict] : undefined,
          verdictSummary: o.verdictSummary,
          findings: (o.findings ?? []).map((f) => ({ file: f.file, lineStart: f.lineStart, lineEnd: f.lineEnd, title: f.title, severity: f.severity })),
          reviewTicketId: o.reviewTicketId ?? null,
          decisionId: o.decisionId ?? null,
          since: o.createdAt,
        };
      }
      if (!c) return { ...base, status: "not_checked" as const, files: [] as Array<{ path: string; size: number }> };
      return {
        ...base,
        status: c.files.length === 0 ? ("no_files" as const) : c.answer === "allow" ? ("allowed" as const) : c.answer === "block" ? ("blocked" as const) : ("not_asked" as const),
        commit: c.commit,
        files: c.files,
        verdict: c.verdict ? VERDICT_WORDS[c.verdict] : undefined,
        verdictSummary: c.verdictSummary,
        decidedBy: c.answer === "baseline" ? undefined : c.by,
        decidedAt: c.at,
      };
    },
  };
  return svc;
}
export type InstructionReviews = ReturnType<typeof instructionReviewsService>;
