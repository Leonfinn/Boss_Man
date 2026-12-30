// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Auth } from "../src/pages/Auth";
import { stubFetchByUrl } from "./stub-fetch";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const fill = () => {
  fireEvent.change(screen.getByLabelText("Username"), { target: { value: "leon" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "correct horse battery" } });
  fireEvent.click(screen.getByRole("button", { name: "Log in" }));
};

describe("login", () => {
  it("shows the logo and passes the lockout message through (R45)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "too_many_attempts", message: "Too many failed logins. Try again in 15 minutes." }), { status: 429 })));
    render(<Auth firstRun={false} onDone={() => {}} />);
    expect(screen.getByRole("img", { name: "Boss Man, the AI agent manager" })).toBeTruthy();
    fill();
    expect((await screen.findByRole("alert")).textContent).toBe("Too many failed logins. Try again in 15 minutes.");
  });

  it("logs in without asking for a setup code", async () => {
    const onDone = vi.fn();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ username: "leon" }), { status: 200 })));
    render(<Auth firstRun={false} onDone={onDone} />);
    expect(screen.queryByLabelText("Setup code")).toBeNull();
    fill();
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledWith("leon"));
  });
});

describe("first run (BOS-2826)", () => {
  it("explains the account, hints the password and asks for it twice", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ username: "leon" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    render(<Auth firstRun={true} onDone={() => {}} />);
    expect(screen.getByText(/about 15 minutes/)).toBeTruthy();
    expect(screen.getByText(/every company in this Boss Man/)).toBeTruthy();
    const box = screen.getByLabelText("Password", { selector: "input" });
    expect(document.getElementById(box.getAttribute("aria-describedby")!)!.textContent).toBe(
      "At least 12 characters. Write it down: there is no reset email. If you forget it, you can set a new one from the machine Boss Man runs on.",
    );
    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "leon" } });
    fireEvent.change(box, { target: { value: "correct horse battery" } });
    fireEvent.change(screen.getByLabelText("Type the password again"), { target: { value: "correct horse batterx" } });
    const codeBox = screen.getByLabelText("Setup code");
    expect(document.getElementById(codeBox.getAttribute("aria-describedby")!)!.textContent).toBe("Printed when Boss Man installed.");
    fireEvent.change(codeBox, { target: { value: "ABCD-EFGH-JKLM-NPQR" } });
    fireEvent.click(screen.getByRole("button", { name: "Create owner account" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The two passwords don't match.");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the setup code to /api/setup on first run (BOS-4208)", async () => {
    const onDone = vi.fn();
    const fetchMock = stubFetchByUrl({ "/api/setup": () => new Response(JSON.stringify({ username: "leon" }), { status: 201 }) });
    render(<Auth firstRun={true} onDone={onDone} />);
    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "leon" } });
    fireEvent.change(screen.getByLabelText("Password", { selector: "input" }), { target: { value: "correct horse battery" } });
    fireEvent.change(screen.getByLabelText("Type the password again"), { target: { value: "correct horse battery" } });
    fireEvent.change(screen.getByLabelText("Setup code"), { target: { value: "  ABCD-EFGH-JKLM-NPQR  " } });
    fireEvent.click(screen.getByRole("button", { name: "Create owner account" }));
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledWith("leon"));
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(String(init.body))).toEqual({ username: "leon", password: "correct horse battery", setupCode: "ABCD-EFGH-JKLM-NPQR" });
  });
});

