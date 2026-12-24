import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp, type AppOptions } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { owners, settings } from "../src/db/schema.js";
import { generateSetupCode, resolveInitialSetupCode, SETUP_CODE_SETTING_KEY, setupCodesMatch } from "../src/setup-code.js";

const closers: (() => Promise<void>)[] = [];
const dirs: string[] = [];

async function makeSetupApp(opts: Partial<AppOptions> = {}) {
  const ownDb = !opts.db;
  const opened = ownDb ? await openPglite() : null;
  const db = opts.db ?? opened!.db;
  const master = opts.master ?? { version: 1, key: randomBytes(32) };
  const built = await buildApp({ db, master, secureCookies: false, ...opts });
  const close = async () => {
    await built.app.close();
    if (opened) await opened.close();
  };
  closers.push(close);
  return { ...built, db, master, close };
}

afterEach(async () => {
  while (closers.length) await closers.pop()!();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("setup code helpers (BOS-4208)", () => {
  it("generates an unambiguous 16-character code formatted as XXXX-XXXX-XXXX-XXXX", () => {
    const code = generateSetupCode();
    expect(code).toMatch(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}(-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}){3}$/);
    expect(code).not.toMatch(/[01IO]/);
  });

  it("matches case-insensitively and ignores spaces and hyphens", () => {
    expect(setupCodesMatch("ABCD-EFGH-JKLM-NPQR", "abcd efgh jklm npqr")).toBe(true);
    expect(setupCodesMatch("ABCD-EFGH-JKLM-NPQR", "abcdefghjklmnpqr")).toBe(true);
    expect(setupCodesMatch("ABCD-EFGH-JKLM-NPQR", "ABCD-EFGH-JKLM-NPQS")).toBe(false);
    expect(setupCodesMatch("ABCD-EFGH-JKLM-NPQR", "")).toBe(false);
  });
});

describe("POST /api/setup enforcement (BOS-4208)", () => {
  it("refuses missing or wrong codes, accepts valid code, and stops working once an owner exists", async () => {
    const code = "ABCD-EFGH-JKLM-NPQR";
    const t = await makeSetupApp({ setupCode: code });

    const missing = await t.app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { username: "leon", password: "correct horse battery" },
    });
    expect(missing.statusCode).toBe(403);
    expect(missing.json().error).toBe("setup_code_required");

    const wrong = await t.app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { username: "leon", password: "correct horse battery", setupCode: "ZZZZ-ZZZZ-ZZZZ-ZZZZ" },
    });
    expect(wrong.statusCode).toBe(403);
    expect(wrong.json().error).toBe("invalid_setup_code");

    // Accepts lowercase without hyphens.
    const ok = await t.app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { username: "leon", password: "correct horse battery", setupCode: "abcdefghjklmnpqr" },
    });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toEqual({ username: "leon" });

    // Once an owner exists, the code stops working immediately.
    const again = await t.app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { username: "second", password: "another long password", setupCode: code },
    });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toBe("already_set_up");
  });

  it("rate-limits repeated wrong codes per IP without locking out another IP", async () => {
    const code = "ABCD-EFGH-JKLM-NPQR";
    const t = await makeSetupApp({ setupCode: code, loginLimits: { maxFailures: 3, windowMs: 15 * 60_000 } });

    for (let i = 0; i < 3; i++) {
      const r = await t.app.inject({
        method: "POST",
        url: "/api/setup",
        remoteAddress: "198.51.100.10",
        payload: { username: "scanner", password: "correct horse battery", setupCode: "WRONG-CODE-HERE-0000" },
      });
      expect(r.statusCode).toBe(403);
    }

    // 4th attempt from the same IP is locked out even with the valid code.
    const locked = await t.app.inject({
      method: "POST",
      url: "/api/setup",
      remoteAddress: "198.51.100.10",
      payload: { username: "scanner", password: "correct horse battery", setupCode: code },
    });
    expect(locked.statusCode).toBe(429);
    expect(locked.json().error).toBe("too_many_attempts");
    expect(Number(locked.headers["retry-after"])).toBeGreaterThan(0);

    // The real owner from another IP can still complete setup with the valid code.
    const owner = await t.app.inject({
      method: "POST",
      url: "/api/setup",
      remoteAddress: "192.168.1.50",
      payload: { username: "leon", password: "correct horse battery", setupCode: code },
    });
    expect(owner.statusCode).toBe(201);
  });
});

