// @vitest-environment jsdom
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TrialLines } from "../src/pages/settings/System";
import { updateStatus, type SelfDeployView } from "../src/pages/settings/updates";

// BOS-3079: render the whole status box (its sentence, its next line and the trial/hold lines below it) for the four
// states the ticket names, and check each gives one instruction. Fails on the old wording: "Try again once" beside a
// hold that says to wait, a blue Try again under it, and "you don't need to do anything" beside "Press Build and
// update runners".

const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const iso = (min: number) => new Date(NOW + min * 60_000).toISOString();

afterEach(cleanup);

const base = (over: Partial<SelfDeployView> = {}): SelfDeployView => ({
  enabled: true,
  pending: false,
  status: null,
  available: { tip: "aaaaaaa1", deployed: "aaaaaaa1", checkedAt: iso(-3) },
  deployer: { reportedAt: iso(-1), late: false },
  ...over,
});
const offered = (over: Partial<SelfDeployView> = {}) => base({ available: { tip: "bbbbbbb2", deployed: "aaaaaaa1", checkedAt: iso(-3), commits: [{ sha: "x", subject: 'Merge "A change" (00000000-0000-4000-8000-000000000001)' }] }, ...over });
const st = (over: Partial<NonNullable<SelfDeployView["status"]>>) => ({ result: "deployed", message: "", target: "server", to_commit: "aaaaaaa1", ended: iso(-60), started: iso(-65), ...over });
const held = (over: Partial<NonNullable<SelfDeployView["failureHolds"]>[number]> = {}) => ({ subject: "server_deploy" as const, commit: "aaaaaaa1", since: iso(-30), failedAt: iso(-30), releaseBy: iso(90), outcome: null, notNow: true, words: "Held: the last server update (to aaaaaaaa) failed at {{at}}. Basil is looking into it. Trying again now may fail the same way, so wait until we tell you a retry is safe.", ...over });

/** The whole status box as System.tsx lays it out: the box's own lines, then TrialLines (the hold and trial lines). */
function Box({ view }: { view: SelfDeployView }) {
  const s = updateStatus(view, null, null, NOW);
  return (
    <div data-testid="update-status" data-state={s.tag}>
      <p data-testid="say">{s.say}</p>
      {s.more && <p data-testid="more">{s.more}</p>}
      {s.next && <p data-testid="next">{s.next}</p>}
      {s.primary && <button data-testid="update-main" className={s.primary.blue ? "primary" : ""}>{s.primary.label}</button>}
      <TrialLines trial={view.trial ?? null} now={NOW} failureHolds={view.failureHolds ?? []} runnerUpdate={view.runnerUpdate ?? null} />
    </div>
  );
}

describe("BOS-3079: the Updates status box gives one instruction per state", () => {
  it("1. failed with a hold: waits, no 'Try again once', no blue Try again", () => {
    render(<Box view={offered({ status: st({ result: "rolled_back", message: "Rolled back to abc12345: the smoke test failed" }), failureHolds: [held()] })} />);
    const box = screen.getByTestId("update-status").textContent ?? "";
    expect(screen.getByTestId("update-status").dataset.state).toBe("Update failed");
    expect(box).not.toContain("Try again once");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByTestId("failure-hold").textContent).toContain("wait until we tell you a retry is safe");
    // The advice is said once in the box: the next line does not add a second "wait" sentence past the hold's own.
    expect(screen.getByTestId("next").textContent).toMatch(/^Wait for now/);
  });

  it("2. update ready with a hold: no blue Review and deploy; the hold's advice shows", () => {
    render(<Box view={offered({ failureHolds: [held()] })} />);
    expect(screen.getByTestId("update-status").dataset.state).toBe("Update ready");
    expect(screen.queryByTestId("update-main")).toBeNull();
    expect(screen.getByTestId("failure-hold").textContent).toContain("wait until we tell you a retry is safe");
  });

  it("3. runner failure with two holds: both say why, the advice 'wait' is said once", () => {
    const s = held();
    const r = held({ subject: "runner_update", words: "Held: the last runner update (built from bbbbbbbb) failed at {{at}}. Dougal is looking into it. Trying again now may fail the same way, so wait until we tell you a retry is safe." });
    render(<TrialLines now={NOW} failureHolds={[s, r]} />);
    expect(screen.getAllByTestId("failure-hold")).toHaveLength(2);
    const advice = screen.getByTestId("failure-hold-advice").textContent ?? "";
    expect(advice).toContain("Wait until we tell you a retry is safe");
    // Each hold's own line no longer repeats the advice.
    for (const line of screen.getAllByTestId("failure-hold")) expect(line.textContent).not.toContain("wait until we tell you a retry is safe");
  });

  it("4. in trial: says you don't need to do anything, the press is offered with the card as the other way, never instructed", () => {
    render(<Box view={offered({ trial: { endsAt: iso(14), seconds: 900 }, runnerUpdate: { state: "needed", words: "x", tickets: ["BOS-1"] } })} />);
    const box = screen.getByTestId("update-status").textContent ?? "";
    expect(box).toContain("You don't need to do anything.");
    const trial = screen.getByTestId("runner-trial").textContent ?? "";
    // BOS-3240: says whether a runner update is needed, never "if its build changed how the runners work".
    expect(trial).toContain("Runner update needed: BOS-1.");
    expect(trial).toContain("or Boss Man raises a card for it then");
    expect(trial).not.toMatch(/\bif\b|optional/i);
    // No "Press Build and update runners" as an instruction, and no clock time repeated in the trial line.
    expect(trial).not.toMatch(/^\s*Press Build/);
    expect(trial).not.toMatch(/\d{1,2}[:.]\d{2}/);
    // BOS-3090: "Boss Man watches…" is said once in the whole box (in its own sentence), never again in the trial line.
    expect((box.match(/Boss Man watches/g) ?? []).length).toBe(1);
    expect(trial).not.toContain("Boss Man watches");
  });
});

