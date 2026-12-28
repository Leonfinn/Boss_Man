// BOS-4985: host-only owner password reset (no HTTP route, no DB hand-editing).
// Covers password update in place, session invalidation, full data preservation
// (companies, agents, projects, tickets, wiki, preferences, device profiles),
// lockout clearing without restart, network-only security proof, and CLI edge cases.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { activity, ownerPreferences, owners, sessions } from "../src/db/schema.js";
import { resetOwnerPassword, runResetPasswordCli } from "../src/reset-password-lib.js";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let closeCurrent: (() => Promise<void>) | undefined;
afterEach(async () => {
  await closeCurrent?.();
  closeCurrent = undefined;
});

function captureStream() {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk.toString("utf8"));
      cb();
    },
  });
  return { stream, text: () => chunks.join("") };
}

function fakeTty(chunks: string[]) {
  const input = new PassThrough() as PassThrough & { isTTY: boolean; isRaw: boolean; setRawMode: (mode: boolean) => unknown };
  const rawTransitions: boolean[] = [];
  input.isTTY = true;
  input.isRaw = false;
  input.setRawMode = (mode: boolean) => {
    input.isRaw = mode;
    rawTransitions.push(mode);
    return input;
  };
  let idx = 0;
  // Feed one chunk per prompt write so two interactive prompts receive their own lines without fixed timers.
  const feedNext = () => {
    const next = chunks[idx++];
    if (next !== undefined) queueMicrotask(() => input.write(next));
  };
  return { input, rawTransitions, feedNext };
}

