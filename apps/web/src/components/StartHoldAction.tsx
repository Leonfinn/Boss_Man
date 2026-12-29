// BOS-5074: the button for one shared hold: a link to the place that fixes it, or (company paused) Resume there and then.
import { useState } from "react";
import { resumeFailWords, startHoldAction, startHoldButton, startHoldHref, type StartHold } from "@boss-man/shared";
import { api, ApiError } from "../api";

export function StartHoldAction({ hold, companyId, className = "btn primary", ariaLabel, onDone }: { hold: StartHold; companyId: string; className?: string; ariaLabel?: string; onDone?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = startHoldButton(hold);
  if (!label) return null;
  if (startHoldAction(hold) === "resume_company") {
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
  const href = startHoldHref(hold, companyId);
  if (!href) return null;
  return (
    <a className={className} href={href} aria-label={ariaLabel}>
      {label}
    </a>
  );
}
