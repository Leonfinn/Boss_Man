// BOS-2962 criterion 2: the open after-merge criteria in "Merged, watching" on 28 Nov 2026 that the BOS-2934 back-fill
// left with no end, word for word (Brains' list, wiki engineering/architecture/bos-2962-lane-criteria-watches-with-no-end-28-nov),
// run through the code's own rule. Each row pins what buildWatchSweep does with it: "event" or "blind" gets the 7-day end,
// a warning and its "not observed" line; "duration" (a named length, null from endlessKind) keeps its assignee's report;
// "self-read" names a fact or page clause Boss Man reads itself. Brains' page flagged rows whose length wording could
// go either way; the expected values below are what the code does, checked one by one, not what the page assumed.
import { describe, expect, it } from "vitest";
import { factClauses, pageClauses } from "@boss-man/shared";
import { endlessKind } from "../src/services/event-check-end.js";

const AM = " (checked after merge; don't fail the review on it)";
const GATE = "Usability gate: it delivers its value in real use without the owner on hand: day 1, after routine updates and restarts, and a week on. A step the owner must repeat routinely, or a feature that only works while someone watches it, fails.";
const RELEASE = "The release publishes a runner image with the browser add-ons beside the plain one, signed like the others (images job passes on amd64 and arm64)";
const WEEKLY = "The first scheduled weekly release after merge either goes out with docs matching it (README, website and GitHub page show the right stage and What's new) or is refused with a clear reason, checked on GitHub's public pages and the live website";

type Row = [key: string, createdAt: string, text: string];

