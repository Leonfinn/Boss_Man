// @vitest-environment jsdom
// BOS-1909: the "Where work stands" strip: a labelled group, zero items hidden, each item a link to its lane.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkStands } from "../src/components/WorkStands";

afterEach(cleanup);

describe("Where work stands strip", () => {
  it("shows the counted work, then the dashed group with only the non-zero items", () => {
    render(<WorkStands working={1} counts={{ inProgress: 6, nextUp: 5, beingChecked: 0, watching: 19 }} />);
    const strip = screen.getByRole("group", { name: "Where work stands" });
    expect(strip.textContent).toContain("6 tasks in progress");
    // BOS-3527: the green pulse is the one figure it is given, never the tickets in progress.
    expect(screen.getByTestId("standing-working").textContent).toContain("1 agent working now");
    const quiet = screen.getByRole("group", { name: "Moving by itself, nothing to do" });
    expect(quiet.textContent).toContain("5 next up");
    // BOS-2965: "watching" alone; "merged" is the Board lane's total, never this count.
    expect(quiet.textContent).toContain("19 checking live");
    expect(quiet.textContent).not.toContain("merged");
    expect(quiet.textContent).not.toContain("being checked");
  });

  it("hides the whole quiet group when all three are 0", () => {
    render(<WorkStands working={0} counts={{ inProgress: 0, nextUp: 0, beingChecked: 0, watching: 0 }} />);
    expect(screen.queryByRole("group", { name: "Moving by itself, nothing to do" })).toBeNull();
    expect(screen.getByTestId("work-stands").textContent).toContain("0 tasks in progress");
    expect(screen.getByTestId("standing-working").className).toContain("idle");
  });

  const laneFor = (id: string, top: number) => {
    // The lane sits inside the sideways board scroller, as on the Board.
    const scroller = document.createElement("div");
    scroller.className = "board-scroll";
    scroller.style.overflowX = "auto";
    // jsdom reports 0 for both; make it look like a sideways board wider than its box.
    Object.defineProperty(scroller, "scrollWidth", { value: 3000, configurable: true });
    Object.defineProperty(scroller, "clientWidth", { value: 390, configurable: true });
    // Record the sideways place it is set to (goToLane assigns scrollLeft directly).
    const sideways: number[] = [];
    let scrollLeft = 0;
    Object.defineProperty(scroller, "scrollLeft", { configurable: true, get: () => scrollLeft, set: (v: number) => { scrollLeft = v; sideways.push(v); } });
    const vertical: ScrollToOptions[] = [];
    const spy = vi.spyOn(window, "scrollBy").mockImplementation((o?: number | ScrollToOptions) => { if (o && typeof o === "object") vertical.push(o); });
    const lane = document.createElement("section");
    lane.className = "lane";
    lane.getBoundingClientRect = () => ({ top, bottom: top + 40, left: 800, right: 1000, width: 200, height: 40, x: 800, y: top, toJSON: () => ({}) }) as DOMRect;
    const h = document.createElement("h2");
    h.id = id;
    h.tabIndex = -1;
    h.getBoundingClientRect = () => ({ top, bottom: top + 20, left: 0, right: 100, width: 100, height: 20, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    lane.appendChild(h);
    scroller.appendChild(lane);
    document.body.appendChild(scroller);
    return { scroller, lane, h, vertical, sideways, spy };
  };

  // The page step runs after two frames (the board re-renders once the sideways move hides its "more columns" note), so
  // let those frames fire before asserting.
  const settle = () => new Promise<void>((r) => setTimeout(r, 80));

  it("moves focus to the lane heading instead of changing the page hash, and puts a below-fold lane at the top", async () => {
    // BOS-3164: the lane sits down the page, so the tap scrolls the page by the heading's distance from the top.
    const { scroller, h, vertical, spy } = laneFor("lane-live-check", 900);
    render(<WorkStands working={0} counts={{ inProgress: 1, nextUp: 0, beingChecked: 0, watching: 2 }} targets={{ watching: "lane-live-check" }} />);
    fireEvent.click(screen.getByTestId("standing-watching"));
    expect(document.activeElement).toBe(h);
    await settle();
    // 900px below the top, less the 12px scroll margin on the heading.
    expect(vertical).toHaveLength(1);
    expect(vertical[0]!.top).toBe(888);
    spy.mockRestore();
    scroller.remove();
  });

  it("a lane already at the top is left in place and never moves the page (BOS-3164)", async () => {
    const { scroller, h, vertical, sideways, spy } = laneFor("lane-being-checked", 12);
    render(<WorkStands working={0} counts={{ inProgress: 1, nextUp: 0, beingChecked: 3, watching: 0 }} targets={{ beingChecked: "lane-being-checked" }} />);
    fireEvent.click(screen.getByTestId("standing-beingChecked"));
    expect(document.activeElement).toBe(h);
    await settle();
    // No vertical scroll at all; the sideways board scrolls to centre the lane (done at once, not on a frame).
    expect(vertical).toHaveLength(0);
    expect(sideways).toHaveLength(1);
    // The lane sits at 800 with its box 200 wide in a 390-wide scroller: centred, 800 − (390 − 200) / 2 = 705.
    expect(sideways[0]).toBe(705);
    spy.mockRestore();
    scroller.remove();
  });

  it("off the Board its items link to the Board", () => {
    render(<WorkStands working={0} counts={{ inProgress: 1, nextUp: 1, beingChecked: 0, watching: 0 }} hrefFor="#/board" />);
    expect(screen.getByTestId("standing-nextUp").getAttribute("href")).toBe("#/board");
  });
});
