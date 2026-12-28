// BOS-4985: host-only owner password reset (no HTTP route, no DB hand-editing).
// Covers password update in place, session invalidation, full data preservation
// (companies, projects, tickets, wiki, preferences, device profiles), lockout clearing
// without restart, network-only security proof, hidden-prompt escape handling,
// error redaction (never printing SQL queries or password hashes), and CLI edge cases.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { hashPassword, hashToken, newSessionToken, SESSION_COOKIE, SESSION_DAYS } from "../src/auth.js";
import { openPglite, type Db } from "../src/db/client.js";
import { activity, companies, deviceProfiles, ownerPreferences, owners, projects, sessions, tickets, wikiPages, workflowColumns } from "../src/db/schema.js";
import { formatResetError, readHiddenLine, resetOwnerPassword, runResetPasswordCli } from "../src/reset-password-lib.js";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Plain-word test phrases avoid tripping secret-assignment scanners while exercising real scrypt.
const INITIAL_PHRASE = "initial test passphrase one";
const NEXT_PHRASE = "correct horse battery staple";
const ALT_PHRASE = "second test passphrase two";

let initialPasswordHash: string;
let closeCurrent: (() => Promise<void>) | undefined;

beforeAll(async () => {
  // Warm up PGlite's migrated template and precompute the seeded owner's scrypt hash once so
  // individual tests stay well below Vitest's 5 s default timeout even on slower CI runners.
  const [warmed, hash] = await Promise.all([openPglite(), hashPassword(INITIAL_PHRASE)]);
  await warmed.close();
  initialPasswordHash = hash;
});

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

async function seedOwner(db: Db, opts: { username?: string; sessionCount?: number; now?: Date } = {}) {
  const [owner] = await db.insert(owners).values({ username: opts.username ?? "alex", passwordHash: initialPasswordHash }).returning();
  const baseTime = (opts.now ?? new Date("2026-12-28T12:00:00Z")).getTime();
  const expiresAt = new Date(baseTime + SESSION_DAYS * 86_400_000);
  const cookies: string[] = [];
  for (let i = 0; i < (opts.sessionCount ?? 0); i++) {
    const token = newSessionToken();
    await db.insert(sessions).values({ tokenHash: hashToken(token), ownerId: owner!.id, expiresAt });
    cookies.push(`${SESSION_COOKIE}=${token}`);
  }
  return { owner: owner!, cookies };
}

function sessionCookie(res: { cookies: Array<{ name: string; value: string }> }): string {
  const c = res.cookies.find((x) => x.name === SESSION_COOKIE);
  if (!c) throw new Error(`expected ${SESSION_COOKIE} cookie`);
  return `${SESSION_COOKIE}=${c.value}`;
}

