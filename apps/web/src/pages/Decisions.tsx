import { Fragment, useEffect, useRef, useState, type ClipboardEvent, type ReactNode } from "react";
import { actsNext, APPROVE_HAND_APPLY, APPROVE_HAND_APPLY_AND_RUNNERS, ASK_A_QUESTION, ATTACH_FIRST, DEPLOY, DEPLOY_AND_RUNNERS, effectiveRecommendation, figureText, whyUnderRecommended, fitsFundingSources, fundingPickLine, HARNESSES, harnessLabel, isActHold, isAskAQuestion, LEAVE_FOR_NOW, modelFitProblem, movesToPayAsYouGo, NOTE_FIRST, noteBoxKind, type NoteBoxKind, optionNeeds, ownerTerm, parseStep, providerLabel, recommendDeploy, splitStepSource, unpricedModelWarning, stateWords, type AlwaysTtl, type FundingFit, type StepPiece, type StepSource } from "@boss-man/shared";
export { effectiveRecommendation, whyUnderRecommended };
import { api, ApiError, type AdvisedDecision, type ClosedNoticeCard, type Company, type Decision, type DecisionTally, type DeployUpdate, type FundingSource, type ModelConfigView, type StallEvidence, type TeamAlert } from "../api";
/** The company's model lists (R60): what each runner kind offers and what an API key can use, so a source is judged by what it serves. */
type ModelLists = { runner: Record<string, { models: Array<{ value: string; name: string }> }>; api: Array<{ fundingSourceId: string; models: Array<{ value: string; name: string }> }> };
import { art } from "../brand";
import { copyText } from "../clipboard";
import { CommandBlock } from "../components/CommandBlock";
import { State } from "../components/State";
import { hashQuery, useHasCode, usePoll } from "../hooks";
import { ageLabel, dayLabel, raisedAgo } from "../age";
import { clearDraft, readDraft, saveDraft } from "../drafts";
import { describe, useTranscript } from "../transcript";
import { when } from "./Runs";
import { OUTCOMES } from "./Rules";

const ALWAYS_TTLS: [AlwaysTtl, string][] = [
  ["always", "Always (until you remove it)"],
  ["hour", "For 1 hour"],
  ["midnight", "Until midnight (server time)"],
];
import { SkillProposal } from "../components/SkillProposal";
import { OwnerMessageBox, tooLongToSend } from "../components/OwnerMessageBox";
import { DraftTextarea } from "../components/DraftTextarea";
import { buildCsv, download } from "../csv";
import { Loader } from "../components/Loader";
import { StartBlockBar, type StartBlock } from "../components/StartBlock";
import { LoadError } from "../components/LoadError";
import { AttachFileButton, ImagePreviews, attachmentErrorMessage, uploadAttachmentFile, withAttachments } from "../components/ImageAttach";
import { GuideLink } from "../guide-links";
import { CompanyLessons } from "../components/CompanyLessons";
import { plainText } from "../components/MessageText";
import { linkContext, linkPieces } from "../links";

// A card's note and own-word answer are kept in this browser as they are typed (BOS-637): a
// freeze or a reload must not cost the owner what they wrote. The cards arrive one at a time, so
// each field reads its own draft when it is first shown.
const draftNote = (id: string) => `decision/${id}/note`;
const draftOwn = (id: string) => `decision/${id}/own-answer`;

/** The answer sent when it is too long for the box: the text is in the .txt file the line links. */
export const ANSWER_IN_FILE = "My answer is too long to type here, so it's in this file (open it to read it whole):";

/**
 * The ticket a card's own-word answer is written on, so a picture or file pasted into it (BOS-759)
 * sits with that work: the ticket it blocks, else the one it holds up. Absent: the company's.
 */
export function cardTicketId(d: Decision): string | undefined {
  return d.blocks[0]?.ticketId ?? d.about?.[0]?.ticketId ?? undefined;
}

/** Attaches an owner's text as a .txt file, for an answer too long for the box; returns its Markdown. */
async function uploadText(companyId: string, ticketId: string | undefined, text: string) {
  const data = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(",")[1] ?? "");
    r.onerror = () => reject(new Error("Couldn't read the text."));
    r.readAsDataURL(new Blob([text], { type: "text/plain" }));
  });
  const r = await api<{ markdown: string }>(`/api/companies/${companyId}/images`, { method: "POST", body: { data, name: "answer.txt", ...(ticketId ? { ticketId } : {}) } });
  return r.markdown;
}

const KIND: Record<string, { label: string; many: string; tone: string }> = {
  permission: { label: "Permission", many: "Permissions", tone: "" },
  budget: { label: "Budget", many: "Budgets", tone: "blue" },
  engagement: { label: "Engagement", many: "Engagements", tone: "green" },
  approval: { label: "Approval", many: "Approvals", tone: "blue" },
  signoff: { label: "Sign-off", many: "Sign-offs", tone: "blue" },
  plan: { label: "Plan", many: "Plans", tone: "blue" },
  stale_blocker: { label: "Stale blocker", many: "Stale blockers", tone: "amber" },
  stalled_run: { label: "Stalled run", many: "Stalled runs", tone: "amber" },
  review_stall: { label: "Stalled review", many: "Stalled reviews", tone: "amber" },
  question: { label: "Question", many: "Questions", tone: "" },
  deploy: { label: "Production deploy", many: "Production deploys", tone: "red" },
  self_deploy: { label: "Boss Man update", many: "Boss Man updates", tone: "blue" },
  owner_todo: { label: "Waiting for you", many: "Waiting for you", tone: "amber" },
  owner_setup: { label: "Ready to use", many: "Ready to use", tone: "green" },
  rule_proposal: { label: "Proposed rule", many: "Proposed rules", tone: "blue" },
  skill: { label: "Skill", many: "Skills", tone: "blue" },
};

const EFFECT = {
  reads: { label: "Reads only", tone: "" },
  changes: { label: "Changes files", tone: "amber" },
  deletes: { label: "Deletes files", tone: "red" },
  network: { label: "Network", tone: "amber" },
  pushes: { label: "Pushes code", tone: "red" },
  unknown: { label: "Unknown", tone: "amber" },
};

const OPTION_HELP: Record<string, string> = {
  "Cancel run": "Cancel run: stops it; message the agent on the task to start again.",
  "Keep waiting": "Keep waiting: you'll be asked again in 30 minutes if it stays quiet.",
  "Leave it another hour": "Leave it another hour: the review stays with the same reviewer; you'll be asked again if it's still missed.",
  "Take the review myself": "Take the review myself: you become the reviewer and are woken to give the verdict.",
  "Give it to another reviewer": "Give it to another reviewer: goes to another qualified reviewer of the same kind, who is woken.",
  "Send it back to the author": "Send it back to the author: the ticket goes back to them to sort out (for example, a stale branch).",
};

/** What a permission request does, in words that finish "Let Bramble run a command that …?" (BOS-1236). */
const EFFECT_WORDS: Record<keyof typeof EFFECT, string> = {
  reads: "only reads files",
  changes: "writes files in its own checkout",
  deletes: "deletes files",
  network: "uses the network",
  pushes: "pushes code",
  unknown: "Boss Man can't classify",
};

/** A question of more than one sentence: the first is the heading, the rest a normal paragraph (BOS-1236). */
export function firstSentence(text: string): [string, string] {
  // A short question is already a heading (two lines at most); only a longer one is cut.
  if (text.length <= 140) return [text, ""];
  const m = /^([^\n]*?[.?!])\s+(?=[A-Z"“(])([\s\S]+)$/.exec(text);
  return m && !/\b(e\.g|i\.e|etc|vs)\.$/i.test(m[1]!) ? [m[1]!, m[2]!] : [text, ""];
}

/** What the owner reads when an answer didn't go: what failed and what to do (BOS-1236). */
export const sendFailed = (err: unknown) => `Couldn't send your answer: ${((err as Error).message ?? "").replace(/[.\s]+$/, "")}. Your note is kept; try again.`;
const agentOf = (d: Decision) => d.agentName ?? "The agent";

/**
 * The line under an answer button: what pressing it sets off (BOS-1236). Keyed on the option text and the kind
 * of card; an option with no known effect gets none, never a guess. A question's own options are their own effect.
 */
/** BOS-3850: the second line under a Leave it for now recommendation, from the facts saved on the card. */
export function asksAgainOf(d: Decision): string | null {
  if (d.context?.type !== "self_deploy" || !d.context.ruleFacts) return null;
  const rule = recommendDeploy(d.context.ruleFacts);
  return rule.action === "leave" ? rule.asksAgain ?? null : null;
}

export function effectOf(d: Decision, option: string, alwaysWho = "any agent"): string | null {
  const type = d.context?.type;
  const agent = agentOf(d);
  if (d.options.includes("Approve plan")) {
    if (option === "Approve plan") {
      const earlier = /amends the approved plan of (\S+?)[;.]?(?:\s|$)/.exec(d.question)?.[1];
      const at = earlier && !Number.isNaN(Date.parse(earlier)) ? new Date(earlier).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : null;
      return earlier ? `${agent} carries on with these changes. Your earlier approval${at ? ` (of ${at})` : ""} stays in force either way.` : `${agent} starts building now. Nothing merges until the reviewers pass it and you sign it off.`;
    }
    if (option === "Keep planning") return `${agent} keeps planning and rewrites the plan, using your note. Nothing is built.`;
  }
  if (type === "risk_review") {
    const builder = d.context?.builder ?? "the builder";
    // BOS-4017: a ticket in a project with no code repo has nothing to merge, so its card says "Approve".
    if (option === "Approve" && !d.options.includes("Approve and merge")) return `Boss Man finishes the work in the same press. It has no code to merge.`;
    if (option === "Approve and merge") return `Boss Man runs the full check and merges it. If the check fails, it goes back to ${builder}, not to you.`;
    if (option === "Send it back") return `It goes back to ${builder} with your note. The reviews start again when it comes back.`;
  }
  if (d.kind === "permission" && !d.options.includes("Approve plan")) {
    if (option === "Allow once") return `The command runs this one time. ${agent} carries on.`;
    if (option === "Deny") return `The command doesn't run. ${agent} is told and has to find another way or ask again.`;
    const always = d.context?.always?.find((a) => a.label === option);
    if (always?.what) return `Always allow ${alwaysWho} to ${always.what}.`;
  }
  if (type === "self_deploy") {
    if (option === DEPLOY) return `Updates Boss Man, then runs its 15-minute trial.${d.options.includes(DEPLOY_AND_RUNNERS) ? " The runners stay on the old version until you update them." : ""}`;
    if (option === DEPLOY_AND_RUNNERS) return "Updates Boss Man. Once its 15-minute trial is over, Boss Man updates the runners for you.";
    if (option === APPROVE_HAND_APPLY) return `Gives you the commands to run yourself. Nothing changes until you run them.${d.options.includes(APPROVE_HAND_APPLY_AND_RUNNERS) ? " The runners stay on the old version until you update them." : ""}`;
    if (option === APPROVE_HAND_APPLY_AND_RUNNERS) return "Gives you the commands to run yourself. Once the update is live, Boss Man updates the runners for you.";
    if (option === LEAVE_FOR_NOW) {
      return d.recommendedOption === LEAVE_FOR_NOW ? "Boss Man stays on the version it runs now." : "Boss Man stays on the version it runs now and asks again later.";
    }
  }
  const help = OPTION_HELP[option];
  if (help && d.evidence) return help.replace(/^[^:]+:\s*/, "").replace(/^./, (c) => c.toUpperCase());
  return null;
}

type TicketLanding = { state: "running"; startedAt: string; startedBy: string; stale?: boolean; phase?: string } | { state: "finished"; text?: string };
const atTime = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
// BOS-3766: a plain money figure for the plan card's cost line: whole dollars normally ("$4"), cents under one dollar ("$0.43").
const money = (micros: number) => {
  const cents = micros / 10_000;
  return cents < 100 ? `$${(Math.round(cents) / 100).toFixed(2)}` : `$${Math.round(cents / 100)}`;
};
const PHASE_WORDS: Record<string, string> = { queued: "Queued for a check slot", checking: "Merge check running", merging: "Merging", waiting_to_retry: "Trying again after the runner restarted", retrying_git: "Retrying after a push/fetch failure to the git host" };
const startedByLabel = (who: string) => (/interrupted merge/i.test(who) ? "the automatic retry" : who);
const ALREADY_LANDING = /already being checked and merged|merge is running now/i;

/** The facts behind a stalled-run alert, in plain words: who, since when, the last sign of life, the runner, the last steps. */
const PREVIEW_LINES = 8;

/** Long text shows its first lines and opens in place, so a card stays short until it's read. */
export function MoreText({ text, label, lines: keep = PREVIEW_LINES, chars, refs, companyId, noun }: { text: string; label?: string; lines?: number; chars?: number; refs?: Decision["refs"]; /** The card's company, for page links (BOS-4167). */ companyId?: string; /** Names what opens ("plan": "Show the whole plan (21 lines)"). */ noun?: string }) {
  const [open, setOpen] = useState(false);
  const lines = text.split("\n");
  const byLines = lines.length > keep + 2 ? lines.slice(0, keep).join("\n") : text;
  const preview = chars && byLines.length > chars ? byLines.slice(0, chars).replace(/\s+\S*$/, "") : byLines;
  const long = preview !== text;
  return (
    <div>
      {label && <p style={{ fontWeight: 600, margin: "8px 0 4px" }}>{label}</p>}
      <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0 }}>{long && !open ? <><Linked text={preview} refs={refs} companyId={companyId} />…</> : <Linked text={text} refs={refs} companyId={companyId} />}</p>
      {long && (
        <button type="button" className="linkish" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "▾ Show less" : noun ? `▸ Show the whole ${noun} (${lines.length} line${lines.length === 1 ? "" : "s"})` : `▸ Show all${byLines !== text ? ` (${lines.length - keep} more lines)` : ""}`}
        </button>
      )}
    </div>
  );
}

/** The tickets a card is about, each as its own link; nothing when it has none. */
function TicketRefs({ about }: { about?: Array<{ ticketId: string; ref: string | null; title: string }> }) {
  if (!about?.length) return null;
  return (
    <ul className="ticket-refs" aria-label="Tickets this is about" style={{ listStyle: "none", padding: 0, margin: "4px 0", display: "flex", flexDirection: "column", gap: 2, overflowWrap: "anywhere" }}>
      {about.map((t) => (
        <li key={t.ticketId}>
          <a href={`#/tickets/${t.ticketId}`}>{t.ref ? <strong>{t.ref}</strong> : null}{t.ref ? " " : ""}{t.title}</a>
        </li>
      ))}
    </ul>
  );
}

/** BOS-1744: the project filter value for "no project": hires, model changes and other company-wide cards. */
export const COMPANY_WIDE = "company-wide";
const PROJECT_FILTER_KEY = "bossman.decisions.projectFilter";

/** The projects a card is for, by name; a card with none is company-wide. */
export function cardProjects(d: Pick<Decision, "projects">): Array<{ id: string; name: string }> {
  return d.projects ?? [];
}

/** Whether a card shows under a project filter (null = all, COMPANY_WIDE, or a project id). */
export function inProjectFilter(d: Pick<Decision, "projects">, pf: string | null): boolean {
  if (!pf) return true;
  const ps = cardProjects(d);
  return pf === COMPANY_WIDE ? ps.length === 0 : ps.some((p) => p.id === pf);
}

/**
 * BOS-3070: the open cards a filter is keeping off the page, named in plain sight. The project chip is remembered in
 * the browser (BOS-1744) and the kind link lives in the address (BOS-2434), so a choice made days ago can still be
 * on; the server's queue (and the CEO's "Owner sees it" record, built from it) can't see either. Without this line a
 * remembered "Company-wide" chip hid a ticket's owner card while the page looked complete.
 */
export function FilterHiddenLine({ count, filterName, onShowAll }: { count: number; filterName: string; onShowAll: () => void }) {
  if (count <= 0) return null;
  return (
    <p role="status" data-testid="filter-hidden" className="strip amber stack-narrow" style={{ margin: "12px 0" }}>
      <span className="strip-title">
        <strong>{count} more card{count === 1 ? "" : "s"} not shown:</strong> the {filterName} filter is on.
      </span>
      <button type="button" onClick={onShowAll}>Show all</button>
    </p>
  );
}

// (BOS-3070) The chip lasts for this tab only (sessionStorage), no longer across visits (localStorage): a "Company-wide"
// chosen days ago kept a ticket's owner card off the page while the owner and the CEO both believed the list was whole.
// A reload keeps it; opening the app afresh shows every card. A value an older build left in localStorage is ignored.
function readProjectFilter(): string | null {
  try { return sessionStorage.getItem(PROJECT_FILTER_KEY) || null; } catch { return null; }
}

function ProjectLabel({ d }: { d: Pick<Decision, "projects"> }) {
  const ps = cardProjects(d);
  return (
    <span className="tag project-tag" title="The project this card is for">
      {ps.length ? ps.map((p) => p.name).join(", ") : "Company-wide"}
    </span>
  );
}

const shortSha = (sha: string) => sha.slice(0, 8);

const HAND_EFFECT: Record<NonNullable<DeployUpdate["handEffect"]>, string> = {
  deployer: "This changes the script that runs deploys on your server; Boss Man's own server doesn't change.",
  server: "This changes how Boss Man runs on your server: its compose file, Dockerfiles or other deploy scripts.",
  both: "This changes both the script that runs deploys on your server and how Boss Man runs: its compose file, Dockerfiles or other deploy scripts.",
};

/**
 * What a Boss Man update contains (BOS-213): the tickets merged since the live version, any commits
 * that aren't a ticket, why it needs a hand-apply, and anything that changes the risk. The same
 * block is shown on the approval card and on the to-do it leaves behind.
 */