const UNMATCHED: Row[] = [
  ["BOS-2783#5", "2026-11-27T09:22:56.975Z", "On the next real hand-applied update, the card stays until the deployer copy and runner rebuild are confirmed by host facts" + AM],
  ["BOS-2937#1", "2026-11-28T12:36:14.139Z", RELEASE],
  ["BOS-2937#2", "2026-11-28T12:36:14.139Z", "The ticket reports, from that Release run, the add-ons image size and build minutes for amd64 and arm64, next to the plain runner image, and says whether the extra build time or size needs action."],
  ["BOS-2935#2", "2026-11-28T12:12:14.967Z", RELEASE + AM],
  ["BOS-2758#3", "2026-11-26T18:58:13.401Z", "On the live server, the next shell-test flake on an unrelated branch is re-run and the ticket lands without anyone moving it back by hand" + AM],
  ["BOS-2934#7", "2026-11-28T10:59:00.018Z", 'Within 48 h of go-live, the "watching" count on the live board is lower than the 28 Nov 11:00 UTC count and is not rising day on day (read from the board, fact: board counts)' + AM],
  ["BOS-1226#9", "2026-11-11T23:43:27.081Z", "Alias flip under a running request loop: failed requests counted and within the staging budget (test 16)." + AM],
  ["BOS-2666#7", "2026-11-26T10:18:21.878Z", WEEKLY + AM],
  ["BOS-2722#1", "2026-11-26T15:53:59.490Z", WEEKLY + AM],
  ["BOS-2787#2", "2026-11-27T10:20:50.095Z", "A failed install test publishes as failed for that release, never as a pass; a failed or not-set-up publish leaves the old page and marks the release notes (the alert to the Release Manager is BOS-2795)" + AM],
  ["BOS-2889#3", "2026-11-27T21:14:11.129Z", "Once merged, the next update card for this server is the normal phone-approvable Deploy card, not a by-hand one" + AM],
  ["BOS-2922#3", "2026-11-28T10:33:23.294Z", "After the owner's next Build and update runners, `awk --version` on a runner reports GNU Awk" + AM],
  ["BOS-2926#4", "2026-11-28T10:33:57.601Z", "On the live host, the count of unused volumes falls after go-live and does not grow over the following 3 days." + AM],
  ["BOS-2924#4", "2026-11-28T10:33:57.549Z", "On the live host, docker system df shows build cache well below 91 GB after the first rebuild, and not growing over the following 3 days." + AM],
  ["BOS-2571#5", "2026-11-25T08:02:48.538Z", "After go-live: the next cancelled or replaced server update shows the right word in Recent updates, and no row stays Waiting with no live wait on the panel." + AM],
  ["BOS-2680#4", "2026-11-26T11:52:04.527Z", "On the next host report after go-live, the This host panel names the real container and stack, or shows no runner fault" + AM],
  ["BOS-2655#5", "2026-11-26T09:53:54.939Z", "Live: the next answered card on a reassigned ticket wakes only its current assignee (seen in runs history)" + AM],
  ["BOS-2213#1", "2026-11-22T02:00:52.658Z", "The cause is named with evidence from the gate log or a reproduction" + AM],
  ["BOS-2747#3", "2026-11-26T17:48:52.293Z", "After the next self-deploy card is raised on the live server, it reaches the owner's queue without a held-back (failed step check) card for the CEO" + AM],
  ["BOS-2686#6", "2026-11-26T12:05:10.336Z", "After the next go-live, no feature whose delivery tickets are all live stays In progress on the portal (Florence's 48 h pass finds none to fix)" + AM],
  ["BOS-2721#4", "2026-11-26T15:32:39.522Z", "On the next live host warning, the CEO acts on the alert without the owner prompting, and the panel wording matches what happened" + AM],
  ["BOS-2780#3", "2026-11-27T08:01:38.296Z", "Over the next overnight lane after go-live, no lane ticket sits Ready over 30 minutes while its agent holds a slot on a finished ticket" + AM],
  ["BOS-2459#7", "2026-11-24T07:54:10.008Z", "On the live server, after the next runner restart, Settings → Runner → Connection lists that gap with its length" + AM],
  ["BOS-2505#5", "2026-11-24T13:26:06.954Z", "Once live, on the next queue of 3+ tickets, the banner's time is within 15 minutes of the real last landing; result posted on the ticket" + AM],
  ["BOS-2116#5", "2026-11-20T16:14:41.709Z", "In the first week live, count CEO duplicate tickets and stale-advice cock-ups against 15-20 Nov and post the figures on the ticket" + AM],
  ["BOS-2309#4", "2026-11-23T07:41:57.905Z", "In the week after go-live, the background lane has no duplicate runs on one ticket and no run holding a slot on a done ticket for more than 10 minutes (check runs history)" + AM],
  ["BOS-2631#6", "2026-11-25T20:39:53.539Z", "Checked through an engagement with HolidayHours: its CEO can give the three skills to an agent there" + AM],
  ["BOS-2929#1", "2026-11-28T10:35:11.329Z", "Each linked address answers 200 on the live website once republished" + AM],
  ["BOS-2661#1", "2026-11-26T10:08:05.059Z", "From 26 Nov 10:00 to 29 Nov 10:00 UTC, no GitHub run fails on a guard, compose or shell test that the queued quick check passed on the same commit. Each red in the window is listed with its verdict, and any miss has a fix ticket named"],
  ["BOS-2820#4", "2026-11-27T11:53:00.906Z", "Usability: on a staging or throwaway install, a first task in a no-repo project ends with a wiki page the owner can open from the task, and the review names it (checked after merge on staging if no runner is available before)" + AM],
  ["BOS-2774#1", "2026-11-27T03:10:44.573Z", "after the next go-live, no feature whose delivery tickets are all live stays In progress on the portal (48 h)"],
  ["BOS-2723#1", "2026-11-26T15:54:02.248Z", "On the live panel, the runner-app-co warning (or whatever is current) shows all three lines with the right ticket" + AM],
  ["BOS-2141#5", "2026-11-21T10:56:18.783Z", "In the first week after go-live, no merged ticket stays Blocked more than 3 hours past its blocked-until time without the Scrum Master or its assignee being woken (checked from the watchdog log)" + AM],
  ["BOS-2125#3", "2026-11-20T17:35:58.615Z", "After go-live, the next bossman-ci failure shows an actor that is not the owner, or the owner confirms no email" + AM],
  ["BOS-2264#4", "2026-11-22T19:32:34.983Z", "After go-live, a background developer's run reports its assigned skill as loaded, or the skills list shows the warning" + AM],
  ["BOS-2453#3", "2026-11-24T06:47:31.896Z", "The next chance failure on a Background-lane merge is re-run within 15 minutes and lands without anyone stepping in" + AM],
  ["BOS-2670#4", "2026-11-26T11:37:45.036Z", "On the live Funding page, a weekly-limit stop on a Claude account no longer removes any other limit line that the account's latest real Claude report carried" + AM],
  ["BOS-2776#1", "2026-11-27T07:05:46.962Z", "Once Docker Hub publishing is switched on, an install from Docker Hub with the same digests works"],
  ["BOS-2675#1", "2026-11-26T10:07:28.895Z", "The first scheduled run after merge produces a beta pre-release (or a correct skip with its reason), checked on GitHub's public release and run pages"],
];

