// BOS-5074: the button for one shared hold: a link to the place that fixes it, or (company paused) Resume there and then.
import { useState } from "react";
import { startHoldAction, startHoldButton, startHoldHref, type StartHold } from "@boss-man/shared";
import { api } from "../api";

export function StartHoldAction({ hold, companyId, className = "btn primary", onDone }: { hold: StartHold; companyId: string; className?: string; onDone?: () => void }) {
  const [busy, setBusy] = useState(false);
  const label = startHoldButton(hold);
  if (!label) return null;
  if (startHoldAction(hold) === "resume_company") {
    return (
      <button
        type="button"
        className={className}
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void api(`/api/companies/${companyId}/pause`, { method: "POST", body: { paused: false } })
            .then(() => onDone?.())
            .finally(() => setBusy(false));
        }}
      >
        {label}
      </button>
    );
  }
  const href = startHoldHref(hold, companyId);
  if (!href) return null;
  return (
    <a className={className} href={href}>
      {label}
    </a>
  );
}
