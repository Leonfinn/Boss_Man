import { useState } from "react";
import { api } from "../../api";
import { KeyboardShortcuts } from "./KeyboardShortcuts";
import { Section, useAction } from "./shared";

const MIN_LENGTH = 12;

const devices = (n: number) => (n === 0 ? "No other device was signed in." : `${n} other device${n === 1 ? "" : "s"} signed out.`);

/** The owner's account (BOS-2159): change the password, and sign out every other login. This device stays signed in. */
export function Account({ companyId }: { companyId?: string }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const change = useAction();
  const others = useAction();
  const mismatch = again !== "" && next !== again;
  const short = next !== "" && next.length < MIN_LENGTH;
  const ready = current !== "" && next.length >= MIN_LENGTH && next === again;
  const shortText = `Too short: use at least ${MIN_LENGTH} characters.`;
  const mismatchText = "The two new passwords are not the same.";
  // BOS-3808: the button stays focusable (aria-disabled, not disabled) so Tab reaches it, and this line, read as its
  // description, says what is still missing. A disabled button is skipped by Tab and gives a screen-reader user no reason.
  const missing = [
    current === "" && "the current password",
    next.length < MIN_LENGTH && `a new password of at least ${MIN_LENGTH} characters`,
    (again === "" || next !== again) && "the same new password typed again",
  ].filter(Boolean);
  const blocked = !ready || change.busy;
  const why = change.busy ? "Changing the password…" : missing.length ? `Still needed: ${missing.join("; ")}.` : "";
  const firstMissing = current === "" ? "acct-current" : next.length < MIN_LENGTH ? "acct-new" : "acct-again";

  return (
    <>
      <Section id="change-password-h" title="Change password">
        <p className="muted" style={{ fontSize: 14 }}>
          Use at least {MIN_LENGTH} characters. Changing it signs out every other device; this one stays signed in.
        </p>
        <form
          style={{ display: "flex", flexDirection: "column", gap: 10, maxWidth: 360 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (change.busy) return;
            if (!ready) {
              // Pressed while something is missing: take the user to the first field that needs them.
              document.getElementById(firstMissing)?.focus();
              return;
            }
            void change.run(async () => {
              const r = await api<{ signedOut: number }>("/api/account/password", { method: "POST", body: { currentPassword: current, newPassword: next } });
              setCurrent("");
              setNext("");
              setAgain("");
              return `Password changed. ${devices(r.signedOut)}`;
            });
          }}
        >
          <label htmlFor="acct-current">Current password</label>
          <input id="acct-current" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
          <label htmlFor="acct-new">New password</label>
          <input
            id="acct-new"
            type="password"
            autoComplete="new-password"
            value={next}
            onChange={(e) => setNext(e.target.value)}
            aria-invalid={short || undefined}
            aria-describedby={short ? "acct-new-error" : undefined}
          />
          {short && (
            <p id="acct-new-error" className="error" style={{ fontSize: 14 }}>
              {shortText}
            </p>
          )}
          <label htmlFor="acct-again">New password again</label>
          <input
            id="acct-again"
            type="password"
            autoComplete="new-password"
            value={again}
            onChange={(e) => setAgain(e.target.value)}
            aria-invalid={mismatch || undefined}
            aria-describedby={mismatch ? "acct-again-error" : undefined}
          />
          {mismatch && (
            <p id="acct-again-error" className="error" style={{ fontSize: 14 }}>
              {mismatchText}
            </p>
          )}
          {/* A live region must exist before its text changes to be announced, so this one is always rendered; it is
              out of the flex flow (absolute) so it adds no gap. It changes only when an error appears or goes, not per key. */}
          <p className="sr-only" role="status" data-testid="acct-errors-live">
            {[short && shortText, mismatch && mismatchText].filter(Boolean).join(" ")}
          </p>
          <div>
            <button
              type="submit"
              className="btn"
              aria-disabled={blocked || undefined}
              aria-describedby={why ? "acct-change-why" : undefined}
              style={blocked ? { opacity: 0.45, cursor: "not-allowed" } : undefined}
            >
              Change password
            </button>
            {why && (
              <span id="acct-change-why" className="sr-only">
                {why}
              </span>
            )}
          </div>
        </form>
        {change.view}
      </Section>
      <Section id="sign-out-others-h" title="Sign out other devices">
        <p className="muted" style={{ fontSize: 14 }}>
          Ends every other login (a phone, another browser, anyone holding a stolen login). You stay signed in here.
        </p>
        <div>
          <button type="button" className="btn" disabled={others.busy} onClick={() => void others.run(async () => devices((await api<{ signedOut: number }>("/api/account/sign-out-others", { method: "POST" })).signedOut))}>
            Sign out other devices
          </button>
        </div>
        {others.view}
      </Section>
      <KeyboardShortcuts companyId={companyId} />
    </>
  );
}