const DURATION: Row[] = [
  ["BOS-2913#2", "2026-11-28T08:45:59.235Z", "Usability gate: Penpot and the portal deliver their value in real use without the owner on hand: day 1, after routine updates and restarts, and a week on. A step the owner must repeat routinely fails." + AM],
  ["BOS-2696#1", "2026-11-26T13:17:59.589Z", "In the 7 days after go-live, no owner card asks to re-run a merge after a git host push or fetch failure (checked after merge)" + AM],
  ["BOS-2878#1", "2026-11-27T19:16:22.564Z", "Over the next 24 hours live, no quick check fails on the time limit after all its steps passed (check_jobs reasons)"],
  ["BOS-2360#5", "2026-11-23T15:26:33.861Z", "A week after going live: landings per hour from merge_line_records are higher than the week before, reported on the ticket." + AM],
  ["BOS-2769#1", "2026-11-27T00:54:39.305Z", GATE + AM],
  ["BOS-2705#6", "2026-11-26T13:24:49.672Z", GATE + AM],
  ["BOS-2631#5", "2026-11-25T20:39:53.539Z", "Usability walk-through: on day 1 a new company's PM uses the skills with no owner step; after routine updates the skills are still there; a week on, and with the owner away, nothing has to be repeated by hand" + AM],
  ["BOS-2920#1", "2026-11-28T10:13:56.846Z", "On the live host, This host shows Docker image and build-cache sizes within a day of going live, matching docker system df on the host."],
  ["BOS-2723#2", "2026-11-26T15:54:02.248Z", GATE],
  ["BOS-2881#1", "2026-11-27T20:58:52.029Z", "For 24 hours live, no ticket sits in In progress with only its own quick check or CI-before-review pending and no run (board read)"],
  ["BOS-2715#1", "2026-11-26T14:04:05.649Z", "On the live server, in the 48 hours after go-live, no ticket is flagged 'in progress with no run' while its quick check is queued or running"],
  ["BOS-2659#1", "2026-11-26T10:07:28.895Z", "Over the next 3 days, no GitHub run fails on a guard, compose or shell test that the queued quick check passed (GitHub failed-runs list)" + AM],
  ["BOS-2587#1", "2026-11-25T10:31:32.359Z", 'A week after go-live, no owner report of a page stuck on "Checking…" that a reload fixes'],
  ["BOS-2585#1", "2026-11-25T10:30:22.540Z", "A week after go-live, no CEO permission card has a command that sets its own shell variable"],
];

/** What buildWatchSweep does with one criterion (see the header). */
function outcome([, createdAt, text]: Row): string {
  if (factClauses(text).length || pageClauses(text).length) return "self-read";
  return endlessKind(text, new Date(createdAt)) ?? "duration";
}

const classify = (rows: Row[]) => Object.fromEntries(rows.map((r) => [r[0], outcome(r)]));

describe("BOS-2962: the 28 Nov lane's endless watch wordings", () => {
  // Brains flagged BOS-2926/2924 ("over the following 3 days"), 2934 ("within 48 h"), 2116/2141 ("first week"), 2309
  // ("the week after go-live"), 2661 (a fixed date window) and 2686/2774 ("48 h pass", "(48 h)"): none is a named length
  // to longWatchPhrase, so each gets the 7-day end. That end is never shorter than the length the text names, so the
  // assignee keeps the whole window. No row comes out runner-blind or as a fact or page clause, so none is left without
  // an end.
  it("gives every unmatched wording an end, whatever its wording", () => {
    expect(classify(UNMATCHED)).toEqual(Object.fromEntries(UNMATCHED.map((r) => [r[0], "event"])));
  });

  it("leaves the named-length watches to their assignee's report", () => {
    expect(classify(DURATION)).toEqual(Object.fromEntries(DURATION.map((r) => [r[0], "duration"])));
  });
});
