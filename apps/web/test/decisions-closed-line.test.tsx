// @vitest-environment jsdom
// BOS-2783 (28 Nov): a by-hand update card closed in the morning had no readable steps by the afternoon. Each
// line of the "Closed in the last 30 days" fold now names the card itself (its own first sentence and the day
// it closed), not the newer card's label or "Main has moved to" the live commit, and a card past its 2-hour
// unfolded notice still sits in the fold with its steps (the server keeps it 30 days, closed-notice.ts).
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { ClosedNoticeCard, Company } from "../src/api";
import { closedLineFor, Decisions } from "../src/pages/Decisions";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => cleanup());

const company: Company = { id: "c1", name: "App Co", mission: null, paused: false, agents: [] };
const at = "2026-11-28T09:17:00.000Z";
const until = "2026-11-28T11:17:00.000Z";
const handCard = (over: Partial<ClosedNoticeCard> = {}): ClosedNoticeCard => ({
  id: "51903173-1111-4111-8111-111111111111",
  companyId: "c1",
  question: "Main has moved to e7516ef1. This update has to be applied by hand on the machine that runs Boss Man, so the steps stay on your queue until it's applied or you mark it done. It includes BOS-1: a title.",
  context: { handSteps: ["Pin the commit.", "Run rebuild-live.sh.", "Copy host-deployer.sh into the deployer folder.", "Settings → Server and runner → Updates → Build and update runners."] },
  notice: {
    why: "newer",
    newer: { decisionId: "4452bb9f-1111-4111-8111-111111111111", label: "Main has moved to afb25027" },
    text: 'A newer update card covers this one: "Main has moved to afb25027". This card\'s server part is already live. Still to do: copy the deployer script, update the runners.',
    at,
    until,
  },
  ...over,
});

describe("a closed card's line in the fold names the card itself (BOS-2783)", () => {
  it("uses the card's own first sentence and the day it closed, not the newer card's label", () => {
    expect(closedLineFor(handCard())).toBe("Main has moved to e7516ef1 (closed 28 Nov)");
    const live = handCard({ notice: { why: "live", commit: "48bc09aa1aaa", text: "This update is already live.", at, until } });
    expect(closedLineFor(live)).toBe("Main has moved to e7516ef1 (closed 28 Nov)");
    expect(closedLineFor(handCard({ question: "Deploy Boss Man 1d01b1f5 -> 48bc09aa? 3 files changed." }))).toBe("Deploy Boss Man 1d01b1f5 -> 48bc09aa? (closed 28 Nov)");
    expect(closedLineFor(handCard({ question: "A card with no full stop" }))).toBe("A card with no full stop (closed 28 Nov)");
  });

  it("a card past its 2-hour notice is still in the fold, named, with its steps to read", () => {
    stubFetchByUrl({ "/api/companies/c1/company-lessons": { lessons: [] }, "/api/decisions/tally*": { open: 0, waiting: 0 }, "/api/decisions/answered*": [] });
    render(<Decisions decisions={[]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} closedNotices={[handCard()]} />);
    // Past `until`: not in the unfolded "Left your list recently" lines...
    expect(screen.queryByTestId("left-your-list")).toBeNull();
    // ...but in the fold, under its own name, with every step kept.
    expect(screen.getByText("Closed in the last 30 days (1)")).toBeTruthy();
    const line = document.querySelector(".closed-covers [data-closed-card] .covered-line")!;
    expect(line.textContent).toContain("Main has moved to e7516ef1 (closed 28 Nov)");
    expect(line.textContent).not.toContain("afb25027");
    const steps = [...document.querySelectorAll(".closed-covers [data-steps] li")].map((li) => li.textContent);
    expect(steps).toHaveLength(4);
    expect(steps[2]).toContain("Copy host-deployer.sh into the deployer folder.");
  });
});
