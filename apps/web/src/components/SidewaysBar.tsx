import { useCallback, useEffect, useRef, useState } from "react";
import { useWheelToPage } from "../wheel-to-page";

/**
 * The board's sideways scrollbar, kept in reach (BOS-3685).
 *
 * A browser draws a scroller's own scrollbar at its bottom edge. The full Kanban board is taller
 * than the window, so once the owner had scrolled down that bar was far below the screen and the
 * columns on the right could only be reached by scrolling back to the top. This bar mirrors the
 * board's sideways scroll and stays pinned to the bottom of the window while any of the board is on
 * screen (`position: sticky` inside the board's frame). Past the board's end it sits in its normal
 * place, where the board's own bar was, so there is still only one bar. The board's own bar is
 * hidden in styles.css.
 *
 * It must come right after the scroller in the same parent: it finds the board as its previous
 * sibling. It is aria-hidden because the board itself stays a keyboard-scrollable region; this is
 * a second handle for the mouse. It is also kept out of the Tab order (tabIndex -1, BOS-3905):
 * Chromium makes a sideways scroller focusable by itself, which would give a keyboard user a
 * nameless stop with nothing announced (the bar is aria-hidden). The columns' own scroll is
 * already reachable by keyboard; the bar only adds the mouse and touch handle.
 */
export function SidewaysBar() {
  const bar = useRef<HTMLDivElement | null>(null);
  const spacer = useRef<HTMLDivElement>(null);
  const [needed, setNeeded] = useState(false);
  // The bar is a sideways scroller over the board's bottom edge, so it gets the board's wheel rule
  // (BOS-1915): a vertical wheel with a little sideways movement over it still scrolls the page.
  const wheelRef = useWheelToPage();
  const setBar = useCallback((el: HTMLDivElement | null) => { bar.current = el; wheelRef(el); }, [wheelRef]);
  useEffect(() => {
    const el = bar.current;
    const board = el?.previousElementSibling;
    if (!el || !(board instanceof HTMLElement)) return;
    const measure = () => {
      if (spacer.current) spacer.current.style.width = `${board.scrollWidth}px`;
      setNeeded(board.scrollWidth > board.clientWidth + 1);
      if (Math.abs(el.scrollLeft - board.scrollLeft) >= 1) el.scrollLeft = board.scrollLeft;
    };
    // Each side follows the other. Setting the same position again fires no scroll event, so the
    // two can't drive each other round in a loop.
    const fromBar = () => { if (Math.abs(board.scrollLeft - el.scrollLeft) >= 1) board.scrollLeft = el.scrollLeft; };
    const fromBoard = () => { if (Math.abs(el.scrollLeft - board.scrollLeft) >= 1) el.scrollLeft = board.scrollLeft; };
    measure();
    el.addEventListener("scroll", fromBar, { passive: true });
    board.addEventListener("scroll", fromBoard, { passive: true });
    window.addEventListener("resize", measure);
    // Lanes fill in when the board's data arrives and grow when a filter changes.
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(board);
    if (board.firstElementChild) ro?.observe(board.firstElementChild);
    return () => {
      el.removeEventListener("scroll", fromBar);
      board.removeEventListener("scroll", fromBoard);
      window.removeEventListener("resize", measure);
      ro?.disconnect();
    };
  }, []);
  return (
    <div className="sideways-bar" ref={setBar} aria-hidden="true" tabIndex={-1} hidden={!needed}>
      <div ref={spacer} />
    </div>
  );
}