// BOS-3090: the hold's failure time is shown in the browser's own zone, in the same form the rest of the box uses.
// The server sends the instant (`failedAt`) and words without a clock; this renders the hold line with TZ set to two
// zones that are not UTC and checks the box shows the hour in each, so the old server-zone format fails.
describe("BOS-3090: the hold time is the browser's, in the box's own format", () => {
  const realTz = process.env.TZ;
  afterEach(() => {
    cleanup();
    if (realTz === undefined) delete process.env.TZ;
    else process.env.TZ = realTz;
  });
  // 2026-12-01T03:05:00Z is 22:05 on 30 Nov in New York (UTC-5) and 12:05 on 1 Dec in Tokyo (UTC+9).
  const words = "Held: the last server update (to aaaaaaaa) failed at {{at}}. Basil is looking into it. Trying again now may fail the same way, so wait until we tell you a retry is safe.";
  const hold = { subject: "server_deploy" as const, commit: "aaaaaaa1", since: "2026-12-01T03:05:00.000Z", failedAt: "2026-12-01T03:05:00.000Z", releaseBy: "2026-12-02T03:05:00.000Z", outcome: null, notNow: true, words };

  for (const tz of ["America/New_York", "Asia/Tokyo"]) {
    it(`shows the failure time in ${tz}, in the box's local form`, () => {
      process.env.TZ = tz;
      // Guard: the zone really changed, so this would catch the old server-zone time ("03:05" or "17:57" style).
      expect(new Date("2026-12-01T03:05:00Z").getTimezoneOffset()).not.toBe(0);
      render(<Box view={offered({ status: st({ result: "rolled_back", message: "Rolled back to abc12345: the smoke test failed" }), failureHolds: [hold] })} />);
      const line = screen.getByTestId("failure-hold").textContent ?? "";
      // The same formatter as the rest of the page ("when"), so the hold time is not "17:57" or "03:05" 24-hour with no zone.
      expect(line).toContain(`failed at ${new Date(hold.failedAt).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}`);
      // No server-zone stamp, and no clock left behind beside the local one.
      expect(line).not.toContain("UTC");
      expect(line.match(/\d{1,2}[:.]\d{2}/g)).toHaveLength(1);
    });
  }

  it("an older server (no failedAt) leaves its own words as they are", () => {
    const h = { subject: "server_deploy", words: "Held: the last server update failed at 29 Nov, 17:57 UTC. Trying again now may fail the same way, so wait until we tell you a retry is safe." };
    render(<TrialLines now={NOW} failureHolds={[h]} />);
    expect(screen.getByTestId("failure-hold").textContent).toContain("failed at 29 Nov, 17:57 UTC");
  });
});

// BOS-3079 proof: when $BOSSMAN_SCRATCH is set, write each of the four states as standalone HTML (the real box, the real
// styles) so a screenshot can be taken with headless Chromium at the owner's widths. Nothing is written in CI.
describe("BOS-3079: the four states as standalone HTML for screenshots", () => {
  const states: { name: string; view: SelfDeployView }[] = [
    { name: "1-failed-held", view: offered({ status: st({ result: "rolled_back", message: "Rolled back to abc12345: the smoke test (setup page) failed" }), failureHolds: [held()] }) },
    { name: "2-ready-held", view: offered({ failureHolds: [held()] }) },
    { name: "3-runner-two-holds", view: offered({ status: st({ result: "failed", target: "runner", message: "The runner image build failed: no space left on device." }), failureHolds: [held(), held({ subject: "runner_update", words: "Held: the last runner update (built from bbbbbbbb) failed at {{at}}. Dougal is looking into it. Trying again now may fail the same way, so wait until we tell you a retry is safe." })] }) },
    { name: "4-in-trial", view: offered({ trial: { endsAt: iso(14), seconds: 900 } }) },
  ];
  it("writes one HTML file per state when $BOSSMAN_SCRATCH is set", () => {
    const scratch = process.env.BOSSMAN_SCRATCH;
    if (!scratch) return;
    const css = readFileSync(path.resolve("src/styles.css"), "utf8");
    const dir = path.join(scratch, "bos-3079");
    mkdirSync(dir, { recursive: true });
    for (const s of states) {
      const body = renderToStaticMarkup(<section className="panel"><h3>Updates</h3><Box view={s.view} /></section>);
      const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}\nbody{margin:0} main{padding:16px; max-width:1100px}</style></head><body><main>${body}</main></body></html>`;
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, `${s.name}.html`), html);
    }
    expect(existsSync(path.join(dir, `${states[0]!.name}.html`))).toBe(true);
  });
});