describe("first run refusals (BOS-3640)", () => {
  const submitFirstRun = () => {
    fireEvent.change(screen.getByLabelText("Username"), { target: { value: "leon" } });
    fireEvent.change(screen.getByLabelText("Password", { selector: "input" }), { target: { value: "correct horse battery" } });
    fireEvent.change(screen.getByLabelText("Type the password again"), { target: { value: "correct horse battery" } });
    fireEvent.change(screen.getByLabelText("Setup code"), { target: { value: "ABCD-EFGH-JKLM-NPQR" } });
    fireEvent.click(screen.getByRole("button", { name: "Create owner account" }));
  };

  it("says an owner account exists and offers the sign-in form", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "already_set_up" }), { status: 409 })));
    render(<Auth firstRun={true} onDone={() => {}} />);
    submitFirstRun();
    expect((await screen.findByRole("alert")).textContent).toBe("This Boss Man already has an owner account. Sign in instead.");
    expect(screen.getByRole("button", { name: "Log in" })).toBeTruthy();
    expect(screen.queryByLabelText("Type the password again")).toBeNull();
    expect(screen.queryByLabelText("Setup code")).toBeNull();
  });

  it("shows the server's message when the setup code is wrong (BOS-4208)", async () => {
    const message = `That setup code does not match. "Can't find the code?" shows how to print it again.`;
    stubFetchByUrl({ "/api/setup": () => new Response(JSON.stringify({ error: "invalid_setup_code", message }), { status: 403 }) });
    render(<Auth firstRun={true} onDone={() => {}} />);
    submitFirstRun();
    expect((await screen.findByRole("alert")).textContent).toBe(message);
  });

  it("says how to see a lost setup code again, for each kind of install, and not on sign-in (BOS-4208, BOS-4545)", () => {
    const { rerender } = render(<Auth firstRun={true} onDone={() => {}} />);
    const help = screen.getByText("Can't find the code?").closest("details")!;
    // A TrueNAS app has no folder to run a command in: its route is the app's own log, with no shell.
    expect(help.textContent).toContain("on the Apps screen, open boss-man. In Workloads, press View Logs on the setup row, then Connect.");
    expect([...help.querySelectorAll("pre code")].map((c) => c.textContent)).toEqual([
      "docker compose --env-file images.env -f docker-compose.images.yml run --rm setup",
      'docker compose logs server | grep "One-time setup code"',
    ]);
    rerender(<Auth firstRun={false} onDone={() => {}} />);
    expect(screen.queryByText("Can't find the code?")).toBeNull();
  });

  it("says how to reset a forgotten password on sign-in, for each kind of install, and not on first run (BOS-4985)", () => {
    const { rerender } = render(<Auth firstRun={false} onDone={() => {}} />);
    const help = screen.getByText("Forgot your password?").closest("details")!;
    expect(help.textContent).toContain("There is no reset email.");
    expect(help.textContent).toContain("Your companies and work stay as they are.");
    expect([...help.querySelectorAll("pre code")].map((c) => c.textContent)).toEqual([
      'C=$(docker ps -q --filter label=com.bossman.install=boss-man --filter label=com.bossman.colour | head -n 1); if [ -n "$C" ]; then docker exec -it "$C" node dist/reset-password.js; else echo "No running Boss Man server was found. If a line above says permission denied, type sudo -i and run this again. If not, check that Boss Man is started and that this is the machine it runs on. If your install has its own project name, use that name in the command in place of boss-man."; false; fi',
      'C=$(docker ps -q --filter label=com.bossman.install=ix-boss-man --filter label=com.bossman.colour | head -n 1); if [ -n "$C" ]; then docker exec -it "$C" node dist/reset-password.js; else echo "No running Boss Man server was found. If a line above says permission denied, type sudo -i and run this again. If not, check that Boss Man is started and that this is the machine it runs on. If your install has its own project name, use that name in the command in place of boss-man."; false; fi',
      // test-lines-ok: expected copyable host command string, not executed by the test
      'S=$(docker compose ps --services --status running | { f=""; while IFS= read -r s; do case "$s" in server|server-blue|server-green) if docker compose exec -T "$s" test -f dist/reset-password.js 2>/dev/null </dev/null; then echo "$s"; exit 0; fi; [ -n "$f" ] || f="$s" ;; esac; done; [ -z "$f" ] || echo "$f"; }); if [ -n "$S" ]; then docker compose exec "$S" node dist/reset-password.js; else echo "No running Boss Man server was found. Run this in the folder that holds the Boss Man code. If a line above says permission denied, type sudo -i, go back to that folder and run this again. If not, check that Boss Man is started."; false; fi',
    ]);
    rerender(<Auth firstRun={true} onDone={() => {}} />);
    expect(screen.queryByText("Forgot your password?")).toBeNull();
  });

  it("shows the server's own sentence for a refused input, not the fixed 12-character line", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "weak_password", message: "That password is on a list of common passwords." }), { status: 400 })));
    render(<Auth firstRun={true} onDone={() => {}} />);
    submitFirstRun();
    expect((await screen.findByRole("alert")).textContent).toBe("That password is on a list of common passwords.");
  });
});
