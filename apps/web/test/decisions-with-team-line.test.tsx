// @vitest-environment jsdom
// BOS-3075 (29 Nov): opened, "Being handled by the team" showed the runner-offline card's CEO text to the owner
// ("Boss Man has told the owner. The owner's fix: …"), cut at 300 characters mid-sentence. Each row now shows a
// line written for the owner, whole, that says who acts; a card with no owner line says who it was written to.
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Company, TeamAlert } from "../src/api";
import { Decisions } from "../src/pages/Decisions";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => cleanup());

const company: Company = { id: "c1", name: "Fernleaf", mission: null, paused: false, agents: [] };
const since = "2026-11-29T17:41:00.000Z";
const ownerLine =
  'Fernleaf\'s runner is offline (3+ minutes), so agents cannot start work. The CEO is looking into it, and you were sent a notice. To fix it yourself now: open Settings → Server and runner → Runner and click "Reconnect runner" (or "Start runner" if it is stopped). This clears by itself when the runner reconnects.';

const rows = (withTeam: TeamAlert[]) => {
  stubFetchByUrl({ "/api/decisions/tally*": { open: 0, waiting: 0 }, "/api/decisions/answered*": [] });
  render(<Decisions decisions={[]} companies={[company]} loaded agentsWorking={0} onAnswered={() => {}} withTeam={withTeam} />);
  return [...document.querySelectorAll('[data-testid="with-team-row"]')].map((li) => li.textContent ?? "");
};

describe('"Being handled by the team" rows are written for the owner (BOS-3075)', () => {
  it("shows the runner-offline owner line whole, saying the CEO has it, with no CEO wording", () => {
    const [line] = rows([{ id: "d1", companyId: "c1", question: ownerLine, forOwner: true, holder: "the CEO", since }]);
    expect(line).toContain(ownerLine);
    expect(line).toContain("The CEO is looking into it");
    expect(line).toContain("· with the CEO since");
    expect(line).not.toContain("The owner's fix");
    expect(line).not.toContain("Boss Man has told the owner");
    expect(line).not.toContain("Settings > Server and runner");
  });

  it("a card with no owner line says who it was written to and that the owner need not act", () => {
    const [line] = rows([{ id: "d2", companyId: "c1", question: "A stalled run on BOS-9 needs a look.", forOwner: false, holder: "the CEO", since }]);
    expect(line).toContain('The CEO was told: "A stalled run on BOS-9 needs a look." Nothing for you to do yet.');
  });
});
