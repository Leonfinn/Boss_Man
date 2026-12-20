// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { wheelToPage } from "../src/wheel-to-page";

// The BOS-3685 threshold in wheelToPage: a wheel tick is taken off the board (preventDefault, the
// page scrolls instead) only when it is clearly vertical, more than twice as much up-and-down as
// sideways. A sideways swipe wobbles: its opening tick leans a little vertical (dx 1, dy 2) and must
// be left to the board, or Safari latches the rest of the gesture onto the page and the columns stop
// (BOS-3685). The browser test (board-wheel.test.ts) drives this through real wheel events, but under
// load Chromium's own gesture targeting claims a vertical-leaning opening tick before the helper sees
// it, so its opening ticks are sideways-dominant and never reach the `2 * Math.abs(dx)` branch. This
// is the fast, load-free pin for that boundary (BOS-4196, review must-fix 2).

const scroller = () => document.querySelector(".board-scroll") as HTMLElement;

const scrollHeight = vi.fn(() => 4000);
const scrollTop = vi.fn(() => 1500);
const scrollByCalls: number[] = [];

// The page can scroll both ways: tall document, a mid-page position, a short window. jsdom lays out
// nothing, so define the measurements pageCanScroll() reads.
Object.defineProperty(document.documentElement, "scrollHeight", { configurable: true, get: scrollHeight });
Object.defineProperty(window, "innerHeight", { configurable: true, get: () => 600 });
Object.defineProperty(window, "scrollY", { configurable: true, get: scrollTop });
window.scrollBy = ((_x: number, y: number) => { scrollByCalls.push(y); }) as unknown as typeof window.scrollBy;

/** Dispatch one wheel tick on the board and say whether wheelToPage took it and scrolled the page. */
function tick(dx: number, dy: number): { taken: boolean; scrolled: number } {
  // A fresh listener for this one tick, detached after, so the gesture latches from an earlier tick
  // do not carry over and no earlier listener handles the event too.
  const detach = wheelToPage(scroller());
  try {
    scrollByCalls.length = 0;
    const e = new WheelEvent("wheel", { deltaX: dx, deltaY: dy, bubbles: true, cancelable: true });
    scroller().dispatchEvent(e);
    return { taken: e.defaultPrevented, scrolled: scrollByCalls.reduce((sum, y) => sum + y, 0) };
  } finally {
    detach();
  }
}

describe("wheelToPage leaves sideways-leaning ticks to the board (BOS-3685)", () => {
  beforeEach(() => {
    document.body.innerHTML = '<div class="board-scroll"></div>';
  });

  it("does not take a tick whose up-and-down is up to twice its sideways (the wobble on a swipe)", () => {
    for (const [dx, dy] of [[1, 2], [1, -2], [-1, 2], [-1, -2], [2, 4], [5, 10]] as const) {
      expect(tick(dx, dy), `dx ${dx}, dy ${dy}`).toEqual({ taken: false, scrolled: 0 });
    }
  });

  it("takes a tick that is more than twice as vertical as sideways", () => {
    // A purely vertical tick (dx 0) is left to the browser, which already scrolls the page smoothly.
    for (const [dx, dy] of [[1, 3], [1, -3], [-1, 3], [2, 40]] as const) {
      expect(tick(dx, dy), `dx ${dx}, dy ${dy}`).toEqual({ taken: true, scrolled: dy });
    }
  });
});
