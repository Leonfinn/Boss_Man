// BOS-4985: host-only owner password reset. Runs via `docker exec` inside the server container
// (no HTTP route, no network path). Updates owners.password_hash in place, ends all existing
// sessions in the same transaction, records a reset timestamp so pre-reset login lockouts clear
// without restarting the server, and writes a security activity entry.
import { eq } from "drizzle-orm";
import type { Readable, Writable } from "node:stream";
import { hashPassword } from "./auth.js";
import type { Db } from "./db/client.js";
import { owners, sessions, settings } from "./db/schema.js";
import { record } from "./services/activity.js";
import { serverCompany } from "./services/server-company.js";

export const OWNER_PASSWORD_RESET_KEY = "owner_password_reset_at";
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 256;

export function validateNewPassword(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return `Password must be at most ${MAX_PASSWORD_LENGTH} characters.`;
  }
  return null;
}

export async function findOwnerAccount(db: Db): Promise<{ id: string; username: string } | null> {
  const [owner] = await db.select({ id: owners.id, username: owners.username }).from(owners).limit(1);
  return owner ?? null;
}

export type ResetOwnerPasswordResult = {
  username: string;
  signedOut: number;
  resetAt: string;
};

/**
 * Updates the single owner account's password in place, ends every existing sign-in session,
 * records the reset time in settings so pre-reset login lockouts clear without restarting the
 * server, and writes a security activity entry. Never deletes the owner row, so preferences,
 * device profiles, companies and work are untouched.
 */
export async function resetOwnerPassword(opts: {
  db: Db;
  newPassword: string;
  now?: Date;
}): Promise<ResetOwnerPasswordResult> {
  const err = validateNewPassword(opts.newPassword);
  if (err) throw new Error(err);

  const at = opts.now ?? new Date();
  const resetAt = at.toISOString();

  return opts.db.transaction(async (tx) => {
    const [owner] = await tx.select({ id: owners.id, username: owners.username }).from(owners).limit(1);
    if (!owner) {
      throw new Error("No owner account exists yet. Open Boss Man in your browser to create the first owner account with your one-time setup code.");
    }

    const passwordHash = await hashPassword(opts.newPassword);
    await tx.update(owners).set({ passwordHash }).where(eq(owners.id, owner.id));

    const gone = await tx
      .delete(sessions)
      .where(eq(sessions.ownerId, owner.id))
      .returning({ tokenHash: sessions.tokenHash });

    await tx
      .insert(settings)
      .values({ key: OWNER_PASSWORD_RESET_KEY, value: { at: resetAt } })
      .onConflictDoUpdate({ target: settings.key, set: { value: { at: resetAt } } });

    const homeCompanyId = await serverCompany(tx as unknown as Db);
    if (homeCompanyId) {
      await record(tx as unknown as Db, {
        companyId: homeCompanyId,
        kind: "security",
        summary: `Owner password was reset from the host; ${gone.length} existing sign-in session${gone.length === 1 ? "" : "s"} ended.`,
        detail: { at: resetAt, signedOut: gone.length },
        at,
      });
    }

    return { username: owner.username, signedOut: gone.length, resetAt };
  });
}

export type CliMode =
  | { kind: "interactive" }
  | { kind: "stdin" }
  | { kind: "help" }
  | { kind: "error"; message: string };

/**
 * Parses CLI arguments. Any positional argument or unknown flag is refused (exit 2) so a password
 * can never be passed on the command line where shell history or `ps` would record it.
 */
export function parseResetCliArgs(argv: readonly string[]): CliMode {
  if (argv.length === 0) return { kind: "interactive" };
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) return { kind: "help" };
  if (argv.length === 1 && argv[0] === "--stdin") return { kind: "stdin" };
  return {
    kind: "error",
    message:
      "Do not pass a password as a command-line argument (shell history and process lists can record it). Run without arguments for a hidden prompt, or pass --stdin to read the new password from standard input.",
  };
}

export class PromptCancelledError extends Error {
  constructor() {
    super("Cancelled. Password was not changed.");
  }
}

export type TtyInput = Readable & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown };

/**
 * Formats an error for stderr without ever leaking SQL queries, query parameters, or password hashes.
 * Drizzle wraps database driver errors in a DrizzleQueryError whose message includes the full SQL
 * query and bound parameters (including `password_hash`); unwrap to the underlying driver cause.
 */
export function formatResetError(err: unknown): string {
  const seen: unknown[] = [];
  let current: unknown = err;
  let deepestMessage: string | null = null;
  let fallbackCode: string | null = null;

  for (let depth = 0; depth < 6 && current && typeof current === "object" && !seen.includes(current); depth++) {
    seen.push(current);
    const obj = current as { message?: unknown; code?: unknown; cause?: unknown };
    if (typeof obj.code === "string" && obj.code.length > 0) fallbackCode = obj.code;
    if (typeof obj.message === "string" && obj.message.trim().length > 0) {
      const msg = obj.message.trim();
      if (!containsSensitiveQuery(msg)) deepestMessage = msg;
    }
    current = obj.cause;
  }

  if (deepestMessage) return deepestMessage;
  if (typeof err === "string" && err.trim().length > 0 && !containsSensitiveQuery(err)) {
    return err.trim();
  }
  return fallbackCode ? `Database error (${fallbackCode}).` : "Database error.";
}

function containsSensitiveQuery(msg: string): boolean {
  return msg.includes("Failed query:") || msg.includes("params:") || msg.includes("scrypt$");
}

