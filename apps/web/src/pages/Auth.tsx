import { useState, type FormEvent } from "react";
import { api, ApiError } from "../api";
import { art } from "../brand";

/** First run creates the one owner account; after that it's a login. */
export function Auth({ firstRun: firstRunProp, onDone }: { firstRun: boolean; onDone: (username: string) => void }) {
  const [signIn, setSignIn] = useState(false);
  const firstRun = firstRunProp && !signIn;
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [setupCode, setSetupCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (firstRun && password !== again) {
      setError("The two passwords don't match.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ username: string }>(firstRun ? "/api/setup" : "/api/login", {
        method: "POST",
        body: firstRun ? { username, password, setupCode: setupCode.trim() } : { username, password },
      });
      // The password is no longer needed, and the form can stay on screen while the app re-reads the
      // session (BOS-2689), so it isn't left holding a password and a full box blocks the resubmit.
      setPassword("");
      setAgain("");
      setSetupCode("");
      onDone(res.username);
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      setError(
        status === 401
          ? "Wrong username or password."
          : status === 429
            ? (err as ApiError).message
            : status === 400 && !(err as ApiError).sentByServer
              ? "The password needs at least 12 characters."
              : (err as Error).message,
      );
      // An owner account exists already: offer the sign-in form instead of a dead end.
      if (err instanceof ApiError && err.code === "already_set_up") {
        setSignIn(true);
        setSetupCode("");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="auth">
      <form onSubmit={submit}>
        <img className="logo" src={art.logo} alt="Boss Man, the AI agent manager" />
        {firstRun && (
          <>
            <p>Boss Man runs a team of AI agents for you. Setup takes about 15 minutes.</p>
            <p className="muted">Create the owner account. There's only one, and it controls every company in this Boss Man.</p>
          </>
        )}
        <div className="field">
          <label htmlFor="username">Username</label>
          <input id="username" autoComplete="username" required value={username} onChange={(e) => setUsername(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="password">Password</label>
          <input id="password" type="password" autoComplete={firstRun ? "new-password" : "current-password"} required minLength={12} aria-describedby={firstRun ? "password-hint" : undefined} value={password} onChange={(e) => setPassword(e.target.value)} />
          {firstRun ? (
            <small id="password-hint" className="muted">
              At least 12 characters. Write it down: there is no reset email. If you forget it, you can set a new one from the machine Boss Man runs on.
            </small>
          ) : (
            <details>
              <summary>Forgot your password?</summary>
              <p className="muted">
                There is no reset email. You can set a new password from a terminal on the machine Boss Man runs on. Your companies and work stay as they are. Find how you installed Boss Man below, then copy the whole command.
              </p>
              <p>
                <strong>Ready-made images on Linux or Proxmox:</strong> run this on the machine. On Proxmox, that means inside the VM, not on the Proxmox server itself.
              </p>
              <pre className="chapter-text">
                <code>{`C=$(docker ps -q --filter label=com.bossman.install=boss-man --filter label=com.bossman.colour | head -n 1); if [ -n "$C" ]; then docker exec -it "$C" node dist/reset-password.js; else echo "No running Boss Man server was found. If a line above says permission denied, type sudo -i and run this again. If not, check that Boss Man is started and that this is the machine it runs on. If your install has its own project name, use that name in the command in place of boss-man."; false; fi`}</code>
              </pre>
              <p>
                <strong>An app on TrueNAS:</strong> open <strong>System → Shell</strong>. If Docker answers "permission denied", type <code>sudo -i</code> first. Then run:
              </p>
              <pre className="chapter-text">
                <code>{`C=$(docker ps -q --filter label=com.bossman.install=ix-boss-man --filter label=com.bossman.colour | head -n 1); if [ -n "$C" ]; then docker exec -it "$C" node dist/reset-password.js; else echo "No running Boss Man server was found. If a line above says permission denied, type sudo -i and run this again. If not, check that Boss Man is started and that this is the machine it runs on. If your install has its own project name, use that name in the command in place of boss-man."; false; fi`}</code>
              </pre>
              <p>
                <strong>Built from its code:</strong> go to the folder that holds the code (for example <code>/opt/boss-man/src</code>), then run:
              </p>
              <pre className="chapter-text">
                <code>{`S=$(docker compose ps --services --status running | { f=""; while IFS= read -r s; do case "$s" in server|server-blue|server-green) if docker compose exec -T "$s" test -f dist/reset-password.js 2>/dev/null </dev/null; then echo "$s"; exit 0; fi; [ -n "$f" ] || f="$s" ;; esac; done; [ -z "$f" ] || echo "$f"; }); if [ -n "$S" ]; then docker compose exec "$S" node dist/reset-password.js; else echo "No running Boss Man server was found. Run this in the folder that holds the Boss Man code. If a line above says permission denied, type sudo -i, go back to that folder and run this again. If not, check that Boss Man is started."; false; fi`}</code>
              </pre>
            </details>
          )}
        </div>
        {firstRun && (
          <>
            <div className="field">
              <label htmlFor="password-again">Type the password again</label>
              <input id="password-again" type="password" autoComplete="new-password" required value={again} onChange={(e) => setAgain(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="setup-code">Setup code</label>
              <input id="setup-code" autoComplete="one-time-code" required placeholder="XXXX-XXXX-XXXX-XXXX" aria-describedby="setup-code-hint" value={setupCode} onChange={(e) => setSetupCode(e.target.value)} />
              <small id="setup-code-hint" className="muted">
                Printed when Boss Man installed.
              </small>
              <details>
                <summary>Can't find the code?</summary>
                <p className="muted">You can see it again. The code stays the same.</p>
                <p>If you installed from ready-made images with a command, run this in the folder you installed it in:</p>
                <pre className="chapter-text">
                  <code>docker compose --env-file images.env -f docker-compose.images.yml run --rm setup</code>
                </pre>
                <p>If you built Boss Man from its code, run this in its folder:</p>
                <pre className="chapter-text">
                  <code>docker compose logs server | grep "One-time setup code"</code>
                </pre>
                <p>
                  If you installed it as an app on TrueNAS, there is nothing to run: on the Apps screen, open <code>boss-man</code>. In <strong>Workloads</strong>, press <strong>View Logs</strong> on the <code>setup</code> row, then <strong>Connect</strong>.
                </p>
              </details>
            </div>
          </>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <button className="btn primary" type="submit" disabled={busy}>
          {firstRun ? "Create owner account" : "Log in"}
        </button>
      </form>
    </main>
  );
}