function DeployUpdateView({ u }: { u: DeployUpdate }) {
  // (BOS-809) An update can list a dozen tickets; show the first three and "+N more" that expands, so a
  // card doesn't fill the screen with the whole list (the same on every update card, open or closed).
  const KEEP_TICKETS = 3;
  const shownChanges = u.changes.slice(0, KEEP_TICKETS);
  const [allShown, setAllShown] = useState(false);
  // One overflow line, one number (BOS-1826): every ticket not on screen, whether the card keeps it (u.changes past
  // the third, shown on a click) or only counts it (u.more, past the server's first 20).
  const listed = allShown ? u.changes.length : shownChanges.length;
  const notShown = u.changes.length - listed + u.more;
  const canExpand = u.changes.length > shownChanges.length;
  const otherCount = u.otherCommits.length + (u.otherMore ?? 0);
  return (
    <div className="deploy-update" style={{ margin: "8px 0", fontSize: 14 }}>
      <p style={{ fontWeight: 600, margin: "0 0 4px" }}>
        This update brings {u.total} change{u.total === 1 ? "" : "s"} across {u.files} file{u.files === 1 ? "" : "s"} since the live version ({shortSha(u.from)} → {shortSha(u.to)}).
      </p>
      {u.changes.length > 0 && (
        <ul aria-label="Tickets in this update" style={{ listStyle: "none", padding: 0, margin: "4px 0", display: "flex", flexDirection: "column", gap: 2 }}>
          {(allShown ? u.changes : shownChanges).map((c) => (
            <li key={c.ticketId} style={{ overflowWrap: "anywhere" }}>
              <a href={`#/tickets/${c.ticketId}`}><strong>{c.ref}</strong> {c.title}</a>
            </li>
          ))}
          {(notShown > 0 || allShown) && (
            <li>
              {notShown > 0 && (
                <>
                  {canExpand && !allShown ? (
                    <button type="button" className="linkish" onClick={() => setAllShown(true)}>
                      and {notShown} more
                    </button>
                  ) : (
                    <span className="muted">and {notShown} more</span>
                  )}
                  {" — "}
                  <a href="#/board">See all the tickets</a>
                </>
              )}
              {allShown && (
                <>
                  {notShown > 0 ? " · " : ""}
                  <button type="button" className="linkish" onClick={() => setAllShown(false)}>
                    Show fewer
                  </button>
                </>
              )}
            </li>
          )}
        </ul>
      )}
      {otherCount > 0 && (
        <details>
          <summary>Other commits: {otherCount}</summary>
          <ul style={{ paddingLeft: 20, margin: "4px 0" }}>
            {u.otherCommits.map((s, i) => (
              <li key={i} style={{ overflowWrap: "anywhere" }}><span className="mono muted">{s}</span></li>
            ))}
            {(u.otherMore ?? 0) > 0 && <li className="muted">and {u.otherMore} more</li>}
          </ul>
        </details>
      )}
      {/* BOS-3074: why it is by hand is said once, on the card ("data-hand-why"), not again here. */}
      {u.handEffect && <p style={{ margin: "2px 0" }}>{HAND_EFFECT[u.handEffect]}</p>}
      {u.needsDeployerCopy !== undefined && (
        <p style={{ margin: "2px 0" }}>You copy the deploy script into place by hand: {u.needsDeployerCopy ? "yes" : "no"}.</p>
      )}
      {u.needsRunnerUpdate !== undefined && (
        <p style={{ margin: "2px 0" }}>Runner update afterwards: {u.needsRunnerUpdate ? "needed" : "not needed"}.</p>
      )}
      {u.risks.length > 0 && (
        <div>
          <p style={{ fontWeight: 600, margin: "8px 0 2px" }}>Worth knowing</p>
          <ul style={{ paddingLeft: 20, margin: "2px 0" }}>
            {u.risks.map((r, i) => <li key={i}>{r}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
}

type OwnerSetupQuestionParts = { heading: string; opening: string[]; afterSteps: string[] };

/**
 * The parts of a go-live setup card's question (raiseOwnerSetup): its heading, the Why/If you skip it lines before
 * the steps (BOS-4592), and the notes the server adds after them (BOS-4615). The server writes the numbered steps
 * from the same list as context.steps; matching that exact text keeps a blank line inside a fenced command block
 * from being mistaken for a note after the steps.
 */
function ownerSetupQuestionParts(question: string, steps: string[]): OwnerSetupQuestionParts {
  const paras = question.split("\n\n");
  const stepsAt = paras.findIndex((p) => p === "Steps:" || p === "Steps for them all:");
  const opening = stepsAt > 1 ? paras.slice(1, stepsAt) : [];
  const numbered = steps.map((s, i) => `${i + 1}. ${s}`).join("\n");
  const at = numbered ? question.lastIndexOf(numbered) : -1;
  const tail = at >= 0 ? question.slice(at + numbered.length) : stepsAt >= 0 ? paras.slice(stepsAt + 2).join("\n\n") : "";
  const trimmed = tail.trim();
  return { heading: paras[0] ?? question, opening, afterSteps: trimmed ? trimmed.split("\n\n") : [] };
}

/**
 * A step's text: sentences as before, and each fenced block as its own command with a Copy button (BOS-269, BOS-427).
 * The fences are read by the same parser as the server's card lint (BOS-550), so a step the lint accepts renders
 * its commands as blocks, labelled fence lines and indented list items included.
 */
function StepText({ text, refs, companyId, stored }: { text: string; refs?: Decision["refs"]; /** The card's company, for page links (BOS-4167). */ companyId?: string; stored?: StepSource | null }) {
  // BOS-1665: the server takes the R19 tag out once and keeps the step's source beside it (`stored`). A card raised
  // before that still has the tag in its text, so it is split here too; either way the owner reads a muted line.
  const split = splitStepSource(text);
  const shown = split.text;
  const source = stored ?? split.source;
  const parsed = parseStep(shown);
  const parts: StepPiece[] = parsed.length ? parsed : [{ type: "text", text: shown }];
  return (
    <>
      {parts.map((p, i) => (p.type === "command" ? <CommandBlock key={i} command={p.text} where={p.where} /> : <span key={i} style={{ display: "block", whiteSpace: "pre-wrap" }}><Linked text={p.text} refs={refs} companyId={companyId} /></span>))}
      {source?.kind === "seen" && (
        <span className="muted" data-step-source style={{ display: "block", fontSize: 12 }}>Written from <a href={`/api/ticket-images/${source.imageId}`} target="_blank" rel="noreferrer">your screenshot</a>{source.takenAt ? ` of ${source.takenAt}` : ""}</span>
      )}
      {source?.kind === "notSeen" && (
        <span className="muted" data-step-source style={{ display: "block", fontSize: 12 }}>Written from <a href={source.url} target="_blank" rel="noreferrer noopener">the vendor's docs</a>, {source.date}</span>
      )}
    </>
  );
}

/**
 * A card's text with its links made clickable (BOS-4167): the same shared builder chat, Markdown and the wiki use
 * (links.ts), so a wiki page named on a card opens in one click and a ticket number inside a page address is never
 * turned into a ticket. It reads the card's own resolved tickets (`refs`), which keep the server's wording exactly,
 * and the company, so [[slug]] names a page in this company's wiki. A new report card writes each page as a
 * Markdown link carrying the page's stored address, so that link opens it. Old cards that still carry the plain
 * "(page <slug>)" text link that literal address too (BOS-4494); links are made when shown, never guessed from
 * ordinary text into a slug.
 */
export function Linked({ text, refs, companyId }: { text: string; refs?: Decision["refs"]; /** The card's company, for page links. */ companyId?: string }) {
  const ctx = linkContext(companyId, refs ? Object.values(refs).find((t) => t.ref)?.ref.replace(/-\d+$/, "") : null, { tickets: refs ? Object.values(refs).map((t) => ({ id: t.ticketId, number: Number(t.ref.replace(/^.*-/, "")), prefix: t.ref.replace(/-\d+$/, "") })) : undefined });
  return (
    <>
      {linkPieces(text, ctx).map((p, i) => {
        if (p.kind === "text") return <Fragment key={i}>{p.text}</Fragment>;
        if (p.kind === "image") return <a key={i} href={p.src} target="_blank" rel="noreferrer"><img src={p.src} alt={p.alt} loading="lazy" style={{ maxWidth: "100%" }} /></a>;
        if (p.kind === "file") return <a key={i} href={p.href} download>{p.text}</a>;
        const title = refs?.[p.text.toUpperCase()]?.title;
        return <a key={i} href={p.href} title={title}>{p.text}</a>;
      })}
    </>
  );
}

function StallEvidenceView({ e }: { e: StallEvidence }) {
  const { items } = useTranscript(e.runId, 60_000);
  const steps = items.map((i) => ({ i, d: describe(i) })).filter(({ d }) => d.tone !== "text" || d.body?.trim());
  const last = e.lastStep ? describe(e.lastStep) : null;
  return (
    <div className="stall-evidence" style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 14 }}>
      <p>
        {e.agent ?? "An agent"} on {e.ticketId ? <a href={`#/tickets/${e.ticketId}`}>{e.ticket ?? "a task"}</a> : (e.ticket ?? "no task")}. Run started {when(e.startedAt)}.
      </p>
      <p>
        {e.lastEventAt ? `Last activity ${ageLabel(Date.now() - new Date(e.lastEventAt).getTime())}${last ? `: ${last.label}${last.body && last.tone !== "text" ? ` ${last.body.slice(0, 100)}` : ""}` : "."}` : "No sign of life since it was sent to the runner."}
      </p>
      <p>{e.runner.connected ? "Runner: connected." : `Runner: offline${e.runner.lastSeenAt ? ` since ${when(e.runner.lastSeenAt)}` : ""}.`}</p>
      <p>{e.waitingOnOwner ? "It is waiting on you for a permission answer." : "It is not waiting on you."}</p>
      {steps.length > 0 && (
        <>
          <ol className="run-steps">
            {steps.slice(-5).map(({ i, d }) => (
              <li key={i.seq} className={d.tone}>
                <time className="mono muted">{new Date(i.at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}</time>
                <span>{d.label}</span>
              </li>
            ))}
          </ol>
          <p className="muted" style={{ fontSize: 12 }}>
            <a href={`#/runs/${e.runId}`}>See the whole run</a>
          </p>
        </>
      )}
    </div>
  );
}

/** What the team did with a decision, in the owner's words. */
function settledWord(answer: string) {
  if (answer === "Allow once") return "allowed";
  if (answer === "Deny") return "denied";
  if (answer === "Keep waiting") return "kept waiting";
  if (answer === "Cancel run") return "cancelled the run";
  if (answer === "Got it") return "settled it";
  return answer;
}

/** The key a card's kind label is found under (BOS-2434: the summary counts and narrows by it). */
export function kindKeyOf(d: Pick<Decision, "kind" | "options"> & { context?: unknown }): string {
  const ctx = d.context as { type?: string; target?: string } | undefined;
  // BOS-3074: the to-do an approved by-hand update leaves is "Waiting for you", not a second "Question".
  if (ctx?.type === "owner_todo" && ctx.target) return "owner_todo";
  return ctx?.type === "deploy" || ctx?.type === "self_deploy" || ctx?.type === "rule_proposal" ? ctx.type : d.options.includes("Approve plan") ? "plan" : ctx?.type === "risk_review" ? "signoff" : ctx?.type === "review_stall" ? "review_stall" : d.kind;
}

function kindOf(d: Decision) {
  return KIND[kindKeyOf(d)] ?? { label: d.kind.replace(/_/g, " "), tone: "" };
}

/** (BOS-2434) A short name for a card in the summary: its kind and the ticket it is about, never the question text (which can hold raw step fences). */
function oldestTitle(d: Decision): string {
  const t = d.about?.[0] ?? d.blocks[0];
  const kind = (KIND[kindKeyOf(d)]?.label ?? d.kind.replace(/_/g, " "));
  return t ? `${kind}: ${t.ref ?? t.title}` : kind;
}

/** (BOS-2434) The "Waiting for you" summary: how many cards by kind (biggest group first), and the oldest card. */
export function waitingSummary(cards: Decision[], now = Date.now()): { total: number; kinds: Array<{ key: string; label: string; many: string; count: number }>; oldest: { id: string; title: string; waited: string } | null } {
  const counts = new Map<string, number>();
  for (const d of cards) counts.set(kindKeyOf(d), (counts.get(kindKeyOf(d)) ?? 0) + 1);
  const kinds = [...counts].map(([key, count]) => {
    const kind = KIND[key];
    const label = kind?.label ?? key.replace(/_/g, " ");
    return { key, label, many: kind?.many ?? `${label}s`, count };
  }).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  let oldest: Decision | null = null;
  for (const d of cards) if (!oldest || new Date(d.createdAt).getTime() < new Date(oldest.createdAt).getTime()) oldest = d;
  return { total: cards.length, kinds, oldest: oldest ? { id: oldest.id, title: oldestTitle(oldest), waited: ageLabel(now - new Date(oldest.createdAt).getTime()).replace(/ ago$/, "") } : null };
}

/** (BOS-2434) The page address's `kind` and `order` choices ("#/decisions?kind=permission&order=oldest"). */
export function readQueueView(query: URLSearchParams): { kind: string | null; oldestFirst: boolean } {
  return { kind: query.get("kind") || null, oldestFirst: query.get("order") === "oldest" };
}
export function queueViewHref(view: { kind: string | null; oldestFirst: boolean }): string {
  const q = new URLSearchParams();
  if (view.kind) q.set("kind", view.kind);
  if (view.oldestFirst) q.set("order", "oldest");
  const s = q.toString();
  return `#/decisions${s ? `?${s}` : ""}`;
}
function useQueueView() {
  const read = () => (typeof window === "undefined" ? { kind: null, oldestFirst: false } : readQueueView(hashQuery()));
  const [view, setView] = useState(read);
  useEffect(() => {
    const on = () => setView(read());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return view;
}


/** BOS-3485: the "no price" line on a hire, quiet once the model's price has been read. Mounted only when it would otherwise show. */
function HireUnpricedNote({ kind, model, provider }: { kind: string | undefined; model: string | null | undefined; provider: string | undefined }) {
  const sources = usePoll((signal) => api<FundingSource[]>("/api/funding-sources", { signal }), 60_000, "sources");
  if (!sources.data && !sources.error) return null;
  const text = unpricedModelWarning(kind, model, provider, Array.isArray(sources.data) ? sources.data[0]?.pricedModels : undefined);
  return text ? <span className="error" style={{ display: "block" }}>{text}</span> : null;
}

/** Current vs proposed harness, provider, model and paid from on a model-change card (BOS-128). */
function ModelChange({ d, editing, onEdit, onCancel, onSubmit, busy }: { d: Decision; editing: boolean; onEdit: () => void; onCancel: () => void; onSubmit: (config: ModelConfigView) => void; busy: boolean }) {
  const sources = usePoll((signal) => (d.companyId ? api<FundingSource[]>(`/api/companies/${d.companyId}/funding-sources`, { signal }) : Promise.resolve([])), 60_000, `model-change-sources-${d.id}`);
  const before = d.context?.before;
  // Once answered, show what actually landed (the owner's Edit values), not the CEO's proposal.
  const proposed = d.context?.applied?.config ?? d.context?.proposed;
  const [form, setForm] = useState<ModelConfigView>(proposed ?? { harness: "claude", provider: "anthropic", model: "", fundingSourceId: "" });
  // A move from a plan to pay as you go asks for one more press before it saves (BOS-3335).
  const [confirmPayg, setConfirmPayg] = useState(false);
  // The sources' model lists, so a source on a gateway or an API key can be judged by what it serves (BOS-3335).
  const listed = usePoll((signal) => (d.companyId ? api<ModelLists>(`/api/companies/${d.companyId}/models`, { signal }).catch(() => ({ runner: {}, api: [] })) : Promise.resolve({ runner: {}, api: [] })), 300_000, `model-change-models-${d.id}`);
  if (!before || !proposed) return null;
  const fitProblem = modelFitProblem(form.harness, form.provider, form.model);
  // BOS-3384: the proposed (or, while editing, the edited) setup, checked for a price before the owner approves.
  const checked = editing ? form : proposed;
  const paying = checked.fundingSourceId ? sources.data?.find((s) => s.id === checked.fundingSourceId) : undefined;
  const unpriced = unpricedModelWarning(paying?.kind, checked.model, paying?.provider, paying?.pricedModels);
  const paidFrom = (c: ModelConfigView) => c.fundingSourceName ?? sources.data?.find((s) => s.id === c.fundingSourceId)?.name ?? c.fundingSourceId;
  // The same automatic pick as the Agents page (BOS-3335): the model lists the sources that can pay for it, one is set, several
  // are a short list, none says so and blocks saving.
  const fits: FundingFit[] = (sources.data ?? []).map((s) => {
    const models = listed.data?.api?.find((a) => a.fundingSourceId === s.id)?.models.map((m) => m.value) ?? [];
    return { id: s.id, name: s.name, kind: s.kind, provider: s.provider, fallbackRank: s.fallbackRank ?? null, ...(s.kind === "subscription" ? { accountsForModels: true } : {}), ...(models.length ? { models } : {}) };
  });
  // The models to suggest while typing (BOS-3716): the harness's list from the runner, narrowed to what the chosen
  // provider's account can run (an Ollama account gets the Ollama Cloud models), plus the source's own API list.
  const apiModels = listed.data?.api?.find((a) => a.fundingSourceId === form.fundingSourceId)?.models ?? [];
  const suggestions = [...((listed.data?.runner as ModelLists["runner"] | undefined)?.[form.harness]?.models ?? []), ...apiModels]
    .filter((m, i, all) => m.value !== "default" && all.findIndex((x) => x.value === m.value) === i && !modelFitProblem(form.harness, form.provider, m.value));
  const nowFits = fitsFundingSources(form.harness, form.model, fits, form.fundingSourceId || null);
  const picked = nowFits.find((s) => s.id === form.fundingSourceId) ?? nowFits[0] ?? null;
  const beforeFit = fits.find((s) => s.id === before.fundingSourceId) ?? null;
  // No source can pay: only when there are sources to judge by (BOS-3335).
  const noSource = fits.length > 0 && !!form.model.trim() && !picked;
  const pickLine = fundingPickLine(nowFits, picked, beforeFit, form.model);
  const needsPayg = movesToPayAsYouGo(beforeFit, picked);
  const moveTo = (next: Partial<ModelConfigView>) => {
    const merged = { ...form, ...next };
    const pick = fitsFundingSources(merged.harness, merged.model, fits, merged.fundingSourceId || null)[0];
    setForm({ ...merged, ...(pick ? { fundingSourceId: pick.id, provider: pick.provider } : {}) });
    setConfirmPayg(false);
  };
  const rows: Array<[string, string, string]> = [
    ["Harness", harnessLabel(before.harness), harnessLabel(proposed.harness)],
    ["Provider", providerLabel(before.provider), providerLabel(proposed.provider)],
    ["Model", before.model || "default", proposed.model || "default"],
    ["Paid from", paidFrom(before), paidFrom(proposed)],
  ];
  return (
    <div style={{ marginTop: 8 }}>
      {unpriced && <p className="error" role="status">{unpriced}</p>}
      <table className="table" aria-label="Current and proposed model setup">
        <thead>
          <tr>
            <th />
            <th>Current</th>
            <th>Proposed</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, current, next]) => (
            <tr key={label}>
              <th scope="row">{label}</th>
              <td className={current === next ? "muted" : undefined}>{current}</td>
              <td><strong>{next}</strong></td>
            </tr>
          ))}
        </tbody>
      </table>
      {d.context?.applied && (
        <p className="muted" role="status">
          Applied {when(d.context.applied.at)}. It takes effect {d.context.applied.afterRunId ? "after the run that was in progress ended" : "from the next run"}.
        </p>
      )}
      {editing ? (
        <form
          style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (fitProblem || noSource) return;
            // Never move from a plan to pay as you go without a second press (BOS-3335).
            if (needsPayg && !confirmPayg) {
              setConfirmPayg(true);
              return;
            }
            onSubmit({ harness: form.harness, provider: form.provider, model: form.model, fundingSourceId: picked?.id ?? form.fundingSourceId });
          }}
        >
          <div style={{ display: "grid", gap: 12, gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))" }}>
            <div className="field">
              <label htmlFor={`mc-harness-${d.id}`}>Harness</label>
              <select id={`mc-harness-${d.id}`} value={form.harness} onChange={(e) => moveTo({ harness: e.target.value, model: "" })}>
                {HARNESSES.map((h) => (
                  <option key={h.value} value={h.value}>{h.label}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor={`mc-provider-${d.id}`}>Provider</label>
              <select id={`mc-provider-${d.id}`} value={form.provider} onChange={(e) => moveTo({ provider: e.target.value })}>
                {(sources.data ?? []).map((s) => s.provider).filter((p, i, all) => all.indexOf(p) === i).map((p) => (
                  <option key={p} value={p}>{providerLabel(p)}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor={`mc-model-${d.id}`}>Model</label>
              <input id={`mc-model-${d.id}`} className="mono" required list={suggestions.length ? `mc-models-${d.id}` : undefined} value={form.model} onChange={(e) => moveTo({ model: e.target.value })} />
              {suggestions.length > 0 && (
                <datalist id={`mc-models-${d.id}`}>
                  {suggestions.map((m) => (
                    <option key={m.value} value={m.value}>{m.name === m.value ? undefined : m.name}</option>
                  ))}
                </datalist>
              )}
              {/* BOS-3716: never a silent empty list: say why none shows and that a typed ID works. */}
              {!suggestions.length && (
                <small className="muted" role="status">
                  {listed.data ? "No model list yet for this setup: the runner has not reported one." : "Looking for the model list…"} Type the model ID{form.provider === "ollama" ? ", for an Ollama Cloud model as ollama-cloud/<name>" : ""}.
                </small>
              )}
            </div>
            <div className="field">
              <label htmlFor={`mc-funding-${d.id}`}>Paid from</label>
              {nowFits.length > 1 ? (
                <select
                  id={`mc-funding-${d.id}`}
                  required
                  value={picked?.id ?? ""}
                  onChange={(e) => {
                    const source = sources.data?.find((s) => s.id === e.target.value);
                    setForm({ ...form, fundingSourceId: e.target.value, ...(source ? { provider: source.provider } : {}) });
                    setConfirmPayg(false);
                  }}
                >
                  {nowFits.map((s) => (
                    <option key={s.id} value={s.id}>{s.name} ({providerLabel(s.provider)})</option>
                  ))}
                </select>
              ) : (
                <p id={`mc-funding-${d.id}`} style={{ margin: 0 }}>{picked?.name ?? "No funding source"}</p>
              )}
              {pickLine && (
                <small className={nowFits.length ? "muted" : "error"} role="status">
                  {pickLine}
                  {needsPayg && !confirmPayg && ` This moves from ${beforeFit?.name} to ${picked?.name}, pay as you go: you pay for the time they work. Press Save again to confirm.`}
                </small>
              )}
            </div>
          </div>
          {/* The same check the server makes, shown before saving so a model this account can't serve is clear (BOS-477). */}
          {fitProblem && (
            <p className="error" role="alert">{fitProblem}</p>
          )}
          <div className="actions">
            <button type="submit" className="btn primary" disabled={busy || !form.model || noSource || !!fitProblem}>Save and approve</button>
            <button type="button" className="btn" onClick={onCancel}>Cancel</button>
          </div>
          <small className="muted">The same checks apply as when the CEO proposed it. The change takes effect between runs.</small>
        </form>
      ) : (
        <button type="button" className="linkish" onClick={onEdit}>
          Edit these values before approving
        </button>
      )}
    </div>
  );
}

/** The card id in a #/decisions/<id> link (BOS-1078), or null. Safe where there is no window (a static render). */
export function linkedCardOf(hash: string): string | null {
  const [page, id] = hash.replace(/^#\/?/, "").split("?")[0]!.split("/");
  return page === "decisions" && id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id : null;
}

function useLinkedCard(): string | null {
  const read = () => (typeof window === "undefined" ? null : linkedCardOf(window.location.hash));
  const [id, setId] = useState(read);
  useEffect(() => {
    const on = () => setId(read());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return id;
}

export function Decisions({ decisions, companies, loaded, loadError = false, agentsWorking, onAnswered, banner, elsewhere = [], onPickCompany, withTeam = [], advised = [], closedNotices = [], tally, startBlock = null }: { /** BOS-2814: what keeps agents from starting; the red bar and the empty state read it. */ startBlock?: StartBlock | null; decisions: Decision[]; companies: Company[]; loaded: boolean; loadError?: boolean; agentsWorking: number; onAnswered: () => void; banner?: ReactNode | ((place: boolean | "alarm") => ReactNode); elsewhere?: Array<{ id: string; name: string; count: number }>; onPickCompany?: (id: string) => void; withTeam?: TeamAlert[]; advised?: AdvisedDecision[]; closedNotices?: ClosedNoticeCard[]; tally?: DecisionTally | null }) {
  const hasCode = useHasCode();
  const [filter, setFilter] = useState<string | null>(null);
  const [savedProject, setSavedProject] = useState<string | null>(readProjectFilter);
  const pickProject = (v: string | null) => {
    setSavedProject(v);
    try {
      if (v) sessionStorage.setItem(PROJECT_FILTER_KEY, v); else sessionStorage.removeItem(PROJECT_FILTER_KEY);
      localStorage.removeItem(PROJECT_FILTER_KEY); // an older build's remembered chip (BOS-3070)
    } catch { /* private browsing: the choice just isn't kept */ }
  };
  // A link straight to one card (#/decisions/<id>, BOS-1078: the Merge queue names the card holding a merge):
  // that card is scrolled to and marked once it is on the page.
  const linkedId = useLinkedCard();
  useEffect(() => {
    if (!linkedId) return;
    document.getElementById(`decision-${linkedId}`)?.scrollIntoView?.({ block: "start" });
  }, [linkedId, loaded, decisions.length]);
  const [answered, setAnswered] = useState<Record<string, string>>({});
  const [alwaysScopes, setAlwaysScopes] = useState<Record<string, "agent" | "company">>({});
  /** BOS-3462: the lesson card's second tick, "Every project in this company"; off means this project (today's default). */
  const [companyLesson, setCompanyLesson] = useState<Record<string, boolean>>({});
  const [alwaysTtls, setAlwaysTtls] = useState<Record<string, AlwaysTtl>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [endedHere, setEndedHere] = useState<Record<string, boolean>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  // Written to this browser as they are typed, so a freeze keeps them (BOS-637).
  const editNote = (id: string, text: string) => {
    setNotes((n) => ({ ...n, [id]: text }));
    saveDraft(draftNote(id), text);
  };
  const forgetNote = (id: string) => {
    setNotes(({ [id]: _, ...rest }) => rest);
    clearDraft(draftNote(id));
  };
  // A workflow-retro change's optional wiki link, e.g. a page slug with a section after it.
  const [reasonLinks, setReasonLinks] = useState<Record<string, string>>({});
  // The owner's own answer to an agent's question, being written; absent while not.
  const [ownWords, setOwnWords] = useState<Record<string, string>>({});
  // BOS-3865: the info-only card whose "Ask a question" box is open (the question text is kept in `notes`), so the box
  // stays hidden until that option is pressed and never reads as a paste prompt.
  const [questionOpen, setQuestionOpen] = useState<Record<string, boolean>>({});
  const forgetAsking = (id: string) => {
    setQuestionOpen((a) => {
      const next = { ...a };
      delete next[id];
      return next;
    });
  };
  const editOwn = (id: string, text: string) => {
    setOwnWords((w) => ({ ...w, [id]: text }));
    saveDraft(draftOwn(id), text);
  };
  const forgetOwn = (id: string) => {
    setOwnWords(({ [id]: _, ...rest }) => rest);
    clearDraft(draftOwn(id));
  };
  // Pictures and files pasted or picked on a card (BOS-759, BOS-2742, BOS-4967). Kept per card so two
  // open cards never share one hidden file input or steal each other's uploads, and each upload goes
  // to the card's own company and ticket.
  const [cardAttached, setCardAttached] = useState<Record<string, string[]>>({});
  const [cardAttachBusy, setCardAttachBusy] = useState<Record<string, number>>({});
  const [cardAttachError, setCardAttachError] = useState<Record<string, string | null>>({});
  const attachedTo = (id: string) => cardAttached[id] ?? [];
  const attachingCard = (id: string) => (cardAttachBusy[id] ?? 0) > 0;
  const uploadForCard = async (d: Decision, files: File[]) => {
    if (!files.length) return;
    const forTicket = cardTicketId(d);
    setCardAttachBusy((b) => ({ ...b, [d.id]: (b[d.id] ?? 0) + 1 }));
    setCardAttachError((e) => ({ ...e, [d.id]: null }));
    try {
      for (const f of files) {
        const markdown = await uploadAttachmentFile(d.companyId, f, forTicket);
        setCardAttached((all) => ({ ...all, [d.id]: [...(all[d.id] ?? []), markdown] }));
      }
    } catch (err) {
      setCardAttachError((e) => ({ ...e, [d.id]: attachmentErrorMessage(err) }));
    } finally {
      setCardAttachBusy((b) => {
        const next = Math.max((b[d.id] ?? 1) - 1, 0);
        if (next === 0) {
          const { [d.id]: _, ...rest } = b;
          return rest;
        }
        return { ...b, [d.id]: next };
      });
    }
  };
  const pasteForCard = (d: Decision, e: ClipboardEvent) => {
    const files = [...e.clipboardData.files];
    if (!files.length) return;
    // A copied screenshot has no text; when there is text too, it still pastes as usual.
    if (!e.clipboardData.getData("text/plain")) e.preventDefault();
    void uploadForCard(d, files);
  };
  const removeForCard = (id: string, markdown: string) => {
    setCardAttached((all) => {
      const next = (all[id] ?? []).filter((m) => m !== markdown);
      if (!next.length) {
        const { [id]: _, ...rest } = all;
        return rest;
      }
      return { ...all, [id]: next };
    });
  };
  const clearCardAttach = (id: string) => {
    setCardAttached(({ [id]: _, ...rest }) => rest);
    setCardAttachError(({ [id]: _, ...rest }) => rest);
  };
  // A team plan's ticked hires, by position; all of them until the owner unticks one.
  const [picks, setPicks] = useState<Record<string, number[]>>({});
  // A model-change card being edited before approval.
  const [modelEdits, setModelEdits] = useState<Record<string, boolean>>({});
  // "Ask the CEO for advice": the optional one-line note being written, absent while not.
  const [adviceNote, setAdviceNote] = useState<Record<string, string>>({});
  // "Reassign" on a stale-blocker card: the agent being picked, and who has the ticket now; absent while not picking.
  const [reassign, setReassign] = useState<Record<string, { pick: string; current: string | null }>>({});
  // A merge started from the ticket page (or a sweep) while its approval card is still open.
  const [landings, setLandings] = useState<Record<string, TicketLanding | null>>({});
  const [notices, setNotices] = useState<Record<string, string>>({});
  // The answer being sent as a .txt file, for one too long to send as a message.
  const [attaching, setAttaching] = useState<string | null>(null);
  const inFlight = useRef(new Set<string>());
  // (BOS-799) The reason box on each workflow-change card, so a tap on its disabled buttons can point at it.
  const reasonBoxes = useRef(new Map<string, HTMLTextAreaElement | null>());
  // (BOS-739) Tell the server the owner has seen a hand-apply card, once per card, so a later system
  // close knows they may be part-way through its steps and also tells their feed. Best effort: a failed
  // call changes nothing on the page.
  const openedSent = useRef(new Set<string>());
  const markOpened = (id: string) => {
    if (openedSent.current.has(id)) return;
    openedSent.current.add(id);
    void api(`/api/decisions/${id}/opened`, { method: "POST", body: {} }).catch(() => undefined);
  };
  useEffect(() => {
    for (const d of decisions) {
      const c = d.context;
      const handApply = (c?.type === "self_deploy" && c.handSteps?.length) || (c?.type === "owner_todo" && !!c.steps?.length);
      // (BOS-1691) Any card the owner opened by its link counts too: if it then leaves the list, they are told why.
      if (handApply || d.id === linkedId) markOpened(d.id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [decisions, linkedId]);
  const landingIds = [...new Set(decisions.filter((d) => !answered[d.id] && d.context?.type === "risk_review" && d.context.ticketId).map((d) => d.context!.ticketId!))];
  const landingKey = landingIds.sort().join(",");
  useEffect(() => {
    if (!landingIds.length) return;
    let stopped = false;
    const load = async () => {
      const entries = await Promise.all(
        landingIds.map(async (ticketId) => {
          try {
            return [ticketId, (await api<{ landing: TicketLanding | null }>(`/api/tickets/${ticketId}/landing`)).landing] as const;
          } catch {
            return [ticketId, null] as const;
          }
        }),
      );
      if (!stopped) setLandings(Object.fromEntries(entries));
    };
    void load();
    const timer = setInterval(() => void load(), 2_500);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [landingKey]);
  const openReassign = async (d: Decision) => {
    const id = d.context?.blockerTicketId;
    let current: string | null = null;
    try {
      if (id) current = (await api<{ assigneeAgentId: string | null }>(`/api/tickets/${id}`)).assigneeAgentId;
    } catch {
      // The picker still works without knowing who has it now.
    }
    setReassign((r) => ({ ...r, [d.id]: { pick: "", current } }));
  };
  const askAdvice = async (d: Decision) => {
    setBusy(d.id);
    try {
      const note = adviceNote[d.id]?.trim();
      await api(`/api/decisions/${d.id}/ask-advice`, { method: "POST", body: note ? { note } : {} });
      setAdviceNote(({ [d.id]: _, ...rest }) => rest);
      setErrors(({ [d.id]: _, ...rest }) => rest);
      onAnswered();
    } catch (err) {
      setErrors((e) => ({ ...e, [d.id]: (err as Error).message }));
    } finally {
      setBusy(null);
    }
  };

  // Project chips come from the open cards, so a new project appears as soon as a card names it. A remembered
  // project that no card names any more falls back to "All projects" rather than hiding everything.
  const projectOptions = [...new Map(decisions.filter((d) => !filter || d.companyId === filter).flatMap((d) => cardProjects(d).map((p) => [p.id, p.name] as const))).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const hasCompanyWide = decisions.some((d) => (!filter || d.companyId === filter) && cardProjects(d).length === 0);
  const projectFilter = savedProject && ((savedProject === COMPANY_WIDE && hasCompanyWide) || projectOptions.some(([id]) => id === savedProject)) ? savedProject : null;
  const shown = decisions.filter((d) => (!filter || d.companyId === filter) && inProjectFilter(d, projectFilter));
  const shownNotices = closedNotices.filter((n) => !filter || n.companyId === filter);
  // (BOS-551) The server puts waiting cards last and marks them; show them in the "Waiting, nothing to do
  // yet" group instead of the numbered list. Anything not marked keeps its place in the main list.
  const openCards = shown.filter((d) => !d.waiting);
  // (BOS-2434) The summary counts every open card for the owner; the kind link narrows the list, the order switch re-sorts it.
  const queueView = useQueueView();
  const summary = waitingSummary(openCards);
  const kindChoice = queueView.kind && summary.kinds.some((k) => k.key === queueView.kind) ? queueView.kind : null;
  const byKind = kindChoice ? openCards.filter((d) => kindKeyOf(d) === kindChoice) : openCards;
  const queueCards = queueView.oldestFirst ? [...byKind].sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()) : byKind;
  // (BOS-3433) The server puts the numbered hands-on cards first; the rest follow newest first. Say so, and what the number means.
  const orderedCount = queueCards.filter((d) => d.step).length;
  // (BOS-3070) Every card of this company the project chip or the kind link keeps off the page, counted from the same
  // queue the server sends, so the page always accounts for each card the CEO's record says the owner sees.
  const hiddenByFilter = decisions.filter((d) => !filter || d.companyId === filter).length - shown.length + (openCards.length - byKind.length);
  const filterName = [
    projectFilter === COMPANY_WIDE ? '"Company-wide"' : projectFilter ? `"${projectOptions.find(([id]) => id === projectFilter)?.[1] ?? "project"}"` : null,
    kindChoice ? `"${(KIND[kindChoice]?.label ?? kindChoice.replace(/_/g, " ")).toLowerCase()}"` : null,
  ].filter(Boolean).join(" and ");
  const showAllCards = () => {
    pickProject(null);
    if (kindChoice) window.location.hash = queueViewHref({ kind: null, oldestFirst: queueView.oldestFirst });
  };
  const waitingCards = shown.filter((d) => !!d.waiting);
  const lessonsCompany = filter ?? companies[0]?.id ?? null;
  // (BOS-1691) Cards that left the list in the last 2 hours say why in plain sight, not only inside the "Closed" fold.
  const recentNotices = shownNotices.filter((n) => Date.parse(n.notice.until) > Date.now());
  // (BOS-969, BOS-996) The heading takes both numbers from the server tally, the same figure the menu
  // badge shows; it sends no numbers of its own. The app already polls that tally for the badge and
  // refreshes it on every answer, so the heading reads it from there and only asks itself if it is
  // missing (the app's read failed). A card the owner answers here leaves the count straight away, so
  // the heading never shows it as still to do while the page waits for its next read.
  const viewQuery = filter ? `?companyId=${filter}` : "";
  const tallyPoll = usePoll(
    (signal) => (tally ? Promise.resolve(tally) : api<DecisionTally>(`/api/decisions/tally${viewQuery}`, { signal }).catch(() => null)),
    10_000,
    `decisions-tally-page-${filter ?? ""}`,
  );
  const answeredHere = shown.filter((d) => !!answered[d.id]);
  const answeredQueue = answeredHere.filter((d) => !d.waiting).length;
  const answeredWaiting = answeredHere.filter((d) => !!d.waiting).length;
  // Until the first tally arrives, the cards themselves stand in, so the heading is never blank.
  // With a project chosen the server's tally (all projects) no longer fits, so the count comes from the visible cards.
  // A malformed tally figure falls back to the cards too, never a NaN on screen.
  const fallbackCounts = { open: queueCards.length, waiting: waitingCards.length };
  const rawTally = projectFilter ? null : tally ?? tallyPoll.data;
  const tallyNumber = (value: unknown, fallback: number) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
  const counted = { open: tallyNumber(rawTally?.open, fallbackCounts.open), waiting: tallyNumber(rawTally?.waiting, fallbackCounts.waiting) };
  const counts = {
    open: Math.max(counted.open - answeredQueue, 0),
    waiting: Math.max(counted.waiting - answeredWaiting, 0),
  };
  // Too long for an answer: the text goes in a .txt file, and the agent is told where to read it whole.
  const answerAsFile = async (d: Decision, long: string) => {
    if (inFlight.current.has(d.id)) return;
    inFlight.current.add(d.id);
    setBusy(d.id);
    setAttaching(d.id);
    try {
      // Attach it to the ticket the card is about, so it sits with the work; else the company, which agents still open.
      const ticketId = d.context?.type === "risk_review" ? d.context.ticketId ?? undefined : d.context?.blockerTicketId ?? undefined;
      const markdown = await uploadText(d.companyId, ticketId || cardTicketId(d), long);
      // Anything pasted into the box goes with the file too, so nothing the owner attached is lost.
      await api(`/api/decisions/${d.id}/answer`, { method: "POST", body: { answer: withAttachments(`${ANSWER_IN_FILE}\n\n${markdown}`, attachedTo(d.id)), custom: true } });
      setAnswered((a) => ({ ...a, [d.id]: ANSWER_IN_FILE }));
      forgetOwn(d.id);
      clearCardAttach(d.id);
      setErrors(({ [d.id]: _, ...rest }) => rest);
      setNotices(({ [d.id]: _, ...rest }) => rest);
      onAnswered();
    } catch (err) {
      setErrors((e) => ({ ...e, [d.id]: sendFailed(err) }));
    } finally {
      setBusy(null);
      setAttaching(null);
    }
  };
  // Sends an answer in the owner's own words; it needs some text or an attachment (BOS-759).
  const sendOwn = (d: Decision) => {
    const text = ownWords[d.id]?.trim() ?? "";
    if (!text && !attachedTo(d.id).length) return;
    void answer(d, text, { custom: true });
  };
  // BOS-2742: an option that promises a screenshot is pressed only with one attached on this card; otherwise the card
  // stays open and says so (the server refuses it too).
  const pressOption = (d: Decision, o: string) => {
    // BOS-3865: "Ask a question" on an info-only card opens a "Your question" box first; it is sent only with the
    // question itself, so the card never shows a paste prompt or closes before the owner has said anything.
    if (isAskAQuestion(o)) {
      if (!questionOpen[d.id]) {
        setQuestionOpen((a) => ({ ...a, [d.id]: true }));
        setTimeout(() => document.getElementById(`note-${d.id}`)?.focus(), 0);
        return;
      }
      if (!notes[d.id]?.trim()) {
        setErrors((e) => ({ ...e, [d.id]: "Write your question first, then send it." }));
        document.getElementById(`note-${d.id}`)?.focus();
        return;
      }
    }
    const need = optionNeeds(o, d.context);
    if (need === "attachment" && !attachedTo(d.id).length) {
      setErrors((e) => ({ ...e, [d.id]: `${ATTACH_FIRST}: paste it into the box under the answers, or use Attach file, then press "${o}" again.` }));
      document.getElementById(`note-${d.id}`)?.focus();
      return;
    }
    // BOS-2798 (DR-078): an option that needs a note is disabled while the note is empty; this catches any other way of
    // pressing it (a keyboard shortcut) with the same words the server uses.
    if (need === "note" && !notes[d.id]?.trim() && !attachedTo(d.id).length) {
      // BOS-3865: word it after the option. A question option wants the question written; a plain note wants a note; an
      // output option wants it pasted.
      const kind = noteBoxKind(o);
      setErrors((e) => ({ ...e, [d.id]: kind === "question" ? `Write your question in the box above the answers, then press "${o}" again.` : kind === "note" ? `Write a note in the box above the answers, then press "${o}" again.` : `${NOTE_FIRST}: paste or write it in the box above the answers, then press "${o}" again.` }));
      document.getElementById(`note-${d.id}`)?.focus();
      return;
    }
    void answer(d, o);
  };
  const answer = async (d: Decision, option: string, extra: { custom?: boolean; modelConfig?: ModelConfigView; assigneeAgentId?: string } = {}) => {
    const isAlways = d.context?.always?.some((a) => a.label === option) ?? false;
    // A second click can land before React re-renders the disabled button: refuse it here too.
    if (inFlight.current.has(d.id)) return;
    inFlight.current.add(d.id);
    setBusy(d.id);
    // An own-word answer carries its pictures and files on the end, as a message does (BOS-759). Only
    // for this card: the box sends what is shown, and the server refuses a custom answer anywhere else.
    const answerText = extra.custom && ownWords[d.id] !== undefined ? withAttachments(option.trim(), attachedTo(d.id)).trim() : option;
    try {
      // BOS-2742: a button answer carries this card's pictures in its note, where the server and the agent's wake read them.
      const note = (extra.custom ? notes[d.id] ?? "" : withAttachments(notes[d.id]?.trim() ?? "", attachedTo(d.id))).trim();
      const reasonLink = reasonLinks[d.id]?.trim();
      const r = await api<{ endedHere?: boolean }>(`/api/decisions/${d.id}/answer`, { method: "POST", body: { answer: answerText, ...(note ? { note } : {}), ...(reasonLink ? { reasonLink } : {}), ...(extra.custom ? { custom: true } : {}), ...(isAlways ? { alwaysScope: d.context?.alwaysAgent ? (alwaysScopes[d.id] ?? "agent") : "company", alwaysTtl: alwaysTtls[d.id] ?? "always" } : {}), ...(extra.modelConfig ? { modelConfig: extra.modelConfig } : {}), ...(extra.assigneeAgentId ? { assigneeAgentId: extra.assigneeAgentId } : {}), ...(d.context?.hires && option === "Hire the ticked ones" ? { picks: picks[d.id] ?? d.context.hires.map((_, i) => i) } : {}), ...(d.context?.type === "lesson" && companyLesson[d.id] ? { company: true } : {}) } });
      setAnswered((a) => ({ ...a, [d.id]: option || "Attachment sent" }));
      // The card is answered, so its kept note and answer are done with, and the attachments went with it.
      forgetNote(d.id);
      forgetOwn(d.id);
      forgetAsking(d.id);
      clearCardAttach(d.id);
      setModelEdits(({ [d.id]: _, ...rest }) => rest);
      if (r?.endedHere) setEndedHere((x) => ({ ...x, [d.id]: true }));
      setErrors(({ [d.id]: _, ...rest }) => rest);
      setNotices(({ [d.id]: _, ...rest }) => rest);
      onAnswered();
    } catch (err) {
      const ticketId = d.context?.type === "risk_review" ? d.context.ticketId : null;
      if (err instanceof ApiError && err.status === 409 && ALREADY_LANDING.test(err.message)) {
        const current = ticketId ? await api<{ landing: TicketLanding | null }>(`/api/tickets/${ticketId}/landing`).then((r) => r.landing).catch(() => null) : null;
        if (ticketId) setLandings((l) => ({ ...l, [ticketId]: current }));
        const since = current?.state === "running" ? ` since ${atTime(current.startedAt)}` : "";
        setNotices((n) => ({ ...n, [d.id]: `Already being checked and merged${since}; nothing more to do.` }));
        setErrors(({ [d.id]: _, ...rest }) => rest);
      } else setErrors((e) => ({ ...e, [d.id]: sendFailed(err) }));
    } finally {
      inFlight.current.delete(d.id);
      setBusy(null);
    }
  };

  return (
    <>
      <header className="page-head">
        <div>
          <h1>Decisions</h1>
          <p className="sub">
            {figureText("decisions.needYou", counts.open)}
            {counts.waiting > 0 ? ` · ${figureText("decisions.withTeam", counts.waiting)}` : ""}
            {filter ? "" : companies.length === 1 ? ` in ${companies[0]!.name}` : " across all companies"}, {queueView.oldestFirst ? "oldest first" : orderedCount > 0 ? `the ${orderedCount === 1 ? "card" : `${orderedCount} cards`} to do in order first, then newest first` : "newest first"}.
          </p>
          {elsewhere.length > 0 && (
            <p className="sub">
              {/* R43: the other companies' own "needs you" figure, the one the company switcher shows (it counted every open card). */}
              Also:{" "}
              {elsewhere.map((c, i) => (
                <span key={c.id}>
                  {i > 0 && ", "}
                  <button type="button" className="linkish" onClick={() => onPickCompany?.(c.id)}>
                    {figureText("decisions.needYou", c.count)} in {c.name}
                  </button>
                </span>
              ))}
            </p>
          )}
        </div>
        {companies.length > 1 && (
          <div role="group" aria-label="Filter by company" style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <button type="button" className="chip" aria-pressed={filter === null} onClick={() => setFilter(null)}>
              All companies
            </button>
            {companies.map((c) => (
              <button type="button" key={c.id} className="chip" aria-pressed={filter === c.id} onClick={() => setFilter(c.id)}>
                {c.name}
              </button>
            ))}
          </div>
        )}
        {(projectOptions.length > 0 || hasCompanyWide) && (projectOptions.length + (hasCompanyWide ? 1 : 0) > 1 || projectFilter) && (
          <div role="group" aria-label="Filter by project" style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <button type="button" className="chip" aria-pressed={projectFilter === null} onClick={() => pickProject(null)}>
              All projects
            </button>
            {projectOptions.map(([id, name]) => (
              <button type="button" key={id} className="chip" aria-pressed={projectFilter === id} onClick={() => pickProject(id)}>
                {name}
              </button>
            ))}
            {hasCompanyWide && (
              <button type="button" className="chip" aria-pressed={projectFilter === COMPANY_WIDE} onClick={() => pickProject(COMPANY_WIDE)}>
                Company-wide
              </button>
            )}
          </div>
        )}
      </header>
      <StartBlockBar block={startBlock} />
      {loaded && <FilterHiddenLine count={hiddenByFilter} filterName={filterName} onShowAll={showAllCards} />}
      {/* (BOS-3136) An alarm that needs the owner ("Merges are stuck") leads the page, above the cards and the setup
          checklist; only the plain setup banner waits below when a card needs an answer. */}
      {typeof banner === "function" ? banner(queueCards.length > 0 ? "alarm" : false) : banner}
      {withTeam.some(teamAlertNeedsOwner) && (
        // (BOS-3167) A team alert whose line tells the owner to act is not folded away under "Being handled by the team".
        <section data-testid="team-alerts-for-owner">
          <h3>Needs you, and the team has it too</h3>
          <ul>
            {withTeam.filter(teamAlertNeedsOwner).map((a) => (
              <li key={a.id} data-testid="with-team-row-owner">
                {teamAlertLine(a)}{" "}
                <span className="muted">· with {a.holder} since {when(a.since)}{a.plan ? ` · ${a.plan}` : ""}{a.staleReason ? ` · May be out of date: ${a.staleReason}` : ""}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {withTeam.some((a) => !teamAlertNeedsOwner(a)) && (
        // Alerts the Scrum Master or CEO still hold: listed so nothing is hidden, but not the owner's to answer yet.
        <details className="sub">
          <summary>Being handled by the team ({withTeam.filter((a) => !teamAlertNeedsOwner(a)).length})</summary>
          <ul>
            {withTeam.filter((a) => !teamAlertNeedsOwner(a)).map((a) => (
              <li key={a.id} data-testid="with-team-row">
                {teamAlertLine(a)}{" "}
                <span className="muted">· with {a.holder} since {when(a.since)}{a.plan ? ` · ${a.plan}` : ""}{a.staleReason ? ` · May be out of date: ${a.staleReason}` : ""}</span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {loaded && linkedId && !decisions.some((d) => d.id === linkedId) && (
        // (BOS-1159) A link to a card that is gone says so, instead of opening a page with nothing on it.
        <p role="status" data-testid="linked-card-gone" className="card" style={{ fontWeight: 600 }}>
          That card is not open any more: it was answered or withdrawn, or it belongs to another company. The Board stops showing it on its next refresh. A closed card of this company is shown under Answered below.
        </p>
      )}
      {!loaded && (loadError
        ? <p className="banner" role="alert">Couldn't load your decisions. It will try again shortly.</p>
        : <Loader label="Loading decisions" />)}
      {/* (BOS-3070) Cards hidden by a filter are still open: never say "Nothing needs you" over them. */}
      {loaded && queueCards.length === 0 && waitingCards.length === 0 && hiddenByFilter > 0 ? null : loaded && queueCards.length === 0 && waitingCards.length === 0 ? (
        startBlock && ((startBlock.items.length > 0 && !startBlock.someCanStart) || (startBlock.holds ?? []).some((h) => isActHold(h) && !h.agentId)) ? (
          // BOS-2814: no agent can start yet, so no "Nothing needs you" and no celebration picture.
          <section className="state" data-testid="no-decisions-yet">
            <p>No agent has a decision for you right now. When one needs an answer, an approval or more budget, it appears here.</p>
          </section>
        ) : agentsWorking > 0 ? (
          <State img={art.busy} alt="Agents at work, nothing needs you" title="Nothing needs you yet">
            <p>{agentsWorking === 1 ? "1 agent is" : `${agentsWorking} agents are`} working. They'll raise a decision here when they need an answer, an approval or more budget.</p>
          </State>
        ) : (
          <State img={art.done} alt="Nothing needs you" title="Nothing needs you">
            <p>Your agents will raise a decision here when they need an answer, an approval or more budget.</p>
          </State>
        )
      ) : (
        <>
          {openCards.length > 0 && (
            <div data-testid="waiting-summary" className="sub" style={{ display: "flex", flexWrap: "wrap", gap: "4px 12px", alignItems: "baseline" }}>
              <strong>{summary.total} waiting for you:</strong>
              <span>
                {summary.kinds.map((k, i) => (
                  <span key={k.key}>
                    {i > 0 && ", "}
                    <a href={queueViewHref({ kind: k.key, oldestFirst: queueView.oldestFirst })} aria-current={kindChoice === k.key ? "true" : undefined} style={kindChoice === k.key ? { fontWeight: 600 } : undefined}>{k.count} {(k.count === 1 ? k.label : k.many).toLowerCase()}</a>
                  </span>
                ))}
              </span>
              {kindChoice && <a href={queueViewHref({ kind: null, oldestFirst: queueView.oldestFirst })}>Show all</a>}
              {summary.oldest && (
                <span>
                  oldest:{" "}
                  <a href={queueViewHref({ kind: kindChoice, oldestFirst: queueView.oldestFirst })} onClick={(e) => { e.preventDefault(); const id = summary.oldest!.id; if (kindChoice && !queueCards.some((c) => c.id === id)) window.location.hash = queueViewHref({ kind: null, oldestFirst: queueView.oldestFirst }); setTimeout(() => document.getElementById(`decision-${id}`)?.scrollIntoView?.({ block: "start" }), 0); }}>{summary.oldest.title.length > 70 ? `${summary.oldest.title.slice(0, 70)}…` : summary.oldest.title}</a>, waiting {summary.oldest.waited}
                </span>
              )}
              <span role="group" aria-label="Order">
                <a href={queueViewHref({ kind: kindChoice, oldestFirst: false })} aria-current={!queueView.oldestFirst ? "true" : undefined} style={!queueView.oldestFirst ? { fontWeight: 600 } : undefined}>Newest first</a>
                {" · "}
                <a href={queueViewHref({ kind: kindChoice, oldestFirst: true })} aria-current={queueView.oldestFirst ? "true" : undefined} style={queueView.oldestFirst ? { fontWeight: 600 } : undefined}>Oldest first</a>
              </span>
            </div>
          )}
          {queueCards.length > 0 && (
          <>
          {orderedCount > 0 && <StepOrderNote />}
          <ol className="queue">
            {queueCards.map((d) => {
              const k = kindOf(d);
              const done = answered[d.id];
              const setup = d.context?.type === "owner_setup" ? ownerSetupQuestionParts(d.question, d.context.steps ?? []) : null;
              const x = d.context?.explain;
              const rule = d.context?.rule;
              const advice = d.context?.advice;
              const eff = effectiveRecommendation(d);
              const ranOut = d.context?.handoverRanOut;
              const asking = advice?.state === "asking";
              const ticketId = d.context?.type === "risk_review" ? d.context.ticketId : null;
              const land = ticketId ? landings[ticketId] : null;
              const checking = land?.state === "running" && !land.stale;
              const staleCheck = land?.state === "running" && !!land.stale;
              return (
                // (BOS-1691) Touching or typing in a card counts as having it open, so a later close tells the feed.
                <li className={`decision${d.id === linkedId ? " linked" : ""}`} id={`decision-${d.id}`} key={d.id} data-shortcut-card tabIndex={-1} onPointerDown={() => markOpened(d.id)} onFocusCapture={() => markOpened(d.id)} style={asking ? { opacity: 0.7 } : undefined} aria-busy={asking || undefined} aria-current={d.id === linkedId ? "true" : undefined}>
                  <div className="body">
                    <div className="head-line">
                      {d.step ? <StepTag step={d.step} /> : null}
                      <ProjectLabel d={d} />
                      <span className={`tag ${k.tone}`}>{k.label}</span>
                      {d.about?.map((t) => (
                        <a key={t.ticketId} className="ref-chip mono" href={`#/tickets/${t.ticketId}`} title={t.title}>{t.ref ?? "Ticket"}</a>
                      ))}
                      <span className="muted" style={{ fontSize: 13 }}>
                        {d.companyName}
                        {d.agentName ? ` · ${d.agentName}` : ""}
                        {d.tier === "ceo" ? ` · for ${actsNext({ open: true, rung: d.forAgentName ? "scrum_master" : "ceo", forAgentName: d.forAgentName }, new Date()).label}` : ""}
                        {" · "}
                        <time dateTime={d.createdAt} title={when(d.createdAt)}>{raisedAgo(d.createdAt)}</time>
                      </span>
                      {/* (BOS-1236) What the old score column said, in words: the pills replace the number, its bars and its fold. */}
                      <span className="pills">
                        {d.parts.liveRun > 0 && <span className="tag amber pill">{d.agentName ?? "An agent"} is waiting on you</span>}
                        {d.blocks.length > 0 && <span className="tag blue pill">Holds up {d.blocks[0]!.ref ?? d.blocks[0]!.title}{d.blocks.length > 1 ? ` +${d.blocks.length - 1} more` : ""}</span>}
                        {d.dueDate && <span className="tag pill">Due {dayLabel(d.dueDate)}</span>}
                      </span>
                    </div>
                    {d.doAfter?.length ? (
                      <p className="muted" style={{ fontSize: 13, margin: "4px 0 0" }}>
                        Do after: {d.doAfter.join("; ")}
                      </p>
                    ) : null}
                    {d.doBefore?.length ? (
                      <p className="muted" style={{ fontSize: 13, margin: "4px 0 0" }}>
                        Do before: {d.doBefore.join("; ")}
                      </p>
                    ) : null}
                    {/* BOS-5038: its ticket has moved on since the card was written, so say so before the question is read. */}
                    {d.staleReason && !done && (
                      <p data-testid="card-stale" className="card-stale" style={{ margin: "8px 0", padding: "8px 12px", borderRadius: 8, background: "var(--amber-soft)", color: "var(--amber-ink)", fontSize: 14, overflowWrap: "anywhere" }}>
                        <strong>May be out of date:</strong> {d.staleReason}
                      </p>
                    )}
                    {/* A Boss Man update carrying the fix for a live problem (BOS-639) leads with it, above everything else on the card. */}
                    {d.context?.type === "self_deploy" && d.context.urgent && (
                      <p className="urgent-deploy" style={{ margin: "8px 0", padding: "8px 12px", borderRadius: 8, background: "var(--red-soft)", color: "var(--red-ink)", fontWeight: 700, fontSize: 16, overflowWrap: "anywhere" }}>
                        {d.context.urgent.heading}
                      </p>
                    )}
                    {d.context?.update && <DeployUpdateView u={d.context.update} />}
                    {/* BOS-1660: a card with steps opens with why, where and how long. Where is written by Boss Man from the steps. */}
                    {d.context?.opening && !done && (
                      <dl data-opening className="card-opening" style={{ margin: "0 0 8px", padding: "8px 12px", borderRadius: 8, background: "var(--surface-2, rgba(127,127,127,0.1))", fontSize: 14 }}>
                        <div><dt style={{ display: "inline", fontWeight: 600 }}>Why: </dt><dd style={{ display: "inline", margin: 0 }}>{d.context.opening.why}</dd></div>
                        <div><dt style={{ display: "inline", fontWeight: 600 }}>Where: </dt><dd style={{ display: "inline", margin: 0 }}>{d.context.opening.where.join(" · ")}</dd></div>
                        <div><dt style={{ display: "inline", fontWeight: 600 }}>How long: </dt><dd style={{ display: "inline", margin: 0 }}>About {d.context.opening.minutes} minute{d.context.opening.minutes === 1 ? "" : "s"}</dd></div>
                      </dl>
                    )}
                    {/* BOS-3339 (DR-086): a plan card opens with the planner's own plain words, above the question and the raw plan. */}
                    {d.context?.ownerSummary && (
                      <div data-testid="plan-owner-summary" className="plan-owner-summary" style={{ margin: "0 0 8px", padding: "8px 12px", borderRadius: 8, background: "var(--surface-2, rgba(127,127,127,0.1))", fontSize: 15 }}>
                        <p style={{ margin: 0, fontWeight: 600 }}>What it does for you</p>
                        <p style={{ margin: "2px 0 0", whiteSpace: "pre-wrap" }}>{d.context.ownerSummary}</p>
                        {d.context.outcomeLine && (
                          <p data-testid="plan-outcome-line" style={{ margin: "6px 0 0", fontSize: 14, whiteSpace: "pre-wrap" }}>
                            <strong>Outcome:</strong> {d.context.outcomeLine}
                          </p>
                        )}
                      </div>
                    )}
                    {/* BOS-4428: warn the approver when the plan's Outcome line looks like a report (card, message, alert, or manual button). */}
                    {d.context?.outcomeWarning && (
                      <div data-testid="plan-outcome-warning" className="plan-outcome-warning" style={{ margin: "0 0 8px", padding: "8px 12px", borderRadius: 8, background: "var(--amber-soft, rgba(217,119,6,0.14))", color: "var(--amber-ink, inherit)", fontSize: 14 }}>
                        <p style={{ margin: 0, fontWeight: 600 }}>Outcome check</p>
                        <p style={{ margin: "2px 0 0", whiteSpace: "pre-wrap" }}>{d.context.outcomeWarning}</p>
                      </div>
                    )}
                    {/* BOS-3766: what work of this size has cost lately, from finished tickets. Shown only when there is enough history. */}
                    {d.context?.planCostRange && (
                      <p data-testid="plan-cost-range" className="plan-cost-range" style={{ margin: "0 0 8px", fontSize: 14, opacity: 0.85 }}>
                        Similar work cost about {money(d.context.planCostRange.lowMicros)} to {money(d.context.planCostRange.highMicros)}
                      </p>
                    )}
                    {d.context?.type === "self_deploy" && d.context.urgent ? (
                      // The question's first paragraph is the heading shown just above; the rest is the usual deploy question.
                      <h2 style={{ whiteSpace: "break-spaces" }}><Linked text={d.question.split("\n\n").slice(1).join("\n\n") || d.question} refs={d.refs} companyId={d.companyId} /></h2>
                    ) : d.context?.type === "instructions" && d.context.instructions ? (
                      <>
                        {/* The question holds only the start of the new text; the decision keeps all of it, and that is what's applied. */}
                        <h2 style={{ whiteSpace: "break-spaces" }}><Linked text={d.question.split("\n\nNew instructions:")[0]!} refs={d.refs} companyId={d.companyId} /></h2>
                        <MoreText label="New instructions" text={d.context.instructions} companyId={d.companyId} />
                      </>
                    ) : d.context?.type === "standing_rules" ? (
                      <>
                        {/* The decision holds the exact text that will be saved, already stripped and capped; show all of it. */}
                        <h2 style={{ whiteSpace: "break-spaces" }}><Linked text={d.question} refs={d.refs} companyId={d.companyId} /></h2>
                        {d.context.text ? <MoreText label="New rules" text={d.context.text} companyId={d.companyId} /> : <p>This clears the standing rules.</p>}
                      </>
                    ) : d.context?.type === "owner_setup" && setup ? (
                      // The server's question repeats the steps as plain numbered text (raiseOwnerSetup), so any
                      // command block in them showed as raw ``` lines (BOS-550). The steps show once, as blocks, under
                      // "What to do"; the heading and the why/if-skipped lines above them show here (BOS-4592), and
                      // the notes the server adds after them show below them (BOS-4615).
                      <>
                        <h2 style={{ whiteSpace: "break-spaces" }}><Linked text={setup.heading} refs={d.refs} companyId={d.companyId} /></h2>
                        {setup.opening.map((p, i) => (
                          <p key={i} data-owner-setup-opening style={{ whiteSpace: "pre-wrap", margin: 0, overflowWrap: "anywhere" }}><Linked text={p} refs={d.refs} companyId={d.companyId} /></p>
                        ))}
                      </>
                    ) : d.context?.type === "fence_unavailable" || d.context?.type === "guard_unavailable" ? (
                      // BOS-5076: what each answer does is read before it is pressed, so none of it folds away.
                      <>
                        <h2 style={{ whiteSpace: "pre-wrap" }}>{d.question.split("\n\n")[0]}</h2>
                        <p style={{ whiteSpace: "pre-wrap", margin: 0, overflowWrap: "anywhere" }}><Linked text={d.question.split("\n\n").slice(1).join("\n\n")} refs={d.refs} companyId={d.companyId} /></p>
                      </>
                    ) : d.context?.type === "team_plan" ? (
                      <>
                        {/* BOS-2824: the heading, who covers what and the cost line in plain words; each hire is
                            one row below with its technical details folded, so the card is not read twice. */}
                        <h2 style={{ whiteSpace: "break-spaces" }}><Linked text={d.question.split("\n\n")[0]!} refs={d.refs} companyId={d.companyId} /></h2>
                        {d.context.covered && <p style={{ whiteSpace: "pre-wrap", margin: 0 }}>Already covered: {d.context.covered}</p>}
                        {d.context.costLine && <p style={{ margin: 0, fontWeight: 600 }}>{d.context.costLine}</p>}
                        <p style={{ margin: 0 }}>
                          <GuideLink slug="hiring-your-first-team">How hiring works</GuideLink>
                        </p>
                      </>
                    ) : !x && !rule && d.question.split("\n").length > PREVIEW_LINES + 2 ? (
                      <>
                        <h2 style={{ whiteSpace: "break-spaces" }}><Linked text={d.question.split("\n\n")[0]!} refs={d.refs} companyId={d.companyId} /></h2>
                        <MoreText text={d.question.split("\n\n").slice(1).join("\n\n")} refs={d.refs} companyId={d.companyId} />
                      </>
                    ) : x ? (
                      <h2 style={{ whiteSpace: "break-spaces" }}>{d.agentName && !x.push ? `Let ${d.agentName} run a command that ${EFFECT_WORDS[x.effect]}?` : x.title}</h2>
                    ) : rule ? (
                      <h2 style={{ whiteSpace: "break-spaces" }}><Linked text={d.question.split("\n\n")[0]!} refs={d.refs} companyId={d.companyId} /></h2>
                    ) : (
                      // (BOS-1236) The first sentence is the heading; whatever follows reads as a normal paragraph.
                      (() => {
                        const [head, rest] = firstSentence(d.question);
                        return (
                          <>
                            <h2 style={{ whiteSpace: "break-spaces" }}><Linked text={head} refs={d.refs} companyId={d.companyId} /></h2>
                            {rest && <p style={{ whiteSpace: "pre-wrap", margin: 0 }}><Linked text={rest} refs={d.refs} companyId={d.companyId} /></p>}
                          </>
                        );
                      })()
                    )}
                    {rule && (
                      <>
                        <p style={{ whiteSpace: "pre-wrap" }}><Linked text={d.question.split("\n\n").slice(1).join("\n\n")} refs={d.refs} companyId={d.companyId} /></p>
                        <details>
                          <summary>The exact rule</summary>
                          <ul style={{ paddingLeft: 18 }}>
                            <li>Name: {rule.name}</li>
                            {rule.match.kinds?.length ? <li>Tool kinds: {rule.match.kinds.join(", ")}</li> : null}
                            {rule.match.commandPattern && <li>Command pattern: <code className="mono">{rule.match.commandPattern}</code></li>}
                            {rule.match.titlePattern && <li>Title pattern: <code className="mono">{rule.match.titlePattern}</code></li>}
                            <li>Then: {OUTCOMES.find((o) => o.value === rule.outcome)?.label ?? rule.outcome}</li>
                          </ul>
                        </details>
                      </>
                    )}
                    {d.context?.type === "skill" && d.context.proposalId ? <SkillProposal companyId={d.companyId} proposalId={d.context.proposalId} /> : null}
                    {x && (
                      <>
                        {x.scratch && (
                          <p>
                            <span className="tag green">Temporary folder only</span> {x.scratch.note}
                          </p>
                        )}
                        {x.push?.warnings.map((w) => (
                          <p key={w} role="alert" style={{ margin: "4px 0" }}>
                            <span className="tag red">Warning</span> {w}
                          </p>
                        ))}
                        {/* (BOS-1236) Three rows: what it does, what it is for, and the command itself. */}
                        <dl className="facts" aria-label="What this request does">
                          <dt>Does</dt>
                          <dd>
                            <span className={`tag ${EFFECT[x.effect].tone}`}>{EFFECT[x.effect].label}</span> {x.push ? x.push.headline : x.summary}
                            {x.push?.kind === "ticket" && x.push.ticketId && (
                              <>
                                {" "}
                                (<a href={`#/tickets/${x.push.ticketId}`}>{x.push.ref ?? "its ticket"}</a>)
                              </>
                            )}
                            {!x.push && x.effect === "unknown" && " Read the exact command before you allow it."}
                          </dd>
                          {(x.reason || d.about?.length) && (
                            <>
                              <dt>For</dt>
                              <dd>
                                {x.reason}
                                {x.reason && d.about?.length ? " " : ""}
                                {d.about?.length ? <span className="muted">({d.about.map((t) => t.ref ?? t.title).join(", ")})</span> : null}
                              </dd>
                            </>
                          )}
                          {x.command && (
                            <>
                              <dt>Command</dt>
                              <dd>
                                {x.command.split("\n").length <= 3 ? (
                                  <pre className="mono" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0 }}>{x.command}</pre>
                                ) : (
                                  <details>
                                    <summary>Show the exact command</summary>
                                    <pre className="mono" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{x.command}</pre>
                                  </details>
                                )}
                              </dd>
                            </>
                          )}
                        </dl>
                      </>
                    )}
                    {asking && (
                      <p role="status" style={{ fontWeight: 600 }}>
                        Sent to the CEO for advice{advice.note ? <span className="muted" style={{ fontWeight: 400 }}> · you asked: {advice.note}</span> : null}. You can still answer it yourself.
                      </p>
                    )}
                    {advice?.state === "clarified" && (
                      <>
                        <p className="muted">Rewritten by the CEO with more detail, after you asked for advice.</p>
                        {advice.originalQuestion && (
                          <details>
                            <summary>Original question (before the CEO rewrote it)</summary>
                            <p style={{ fontSize: 14 }}>{advice.originalQuestion}</p>
                          </details>
                        )}
                      </>
                    )}
                    {advice?.state === "timed_out" && <p className="muted">You asked the CEO for advice, but the CEO didn't respond. It's back with you.</p>}
                    {ranOut && advice?.state !== "advised" && <p className="muted">The CEO didn't get to this in time, so it reached you without their advice. They've been asked to add it.</p>}
                    {advice?.state === "advised" && (
                      <div className="ceo-advice">
                        <p style={{ fontWeight: 600 }}>The CEO's advice</p>
                        {advice.what && <p>What it's for: {advice.what}</p>}
                        {advice.denyStops && <p>If you deny it, this won't get done: {advice.denyStops}</p>}
                        {advice.needed && !advice.denyStops && <p>Does this ticket need it? {advice.needed}</p>}
                        {advice.recommendation ? (
                          <p>
                            <span className={`tag ${advice.recommendation === "allow" ? "green" : "red"}`}>{advice.recommendation === "allow" ? "Recommend Allow" : "Recommend Deny"}</span>{" "}
                            {advice.why}
                          </p>
                        ) : (
                          // Plans, approvals and questions carry no Allow/Deny: print the CEO's reasoning as plain text.
                          (advice.why || advice.summary) && <p>{advice.why ?? advice.summary}</p>
                        )}
                        <p className="muted" style={{ fontSize: 13 }}>The card is still yours to answer.</p>
                      </div>
                    )}
                    {advice?.state === "replacement" && advice.replaces && <p className="muted">Written by the CEO to replace an earlier, unclear decision. <a href="#/decisions">The original is closed</a>; it is listed under "Settled or withdrawn by the team" with what it asked.</p>}
                    {d.context?.type === "risk_review" && (
                      <dl className="facts" aria-label="What was checked">
                        <dt>Reviews</dt>
                        <dd>
                          {d.context.reviews?.length ? (
                            <ul className="plain-list">
                              {d.context.reviews.map((r, i) => (
                                <li key={i}>
                                  {r.name}: {r.verdict === "passed" ? "✓ Passed" : r.verdict === "changes" ? "✗ Changes asked" : r.verdict === "overruled" ? "✓ Passed (overruled)" : "Still open"}
                                </li>
                              ))}
                            </ul>
                          ) : (
                            "No reviews were asked for."
                          )}
                        </dd>
                        <dt>Quick check</dt>
                        <dd>{d.context.quickCheck ? `${d.context.quickCheck.result === "passed" ? "✓ Passed" : "✗ Failed"} on ${shortSha(d.context.quickCheck.sha)}, ${when(d.context.quickCheck.at)}` : "None recorded."}</dd>
                        {(d.context.risk || typeof d.context.files === "number") && (
                          <>
                            <dt>Change</dt>
                            <dd>{[typeof d.context.files === "number" ? `${d.context.files} file${d.context.files === 1 ? "" : "s"}` : null, d.context.risk ? `${d.context.risk} risk` : null].filter(Boolean).join(", ")}</dd>
                          </>
                        )}
                        {d.about?.[0] && (
                          <>
                            <dt>Built by</dt>
                            <dd>
                              {d.context.builder ? `${d.context.builder}. ` : ""}
                              <a href={`#/tickets/${d.about[0].ticketId}`}>Open {d.about[0].ref ?? "the ticket"}</a>
                            </dd>
                          </>
                        )}
                      </dl>
                    )}
                    {d.evidence && !done && <StallEvidenceView e={d.evidence} />}
                    {d.context?.type === "self_deploy" && (d.context.infra || (d.context.handSteps && d.context.handSteps.length > 0)) && (
                      <div data-hand-steps>
                        <p data-hand-why style={{ fontSize: 14 }}>
                          This update changes how Boss Man deploys itself{d.context.update?.handFiles?.length ? <> (<span className="mono" style={{ overflowWrap: "anywhere" }}>{d.context.update.handFiles.join(", ")}</span>)</> : ""}, so it is applied on the machine that runs Boss Man, not by the button.
                        </p>
                        <p style={{ fontWeight: 600, marginBottom: 4 }}>What you'll need to do</p>
                        {d.context.handSteps && d.context.handSteps.length > 0 ? (
                          <ol data-steps style={{ paddingLeft: 20, fontSize: 14 }}>
                            {d.context.handSteps.map((s, i) => (
                              <li key={i}><StepText text={s} refs={d.refs} companyId={d.companyId} /></li>
                            ))}
                          </ol>
                        ) : (
                          <p data-hand-nosteps className="banner" style={{ fontSize: 14 }}>
                            Boss Man has no steps to show for this update, because the machine hasn't reported where Boss Man is installed. Don't press Approve yet: open Settings → Server and runner → This server and ask us on this ticket for the exact commands.
                          </p>
                        )}
                      </div>
                    )}
                    {d.context?.steps && d.context.steps.length > 0 && (
                      <div>
                        {/* How the host commands were proven (R11, DR-024 C): one line above the steps. */}
                        {d.context.lint?.proof && (
                          <p className="banner" data-proof={d.context.lint.proof.rehearsed ? "rehearsed" : "not-rehearsed"} style={d.context.lint.proof.rehearsed ? { background: "var(--green-soft)", color: "var(--green-ink)" } : undefined}>
                            {d.context.lint.proof.rehearsed ? `Tried on a test machine at ${d.context.lint.proof.commit.slice(0, 7)} (${d.context.lint.proof.script}).` : `First time on a real machine: ${d.context.lint.proof.part}`}
                          </p>
                        )}
                        <p style={{ fontWeight: 600, marginBottom: 4 }}>What to do</p>
                        <ol data-steps style={{ paddingLeft: 20, fontSize: 14 }}>
                          {d.context.steps.map((s, i) => (
                            <li key={i}><StepText text={s} refs={d.refs} companyId={d.companyId} stored={d.context?.stepSources?.[i]} /></li>
                          ))}
                        </ol>
                        {/* The lint's findings (BOS-417): small, under the steps, never the headline. */}
                        {d.context.lint?.override && (
                          <div className="muted" data-lint-override style={{ fontSize: 12 }}>
                            {(d.context.lint.override.entries ?? [{ reason: d.context.lint.override.reason, findings: d.context.lint.override.findings }]).map((e, i) => (
                              <p key={i} style={{ margin: 0 }}>
                                Boss Man flagged {e.findings.map((f) => `step ${f.step}: ${f.problem}`).join("; ")}. The CEO says: {e.reason}
                              </p>
                            ))}
                          </div>
                        )}
                        {!!d.context.lint?.warn.length && (
                          <p className="muted" data-lint-warn style={{ fontSize: 12 }}>
                            Boss Man flagged {d.context.lint.warn.map((f) => `step ${f.step}: ${f.problem}`).join("; ")}.
                          </p>
                        )}
                      </div>
                    )}
                    {d.context?.type === "owner_setup" && setup && setup.afterSteps.length > 0 && (
                      <div data-owner-setup-after-steps style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        {setup.afterSteps.map((p, i) => (
                          <p key={i} style={{ whiteSpace: "pre-wrap", margin: 0, overflowWrap: "anywhere" }}><Linked text={p} refs={d.refs} companyId={d.companyId} /></p>
                        ))}
                      </div>
                    )}
                    {d.context?.check && (
                      <div>
                        <p style={{ fontWeight: 600, marginBottom: 4 }}>How to check it worked</p>
                        <div style={{ fontSize: 14 }}><StepText text={d.context.check} refs={d.refs} companyId={d.companyId} /></div>
                      </div>
                    )}
                    {d.context?.rollback && (
                      <div>
                        <p style={{ fontWeight: 600, marginBottom: 4 }}>How to roll back</p>
                        <div style={{ fontSize: 14 }}><StepText text={d.context.rollback} refs={d.refs} companyId={d.companyId} /></div>
                      </div>
                    )}
                    {d.context?.quiet && (
                      <div>
                        <p style={{ fontWeight: 600, marginBottom: 4 }}>{d.context.quiet.ready ? "Ready: the machine is quiet" : "Making room on the machine"}</p>
                        <p style={{ fontSize: 14 }}>
                          {d.context.quiet.ready ? "You can apply the update now." : `Not yet: ${d.context.quiet.why.join("; ")}.`} {d.context.quiet.runs} runs going, {d.context.quiet.checks} merge checks running{d.context.quiet.ciWaiting ? `, ${d.context.quiet.ciWaiting} waiting for GitHub CI` : ""}
                          {d.context.quiet.freeMb != null && d.context.quiet.needMb != null ? `, ${(d.context.quiet.freeMb / 1024).toFixed(1)} GB of memory free (the update needs ${(d.context.quiet.needMb / 1024).toFixed(1)} GB)` : ""}.
                        </p>
                        <p className="muted" style={{ fontSize: 12 }}>Checked {when(d.context.quiet.at)}</p>
                      </div>
                    )}
                    {d.context?.lastFailure && (
                      <div>
                        <p style={{ fontWeight: 600, marginBottom: 4 }}>Last step failed</p>
                        <p style={{ fontSize: 14 }}>{d.context.lastFailure.note}</p>
                        <p className="muted" style={{ fontSize: 12 }}>Reported {when(d.context.lastFailure.at)}</p>
                      </div>
                    )}
                    {d.context?.keptOpen && <p className="muted" style={{ fontSize: 13 }}>{d.context.keptOpen.note}</p>}
                    {d.context?.openAlerts && <p className="muted" style={{ fontSize: 13 }}>{d.context.openAlerts}</p>}
                    {d.context?.triedFirst && (
                      <details className="plan">
                        <summary>What {d.agentName ?? "the agent"} tried first</summary>
                        <p style={{ fontSize: 14 }}><Linked text={d.context.triedFirst} refs={d.refs} companyId={d.companyId} /></p>
                      </details>
                    )}
                    {d.context?.planText && (
                      // (BOS-1236) About four lines to start; "Show the whole plan" opens it in place.
                      <div className="plan-preview">
                        <MoreText text={d.context.planText} chars={240} lines={4} noun="plan" refs={d.refs} companyId={d.companyId} />
                      </div>
                    )}
                    {d.context?.output && (
                      <details className="plan">
                        <summary>Last output of the check</summary>
                        <pre>{d.context.output}</pre>
                      </details>
                    )}
                    {d.context?.type === "model_change" && (
                      <ModelChange
                        d={d}
                        editing={!!modelEdits[d.id]}
                        onEdit={() => setModelEdits((m) => ({ ...m, [d.id]: true }))}
                        onCancel={() => setModelEdits(({ [d.id]: _, ...rest }) => rest)}
                        onSubmit={(config) => void answer(d, "Edit", { modelConfig: config })}
                        busy={busy === d.id}
                      />
                    )}
                    {checking && land?.state === "running" && (
                      <p role="status" style={{ fontWeight: 600 }}>
                        {land.phase ? PHASE_WORDS[land.phase] : "Checking and merging"} since {atTime(land.startedAt)}, started by {startedByLabel(land.startedBy)}. This can take several minutes; nothing more to do here.
                      </p>
                    )}
                    {staleCheck && land?.state === "running" && (
                      <p role="status" style={{ fontWeight: 600 }}>
                        The merge check started by {startedByLabel(land.startedBy)} at {atTime(land.startedAt)} looks stuck, so it may have stopped. Nothing is running now: you can answer again below.
                      </p>
                    )}
                    {notices[d.id] && (
                      <p role="status" className="muted">
                        {notices[d.id]}
                      </p>
                    )}
                    {done ? (
                      <p style={{ color: "var(--green-ink)", fontWeight: 500, fontSize: 14 }}>Answered: {done}.{done === "Let the CEO decide" ? " The CEO has it now and was woken; it comes back to you if they do not settle it in time." : ""}{d.context?.always?.some((a) => a.label === done) ? ` Saved as a rule for ${d.context?.alwaysAgent && alwaysScopes[d.id] !== "company" ? d.context.alwaysAgent.name : "every agent"}${(alwaysTtls[d.id] ?? "always") === "hour" ? ", for 1 hour" : alwaysTtls[d.id] === "midnight" ? ", until midnight (server time)" : ""}. To undo it, remove it under Settings → Permissions.` : ""}{endedHere[d.id] ? " The runner is offline, so Boss Man marked the run as stopped." : ""}</p>
                    ) : checking ? null : (
                      <>
                        {d.context?.hires && (
                          <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}>
                            <legend style={{ fontWeight: 600, marginBottom: 4 }}>Who to hire</legend>
                            {d.context.hires.map((h, i) => {
                              const chosen = picks[d.id] ?? d.context!.hires!.map((_, j) => j);
                              const role = [h.title, h.template].filter(Boolean).join(" · ");
                              const payg = h.fundingSourceKind === "api_payg" || h.fundingSourceKind === "usage_credits";
                              return (
                                <label key={i} style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 14 }}>
                                  <input type="checkbox" checked={chosen.includes(i)} onChange={(e) => setPicks((p) => ({ ...p, [d.id]: e.target.checked ? [...chosen, i].sort((a, b) => a - b) : chosen.filter((x) => x !== i) }))} />
                                  <span style={{ flex: 1 }}>
                                    {/* BOS-2824: name, role and what they will do; the setup is folded underneath. */}
                                    <strong>{h.name}</strong>
                                    {role ? <span className="muted"> · {role}</span> : null}
                                    {h.reason ? <span style={{ display: "block" }}>{h.reason}</span> : null}
                                    {h.fundingSourceKind === "subscription" && h.fundingSourceName ? <span className="muted" style={{ display: "block" }}>On your {h.fundingSourceName}: no extra cost</span> : payg ? <span className="muted" style={{ display: "block" }}>Pay as you go: you pay for the time they work</span> : null}
                                    {unpricedModelWarning(h.fundingSourceKind, h.model, h.provider) && <HireUnpricedNote kind={h.fundingSourceKind} model={h.model} provider={h.provider} />}
                                    {h.skills?.length ? <span className="muted" style={{ display: "block" }}>Gets from the start: {h.skills.join(", ")}</span> : null}
                                    {(h.harness || h.provider || h.model || h.fundingSourceName) && (
                                      <details style={{ marginTop: 2 }}>
                                        <summary className="muted" style={{ cursor: "pointer" }}>Technical details</summary>
                                        <ul className="plain-list" style={{ margin: "4px 0 0", padding: 0 }}>
                                          {h.harness && <li>Harness: {harnessLabel(h.harness)}</li>}
                                          {h.provider && <li>Provider: {providerLabel(h.provider)}</li>}
                                          {h.model && <li>Model: {h.model}</li>}
                                          {h.fundingSourceName && <li>Paid from: {h.fundingSourceName}</li>}
                                        </ul>
                                      </details>
                                    )}
                                  </span>
                                </label>
                              );
                            })}
                            <small className="muted">A reviewer you hire does {hasCode ? "code, security, infra or adversarial " : ""}reviews once you name them in Settings › Reviews.</small>
                          </fieldset>
                        )}
                        {d.context?.type === "hire" && !!d.context.proposal?.skills?.length && (
                          <p style={{ fontSize: 14 }}>
                            <strong>Skills:</strong> {d.context.proposal.skills.join(", ")}. They have them from their first run.
                          </p>
                        )}
                        {/* (BOS-1236) The separate RECOMMENDED box is gone: the recommended answer is the filled button, tagged on its own line. Boss Man's reasons stay as a note. */}
                        {eff.option && d.context?.judge?.mode === "advise" && (
                          <p className="muted" style={{ fontSize: 13, margin: 0 }}>
                            {d.context.judge.second?.state === "pending" ? "Waiting a few seconds for the second opinion" : d.context.judge.reason}.
                            {d.context.judge.second?.state === "deny" && (
                              <span style={{ display: "block" }}>Second opinion: {d.context.judge.second.reason}</span>
                            )}
                          </p>
                        )}
                        {eff.rule && (
                          <p className="muted" style={{ fontSize: 13 }}>
                            Boss Man's automatic check suggested {eff.rule}, but the CEO looked at this request and advises {eff.option}. Their reasons are above.
                          </p>
                        )}
                        {d.context?.type === "workflow_change" && (
                          <>
                            <div className="field">
                              <label htmlFor={`reason-${d.id}`}>Why (shown on the Changes table, required)</label>
                              <DraftTextarea draftKey={draftNote(d.id)} ref={(el) => {
                                reasonBoxes.current.set(d.id, el);
                              }} id={`reason-${d.id}`} rows={2} maxLength={500} required value={notes[d.id] ?? ""} onChange={(text) => editNote(d.id, text)} placeholder="e.g. adds a skill; waits for another ticket" />
                            </div>
                            <div className="field">
                              <label htmlFor={`reason-link-${d.id}`}>Wiki page that explains it (optional)</label>
                              <input id={`reason-link-${d.id}`} maxLength={400} value={reasonLinks[d.id] ?? ""} onChange={(e) => setReasonLinks((l) => ({ ...l, [d.id]: e.target.value }))} placeholder="slug or slug#Heading" />
                            </div>
                          </>
                        )}
                        {reassign[d.id] ? (
                          <form
                            style={{ display: "flex", flexDirection: "column", gap: 8 }}
                            onSubmit={(e) => {
                              e.preventDefault();
                              if (reassign[d.id]!.pick) void answer(d, "Reassign", { assigneeAgentId: reassign[d.id]!.pick });
                              else setErrors((x) => ({ ...x, [d.id]: "Pick who should take this ticket." }));
                            }}
                          >
                            <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}>
                              <legend style={{ fontWeight: 600, marginBottom: 4 }}>Who should take this ticket?</legend>
                              {(companies.find((c) => c.id === d.companyId)?.agents ?? []).map((a) => (
                                <label key={a.id} style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 14 }}>
                                  <input type="radio" name={`assignee-${d.id}`} checked={reassign[d.id]!.pick === a.id} onChange={() => setReassign((r) => ({ ...r, [d.id]: { ...r[d.id]!, pick: a.id } }))} />
                                  <span>
                                    <strong>{a.name}</strong>
                                    {a.title ? `, ${a.title}` : ""}
                                    {a.id === reassign[d.id]!.current ? <span className="muted"> (has it now)</span> : null}
                                  </span>
                                </label>
                              ))}
                            </fieldset>
                            <div className="actions">
                              <button type="submit" className="btn primary" disabled={busy === d.id}>
                                Reassign to the one I picked
                              </button>
                              <button type="button" className="btn" disabled={busy === d.id} onClick={() => void answer(d, "Let the CEO decide")}>
                                Let the CEO decide
                              </button>
                              <button type="button" className="btn" onClick={() => setReassign(({ [d.id]: _, ...rest }) => rest)}>
                                Back to the options
                              </button>
                            </div>
                          </form>
                        ) : ownWords[d.id] === undefined || modelEdits[d.id] ? (
                          <>
                          {d.context?.always?.length ? (
                            <div className="always-preview">
                              {d.context.alwaysAgent && (
                                <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}>
                                  <legend style={{ fontWeight: 600, marginBottom: 4 }}>If you press an Always button, it covers</legend>
                                  <label style={{ display: "flex", flexDirection: "row", alignItems: "center", gap: 8 }}>
                                    <input type="radio" name={`always-scope-${d.id}`} checked={(alwaysScopes[d.id] ?? "agent") === "agent"} onChange={() => setAlwaysScopes((s) => ({ ...s, [d.id]: "agent" }))} /> {d.context.alwaysAgent.name} only
                                  </label>
                                  <label style={{ display: "flex", flexDirection: "row", alignItems: "center", gap: 8 }}>
                                    <input type="radio" name={`always-scope-${d.id}`} checked={alwaysScopes[d.id] === "company"} onChange={() => setAlwaysScopes((s) => ({ ...s, [d.id]: "company" }))} /> Every agent in this company
                                  </label>
                                </fieldset>
                              )}
                              <fieldset className="field" style={{ border: 0, padding: 0, margin: 0 }}>
                                <legend style={{ fontWeight: 600, marginBottom: 4 }}>How long the rule lasts</legend>
                                {ALWAYS_TTLS.map(([value, label]) => (
                                  <label key={value} style={{ display: "flex", flexDirection: "row", alignItems: "center", gap: 8 }}>
                                    <input type="radio" name={`always-ttl-${d.id}`} checked={(alwaysTtls[d.id] ?? "always") === value} onChange={() => setAlwaysTtls((s) => ({ ...s, [d.id]: value }))} /> {label}
                                  </label>
                                ))}
                              </fieldset>
                              <p className="muted" style={{ fontSize: 13 }}>It never covers pushes or destructive commands. You can remove the rule later in Settings → Permissions, where a timed rule shows when it ends.</p>
                            </div>
                          ) : null}
                          {(() => {
                            // (BOS-1236) "Your answer": each button with one line saying what it sets off, tied to the button for a screen reader.
                            const who = d.context?.alwaysAgent && alwaysScopes[d.id] !== "company" ? d.context.alwaysAgent.name : "any agent";
                            const effects = new Map(d.options.map((o) => [o, modelEdits[d.id] ? null : effectOf(d, o, who)] as const));
                            const stacked = d.options.some((o) => effects.get(o));
                            const recTag = <span className="tag blue rec-tag">Recommended</span>;
                            // The note box. It names the button that sends it (BOS-1236). BOS-2742: options that need a screenshot get
                            // a paste/attach area in it, and a to-do's "What went wrong" box takes a picture too. BOS-2798 (DR-078):
                            // when an option needs a note it moves above the buttons, named for that option, and the option stays
                            // disabled until the note has text, so the card can't close with its answer missing.
                            const noted = d.options.some((o) => o === "Keep planning" || o === "Send it back" || o === "A step failed" || (o === "Edit" && d.options.includes("Add")));
                            const shotFor = d.options.filter((o) => optionNeeds(o, d.context) === "attachment");
                            // BOS-3140: a plan card's note ("Keep planning") takes a picture or file too, like a to-do's.
                            const attachable = shotFor.length > 0 || d.context?.type === "owner_todo" || d.options.includes("Keep planning");
                            const noteFor = d.options.filter((o) => optionNeeds(o, d.context) === "note");
                            // BOS-3865: word the note box after its option. "Paste your output" only where the option really
                            // hands something over; a question gets a question box, and a plain note a note box, so a card
                            // like "I have a question (in my note)" never reads as "paste something here".
                            const noteKinds = noteFor.map((o) => noteBoxKind(o));
                            const noteKind: NoteBoxKind | null = noteKinds.length ? (noteKinds.every((k) => k === "question") ? "question" : noteKinds.every((k) => k === "note") ? "note" : "output") : null;
                            const noteEmpty = !notes[d.id]?.trim() && !attachedTo(d.id).length;
                            const hasBase = noted || d.context?.type === "owner_todo";
                            const shotLine = shotFor.length ? `Screenshot for "${shotFor.join('" or "')}": paste it here or use Attach file.` : attachable ? "Paste a screenshot here or use Attach file." : null;
                            const mine = attachedTo(d.id);
                            const noteField =
                              !noted && !attachable && !noteFor.length ? null : (
                                <div className="field" data-testid={noteFor.length ? "card-note" : attachable ? "card-attach" : undefined}>
                                  {/* The wording stays inline in the label: the owner-controls list guard reads field labels from here. */}
                                  <label htmlFor={`note-${d.id}`}>
                                     {noteFor.length ? noteKind === "question" ? `Type your question (only if you press "${noteFor.join('" or "')}")` : noteKind === "note" ? `Leave a note (only if you press "${noteFor.join('" or "')}")` : `Paste your output here for "${noteFor.join('" or "')}"` : d.options.includes("Edit") && d.options.includes("Add") ? "Your one-line reason, or the corrected lesson (needed for Edit)" : d.context?.type === "owner_todo" ? "What went wrong (if a step failed)" : noted ? `Note for ${d.context?.type === "risk_review" ? (d.context.builder ?? "the builder") : agentOf(d)}, sent with "${d.options.find((o) => o === "Keep planning" || o === "Send it back")}"` : null}
                                    {(hasBase || noteFor.length) && shotLine ? `. ${shotLine}` : shotLine}
                                  </label>
                                  <DraftTextarea
                                    draftKey={draftNote(d.id)}
                                    id={`note-${d.id}`}
                                    rows={noteFor.length ? 4 : 2}
                                    value={notes[d.id] ?? ""}
                                    onChange={(text) => editNote(d.id, text)}
                                    onPaste={attachable ? (e) => pasteForCard(d, e) : undefined}
                                  />
                                  {attachable && (
                                    <>
                                      {mine.length > 0 && <ImagePreviews attached={mine} onRemove={(m) => removeForCard(d.id, m)} />}
                                      {cardAttachError[d.id] && <p className="error" role="alert">{cardAttachError[d.id]}</p>}
                                      <div className="actions">
                                        <AttachFileButton busy={attachingCard(d.id)} disabled={!d.companyId} onFiles={(files) => void uploadForCard(d, files)} />
                                      </div>
                                    </>
                                  )}
                                </div>
                              );
                            // BOS-3865: on an info-only card (a finished report), "Ask a question" opens this box, labelled
                            // "Your question", and it is hidden until that option is pressed, so the card never looks like it
                            // wants a paste. The text goes in the card's note, which is required to send it.
                            const askingHere = d.options.some((o) => isAskAQuestion(o)) && !!questionOpen[d.id];
                            const questionField = !askingHere ? null : (
                              <div className="field" data-testid="card-question">
                                <label htmlFor={`note-${d.id}`}>Your question</label>
                                <DraftTextarea draftKey={draftNote(d.id)} id={`note-${d.id}`} rows={3} value={notes[d.id] ?? ""} onChange={(text) => editNote(d.id, text)} />
                                <div className="actions">
                                  <button type="button" className="btn primary" disabled={busy === d.id || !notes[d.id]?.trim()} onClick={() => pressOption(d, ASK_A_QUESTION)}>
                                    Send my question
                                  </button>
                                  <button
                                    type="button"
                                    className="btn"
                                    onClick={() => {
                                      forgetAsking(d.id);
                                      forgetNote(d.id);
                                      setErrors(({ [d.id]: _, ...rest }) => rest);
                                    }}
                                  >
                                    Cancel
                                  </button>
                                </div>
                              </div>
                            );
                            return (
                              <>
                                {questionField}
                                {noteFor.length > 0 && noteField}
                                {d.context?.type === "lesson" && (
                                  <div className="field" data-testid="lesson-scope">
                                    <label htmlFor={`lesson-scope-${d.id}`}>Where should it apply?</label>
                                    <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
                                      <input type="checkbox" id={`lesson-scope-${d.id}`} checked={companyLesson[d.id] ?? false} onChange={(e) => setCompanyLesson((s) => ({ ...s, [d.id]: e.target.checked }))} /> Every project in this company
                                    </label>
                                    <p className="muted" style={{ fontSize: 13, margin: 0 }}>{ownerTerm("every-project")?.meaning} {companyLesson[d.id] ? "Tick on: it is kept once for the company." : "Tick off: today's choice, it is kept for this project only."}</p>
                                  </div>
                                )}
                                {!modelEdits[d.id] && <p className="answer-label" id={`answer-label-${d.id}`}>Your answer</p>}
                                <div className={`actions${stacked ? " stacked" : d.kind === "question" ? " wide" : ""}`} role="group" data-shortcut-open aria-labelledby={modelEdits[d.id] ? undefined : `answer-label-${d.id}`} onClickCapture={(e) => {
                                  const target = e.target as HTMLElement | null;
                                  if (target && target.tagName === "BUTTON" && (target as HTMLButtonElement).disabled && d.context?.type === "workflow_change" && !notes[d.id]?.trim()) {
                                    reasonBoxes.current.get(d.id)?.focus();
                                  }
                                }}>
                                  {!modelEdits[d.id] && d.options.map((o, i) => {
                                    // (BOS-2824) A team plan's hire button follows the ticks, so it says how many will be hired.
                                    const shown = d.context?.type === "team_plan" && o === "Hire the ticked ones" ? `Hire the ${(picks[d.id] ?? d.context.hires!.map((_, j) => j)).length} ticked` : o;
                                    const rec = o === eff.option;
                                    // BOS-3849: the reason for the recommended answer, as "Why: …" directly under its button.
                                    const why = rec ? whyUnderRecommended(d, eff.option) : null;
                                    const whyId = `why-${d.id}`;
                                    // BOS-3850: when Leave it for now is recommended, a second line says when Boss Man asks again.
                                    const recAgain = rec ? asksAgainOf(d) : null;
                                    const againId = `again-${d.id}`;
                                    const effect = effects.get(o);
                                    const effectId = `effect-${d.id}-${i}`;
                                    const waitsForNote = noteEmpty && noteFor.includes(o);
                                    // BOS-3906 (WCAG 2.5.3): no aria-label; the spoken name starts with the visible words, then the tag.
                                    const button = (
                                      <button type="button" key={o} className={`btn${rec ? " primary" : ""}`} aria-describedby={[effect ? effectId : waitsForNote ? `note-first-${d.id}` : null, why ? whyId : null, recAgain ? againId : null].filter(Boolean).join(" ") || undefined} disabled={busy === d.id || waitsForNote || (d.context?.type === "workflow_change" && !notes[d.id]?.trim())} title={waitsForNote ? `${NOTE_FIRST}: the box above` : d.context?.type === "workflow_change" && !notes[d.id]?.trim() ? "Type a reason above to Apply or Skip" : undefined} onClick={() => (d.context?.type === "model_change" && o === "Edit" ? setModelEdits((m) => ({ ...m, [d.id]: true })) : o === "Reassign" && d.context?.type === "stale_blocker" && d.context.blockerTicketId ? void openReassign(d) : pressOption(d, o))}>
                                        {shown}
                                        {rec && !stacked && <> {recTag}</>}
                                      </button>
                                    );
                                    return stacked ? (
                                      <div className="answer" key={o}>
                                        {button}
                                        {(effect || rec) && <p className="effect" id={effectId}>{effect}{rec && <> {recTag}</>}</p>}
                                        {why && <p className="rec-why" id={whyId}>{why}</p>}
                                        {why && recAgain && <p className="rec-again" id={againId}>{recAgain}</p>}
                                      </div>
                                    ) : why ? (
                                      <div className="rec-wrap" key={o}>
                                        {button}
                                        <p className="rec-why" id={whyId}>{why}</p>
                                        {recAgain && <p className="rec-again" id={againId}>{recAgain}</p>}
                                      </div>
                                    ) : button;
                                  })}
                                  {d.context?.type === "workflow_change" && !notes[d.id]?.trim() && (
                                    <p className="muted" style={{ fontSize: 13 }}>Type a reason above to Apply or Skip</p>
                                  )}
                                  {!modelEdits[d.id] && noteFor.length > 0 && noteEmpty && (
                                    <p className="muted" id={`note-first-${d.id}`} style={{ fontSize: 13 }}>
                                      {noteKind === "question" ? `Write your question first: "${noteFor.join('" or "')}" can be pressed once the box above has it.` : noteKind === "note" ? `Write a note first: "${noteFor.join('" or "')}" can be pressed once the box above has it.` : `${NOTE_FIRST}: "${noteFor.join('" or "')}" can be pressed once the box above has your output or answer.`}
                                    </p>
                                  )}
                                </div>
                                {/* Otherwise the note keeps its place under the answers. */}
                                {noteFor.length === 0 && noteField}
                                {!modelEdits[d.id] && d.kind === "question" && (
                                  <div className="card-foot">
                                    <button type="button" className="linkish" disabled={busy === d.id} onClick={() => editOwn(d.id, readDraft(draftOwn(d.id)))}>
                                      Write my own answer
                                    </button>
                                  </div>
                                )}
                              </>
                            );
                          })()}
                          </>
                        ) : (
                          <form
                            style={{ display: "flex", flexDirection: "column", gap: 8 }}
                            onSubmit={(e) => {
                              e.preventDefault();
                              sendOwn(d);
                            }}
                          >
                            <div className="field">
                              <label htmlFor={`own-${d.id}`}>Your answer, in your own words. It goes to {d.agentName ?? "the agent"} exactly as you write it.</label>
                              <OwnerMessageBox
                                id={`own-${d.id}`}
                                label="Your answer, in your own words"
                                className="own-answer"
                                rows={5}
                                autoFocus
                                placeholder={d.recommendedOption ?? undefined}
                                value={ownWords[d.id] ?? ""}
                                onChange={(text) => editOwn(d.id, text)}
                                onPaste={(e) => pasteForCard(d, e)}
                                onKeyDown={(e) => {
                                  if (e.key === "Tab" && !e.shiftKey && d.recommendedOption && !ownWords[d.id]) {
                                    e.preventDefault();
                                    editOwn(d.id, d.recommendedOption!);
                                  }
                                }}
                                textareaStyle={{ padding: "8px 12px", border: "1px solid var(--line-strong)", borderRadius: 8, font: "inherit" }}
                                onSendAsFile={(long) => answerAsFile(d, long)}
                                attaching={attaching === d.id || attachingCard(d.id)}
                                error={cardAttachError[d.id] ?? null}
                              >
                                {attachedTo(d.id).length > 0 && <ImagePreviews attached={attachedTo(d.id)} onRemove={(m) => removeForCard(d.id, m)} />}
                              </OwnerMessageBox>
                              {d.recommendedOption && !ownWords[d.id] && (
                                <button type="button" className="use-suggestion" onClick={() => editOwn(d.id, d.recommendedOption!)}>
                                  Use suggestion
                                </button>
                              )}
                            </div>
                            <div className="actions">
                              <AttachFileButton busy={attachingCard(d.id)} disabled={!d.companyId} onFiles={(files) => void uploadForCard(d, files)} />
                              <button type="submit" className="btn primary" disabled={busy === d.id || attachingCard(d.id) || (!ownWords[d.id]?.trim() && !attachedTo(d.id).length) || tooLongToSend(ownWords[d.id] ?? "", attachedTo(d.id))}>
                                Send my answer
                              </button>
                              <button type="button" className="btn" onClick={() => { clearCardAttach(d.id); forgetOwn(d.id); }}>
                                Back to the options
                              </button>
                            </div>
                          </form>
                        )}
                        {x?.ownerWhy && <p className="muted card-foot-note">{x.ownerWhy}</p>}
                        {!asking && ownWords[d.id] === undefined && advice?.state !== "advised" && (
                          <details className="advice">
                            <summary>Not enough detail?</summary>
                            <div className="advice-row">
                              <div className="field">
                                <label htmlFor={`advice-${d.id}`}>What's unclear (optional, one line)</label>
                                <input id={`advice-${d.id}`} type="text" maxLength={500} value={adviceNote[d.id] ?? ""} onChange={(e) => setAdviceNote((n) => ({ ...n, [d.id]: e.target.value }))} />
                              </div>
                              <div className="actions">
                                <button type="button" className="btn" disabled={busy === d.id} onClick={() => void askAdvice(d)}>
                                  Ask the CEO for advice
                                </button>
                              </div>
                            </div>
                          </details>
                        )}
                        {errors[d.id] && (
                          <p className="error" role="alert">
                            {errors[d.id]}
                          </p>
                        )}
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
          {/* (BOS-1497) With cards to answer, the setup checklist comes after them, folded to one line. The alarm is
              asked for only by the top slot (BOS-3136), so this second call never draws it again. */}
          {typeof banner === "function" ? banner(true) : null}
          </>
          )}

          {waitingCards.length > 0 && (
            // (BOS-551) Cards whose ticket is back with an agent: not the owner's to do yet. Folded at the bottom so they never sit beside the cards that are ready.
            // A link to one of these (BOS-1159) opens the fold and marks the card, so it is never hidden behind a closed group.
            <details className="sub" open={waitingCards.some((d) => d.id === linkedId) || undefined}>
              <summary>{figureText("decisions.withTeam", waitingCards.length)}, nothing to do yet</summary>
              <ul>
                {waitingCards.map((d) => (
                  <li key={d.id} id={`decision-${d.id}`} className={d.id === linkedId ? "linked" : undefined} aria-current={d.id === linkedId ? "true" : undefined} style={{ marginBottom: 8 }}>
                    <ProjectLabel d={d} />
                    <TicketRefs about={d.about} />
                    <strong>{plainText(d.question.split("\n")[0] ?? "")}</strong>
                    {d.waiting ? <div className="muted" style={{ fontSize: 13 }}>{d.waiting}</div> : null}
                    {d.staleReason ? <div data-testid="waiting-stale" className="muted" style={{ fontSize: 13, overflowWrap: "anywhere" }}>May be out of date: {d.staleReason}</div> : null}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
      {/* (BOS-809) Outside the empty-queue ternary on purpose: a closed notice (kept steps, the link to
          the newer card) and the settled/withdrawn history must still show when nothing else is open. */}
      {recentNotices.length > 0 && (
        // (BOS-1691) Every card that left the owner's list in the last 2 hours, one line each with who and why, unfolded.
        <section data-testid="left-your-list" style={{ marginTop: 16 }}>
          <h3 style={{ fontSize: 15, margin: "0 0 6px" }}>Left your list recently</h3>
          <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 6 }}>
            {recentNotices.map((n) => (
              <li key={n.id} className="strip stack-narrow strip-cols" style={{ fontSize: 14 }}>
                <RolledTitle text={plainText(n.question.split("\n")[0] ?? "")} /> <span className="muted strip-when">· {atTime(n.notice.at)}</span>
                <div>{n.notice.text}</div>
                {n.notice.newer && <a href={`#/decisions/${n.notice.newer.decisionId}`}>Open the newer card ›</a>}
              </li>
            ))}
          </ul>
        </section>
      )}
      <ClosedGroup notices={shownNotices} advised={advised} />
      {lessonsCompany && <CompanyLessons companyId={lessonsCompany} />}
      <AnsweredList companyId={filter} companies={companies.map((c) => c.id)} linkedId={loaded && linkedId && !decisions.some((d) => d.id === linkedId) ? linkedId : null} />
    </>
  );
}

type AnsweredItem = { id: string; /** (BOS-3513) The card's company, so a take-back can name it per row. */ companyId?: string; question: string; status: "answered" | "withdrawn"; answer: string | null; by: "owner" | "ceo" | "auto" | "withdrawn"; byName: string | null; companyName?: string; note?: string | null; at: string; askedAt?: string; ticket: { id: string; title: string; ref: string | null } | null; kind?: string; outcome?: "merged" | "closed" | "open" | null; state?: string | null };
type CeoWeek = { total: number; byKind: Array<{ kind: string; count: number }> };

/**
 * (BOS-3433) The tag on a card the server numbered (a hands-on card in its do-this-next order). It used to read "Step N"
 * with the meaning only in a hover title, so two unrelated cards read as two halves of one job and touch screens never
 * showed why; the words and the note above the list now say it without a hover.
 */
export function StepTag({ step }: { step: number }) {
  return <span className="tag blue" data-testid="step-tag">Do in order: {step}</span>;
}

export function StepOrderNote() {
  return (
    <p className="muted" data-testid="step-order-note" style={{ margin: "0 0 8px" }}>
      "Do in order" cards are updates, deploys and set-up steps only you can do; take them by their number. They are separate jobs, numbered so that one doesn't undo another.
    </p>
  );
}

/**
 * (BOS-2382) The kinds of card the Answered filter offers, by the key the server sends. (BOS-3433) Named as the open
 * cards' tags name them (KIND).
 */
const ANSWERED_KINDS: Array<[string, string, string]> = [
  ["merge", "Sign-off", "sign-offs"],
  ["plan", "Plan", "plans"],
  ["hire", "Hire", "hires"],
  ["permission", "Permission", "permissions"],
  ["model", "Model", "model changes"],
  ["question", "Question", "questions"],
  ["self_deploy", "Boss Man update", "Boss Man updates"],
  ["deploy", "Production deploy", "production deploys"],
  ["skill", "Skill", "skills"],
  ["engagement", "Engagement", "engagements"],
  ["stale_blocker", "Stale blocker", "stale blockers"],
  ["lesson", "Lesson", "lessons"],
  ["rule_proposal", "Proposed rule", "proposed rules"],
];
const kindPlural = (k: string) => ANSWERED_KINDS.find((x) => x[0] === k)?.[2] ?? k.replace(/_/g, " ") + " cards";
const outcomeText = (i: AnsweredItem) => (i.outcome === "merged" ? "The ticket merged." : i.outcome === "closed" ? "The ticket was closed without a merge." : i.outcome === "open" ? `The ticket is still open${i.state ? ` (${stateWords(i.state)})` : ""}.` : null);

const answeredBy = (i: AnsweredItem) => (i.by === "owner" ? "You" : i.by === "ceo" ? i.byName ?? "The CEO" : i.by === "auto" ? "Automatically" : "Withdrawn by the team");
const answeredWhen = (iso: string) => new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** (BOS-2488) Whole minutes an answered card waited; null for a withdrawn card or when the server sent no asked time. */
export function waitedMinutes(i: AnsweredItem): number | null {
  if (i.status !== "answered" || !i.askedAt) return null;
  const ms = Date.parse(i.at) - Date.parse(i.askedAt);
  return Number.isNaN(ms) ? null : Math.max(0, Math.round(ms / 60_000));
}

/** "3 h": minutes under an hour, hours under two days, then days. */
export function waitText(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 2 * 1440) return `${Math.round(minutes / 60)} h`;
  return `${Math.round(minutes / 1440)} days`;
}

const medianOf = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** (BOS-2488) "N answered · median wait 2 h · slowest: Permission cards (median 9 h)" for the rows shown; null with no answered row. */
export function answeredSummary(rows: AnsweredItem[]): string | null {
  const waits = rows.map((i) => ({ i, w: waitedMinutes(i) })).filter((x): x is { i: AnsweredItem; w: number } => x.w !== null);
  if (!waits.length) return null;
  const parts = [`${waits.length} answered`, `median wait ${waitText(Math.round(medianOf(waits.map((x) => x.w))))}`];
  const byKind = new Map<string, number[]>();
  for (const { i, w } of waits) byKind.set(i.kind ?? "other", [...(byKind.get(i.kind ?? "other") ?? []), w]);
  let slow: { kind: string; m: number } | null = null;
  for (const [kind, ws] of byKind) {
    const m = medianOf(ws);
    if (!slow || m > slow.m) slow = { kind, m };
  }
  if (slow && byKind.size > 1) {
    const label = ANSWERED_KINDS.find((x) => x[0] === slow!.kind)?.[1];
    parts.push(`slowest: ${label ? `${label} cards` : slow.kind.replace(/_/g, " ") + " cards"} (median ${waitText(Math.round(slow.m))})`);
  }
  return parts.join(" · ");
}

/** (BOS-2312) The Answered list as CSV: when, company, ticket, question, answer, note, who answered, minutes waited. */
export function answeredToCsv(rows: AnsweredItem[]): string {
  return buildCsv(
    ["Answered at", "Company", "Ticket", "Question", "Answer", "Note", "Answered by", "Waited (minutes)"],
    rows.map((i) => [i.at, i.companyName ?? "", i.ticket?.ref ?? "", plainText(i.question), i.status === "answered" ? i.answer ?? "" : "(withdrawn)", i.note ?? "", i.by === "owner" ? "owner" : i.by === "ceo" ? i.byName ?? "CEO" : i.by === "auto" ? "automatic" : "withdrawn", String(waitedMinutes(i) ?? "")]),
  );
}

/**
 * (BOS-2187) Past answers, newest first, 50 at a time. Read when the owner opens it, so the page costs nothing until then.
 * A search box narrows it to questions containing the text.
 */
export function AnsweredList({ companyId, companies = [], linkedId }: { companyId?: string | null; /** BOS-3513: every company's id, so a take-back can name one when the list shows all */ companies?: string[]; linkedId?: string | null }) {
  // (BOS-3513) A take-back names the card's own company when the server gives it; otherwise the filter, or the only
  // company the page knows about.
  const takeBackCompany = (i: AnsweredItem) => i.companyId ?? companyId ?? (companies.length === 1 ? companies[0]! : null);
  // (BOS-2326) A #/decisions/<id> link to a closed card (the search box sends these) opens this list on that one
  // card; the "Show all answered" link goes back to #/decisions, which drops it and shows the whole list.
  const pinned = linkedId ?? null;
  const [opened, setOpened] = useState(!!pinned);
  useEffect(() => {
    if (pinned) setOpened(true);
  }, [pinned]);
  const [items, setItems] = useState<AnsweredItem[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [done, setDone] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  // (BOS-3513) Question cards answered by the owner in the last 30 minutes get "Take back this answer".
  const [takeBackable, setTakeBackable] = useState<Set<string>>(new Set());
  const [takingBack, setTakingBack] = useState<Record<string, boolean>>({});
  const [takeBackError, setTakeBackError] = useState<string | null>(null);
  // (BOS-2382) Who answered and what kind of card; the list reaches back 8 weeks.
  const [by, setBy] = useState("");
  const [kind, setKind] = useState("");
  const [ceoWeek, setCeoWeek] = useState<CeoWeek | null>(null);
  const exportCsv = async () => {
    setExporting(true);
    setExportError(null);
    try {
      const all: AnsweredItem[] = [];
      let cursor: string | null = null;
      do {
        const params = new URLSearchParams({ limit: "100" });
        if (cursor) params.set("cursor", cursor);
        if (text.trim()) params.set("q", text.trim());
        if (companyId) params.set("companyId", companyId);
        const r: { items: AnsweredItem[]; next: string | null } = await api(`/api/decisions/answered?${params.toString()}`);
        all.push(...r.items);
        cursor = r.next;
      } while (cursor);
      download(`answered-cards-${new Date().toISOString().slice(0, 10)}.csv`, answeredToCsv(all));
    } catch {
      setExportError("Could not fetch every answered card. Try again.");
    } finally {
      setExporting(false);
    }
  };
  const load = async (cursor: string | null, q: string) => {
    setBusy(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (cursor) params.set("cursor", cursor);
      if (q.trim()) params.set("q", q.trim());
      if (companyId) params.set("companyId", companyId);
      if (pinned) params.set("id", pinned);
      else {
        params.set("weeks", "8");
        if (by) params.set("by", by);
        if (kind) params.set("kind", kind);
      }
      const r = await api<{ items: AnsweredItem[]; next: string | null; ceoWeek?: CeoWeek }>(`/api/decisions/answered?${params.toString()}`);
      if (r.ceoWeek) setCeoWeek(r.ceoWeek);
      setItems((prev) => (cursor ? [...prev, ...r.items] : r.items));
      setNext(r.next);
      setDone(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the answered cards.");
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (!opened) return;
    const t = setTimeout(() => void load(null, text), text ? 300 : 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened, text, companyId, pinned, by, kind]);
  useEffect(() => {
    if (pinned && items.some((i) => i.id === pinned)) document.getElementById(`decision-${pinned}`)?.scrollIntoView?.({ block: "center" });
  }, [pinned, items]);
  // (BOS-3513) Which of the cards shown can still be taken back; read once the list has cards, so opening Answered
  // reads the cards first (the page's other reads rely on that order) and the server checks again when a button is
  // pressed. A filter names one company; with all shown, ask each company the page knows.
  const takeBackKey = items.map((i) => i.id).join(",");
  useEffect(() => {
    if (!opened || !items.length) return;
    let live = true;
    const cids = companyId ? [companyId] : companies;
    void Promise.all(
      cids.map((cid) =>
        api<{ ids: string[] }>(`/api/decisions/can-take-back?companyId=${encodeURIComponent(cid)}`)
          .then((r) => r.ids ?? [])
          .catch(() => [] as string[]),
      ),
    ).then((all) => live && setTakeBackable(new Set(all.flat())));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened, companyId, companies.join(","), takeBackKey]);
  const takeBack = async (i: AnsweredItem) => {
    if (!window.confirm(`Take back your answer "${i.answer ?? ""}" on "${plainText(i.question.split("\n")[0] ?? "")}"? The card goes back on your list unanswered, and the agent that asked is told to treat the answer as not given. It may already have acted on your answer.`)) return;
    setTakingBack((t) => ({ ...t, [i.id]: true }));
    setTakeBackError(null);
    try {
      const cid = takeBackCompany(i);
      if (!cid) throw new Error("Open one company's Decisions page first, then press the button again.");
      await api(`/api/decisions/${i.id}/take-back`, { method: "POST", body: { companyId: cid } });
      setTakeBackable((s) => {
        const n = new Set(s);
        n.delete(i.id);
        return n;
      });
      setItems((prev) => prev.filter((x) => x.id !== i.id));
    } catch (e) {
      setTakeBackError(e instanceof Error ? e.message : "The answer could not be taken back.");
    } finally {
      setTakingBack((t) => ({ ...t, [i.id]: false }));
    }
  };
  return (
    <details data-testid="answered-list" style={{ marginTop: 16 }} open={opened} onToggle={(e) => setOpened((e.currentTarget as HTMLDetailsElement).open)}>
      <summary style={{ fontSize: 15, fontWeight: 600, cursor: "pointer" }}>Answered</summary>
      <div style={{ marginTop: 8 }}>
        {pinned ? (
          <p className="muted" style={{ marginBottom: 8 }}>
            Showing the card you opened. <a href="#/decisions">Show all answered</a>
          </p>
        ) : (
          <>
            {ceoWeek && ceoWeek.total > 0 && (
              <p data-testid="ceo-week" style={{ margin: "0 0 8px" }}>
                This week the CEO answered {ceoWeek.total} {ceoWeek.total === 1 ? "card" : "cards"} for you: {ceoWeek.byKind.map((k) => `${k.count} ${k.count === 1 ? kindPlural(k.kind).replace(/s$/, "") : kindPlural(k.kind)}`).join(", ")}.{" "}
                <a href="#/decisions" onClick={() => { setBy("ceo"); setKind(""); }}>Show them</a>
              </p>
            )}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
              <label className="muted">
                Who answered{" "}
                <select aria-label="Who answered" value={by} onChange={(e) => setBy(e.target.value)}>
                  <option value="">Everyone</option>
                  <option value="owner">You</option>
                  <option value="ceo">The CEO</option>
                  <option value="auto">Automatic</option>
                  <option value="withdrawn">Withdrawn</option>
                </select>
              </label>
              <label className="muted">
                Kind{" "}
                <select aria-label="Kind" value={kind} onChange={(e) => setKind(e.target.value)}>
                  <option value="">All kinds</option>
                  {ANSWERED_KINDS.map(([k, label]) => (
                    <option key={k} value={k}>{label}</option>
                  ))}
                </select>
              </label>
            </div>
            <input type="search" aria-label="Search answered cards" placeholder="Search the questions" value={text} onChange={(e) => setText(e.target.value)} style={{ maxWidth: 320, marginBottom: 8 }} />{" "}
            <button type="button" className="btn small" disabled={exporting || (done && items.length === 0)} onClick={() => void exportCsv()}>
              {exporting ? "Preparing…" : "Download CSV"}
            </button>
            {exportError && <p role="alert" className="muted">{exportError}</p>}
          </>
        )}
        {error && (
          <LoadError what="answered cards" message={error} onRetry={() => void load(null, text)} />
        )}
        {!pinned && answeredSummary(items) && <p data-testid="answered-summary" style={{ margin: "0 0 8px" }}>{answeredSummary(items)}</p>}
        {done && items.length === 0 && !error && <p className="muted">{pinned ? "That card is not among the answered cards." : text.trim() ? "No answered card matches that." : "No card has been answered yet."}</p>}
        <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: 6 }}>
          {items.map((i) => (
            <AnsweredRow key={i.id} item={i} pinned={i.id === pinned} canTakeBack={takeBackable.has(i.id)} takingBack={!!takingBack[i.id]} onTakeBack={() => void takeBack(i)} />
          ))}
        </ul>
        {takeBackError && <p role="alert" className="muted" data-testid="take-back-error">{takeBackError}</p>}
        {busy && <Loader label="Loading answered cards" size={16} />}
        {next && !busy && (
          <button type="button" className="btn" onClick={() => void load(next, text)}>
            Show older
          </button>
        )}
      </div>
    </details>
  );
}

/**
 * (BOS-3513) One row of the Answered list. A question card the owner answered in the last 30 minutes shows "Take back
 * this answer" (with one confirm); the rest show the answer and who gave it. Exported so the render test can mount it
 * with the real styles.css and measure that the button and its note sit inside the row at every device width.
 */
export function AnsweredRow({ item: i, pinned, canTakeBack, takingBack, onTakeBack }: { item: AnsweredItem; pinned?: boolean; canTakeBack?: boolean; takingBack?: boolean; onTakeBack?: () => void }) {
  return (
    <li id={`decision-${i.id}`} className={`strip stack-narrow strip-cols${pinned ? " linked" : ""}`} aria-current={pinned ? "true" : undefined} style={{ fontSize: 14 }} data-answered-row>
      <RolledTitle text={plainText(i.question)} />
      <div>
        {i.status === "answered" ? (
          <>
            <strong>{i.answer ?? "Answered"}</strong> · {answeredBy(i)}
          </>
        ) : (
          <span className="muted">{answeredBy(i)}</span>
        )}{" "}
        <span className="muted">· {answeredWhen(i.at)}</span>
        {waitedMinutes(i) !== null && <span className="muted" data-testid="answered-wait"> · answered after {waitText(waitedMinutes(i)!)}</span>}
      </div>
      {i.by === "ceo" && i.note && <div className="muted" data-testid="ceo-reason">Reason: {i.note}</div>}
      {i.ticket && (
        <div>
          <a href={`#/tickets/${i.ticket.id}`} title={i.ticket.title}>
            {i.ticket.ref ? <strong>{i.ticket.ref}</strong> : null} {i.ticket.title}
          </a>
          {i.by === "ceo" && outcomeText(i) && <span className="muted" data-testid="ceo-outcome"> · {outcomeText(i)}</span>}
        </div>
      )}
      {i.by === "owner" && canTakeBack && (
        <div data-take-back>
          <button type="button" className="btn small" disabled={!!takingBack} onClick={() => onTakeBack?.()} data-testid={`take-back-${i.id}`}>
            {takingBack ? "Taking it back…" : "Take back this answer"}
          </button>
          <span className="muted"> Only for 30 minutes after you answered.</span>
        </div>
      )}
    </li>
  );
}

/**
 * (BOS-1935) A "Left your list recently" card's question, rolled up to its first 3 lines with an ellipsis. "Show more"
 * appears only when the text really is cut (measured, so it follows the screen width), and expands this one card.
 */
function RolledTitle({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const [cut, setCut] = useState(false);
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    const measure = () => setCut(el.scrollHeight > el.clientHeight + 1);
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [text, open]);
  return (
    <span className="strip-title rolled-wrap">
      <strong ref={ref} className={`rolled-text${open ? " open" : ""}`}>{text}</strong>
      {(cut || open) && (
        <button type="button" className="link-btn rolled-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </span>
  );
}

/**
 * BOS-3075: one row of "Being handled by the team". The card's own text is written to the CEO or the Scrum Master
 * ("Boss Man has told the owner. The owner's fix: …") and was shown cut at 300 characters. A row now shows the
 * alert's owner line when it has one; otherwise only what the matter is (the first sentence, so it ends at a
 * sentence end) and that the owner need not act. A first sentence that itself speaks of the owner is not shown.
 * Who holds it and since when is the muted text after it.
 */
export function teamAlertNeedsOwner(a: Pick<TeamAlert, "ownerLine">): boolean {
  const line = a.ownerLine?.replace(/\s+/g, " ").trim();
  if (!line) return false;
  if (/nothing (for|to do for) you|you (need|have) (not|nothing)|no action/i.test(line)) return false;
  return /\buntil you\b|\byou (should|must|need to|can|open|click|press)\b|\bplease\b/i.test(line);
}

export function teamAlertLine(a: Pick<TeamAlert, "question" | "ownerLine">): string {
  if (a.ownerLine?.trim()) return a.ownerLine.trim();
  const first = plainText(a.question).replace(/\s+/g, " ").trim();
  const sentence = first.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? first;
  const matter = !sentence || /\bowner\b/i.test(sentence) ? "Boss Man raised a matter for the team." : sentence;
  return `${matter} Nothing for you to do yet.`;
}

/**
 * The one line a closed card shows while folded: the card's own title (its first sentence) and the day it closed.
 * BOS-2783: it used to show the newer card's label, or "Main has moved to" the live commit, so after a day of update
 * cards every line read like a new one and the owner couldn't find the card whose steps they had been following.
 * The tag and "covered by a newer card ›" beside it say why it closed; the notice inside says the rest.
 */
export function closedLineFor(n: Pick<ClosedNoticeCard, "question" | "notice">): string {
  const head = plainText(n.question.split("\n")[0] ?? "");
  const own = (/^.*?[.?!](?=\s|$)/.exec(head)?.[0] ?? head).replace(/\.$/, "");
  const day = new Date(n.notice.at).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  return `${own} (closed ${day})`;
}

/**
 * (BOS-809) Everything on the queue that is done with: cards Boss Man closed by itself (a newer update
 * covers them, BOS-739) and cards the team settled or withdrew in the last 30 days. One collapsed
 * "Closed (N)" fold at the bottom, one line each, so the open cards come first and the whole screen is
 * not taken by the steps of cards that need nothing. A line opens to show its kept steps (read-only).
 * These are not counted in "N decisions waiting".
 */
function ClosedGroup({ notices, advised }: { notices: ClosedNoticeCard[]; advised: AdvisedDecision[] }) {
  const count = notices.length + advised.length;
  if (!count) return null;
  return (
    <details className="sub closed-covers" style={{ marginTop: 16 }}>
      <summary>Closed in the last 30 days ({count})</summary>
      <ul style={{ listStyle: "none", padding: 0, margin: "8px 0 0", display: "flex", flexDirection: "column", gap: 6 }}>
        {advised.map((a) => {
          // (BOS-1236) Each line starts with what happened. A replaced plan names and links the newer card from the
          // structured fields BOS-1219 stores, never from the sentence; with no author it still links by id.
          const newer = a.withdrawn?.newer;
          const verb = newer || a.advice?.state === "reissued" ? "Replaced" : a.withdrawn ? "Withdrawn" : a.settled ? (/^allow/i.test(a.settled.answer) ? "Allowed" : /^deny/i.test(a.settled.answer) ? "Denied" : "Answered") : "Handled";
          const newerClosed = newer ? advised.some((o) => o.id === newer.id) : false;
          return (
          <li key={a.id} id={`closed-${a.id}`} data-closed-card>
            <details>
              <summary className={`covered-line${newer ? " wraps" : ""}`}>
                <span className="tag grey">{verb}</span> {plainText(a.question.split("\n")[0] ?? "")}{" "}
                <span className="muted">
                  ·{" "}
                  {newer
                    ? newer.author ? `by a newer plan from ${newer.author} at ${atTime(newer.at)}` : `Replaced by a newer plan (${atTime(newer.at)})`
                    : a.withdrawn
                      ? `withdrawn by ${a.withdrawn.by}`
                      : a.settled
                        ? `${settledWord(a.settled.answer)} by ${a.settled.by}`
                        : a.advice?.state === "reissued"
                          ? "replaced by a clearer decision"
                          : "handled by the CEO"}
                </span>
                {newer && (
                  <>
                    {" "}
                    <a
                      href={newerClosed ? `#/decisions` : `#/decisions/${newer.id}`}
                      onClick={newerClosed ? (e) => {
                        // The newer card is closed too: open its line instead of a card that is gone.
                        e.preventDefault();
                        const li = document.getElementById(`closed-${newer.id}`);
                        li?.querySelector("details")?.setAttribute("open", "");
                        li?.scrollIntoView?.({ block: "center" });
                      } : undefined}
                    >
                      Open the newer card ›
                    </a>
                  </>
                )}
              </summary>
              <div className="closed-body" style={{ padding: "8px 0 0 12px", fontSize: 14 }}>
                <TicketRefs about={a.about} />
                {a.withdrawn ? (
                  <p style={{ margin: "4px 0 0" }}>{a.withdrawn.note}{a.withdrawn.notice ? ` (${a.withdrawn.notice})` : ""}</p>
                ) : a.settled ? (
                  <p style={{ margin: "4px 0 0" }}>{a.settled.note ?? "no reason given"}</p>
                ) : (
                  <p style={{ margin: "4px 0 0" }}>{a.advice?.summary ?? "done"}</p>
                )}
                {a.settled?.command && (
                  <pre className="muted">
                    <code>{a.settled.command}</code>
                  </pre>
                )}
                {a.advice?.replacedBy && (
                  <p style={{ margin: "4px 0 0" }}>
                    <a href="#/decisions">See the new one in the list</a>
                  </p>
                )}
              </div>
            </details>
          </li>
          );
        })}
        {notices.map((n) => {
          // A hand-apply card keeps its steps as `handSteps`; a hand-apply to-do as `steps` (BOS-739).
          const steps = n.context.handSteps?.length ? n.context.handSteps : n.context.steps;
          const afterSteps = n.context.type === "owner_setup" && steps ? ownerSetupQuestionParts(n.question, steps).afterSteps : [];
          const label = closedLineFor(n);
          return (
            <li key={n.id} data-closed-card>
              <details>
                <summary className="covered-line">
                  <span className="tag grey">{n.notice.newer ? "Replaced" : "Closed"}</span> {label}
                  {n.notice.newer && <span className="muted"> · covered by a newer card ›</span>}
                </summary>
                <div className="closed-body" style={{ padding: "8px 0 0 12px", fontSize: 14 }}>
                  <p style={{ margin: "0 0 4px" }}>{n.notice.text}</p>
                  {n.notice.newer && (
                    <p style={{ margin: "0 0 4px" }}>
                      <a href={`#/decisions/${n.notice.newer.decisionId}`}>Follow the newer card: {n.notice.newer.label}</a>
                    </p>
                  )}
                  {steps?.length ? (
                    <details>
                      <summary className="muted">These steps are kept to read; there is nothing to press.</summary>
                      <ol data-steps style={{ paddingLeft: 20, fontSize: 14 }}>
                        {steps.map((s, i) => (
                          <li key={i}><StepText text={s} companyId={n.companyId} /></li>
                        ))}
                      </ol>
                      {afterSteps.length > 0 && (
                        <div data-owner-setup-after-steps style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                          {afterSteps.map((p, i) => (
                            <p key={i} style={{ whiteSpace: "pre-wrap", margin: 0, overflowWrap: "anywhere" }}><Linked text={p} companyId={n.companyId} /></p>
                          ))}
                        </div>
                      )}
                      {n.context.check && (
                        <p className="muted" style={{ fontSize: 13 }}>
                          How to check it worked: <StepText text={n.context.check} companyId={n.companyId} />
                        </p>
                      )}
                    </details>
                  ) : null}
                </div>
              </details>
            </li>
          );
        })}
      </ul>
    </details>
  );
}
