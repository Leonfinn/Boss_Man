// @vitest-environment jsdom
// BOS-1909: the "Where work stands" strip: a labelled group, zero items hidden, each item a link to its lane.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { WorkStands } from "../src/components/WorkStands";

afterEach(cleanup);

describe("Where work stands strip", () => {
  it("shows the counted work, then the dashed group with only the non-zero items", () => {
    render(<WorkStands counts={{ inProgress: 6, nextUp: 5, beingChecked: 0, watching: 19 }} />);
    const strip = screen.getByRole("group", { name: "Where work stands" });
    expect(strip.textContent).toContain("6 in progress");
    const quiet = screen.getByRole("group", { name: "Moving by itself, nothing to do" });
    expect(quiet.textContent).toContain("5 next up");
    // BOS-2965: "watching" alone; "merged" is the Board lane's total, never this count.
    expect(quiet.textContent).toContain("19 watching");
    expect(quiet.textContent).not.toContain("merged");
    expect(quiet.textContent).not.toContain("being checked");
  });

  it("hides the whole quiet group when all three are 0", () => {
    render(<WorkStands counts={{ inProgress: 0, nextUp: 0, beingChecked: 0, watching: 0 }} />);
    expect(screen.queryByRole("group", { name: "Moving by itself, nothing to do" })).toBeNull();
    expect(screen.getByTestId("work-stands").textContent).toContain("0 in progress");
  });

  const laneFor = (id: string, top: number) => {
    const lane = document.createElement("section");
    lane.className = "lane";
    const h = document.createElement("h2");
    h.id = id;
    h.tabIndex = -1;
    h.getBoundingClientRect = () => ({ top, bottom: top + 20, left: 0, right: 100, width: 100, height: 20, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    const calls: ScrollIntoViewOptions[] = [];
    lane.scrollIntoView = (o?: boolean | ScrollIntoViewOptions) => { if (o && typeof o === "object") calls.push(o); };
    lane.appendChild(h);
    document.body.appendChild(lane);
    return { lane, h, calls };
  };

  it("moves focus to the lane heading instead of changing the page hash, and puts the lane at the top", () => {
    // BOS-3164: the lane sits down the page, so the tap takes it to the top (block: "start"), not the nearest edge.
    const { lane, h, calls } = laneFor("lane-live-check", 900);
    render(<WorkStands counts={{ inProgress: 1, nextUp: 0, beingChecked: 0, watching: 2 }} targets={{ watching: "lane-live-check" }} />);
    fireEvent.click(screen.getByTestId("standing-watching"));
    expect(document.activeElement).toBe(h);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.block).toBe("start");
    lane.remove();
  });

  it("a lane already near the top is left where it is (BOS-3164)", () => {
    const { lane, h, calls } = laneFor("lane-being-checked", 12);
    render(<WorkStands counts={{ inProgress: 1, nextUp: 0, beingChecked: 3, watching: 0 }} targets={{ beingChecked: "lane-being-checked" }} />);
    fireEvent.click(screen.getByTestId("standing-beingChecked"));
    expect(document.activeElement).toBe(h);
    expect(calls[0]!.block).toBe("nearest");
    lane.remove();
  });

  it("off the Board its items link to the Board", () => {
    render(<WorkStands counts={{ inProgress: 1, nextUp: 1, beingChecked: 0, watching: 0 }} hrefFor="#/board" />);
    expect(screen.getByTestId("standing-nextUp").getAttribute("href")).toBe("#/board");
  });
});
