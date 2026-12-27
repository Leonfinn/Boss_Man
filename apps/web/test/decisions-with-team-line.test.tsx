// @vitest-environment jsdom
// BOS-3075 (29 Nov): opened, "Being handled by the team" showed the runner-offline card's CEO text to the owner
// ("Boss Man has told the owner. The owner's fix: …"), cut at 300 characters mid-sentence ("If it goes"). Each row
// now shows the alert's owner line (worded to the owner, saying first what they must do), or only what the matter
// is and that the owner need not act, ending at a sentence end.
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Company, TeamAlert } from "../src/api";
import { Decisions } from "../src/pages/Decisions";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => cleanup());

const company: Company = { id: "c1", name: "Fernleaf", mission: null, paused: false, agents: [] };
const since = "2026-11-29T17:41:00.000Z";
// The CEO-directed text the walk found, whole (the server used to cut it at 300 characters).
const ceoText =
  'Your company\'s runner is offline (3+ minutes), so your agents cannot start work. Boss Man has told the owner. The owner\'s fix: Open Settings > Server and runner, find Fernleaf\'s runner and click "Reconnect runner" (or "Start runner" if it is stopped). Do not use "Update runners" for this. If it goes offline again, tell the CEO what the page says. This card clears by itself when the runner reconnects.';
const ownerLine =
  'Fernleaf\'s runner is offline (3+ minutes), so agents cannot start work until you open Settings → Server and runner → Runner and click "Reconnect runner" (or "Start runner" if it is stopped). The CEO has this card too. This clears by itself when the runner reconnects.';

const rows = (withTeam: TeamAlert[]) => {
  stubFetchByUrl({ "/api/companies/c1/company-lessons": { lessons: [] }, "/api/decisions/tally*": { open: 0, waiting: 0 }, "/api/decisions/answered*": [] });
  render(<Decisions decisions={[]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} withTeam={withTeam} />);
  // The row's own line, before the muted "· with … since …".
  return [...document.querySelectorAll('[data-testid="with-team-row"], [data-testid="with-team-row-owner"]')].map((li) => (li.textContent ?? "").split(" · with ")[0]!.trim());
};
const noThirdPersonOwner = (line: string) => {
  expect(line).not.toMatch(/the owner/i);
  expect(line).not.toMatch(/owner's/i);
};
const endsAtSentenceEnd = (line: string) => expect(line).toMatch(/[.!?]$/);

describe('"Being handled by the team" rows are written for the owner (BOS-3075)', () => {
  it("a long CEO-directed card with an owner line: worded to the owner, whole, and its first sentence says what to do", () => {
    expect(ceoText.length).toBeGreaterThan(300);
    const [line] = rows([{ id: "d1", companyId: "c1", question: ceoText, ownerLine, holder: "the CEO", since }]);
    expect(line).toBe(ownerLine);
    noThirdPersonOwner(line!);
    endsAtSentenceEnd(line!);
    expect(line!.split(". ")[0]).toContain('until you open Settings → Server and runner → Runner and click "Reconnect runner"');
  });

  it("a long CEO-directed card with no owner line shows only what the matter is, ending at a sentence end", () => {
    const [line] = rows([{ id: "d2", companyId: "c1", question: ceoText, ownerLine: null, holder: "the CEO", since }]);
    expect(line).toBe("Your company's runner is offline (3+ minutes), so your agents cannot start work. Nothing for you to do yet.");
    noThirdPersonOwner(line!);
    endsAtSentenceEnd(line!);
    expect(document.querySelector('[data-testid="with-team-row"]')!.textContent).toContain("· with the CEO since");
  });

  it("a card whose first sentence itself speaks of the owner is shown as a matter for the team", () => {
    const [line] = rows([{ id: "d3", companyId: "c1", question: "The owner's merge card is stuck. Look at BOS-9.", holder: "the CEO", since }]);
    expect(line).toBe("Boss Man raised a matter for the team. Nothing for you to do yet.");
  });
});