describe("resolveInitialSetupCode (BOS-4208)", () => {
  it("reads BOSSMAN_SETUP_CODE_FILE, falls back to encrypted DB setting across restarts, clears on setup, and is a no-op once an owner exists", async () => {
    const t = await makeSetupApp();
    const dir = mkdtempSync(path.join(tmpdir(), "bm-code-"));
    dirs.push(dir);
    const file = path.join(dir, "setup.code");
    writeFileSync(file, "2345-6789-ABCD-EFGH\n");

    const logs: string[] = [];
    const fromFile = await resolveInitialSetupCode({ db: t.db, master: t.master, env: { BOSSMAN_SETUP_CODE_FILE: file }, log: (m) => logs.push(m) });
    expect(fromFile).toBe("2345-6789-ABCD-EFGH");
    expect(logs.join("\n")).toContain("One-time setup code: 2345-6789-ABCD-EFGH");

    // Missing file falls back to an encrypted code in settings, stable across restarts.
    const first = await resolveInitialSetupCode({ db: t.db, master: t.master, env: { BOSSMAN_SETUP_CODE_FILE: path.join(dir, "missing.code") }, log: () => {} });
    expect(first).toMatch(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}(-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}){3}$/);
    const [row] = await t.db.select().from(settings).where(eq(settings.key, SETUP_CODE_SETTING_KEY));
    expect(row).toBeTruthy();
    expect(JSON.stringify(row!.value)).not.toContain(first!); // stored encrypted, not plaintext
    const second = await resolveInitialSetupCode({ db: t.db, master: t.master, env: {}, log: () => {} });
    expect(second).toBe(first);

    // Completing setup clears the stored setting and makes resolveInitialSetupCode return undefined.
    const t2 = await makeSetupApp({ db: t.db, master: t.master, setupCode: first });
    const res = await t2.app.inject({
      method: "POST",
      url: "/api/setup",
      payload: { username: "leon", password: "correct horse battery", setupCode: first },
    });
    expect(res.statusCode).toBe(201);
    expect(await t.db.select().from(settings).where(eq(settings.key, SETUP_CODE_SETTING_KEY))).toEqual([]);
    expect((await t.db.select().from(owners)).length).toBe(1);

    const afterLogs: string[] = [];
    const afterOwner = await resolveInitialSetupCode({ db: t.db, master: t.master, env: { BOSSMAN_SETUP_CODE_FILE: path.join(dir, "missing.code") }, log: (m) => afterLogs.push(m) });
    expect(afterOwner).toBeUndefined();
    expect(afterLogs).toEqual([]);
  });

  it("says so in the log when the code file exists but can't be read or is empty, and prints the code that works instead", async () => {
    const t = await makeSetupApp();
    const dir = mkdtempSync(path.join(tmpdir(), "bm-code-"));
    dirs.push(dir);
    const empty = path.join(dir, "empty.code");
    writeFileSync(empty, "\n");
    // A folder in the file's place can't be read by any user, root included (a mode of 000 would not stop root).
    for (const [file, why] of [[dir, "could not be read (EISDIR)"], [empty, "is empty"]] as const) {
      const logs: string[] = [];
      const code = await resolveInitialSetupCode({ db: t.db, master: t.master, env: { BOSSMAN_SETUP_CODE_FILE: file }, log: (m) => logs.push(m) });
      expect(logs[0]).toContain(why);
      expect(logs[0]).toContain("Use the code below instead.");
      expect(logs[1]).toContain(`One-time setup code: ${code}`);
    }
  });
});
