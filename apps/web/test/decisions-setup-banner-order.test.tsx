import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Company, Decision } from "../src/api";
import { Decisions } from "../src/pages/Decisions";

// BOS-1497: with a card to answer, the "Finish setting up" banner comes after the cards and is asked
// for in its folded form; with no cards it comes first, unfolded, as before.

const company: Company = { id: "c1", name: "Boss Man Co", mission: null, paused: false, agents: [] };

const card: Decision = {
  id: "d1",
  companyId: "c1",
  kind: "question",
  question: "Which colour should the button be?",
  options: ["Blue", "Green"],
  recommendedOption: "Blue",
  tier: "owner",
  createdAt: new Date().toISOString(),
  companyName: "Boss Man Co",
  agentName: null,
  blocks: [],
  score: 10,
  parts: { blocking: 0, urgency: 0, age: 10, liveRun: 0 },
  reasons: [],
  ageReason: "",
  dueDate: null,
  context: null,
} as unknown as Decision;

const ALARM = <div data-banner="alarm">Merges are stuck: A has waited 16 h 25 min to merge</div>;

const render = (decisions: Decision[]) =>
  renderToStaticMarkup(
    <Decisions
      decisions={decisions}
      companies={[company]}
      loaded
      agentsWorking={0}
      onAnswered={() => {}}
      // (BOS-3136) The wiring App.tsx uses, and what the old duplicate bug did NOT do:
      //  - the "alarm" slot (top, cards open) draws the alarm alone: no in-place banner, no checklist;
      //  - the bottom slot draws the calm banner (part="calm", which never draws the stuck line) and the checklist;
      //  - the bottom slot also carries the alarm only when it was not drawn at the top (no cards), so it is shown once.
      banner={(place: boolean | "alarm") =>
        place === "alarm" ? (
          ALARM
        ) : (
          <>
            {place ? null : ALARM}
            <div data-banner={place ? "folded" : "open"}>BANNER</div>
          </>
        )
      }
    />,
  );

describe("Decisions: setup banner position (BOS-1497)", () => {
  it("with one card to answer, the card comes first and the banner is folded after it", () => {
    const html = render([card]);
    expect(html).toContain('data-banner="folded"');
    expect(html).not.toContain('data-banner="open"');
    expect(html.indexOf("Which colour should the button be?")).toBeLessThan(html.indexOf('data-banner="folded"'));
  });

  it("with no cards, the banner shows unfolded at the top as before", () => {
    const html = render([]);
    expect(html).toContain('data-banner="open"');
    expect(html).not.toContain('data-banner="folded"');
  });
});

// (BOS-3136) The "Merges are stuck" alarm leads the page: it sits above the cards the owner has to answer, and
// the setup checklist keeps its place below them (folded), so the one alarm is the first thing they read.
describe("Decisions: the merges-stuck alarm leads the page (BOS-3136)", () => {
  const alarms = (html: string) => html.split('data-banner="alarm"').length - 1;

  it("with cards to answer, the alarm is at the top, above the cards, and is drawn once", () => {
    const html = render([card]);
    expect(alarms(html)).toBe(1);
    expect(html.indexOf('data-banner="alarm"')).toBeLessThan(html.indexOf("Which colour should the button be?"));
  });

  it("with no cards, the alarm is shown once, then the setup checklist unfolded below it", () => {
    const html = render([]);
    expect(alarms(html)).toBe(1);
    expect(html).toContain('data-banner="open"');
    expect(html.indexOf('data-banner="alarm"')).toBeLessThan(html.indexOf('data-banner="open"'));
  });
});