async function setupServer(opts: { maxFailures?: number; windowMs?: number; startTime?: number } = {}) {
  const { db, close } = await openPglite();
  let clock = opts.startTime ?? Date.parse("2026-12-28T12:00:00Z"); // test-clock-ok: pinned injectable clock, never compared to real Date.now()
  const built = await buildApp({
    db,
    master: { version: 1, key: randomBytes(32) },
    secureCookies: false,
    tickOnWake: false,
    setupCode: "ABCD-EFGH-JKLM-NPQR",
    loginLimits: opts.maxFailures ? { maxFailures: opts.maxFailures, windowMs: opts.windowMs ?? 15 * 60_000 } : undefined,
    now: () => new Date(clock),
  });
  closeCurrent = async () => {
    await built.app.close();
    await close();
  };
  return {
    db,
    app: built.app,
    now: () => new Date(clock),
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

function sessionCookie(res: { cookies: Array<{ name: string; value: string }> }): string {
  const c = res.cookies.find((x) => x.name === "bm_session");
  if (!c) throw new Error("expected bm_session cookie");
  return `bm_session=${c.value}`;
}

describe("host-only owner password reset (BOS-4985)", () => {
  it("updates password in place, ends all existing sessions, and preserves companies, tickets, wiki, preferences and device profiles", async () => {
    const { db, app, now } = await setupServer();

    const setupRes = await app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { username: "alex", password: "old-secret-password-123", setupCode: "ABCD-EFGH-JKLM-NPQR" },
    });
    expect(setupRes.statusCode).toBe(201);
    const session1 = sessionCookie(setupRes);

    // Second active browser session for the same owner.
    const loginRes = await app.inject({
      method: "POST",
      url: "/api/login",
      payload: { username: "alex", password: "old-secret-password-123" },
    });
    expect(loginRes.statusCode).toBe(200);
    const session2 = sessionCookie(loginRes);
    expect(session2).not.toBe(session1);

    const [ownerBefore] = await db.select().from(owners);
    expect(ownerBefore).toBeTruthy();

    // Seed owner preferences, device profile, company, project, ticket and wiki page.
    const prefRes = await app.inject({
      method: "PATCH",
      url: "/api/preferences",
      headers: { cookie: session1 },
      payload: { singleLetterKeys: false, keyboardTipSeen: true },
    });
    expect(prefRes.statusCode).toBe(200);

    const devRes = await app.inject({
      method: "POST",
      url: "/api/devices",
      headers: { cookie: session1 },
      payload: {
        fingerprint: "fp-test-browser-1",
        label: "Test Laptop",
        browser: "Safari",
        readings: [{ width: 1440, height: 900, pixelRatio: 2, coarsePointer: false, displayMode: "browser", units: { vh: 900, dvh: 900, svh: 900, lvh: 900, visual: 900 }, afterScroll: false }],
      },
    });
    expect(devRes.statusCode).toBe(200);

    const coRes = await app.inject({
      method: "POST",
      url: "/api/companies",
      headers: { cookie: session1 },
      payload: { name: "Keep Work Co", mission: "Verify work survives password reset" },
    });
    expect(coRes.statusCode).toBe(201);
    const { company } = coRes.json() as { company: { id: string } };

    const projRes = await app.inject({
      method: "POST",
      url: `/api/companies/${company.id}/projects`,
      headers: { cookie: session1 },
      payload: { name: "Core App" },
    });
    expect(projRes.statusCode).toBe(201);
    const project = projRes.json() as { id: string };

    const ticketRes = await app.inject({
      method: "POST",
      url: `/api/projects/${project.id}/tickets`,
      headers: { cookie: session1 },
      payload: { title: "Important work item", body: "Must stay intact after reset." },
    });
    expect(ticketRes.statusCode).toBe(201);
    const ticket = ticketRes.json() as { id: string };

    const wikiRes = await app.inject({
      method: "POST",
      url: `/api/companies/${company.id}/wiki`,
      headers: { cookie: session1 },
      payload: { title: "Runbook", body: "Important notes." },
    });
    expect(wikiRes.statusCode).toBe(201);

    // Both sessions work before reset.
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: session1 } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: session2 } })).statusCode).toBe(200);

    // Perform the host-side password reset.
    const nextPhrase = "correct horse battery staple";
    const result = await resetOwnerPassword({ db, newPassword: nextPhrase, now: now() });
    expect(result.username).toBe("alex");
    expect(result.signedOut).toBe(2);

    // Owner row was updated in place (same id, never deleted/recreated).
    const [ownerAfter] = await db.select().from(owners);
    expect(ownerAfter!.id).toBe(ownerBefore!.id);
    expect(ownerAfter!.passwordHash).not.toBe(ownerBefore!.passwordHash);

    // Both old sessions are immediately rejected without restarting the server.
    for (const oldCookie of [session1, session2]) {
      const me = await app.inject({ method: "GET", url: "/api/me", headers: { cookie: oldCookie } });
      expect(me.statusCode).toBe(401);
      expect(me.json()).toEqual({ error: "not_signed_in" });
      const cos = await app.inject({ method: "GET", url: "/api/companies", headers: { cookie: oldCookie } });
      expect(cos.statusCode).toBe(401);
    }

    // Old password is rejected.
    const oldLogin = await app.inject({
      method: "POST",
      url: "/api/login",
      payload: { username: "alex", password: "old-secret-password-123" },
    });
    expect(oldLogin.statusCode).toBe(401);

    // New password signs in immediately.
    const newLogin = await app.inject({
      method: "POST",
      url: "/api/login",
      payload: { username: "alex", password: nextPhrase },
    });
    expect(newLogin.statusCode).toBe(200);
    const freshSession = sessionCookie(newLogin);

    // All company data, ticket, wiki page, owner preferences and device profiles survived intact.
    const companiesAfter = (await app.inject({ method: "GET", url: "/api/companies", headers: { cookie: freshSession } })).json() as Array<{ id: string; name: string }>;
    expect(companiesAfter.map((c) => c.name)).toEqual(["Keep Work Co"]);

    const board = (await app.inject({ method: "GET", url: `/api/projects/${project.id}/board`, headers: { cookie: freshSession } })).json() as { columns: Array<{ tickets: Array<{ id: string; title: string }> }> };
    const allTickets = board.columns.flatMap((c) => c.tickets);
    expect(allTickets.some((t) => t.id === ticket.id && t.title === "Important work item")).toBe(true);

    const wikiAfter = (await app.inject({ method: "GET", url: `/api/companies/${company.id}/wiki`, headers: { cookie: freshSession } })).json() as Array<{ title: string }>;
    expect(wikiAfter.some((w) => w.title === "Runbook")).toBe(true);

    const prefsAfter = (await app.inject({ method: "GET", url: "/api/preferences", headers: { cookie: freshSession } })).json() as { singleLetterKeys: boolean; keyboardTipSeen: boolean };
    expect(prefsAfter.singleLetterKeys).toBe(false);
    expect(prefsAfter.keyboardTipSeen).toBe(true);

    const devicesAfter = (await app.inject({ method: "GET", url: "/api/devices", headers: { cookie: freshSession } })).json() as Array<{ label: string }>;
    expect(devicesAfter.map((d) => d.label)).toEqual(["Test Laptop"]);

    // Verify owner_preferences row stayed attached to the same owner id.
    const [prefRow] = await db.select().from(ownerPreferences).where(eq(ownerPreferences.ownerId, ownerBefore!.id));
    expect(prefRow).toBeTruthy();

    // Security activity line recorded with no password or password hash.
    const acts = await db.select().from(activity).where(eq(activity.companyId, company.id));
    const resetAct = acts.find((a) => a.kind === "security" && a.summary.includes("reset from the host"));
    expect(resetAct).toBeTruthy();
    expect(resetAct!.summary).toContain("2 existing sign-in sessions ended");
    const serialized = JSON.stringify(resetAct);
    expect(serialized).not.toContain(nextPhrase);
    expect(serialized).not.toContain(ownerAfter!.passwordHash);
  });

  it("clears pre-reset login lockout without restarting the server, while keeping post-reset lockouts enforced", async () => {
    const { db, app, now, advance } = await setupServer({ maxFailures: 3, windowMs: 15 * 60_000 });

    await app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { username: "alex", password: "initial-password-1234", setupCode: "ABCD-EFGH-JKLM-NPQR" },
    });

    // Lock out sign-in with 3 wrong guesses.
    for (let i = 0; i < 3; i++) {
      const r = await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: "wrong-password-guess" } });
      expect(r.statusCode).toBe(401);
    }
    const locked = await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: "initial-password-1234" } });
    expect(locked.statusCode).toBe(429);

    // Network caller without host reset stays locked out on repeated tries.
    const stillLocked = await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: "initial-password-1234" } });
    expect(stillLocked.statusCode).toBe(429);

    // Host reset clears pre-reset failures at or before reset time.
    await resetOwnerPassword({ db, newPassword: "recovered-password-5678", now: now() });

    // Owner signs in immediately with the new password, no restart required.
    const ok = await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: "recovered-password-5678" } });
    expect(ok.statusCode).toBe(200);

    // Failures AFTER the reset timestamp still lock out normally.
    advance(1_000);
    for (let i = 0; i < 3; i++) {
      const r = await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: "wrong-after-reset-12" } });
      expect(r.statusCode).toBe(401);
    }
    const lockedAgain = await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: "recovered-password-5678" } });
    expect(lockedAgain.statusCode).toBe(429);

    // A second host reset later clears the new lockout too.
    advance(1_000);
    await resetOwnerPassword({ db, newPassword: "recovered-again-90123", now: now() });
    const okAgain = await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: "recovered-again-90123" } });
    expect(okAgain.statusCode).toBe(200);
  });

  it("proves someone on the network without host access gains no route or bypass", async () => {
    const { app } = await setupServer();
    await app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { username: "alex", password: "network-security-1234", setupCode: "ABCD-EFGH-JKLM-NPQR" },
    });

    // /api/setup refuses once an owner exists.
    const setupAgain = await app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { username: "attacker", password: "attacker-password-123", setupCode: "ABCD-EFGH-JKLM-NPQR" },
    });
    expect(setupAgain.statusCode).toBe(409);
    expect(setupAgain.json().error).toBe("already_set_up");

    // /api/account/password still requires an active owner session.
    const changePw = await app.inject({
      method: "POST",
      url: "/api/account/password",
      payload: { currentPassword: "network-security-1234", newPassword: "attacker-password-123" },
    });
    expect(changePw.statusCode).toBe(401);

    // No password-reset HTTP endpoint exists anywhere on the server.
    for (const [method, url] of [
      ["POST", "/api/reset-password"],
      ["GET", "/api/reset-password"],
      ["POST", "/api/forgot-password"],
      ["POST", "/api/account/reset-password"],
    ] as const) {
      const r = await app.inject({ method, url, payload: method === "POST" ? { password: "attacker-password-123" } : undefined });
      expect(r.statusCode, `${method} ${url}`).toBe(404);
    }
  });

  describe("CLI edge cases (runResetPasswordCli)", () => {
    it("refuses passwords passed as CLI arguments with exit 2 and makes no DB call", async () => {
      let opened = false;
      const stdout = captureStream();
      const stderr = captureStream();
      const code = await runResetPasswordCli({
        argv: ["my-secret-password-in-argv"],
        stdin: new PassThrough(),
        stdout: stdout.stream,
        stderr: stderr.stream,
        openDb: async () => {
          opened = true;
          throw new Error("should not connect");
        },
      });
      expect(code).toBe(2);
      expect(opened).toBe(false);
      expect(stderr.text()).toContain("shell history");
      expect(stdout.text() + stderr.text()).not.toContain("my-secret-password-in-argv");
    });

    it("fails cleanly without a TTY unless --stdin is passed", async () => {
      const stdout = captureStream();
      const stderr = captureStream();
      const code = await runResetPasswordCli({
        argv: [],
        stdin: new PassThrough(),
        stdout: stdout.stream,
        stderr: stderr.stream,
        openDb: async () => {
          throw new Error("should not connect");
        },
      });
      expect(code).toBe(1);
      expect(stderr.text()).toContain("docker exec -it");
      expect(stderr.text()).toContain("--stdin");
    });

    it("fails cleanly with exit 1 when no owner account exists yet", async () => {
      const { db } = await setupServer();
      const input = new PassThrough();
      input.end("some-valid-password-123\n");
      const stdout = captureStream();
      const stderr = captureStream();
      const code = await runResetPasswordCli({
        argv: ["--stdin"],
        stdin: input,
        stdout: stdout.stream,
        stderr: stderr.stream,
        openDb: async () => ({ db, close: async () => {} }),
      });
      expect(code).toBe(1);
      expect(stderr.text()).toContain("No owner account exists yet");
    });

    it("supports --stdin, never echoes the password, and rejects short or overly long passwords without touching sessions", async () => {
      const { db, app, now } = await setupServer();
      const s = await app.inject({
        method: "POST",
        url: "/api/setup",
        payload: { username: "alex", password: "original-password-123", setupCode: "ABCD-EFGH-JKLM-NPQR" },
      });
      const cookie = sessionCookie(s);

      // Too short (< 12 chars): exit 1, session untouched.
      const shortIn = new PassThrough();
      shortIn.end("short-pw\n");
      const out1 = captureStream();
      const err1 = captureStream();
      const rc1 = await runResetPasswordCli({
        argv: ["--stdin"],
        stdin: shortIn,
        stdout: out1.stream,
        stderr: err1.stream,
        openDb: async () => ({ db, close: async () => {} }),
      });
      expect(rc1).toBe(1);
      expect(err1.text()).toContain("at least 12 characters");
      expect(out1.text() + err1.text()).not.toContain("short-pw");
      expect((await db.select().from(sessions)).length).toBe(1);
      expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie } })).statusCode).toBe(200);

      // Too long (> 256 chars): exit 1, session untouched.
      const longPw = "a".repeat(257);
      const longIn = new PassThrough();
      longIn.end(`${longPw}\n`);
      const out2 = captureStream();
      const err2 = captureStream();
      const rc2 = await runResetPasswordCli({
        argv: ["--stdin"],
        stdin: longIn,
        stdout: out2.stream,
        stderr: err2.stream,
        openDb: async () => ({ db, close: async () => {} }),
      });
      expect(rc2).toBe(1);
      expect(err2.text()).toContain("at most 256 characters");
      expect(out2.text() + err2.text()).not.toContain(longPw);
      expect((await db.select().from(sessions)).length).toBe(1);

      // Valid --stdin reset: exit 0, session cleared, password never printed.
      const newPw = "stdin-reset-secret-999";
      const goodIn = new PassThrough();
      goodIn.end(`${newPw}\n`);
      const out3 = captureStream();
      const err3 = captureStream();
      const rc3 = await runResetPasswordCli({
        argv: ["--stdin"],
        stdin: goodIn,
        stdout: out3.stream,
        stderr: err3.stream,
        openDb: async () => ({ db, close: async () => {} }),
        now: now(),
      });
      expect(rc3).toBe(0);
      expect(out3.text()).toContain('Password updated for owner "alex".');
      expect(out3.text()).toContain("Ended 1 existing sign-in session.");
      expect(out3.text() + err3.text()).not.toContain(newPw);
      expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie } })).statusCode).toBe(401);
      expect((await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: newPw } })).statusCode).toBe(200);
    });

    it("prompts interactively with raw mode (echo off), supports Backspace, rejects mismatch/Ctrl-C, and restores TTY", async () => {
      const { db, app, now } = await setupServer();
      await app.inject({
        method: "POST",
        url: "/api/setup",
        payload: { username: "alex", password: "original-password-123", setupCode: "ABCD-EFGH-JKLM-NPQR" },
      });

      // Mismatch leaves password and sessions intact and restores raw mode.
      const tty1 = fakeTty(["first-valid-password-1\r", "different-password-2\r"]);
      const out1Chunks: string[] = [];
      const out1 = new Writable({
        write(chunk, _enc, cb) {
          const s = chunk.toString("utf8");
          out1Chunks.push(s);
          if (s.includes("New password") || s.includes("Type the new password again")) tty1.feedNext();
          cb();
        },
      });
      const err1 = captureStream();
      const rc1 = await runResetPasswordCli({
        argv: [],
        stdin: tty1.input,
        stdout: out1,
        stderr: err1.stream,
        openDb: async () => ({ db, close: async () => {} }),
      });
      expect(rc1).toBe(1);
      expect(out1Chunks.join("")).toContain('Resetting password for owner account "alex".');
      expect(out1Chunks.join("")).not.toContain("first-valid-password-1");
      expect(err1.text()).toContain("do not match");
      expect(tty1.rawTransitions).toEqual([true, false, true, false]);
      expect(tty1.input.isRaw).toBe(false);

      // Ctrl-C cancels cleanly and restores raw mode.
      const tty2 = fakeTty(["partial\u0003"]);
      const out2 = new Writable({
        write(chunk, _enc, cb) {
          if (chunk.toString("utf8").includes("New password")) tty2.feedNext();
          cb();
        },
      });
      const err2 = captureStream();
      const rc2 = await runResetPasswordCli({
        argv: [],
        stdin: tty2.input,
        stdout: out2,
        stderr: err2.stream,
        openDb: async () => ({ db, close: async () => {} }),
      });
      expect(rc2).toBe(1);
      expect(err2.text()).toContain("Cancelled");
      expect(tty2.input.isRaw).toBe(false);

      // Matching interactive entry with a typo fixed via Backspace succeeds without echoing.
      const tty3 = fakeTty(["interactive-passX\u007f-1234\r", "interactive-pass-1234\r"]);
      const out3Chunks: string[] = [];
      const out3 = new Writable({
        write(chunk, _enc, cb) {
          const s = chunk.toString("utf8");
          out3Chunks.push(s);
          if (s.includes("New password") || s.includes("Type the new password again")) tty3.feedNext();
          cb();
        },
      });
      const err3 = captureStream();
      const rc3 = await runResetPasswordCli({
        argv: [],
        stdin: tty3.input,
        stdout: out3,
        stderr: err3.stream,
        openDb: async () => ({ db, close: async () => {} }),
        now: now(),
      });
      expect(rc3).toBe(0);
      expect(out3Chunks.join("")).toContain('Password updated for owner "alex".');
      expect(out3Chunks.join("") + err3.text()).not.toContain("interactive-pass");
      expect(tty3.input.isRaw).toBe(false);
      expect((await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: "interactive-pass-1234" } })).statusCode).toBe(200);
    });
  });

  it("bundles dist/reset-password.js in apps/server/Dockerfile as unprivileged USER node", () => {
    const dockerfile = readFileSync(path.join(serverDir, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("esbuild src/reset-password.ts");
    expect(dockerfile).toContain("--outfile=dist/reset-password.js");
    expect(dockerfile).toContain("\nUSER node\n");
  });
});
