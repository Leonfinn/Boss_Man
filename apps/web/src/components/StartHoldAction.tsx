// BOS-5074: the button for one shared hold: a link to the place that fixes it, or (company paused) Resume there and then.
// BOS-5077: or (Claude Code missing) try the install again now, showing Soo's section H words for each result.
import { useState } from "react";
import { claudePackFaultSentence, nextTryWords, resumeFailWords, startHoldAction, startHoldButton, startHoldHref, type StartHold } from "@boss-man/shared";
import { api, ApiError } from "../api";

type RetryAnswer = { ok: true; installing?: true; restartNeeded?: true } | { ok: false; reason: string; kind?: string; attempt?: number; nextTryAt?: string; gaveUp?: boolean };

export function StartHoldAction({ hold, companyId, className = "btn primary", ariaLabel, briefNote = false, onDone }: { hold: StartHold; companyId: string; className?: string; ariaLabel?: string; briefNote?: boolean; onDone?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const label = startHoldButton(hold);
  if (!label) return null;
  const action = startHoldAction(hold);
  if (action === "resume_company") {
    return (
      <span className="start-hold-resume">
        <button
          type="button"
          className={className}
          disabled={busy}
          aria-label={ariaLabel}
          onClick={() => {
            setBusy(true);
            setError(null);
            void api(`/api/companies/${companyId}/pause`, { method: "POST", body: { paused: false } })
              .then(() => onDone?.())
              .catch((err: unknown) => setError(resumeFailWords(hold.companyName, err instanceof ApiError ? err.status : 0, err instanceof ApiError ? err.code : null)))
              .finally(() => setBusy(false));
          }}
        >
          {busy ? "Resuming…" : label}
        </button>
        {error && <span className="error" role="alert">{error}</span>}
      </span>
    );
  }
  if (action === "retry_pack") {
    return (
      <span className="start-hold-retry">
        <button
          type="button"
          className={className}
          disabled={busy}
          aria-label={ariaLabel}
          onClick={() => {
            setBusy(true);
            setError(null);
            setNote(null);
            void api<RetryAnswer>(`/api/companies/${companyId}/runner/pack/retry`, { method: "POST" })
              .then((r) => {
                if (r.ok) {
                  if (r.restartNeeded) {
                    setNote("Claude Code is installed. Now press Restart on the runner page. Waiting tasks then start by themselves.");
                    onDone?.();
                    return;
                  }
                  if (r.installing) {
                    setNote("Trying…");
                    onDone?.();
                    return;
                  }
                  setNote("Claude Code is installed. Waiting tasks start by themselves.");
                  onDone?.();
                  return;
                }
                const why = claudePackFaultSentence(r.kind, r.reason);
                const next = r.gaveUp ? null : nextTryWords(r.nextTryAt);
                const tail = next ? ` Boss Man tries again ${next}.` : "";
                setNote(briefNote ? "That didn't work." : `That didn't work.${why ? ` ${why}` : ""}${tail}`);
                onDone?.();
              })
              .catch(() => setError("Boss Man couldn't start the install. Wait a minute, then try again."))
              .finally(() => setBusy(false));
          }}
        >
          {busy ? "Trying…" : label}
        </button>
        {note && <span role="status" className="muted">{note}</span>}
        {error && <span className="error" role="alert">{error}</span>}
      </span>
    );
  }
  const href = startHoldHref(hold, companyId);
  if (!href) return null;
  return (
    <a className={className} href={href} aria-label={ariaLabel}>
      {label}
    </a>
  );
}