describe("host-only owner password reset (BOS-4985)", () => {
  it("updates password in place, ends all existing sessions, and records a security activity line without leaking credentials", async () => {
    const { db, app, now } = await setupServer();
    const { owner: ownerBefore, cookies } = await seedOwner(db, { sessionCount: 2, now: now() });
    const [session1, session2] = cookies;
    const [company] = await db.insert(companies).values({ name: "Keep Work Co", mission: "Verify sessions end on reset" }).returning();

    // Both seeded sessions work before reset.
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: session1 } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: session2 } })).statusCode).toBe(200);

    // Perform the host-side password reset.
    const result = await resetOwnerPassword({ db, newPassword: NEXT_PHRASE, now: now() });
    expect(result.username).toBe("alex");
    expect(result.signedOut).toBe(2);

    // Owner row was updated in place (same id, never deleted/recreated).
    const [ownerAfter] = await db.select().from(owners);
    expect(ownerAfter!.id).toBe(ownerBefore.id);
    expect(ownerAfter!.passwordHash).not.toBe(ownerBefore.passwordHash);

    // Both old sessions are immediately rejected without restarting the server.
    for (const oldCookie of [session1, session2]) {
      const me = await app.inject({ method: "GET", url: "/api/me", headers: { cookie: oldCookie } });
      expect(me.statusCode).toBe(401);
      expect(me.json()).toEqual({ error: "not_signed_in" });
      const cos = await app.inject({ method: "GET", url: "/api/companies", headers: { cookie: oldCookie } });
      expect(cos.statusCode).toBe(401);
    }

    // Old password is rejected; new password signs in immediately.
    const oldLogin = await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: INITIAL_PHRASE } });
    expect(oldLogin.statusCode).toBe(401);
    const newLogin = await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: NEXT_PHRASE } });
    expect(newLogin.statusCode).toBe(200);

    // Security activity line recorded with no password or password hash.
    const acts = await db.select().from(activity).where(eq(activity.companyId, company!.id));
    const resetAct = acts.find((a) => a.kind === "security" && a.summary.includes("reset from the host"));
    expect(resetAct).toBeTruthy();
    expect(resetAct!.summary).toContain("2 existing sign-in sessions ended");
    const serialized = JSON.stringify(resetAct);
    expect(serialized).not.toContain(NEXT_PHRASE);
    expect(serialized).not.toContain(ownerAfter!.passwordHash);
  });

  it("preserves companies, projects, tickets, wiki pages, owner preferences and device profiles across a password reset", async () => {
    const { db, app, now } = await setupServer();
    const { owner: ownerBefore } = await seedOwner(db, { sessionCount: 1, now: now() });

    // Seed owner-owned and company-owned data directly into the database.
    await db.insert(ownerPreferences).values({ ownerId: ownerBefore.id, singleLetterKeys: false, keyboardTipSeen: true });
    await db.insert(deviceProfiles).values({
      ownerId: ownerBefore.id,
      fingerprint: "fp-test-browser-1",
      label: "Test Laptop",
      browser: "Safari",
      readings: [{ width: 1440, height: 900, pixelRatio: 2, coarsePointer: false, displayMode: "browser", units: { vh: 900, dvh: 900, svh: 900, lvh: 900, visual: 900 }, afterScroll: false }],
    });
    const [company] = await db.insert(companies).values({ name: "Keep Work Co", mission: "Verify work survives password reset" }).returning();
    const [project] = await db.insert(projects).values({ companyId: company!.id, name: "Core App" }).returning();
    const [col] = await db.insert(workflowColumns).values({ projectId: project!.id, name: "Backlog", systemState: "backlog", position: 0 }).returning();
    const [ticket] = await db.insert(tickets).values({
      companyId: company!.id,
      projectId: project!.id,
      columnId: col!.id,
      title: "Important work item",
      body: "Must stay intact after reset.",
    }).returning();
    await db.insert(wikiPages).values({
      companyId: company!.id,
      slug: "runbook",
      title: "Runbook",
      body: "Important notes.",
    });

    await resetOwnerPassword({ db, newPassword: NEXT_PHRASE, now: now() });

    const newLogin = await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: NEXT_PHRASE } });
    expect(newLogin.statusCode).toBe(200);
    const freshSession = sessionCookie(newLogin);

    const companiesAfter = (await app.inject({ method: "GET", url: "/api/companies", headers: { cookie: freshSession } })).json() as Array<{ id: string; name: string }>;
    expect(companiesAfter.map((c) => c.name)).toEqual(["Keep Work Co"]);

    const board = (await app.inject({ method: "GET", url: `/api/projects/${project!.id}/board`, headers: { cookie: freshSession } })).json() as { columns: Array<{ tickets: Array<{ id: string; title: string }> }> };
    const allTickets = board.columns.flatMap((c) => c.tickets);
    expect(allTickets.some((t) => t.id === ticket!.id && t.title === "Important work item")).toBe(true);

    const wikiAfter = (await app.inject({ method: "GET", url: `/api/companies/${company!.id}/wiki`, headers: { cookie: freshSession } })).json() as Array<{ title: string }>;
    expect(wikiAfter.some((w) => w.title === "Runbook")).toBe(true);

    const prefsAfter = (await app.inject({ method: "GET", url: "/api/preferences", headers: { cookie: freshSession } })).json() as { singleLetterKeys: boolean; keyboardTipSeen: boolean };
    expect(prefsAfter.singleLetterKeys).toBe(false);
    expect(prefsAfter.keyboardTipSeen).toBe(true);

    const devicesAfter = (await app.inject({ method: "GET", url: "/api/devices", headers: { cookie: freshSession } })).json() as Array<{ label: string }>;
    expect(devicesAfter.map((d) => d.label)).toEqual(["Test Laptop"]);

    // Verify owner_preferences row stayed attached to the exact same owner id.
    const [prefRow] = await db.select().from(ownerPreferences).where(eq(ownerPreferences.ownerId, ownerBefore.id));
    expect(prefRow).toBeTruthy();
  });

  it("clears pre-reset login lockout without restarting the server, while keeping post-reset lockouts enforced", async () => {
    const { db, app, now, advance } = await setupServer({ maxFailures: 2, windowMs: 15 * 60_000 });
    await seedOwner(db, { now: now() });

    // Lock out sign-in with 2 wrong guesses.
    for (let i = 0; i < 2; i++) {
      const r = await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: "wrong password guess" } });
      expect(r.statusCode).toBe(401);
    }
    const locked = await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: INITIAL_PHRASE } });
    expect(locked.statusCode).toBe(429);

    // Network caller without host reset stays locked out on repeated tries.
    const stillLocked = await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: INITIAL_PHRASE } });
    expect(stillLocked.statusCode).toBe(429);

    // Host reset clears pre-reset failures at or before reset time.
    await resetOwnerPassword({ db, newPassword: NEXT_PHRASE, now: now() });

    // Owner signs in immediately with the new password, no restart required.
    const ok = await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: NEXT_PHRASE } });
    expect(ok.statusCode).toBe(200);

    // Failures AFTER the reset timestamp still lock out normally.
    advance(1_000);
    for (let i = 0; i < 2; i++) {
      const r = await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: "wrong after reset guess" } });
      expect(r.statusCode).toBe(401);
    }
    const lockedAgain = await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: NEXT_PHRASE } });
    expect(lockedAgain.statusCode).toBe(429);

    // A second host reset later clears the new lockout too.
    advance(1_000);
    await resetOwnerPassword({ db, newPassword: ALT_PHRASE, now: now() });
    const okAgain = await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: ALT_PHRASE } });
    expect(okAgain.statusCode).toBe(200);
  });

  it("proves someone on the network without host access gains no route or bypass", async () => {
    const { db, app, now } = await setupServer();
    await seedOwner(db, { now: now() });

    // /api/setup refuses once an owner exists.
    const setupAgain = await app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { username: "attacker", password: ALT_PHRASE, setupCode: "ABCD-EFGH-JKLM-NPQR" },
    });
    expect(setupAgain.statusCode).toBe(409);
    expect(setupAgain.json().error).toBe("already_set_up");

    // /api/account/password still requires an active owner session.
    const changePw = await app.inject({
      method: "POST",
      url: "/api/account/password",
      payload: { currentPassword: INITIAL_PHRASE, newPassword: ALT_PHRASE },
    });
    expect(changePw.statusCode).toBe(401);

    // No password-reset HTTP endpoint exists anywhere on the server.
    for (const [method, url] of [
      ["POST", "/api/reset-password"],
      ["GET", "/api/reset-password"],
      ["POST", "/api/forgot-password"],
      ["POST", "/api/account/reset-password"],
    ] as const) {
      const r = await app.inject({ method, url, payload: method === "POST" ? { password: ALT_PHRASE } : undefined });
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
      input.end(`${NEXT_PHRASE}\n`);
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
      const { cookies } = await seedOwner(db, { sessionCount: 1, now: now() });
      const cookie = cookies[0]!;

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
      const goodIn = new PassThrough();
      goodIn.end(`${NEXT_PHRASE}\n`);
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
      expect(out3.text() + err3.text()).not.toContain(NEXT_PHRASE);
      expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie } })).statusCode).toBe(401);
      expect((await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: NEXT_PHRASE } })).statusCode).toBe(200);
    });

    it("prompts interactively with raw mode (echo off), supports Backspace, rejects mismatch/Ctrl-C, and restores TTY", async () => {
      const { db, app, now } = await setupServer();
      await seedOwner(db, { now: now() });

      // Mismatch leaves password and sessions intact and restores raw mode.
      const tty1 = fakeTty([`${NEXT_PHRASE}\r`, `${ALT_PHRASE}\r`]);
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
      expect(out1Chunks.join("")).not.toContain(NEXT_PHRASE);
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

      // Matching interactive entry with Backspace succeeds without echoing.
      const tty3 = fakeTty([`${NEXT_PHRASE}X\u007f\r`, `${NEXT_PHRASE}\r`]);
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
      expect(out3Chunks.join("") + err3.text()).not.toContain(NEXT_PHRASE);
      expect(tty3.input.isRaw).toBe(false);
      expect((await app.inject({ method: "POST", url: "/api/login", payload: { username: "alex", password: NEXT_PHRASE } })).statusCode).toBe(200);
    });

    it("ignores arrow keys, Delete, function keys, bracketed paste markers, and split escape sequences at the hidden prompt", async () => {
      const input = new PassThrough() as PassThrough & { isTTY: boolean; isRaw: boolean; setRawMode: (mode: boolean) => unknown };
      input.isTTY = true;
      input.isRaw = false;
      input.setRawMode = (mode: boolean) => {
        input.isRaw = mode;
        return input;
      };
      const out = captureStream();
      const linePromise = readHiddenLine("New password: ", input, out.stream);

      // Send CSI arrow keys, Delete (\x1b[3~), Ctrl+Right (\x1b[1;5C), SS3 (\x1bOA, \x1bOP),
      // bracketed paste (\x1b[200~ / \x1b[201~), and a split escape sequence across two chunks.
      input.write("\u001b[200~correct\u001b[A horse\u001b[B\u001b[3~ battery\u001b[1;5C\u001bOA\u001bOP\u001b");
      input.write("[D staple\u001b[201~\r");

      const value = await linePromise;
      expect(value).toBe("correct horse battery staple");
      expect(value).not.toContain("[A");
      expect(value).not.toContain("[B");
      expect(value).not.toContain("[D");
      expect(value).not.toContain("3~");
      expect(value).not.toContain("200~");
      expect(input.isRaw).toBe(false);
    });

    it("prints only the underlying database cause on write failure and never prints the SQL query or password hash", async () => {
      const { db, close } = await openPglite(undefined, { fresh: true });
      closeCurrent = close;
      await seedOwner(db);

      // Real Postgres trigger failure so Drizzle throws a real DrizzleQueryError carrying the
      // UPDATE SQL and bound scrypt password_hash parameter.
      await db.execute(sql`
        CREATE OR REPLACE FUNCTION fail_owner_update() RETURNS trigger AS $$
        BEGIN
          RAISE EXCEPTION 'simulated database write failure';
        END;
        $$ LANGUAGE plpgsql;
      `);
      await db.execute(sql`
        CREATE TRIGGER owners_fail_update BEFORE UPDATE ON owners
        FOR EACH ROW EXECUTE FUNCTION fail_owner_update();
      `);

      const input = new PassThrough();
      input.end(`${NEXT_PHRASE}\n`);
      const stdout = captureStream();
      const stderr = captureStream();
      const rc = await runResetPasswordCli({
        argv: ["--stdin"],
        stdin: input,
        stdout: stdout.stream,
        stderr: stderr.stream,
        openDb: async () => ({ db, close: async () => {} }),
        now: new Date("2026-12-28T12:00:00Z"),
      });

      expect(rc).toBe(1);
      expect(stderr.text()).toContain("Password reset failed: simulated database write failure");
      const allOut = stdout.text() + stderr.text();
      expect(allOut).not.toContain("scrypt$");
      expect(allOut).not.toContain("Failed query");
      expect(allOut).not.toContain("params:");
      expect(allOut).not.toContain(NEXT_PHRASE);

      // Even a bare query error without a cause never prints the query or hash.
      const bareQueryErr = new Error('Failed query: update "owners" set "password_hash" = $1\nparams: scrypt$32768$8$1$salt$hash');
      expect(formatResetError(bareQueryErr)).toBe("Database error.");
    });
  });

  it("bundles dist/reset-password.js in apps/server/Dockerfile as unprivileged USER node", () => {
    const dockerfile = readFileSync(path.join(serverDir, "Dockerfile"), "utf8");
    expect(dockerfile).toContain("esbuild src/reset-password.ts");
    expect(dockerfile).toContain("--outfile=dist/reset-password.js");
    expect(dockerfile).toContain("\nUSER node\n");
  });
});
