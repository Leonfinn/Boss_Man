import { useState, type ReactNode } from "react";

/**
 * A named roll-up on a Funding card (BOS-4144, design BOS-4131): the app's own `<details>` fold, with the key value
 * after the label in muted text so the closed line still tells you something ("Hold settings · held at 95% · 2 of 2
 * limits"). Native details/summary gives the keyboard, screen-reader and find-in-page behaviour for free.
 *
 * The choice is kept in this browser per card (or project) per fold, keyed as the design note says
 * (`funding-fold:{sourceId}:{fold}`, `budget-fold:{projectId}:{fold}`); "1" open, "0" closed, closed when unset.
 * `forceOpen` overrides the remembered value while it holds: "About this sign-in" while Google isn't signed in, and
 * Hold settings while it has unsaved changes or an error.
 */
export function Fold({ stateKey, label, meta, forceOpen, children }: { stateKey: string; label: string; meta?: string | null; forceOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(() => readFold(stateKey));
  return (
    <details className="fold funding-roll-up" open={forceOpen || open} onToggle={(e) => { if (!forceOpen) rememberFold(stateKey, e.currentTarget.open, setOpen); }}>
      <summary>
        {label}
        {meta ? <span className="what">· {meta}</span> : null}
      </summary>
      <div className="body">{children}</div>
    </details>
  );
}

/** Read is guarded so a browser that refuses the store (private mode, a server render) still works: closed. */
function readFold(key: string): boolean {
  try {
    return globalThis.localStorage?.getItem(key) === "1";
  } catch {
    return false;
  }
}

/** Write is guarded the same way: a refused store just loses the choice, never the page. */
function rememberFold(key: string, value: boolean, setOpen: (v: boolean) => void) {
  setOpen(value);
  try {
    globalThis.localStorage?.setItem(key, value ? "1" : "0");
  } catch {}
}

/** The key this browser keeps a card's fold under (design BOS-4131 section 6). */
export const fundingFoldKey = (sourceId: string, fold: string) => `funding-fold:${sourceId}:${fold}`;
/** The key this browser keeps a project block's fold under. */
export const budgetFoldKey = (projectId: string, fold: string) => `budget-fold:${projectId}:${fold}`;