/** Reads one line from a TTY with terminal echo disabled, supporting Backspace, Ctrl-C/Ctrl-D, and ignoring escape sequences (arrow keys, Delete, etc.). */
export function readHiddenLine(prompt: string, input: TtyInput, output: Writable): Promise<string> {
  return new Promise((resolve, reject) => {
    output.write(prompt);
    const wasRaw = typeof input.setRawMode === "function" ? (input as { isRaw?: boolean }).isRaw ?? false : false;
    if (typeof input.setRawMode === "function") input.setRawMode(true);
    input.resume();
    input.setEncoding("utf8");

    const chars: string[] = [];
    let escState: "normal" | "esc" | "csi" | "ss3" = "normal";
    const cleanup = () => {
      input.removeListener("data", onData);
      input.removeListener("end", onEnd);
      input.removeListener("error", onError);
      if (typeof input.setRawMode === "function") {
        try {
          input.setRawMode(wasRaw);
        } catch {
          // Ignore terminal restore errors on closed streams.
        }
      }
      input.pause();
    };

    const finish = (value: string) => {
      cleanup();
      output.write("\n");
      resolve(value);
    };

    const cancel = () => {
      cleanup();
      output.write("\n");
      reject(new PromptCancelledError());
    };

    const onEnd = () => cancel();
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") {
          finish(chars.join(""));
          return;
        }
        if (ch === "\u0003" || ch === "\u0004") {
          cancel();
          return;
        }
        if (ch === "\u001b") {
          escState = "esc";
          continue;
        }
        if (escState === "esc") {
          if (ch === "[") {
            escState = "csi";
            continue;
          }
          if (ch === "O") {
            escState = "ss3";
            continue;
          }
          escState = "normal";
        } else if (escState === "csi") {
          const code = ch.charCodeAt(0);
          if (code >= 0x20 && code <= 0x3f) continue;
          escState = "normal";
          if (code >= 0x40 && code <= 0x7e) continue;
        } else if (escState === "ss3") {
          escState = "normal";
          const code = ch.charCodeAt(0);
          if (code >= 0x20 && code <= 0x7e) continue;
        }
        if (ch === "\u007f" || ch === "\b") {
          chars.pop();
          continue;
        }
        if (ch.charCodeAt(0) < 0x20) continue;
        chars.push(ch);
      }
    };

    input.on("data", onData);
    input.on("end", onEnd);
    input.on("error", onError);
  });
}

/** Reads the first line from a non-interactive stream without echoing it. */
export async function readLineFromStream(input: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8");
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  return firstLine;
}

export async function runResetPasswordCli(opts: {
  argv: readonly string[];
  openDb: () => Promise<{ db: Db; close: () => Promise<void> }>;
  stdin: TtyInput;
  stdout: Writable;
  stderr: Writable;
  now?: Date;
}): Promise<number> {
  const mode = parseResetCliArgs(opts.argv);
  if (mode.kind === "help") {
    opts.stdout.write(
      [
        "Usage: node dist/reset-password.js [--stdin]",
        "",
        "Resets the Boss Man owner account password from the host machine,",
        "ends all existing sign-in sessions, and keeps all companies and work.",
        "",
        "Options:",
        "  --stdin    Read the new password from standard input (one line, no prompt).",
        "  --help     Show this help message.",
        "",
      ].join("\n"),
    );
    return 0;
  }
  if (mode.kind === "error") {
    opts.stderr.write(`${mode.message}\n`);
    return 2;
  }

  if (mode.kind === "interactive" && !opts.stdin.isTTY) {
    opts.stderr.write("No interactive terminal detected. Run with docker exec -it for a hidden prompt, or pass --stdin to read the new password from standard input.\n");
    return 1;
  }

  let conn: { db: Db; close: () => Promise<void> } | null = null;
  try {
    conn = await opts.openDb();
    const owner = await findOwnerAccount(conn.db);
    if (!owner) {
      opts.stderr.write("No owner account exists yet. Open Boss Man in your browser to create the first owner account with your one-time setup code.\n");
      return 1;
    }

    let newPassword: string;
    if (mode.kind === "interactive") {
      opts.stdout.write(`Resetting password for owner account "${owner.username}".\n`);
      const first = await readHiddenLine(`New password (at least ${MIN_PASSWORD_LENGTH} characters; nothing shows as you type): `, opts.stdin, opts.stdout);
      const err = validateNewPassword(first);
      if (err) {
        opts.stderr.write(`${err} Password was not changed.\n`);
        return 1;
      }
      const second = await readHiddenLine("Type the new password again: ", opts.stdin, opts.stdout);
      if (first !== second) {
        opts.stderr.write("The two passwords do not match. Password was not changed.\n");
        return 1;
      }
      newPassword = first;
    } else {
      newPassword = await readLineFromStream(opts.stdin);
      const err = validateNewPassword(newPassword);
      if (err) {
        opts.stderr.write(`${err} Password was not changed.\n`);
        return 1;
      }
    }

    const result = await resetOwnerPassword({ db: conn.db, newPassword, now: opts.now });
    opts.stdout.write(`Password updated for owner "${result.username}".\n`);
    opts.stdout.write(`Ended ${result.signedOut} existing sign-in session${result.signedOut === 1 ? "" : "s"}.\n`);
    opts.stdout.write("Open Boss Man in your browser and sign in with your new password.\n");
    return 0;
  } catch (err) {
    if (err instanceof PromptCancelledError) {
      opts.stderr.write(`${err.message}\n`);
      return 1;
    }
    opts.stderr.write(`Password reset failed: ${formatResetError(err)}\nCheck that Boss Man is running, wait a minute, then run the command again.\n`);
    return 1;
  } finally {
    if (conn) await conn.close().catch(() => undefined);
  }
}
