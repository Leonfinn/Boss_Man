// Signing in with ChatGPT on an OpenAI subscription's card (BOS-4885). The runner alone holds the login: this page sees a state, an
// email, a link to open and the address the owner pastes back, never a token. ChatGPT sends the browser to an address that only
// works on the browser's own computer, so the page after approval doesn't load and the owner copies its address from the browser.
// That works the same whether the server has a browser or not.
import { useState } from "react";
import {
  CHATGPT_BLOCKED_WORDS,
  CHATGPT_CALLBACK_MAX,
  CHATGPT_REVOKE_BY_HAND,
  CHATGPT_USAGE_URL,
  type ChatgptRunner,
} from "@boss-man/shared";
import { api, type FundingSource } from "../api";
import { usePoll } from "../hooks";
import { Fold, fundingFoldKey } from "./Fold";
import { LoadError } from "./LoadError";

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const small = { fontSize: 12 } as const;

const STATE_TEXT: Record<ChatgptRunner["state"], string> = {
  signed_in: "Signed in with ChatGPT",
  sign_in_again: "Sign in again",
  signed_out: "Not signed in yet",
};

type Link = { url: string; expiresAt: string };

/** One company's runner: each keeps a sign-in of its own. `startLink` lets the render test show the waiting step. */
export function ChatgptSignIn({ sourceId, r, named, startLink = null, onChanged }: { sourceId: string; r: ChatgptRunner; named: boolean; startLink?: Link | null; onChanged?: () => void }) {
  const [link, setLink] = useState<Link | null>(startLink);
  const [address, setAddress] = useState("");
  // Said once, it stays said while the same sign-in is put right; Disconnect forgets it.
  const [consent, setConsent] = useState(r.consentAt !== null || startLink !== null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const id = `${sourceId}-${r.companyId}`;

  const call = async <T,>(what: string, body: object, done: (answer: T) => string | null) => {
    setBusy(what);
    setMessage(null);
    try {
      const text = done(await api<T>(`/api/funding-sources/${sourceId}/chatgpt/${what}`, { method: "POST", body: { companyId: r.companyId, ...body } }));
      if (text) setMessage({ ok: true, text });
    } catch (err) {
      setMessage({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(null);
      onChanged?.();
    }
  };
  const start = (freshAccount: boolean) =>
    call<Link>("signin", { unattendedConsent: true, ...(freshAccount ? { freshAccount: true } : {}) }, (l) => {
      setLink(l);
      setAddress("");
      return null;
    });
  const finish = () =>
    call<{ email: string | null }>("callback", { address }, (a) => {
      setLink(null);
      setAddress("");
      return a.email ? `Signed in as ${a.email}.` : "Signed in.";
    });
  const disconnect = () =>
    call<{ told: boolean | null }>("signout", {}, (a) => {
      setLink(null);
      setConsent(false);
      return `Disconnected: the sign-in is removed from the runner.${a.told === false ? ` ${CHATGPT_REVOKE_BY_HAND}` : ""}`;
    });

  const signedIn = r.state === "signed_in";
  const canStart = !busy && consent && r.blocked === null && r.otherAccount === null;
  return (
    <div role="group" aria-label={`ChatGPT sign-in for ${r.companyName}`} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {named && <strong style={{ fontSize: 13 }}>{r.companyName}</strong>}
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <span className="pill" style={{ fontSize: 12, color: signedIn ? undefined : "var(--amber-ink)" }}>
          {STATE_TEXT[r.state]}
        </span>
        {r.email && <span style={{ fontSize: 13 }}>{r.email}</span>}
        {r.state !== "signed_out" && r.readAt && <span className="muted" style={small}>Checked {when(r.readAt)}</span>}
      </div>
      {signedIn && (
        <span className="muted" style={small}>
          The runner renews the sign-in by itself{r.renewedAt ? `; last time ${when(r.renewedAt)}` : ""}.{r.consentAt ? ` You said on ${when(r.consentAt)} that agents may use the plan when you're not here.` : ""}
        </span>
      )}
      {r.words && (
        <span className="card-warning" role="status">
          <span>{r.words}</span>
        </span>
      )}
      {r.otherAccount && (
        <span className="card-warning">
          <span>
            {r.companyName}'s runner is signed in with ChatGPT for {r.otherAccount}, and it holds one sign-in at a time. Press Disconnect on that account first.
          </span>
        </span>
      )}
      {r.blocked && !r.otherAccount && (
        <span className="card-warning">
          <span>{signedIn && r.blocked === "fence_off" ? "The agent fence is off: the runner removes this sign-in before an agent works outside the fence." : CHATGPT_BLOCKED_WORDS[r.blocked]}</span>
        </span>
      )}
      {!signedIn && !r.otherAccount && (
        <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 13 }}>
          <input type="checkbox" checked={consent} disabled={!!busy} onChange={(e) => setConsent(e.target.checked)} style={{ flex: "none", marginTop: 2 }} />
          Agents may use my ChatGPT plan when I'm not here
        </label>
      )}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {!signedIn && (
          <button type="button" className={link ? "btn small" : "btn small primary"} disabled={!canStart} onClick={() => void start(false)}>
            {busy === "signin" ? "Starting…" : "Continue with ChatGPT"}
          </button>
        )}
        {(link || r.state === "sign_in_again") && (
          <button type="button" className="btn small" disabled={!canStart} onClick={() => void start(true)}>
            Use a different account
          </button>
        )}
        {r.state !== "signed_out" && (
          <>
            <button type="button" className="btn small" disabled={!!busy} onClick={() => void call("check", {}, () => null)}>
              Check now
            </button>
            <button type="button" className="btn small" disabled={!!busy} onClick={() => void disconnect()}>
              Disconnect
            </button>
          </>
        )}
      </div>
      {link && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <ol style={{ margin: 0, paddingLeft: 18, fontSize: 13, display: "flex", flexDirection: "column", gap: 4 }}>
            <li>
              Open{" "}
              <a href={link.url} target="_blank" rel="noreferrer">
                ChatGPT's sign-in page
              </a>{" "}
              in any browser and approve Boss Man. The link works until {when(link.expiresAt)}.
            </li>
            <li>The page after that won't load. That's expected: its address holds your sign-in.</li>
            <li>Copy that page's whole address from the browser's address bar and paste it here.</li>
          </ol>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void finish();
            }}
            style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "end" }}
          >
            <div className="field" style={{ flex: "1 1 220px" }}>
              <label htmlFor={`chatgpt-address-${id}`}>Address of the page that didn't load</label>
              <input id={`chatgpt-address-${id}`} autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={CHATGPT_CALLBACK_MAX} placeholder="http://127.0.0.1…" value={address} onChange={(e) => setAddress(e.target.value)} />
            </div>
            <button type="submit" className="btn small primary" disabled={!!busy || !address.trim()}>
              {busy === "callback" ? "Sending…" : "Finish sign-in"}
            </button>
          </form>
          <span className="muted" style={small}>If ChatGPT's page shows an error, or you want another account, press Use a different account for a new link.</span>
        </div>
      )}
      {message && (
        <span className={message.ok ? "muted" : "error"} role={message.ok ? "status" : "alert"} style={small}>
          {message.text}
        </span>
      )}
    </div>
  );
}

/** The ChatGPT part of an account's card, drawn from what the server last heard. */
export function ChatgptAccountView({ sourceId, runners, startLink = null, onChanged }: { sourceId: string; runners: ChatgptRunner[]; startLink?: Link | null; onChanged?: () => void }) {
  return (
    // Company names, account names and emails can be long with nowhere to break.
    <div className="chatgpt-account" style={{ display: "flex", flexDirection: "column", gap: 12, overflowWrap: "anywhere" }}>
      <span style={{ fontSize: 13 }}>
        <strong>Agents can't use this plan yet.</strong> You can sign in now; nothing uses the plan until a later Boss Man update.
      </span>
      {runners.length === 0 ? (
        <span className="muted" style={small}>There is no runner yet. Set one up in Settings → Server and runner, then sign in here.</span>
      ) : (
        runners.map((r) => <ChatgptSignIn key={r.companyId} sourceId={sourceId} r={r} named={runners.length > 1} startLink={startLink} onChanged={onChanged} />)
      )}
      <Fold stateKey={fundingFoldKey(sourceId, "about-signin")} label="About this sign-in" meta="where it is kept, and what it can do">
        <span style={small}>
          The sign-in is kept only on the runner, never on Boss Man's server, and Disconnect removes it. It lets Boss Man use your ChatGPT plan; it isn't your password. An agent inside the fence can't read it, so it needs the agent fence (Settings → Permissions) to be on.
        </span>
        <span className="muted" style={small}>What agents use counts against your ChatGPT plan's own limits, not an API bill. A backup of the whole machine includes the sign-in.</span>
      </Fold>
      <a href={CHATGPT_USAGE_URL} target="_blank" rel="noreferrer" style={{ fontSize: 13 }}>
        Manage usage on ChatGPT
      </a>
    </div>
  );
}

export function ChatgptAccount({ source }: { source: Pick<FundingSource, "id"> }) {
  const poll = usePoll((signal) => api<{ runners: ChatgptRunner[] }>(`/api/funding-sources/${source.id}/chatgpt`, { signal }), 30_000, `chatgpt-${source.id}`);
  if (poll.data) return <ChatgptAccountView sourceId={source.id} runners={poll.data.runners} onChanged={poll.reload} />;
  return poll.error ? <LoadError what="the ChatGPT sign-in" message={poll.error.message} onRetry={poll.reload} /> : null;
}
