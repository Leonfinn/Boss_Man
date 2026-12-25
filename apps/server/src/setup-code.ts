// One-time setup code for first-owner sign-up (BOS-4208).
// Stops anyone reaching a fresh install over the internet from claiming the owner account without console access.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { count, eq } from "drizzle-orm";
import { decryptSecret, encryptSecret, type MasterKey } from "./crypto.js";
import type { Db } from "./db/client.js";
import { owners, settings } from "./db/schema.js";

/** Unambiguous 32-character alphabet (no 0/O or 1/I): 16 characters = 80 bits of entropy. */
export const SETUP_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const SETUP_CODE_SETTING_KEY = "first_owner_setup_code";

/** Generates a 16-character code formatted as XXXX-XXXX-XXXX-XXXX (80 bits of entropy). */
export function generateSetupCode(rand: (n: number) => Buffer = randomBytes): string {
  const bytes = rand(16);
  let chars = "";
  for (let i = 0; i < 16; i++) chars += SETUP_CODE_ALPHABET[bytes[i]! & 31];
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}-${chars.slice(12, 16)}`;
}

/** Strips whitespace and hyphens and uppercases so owners can type or paste with or without dashes. */
export function normaliseSetupCode(raw: string): string {
  return raw.toUpperCase().replace(/[\s-]+/g, "");
}

/** Constant-time comparison on SHA-256 digests of the normalised codes. */
export function setupCodesMatch(expected: string, provided: string): boolean {
  const a = normaliseSetupCode(expected);
  const b = normaliseSetupCode(provided);
  if (!a || !b) return false;
  const da = createHash("sha256").update(a).digest();
  const db = createHash("sha256").update(b).digest();
  return timingSafeEqual(da, db);
}

type EncryptedSetting = { ciphertext: string; wrappedKey: string; masterKeyVersion?: number };

function isEncryptedSetting(v: unknown): v is EncryptedSetting {
  return !!v && typeof v === "object" && typeof (v as EncryptedSetting).ciphertext === "string" && typeof (v as EncryptedSetting).wrappedKey === "string";
}

function readSetupCodeFile(file: string, log: (msg: string) => void): string | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const raw = readFileSync(file, "utf8").trim();
    if (raw) return raw;
    log(`The setup code file ${file} is empty, so the code the installer printed does not work. Use the code below instead.`);
  } catch (err) {
    log(`The setup code file ${file} could not be read (${(err as NodeJS.ErrnoException).code ?? "unknown error"}), so the code the installer printed does not work. Use the code below instead.`);
  }
  return undefined;
}

export function formatSetupCodeBanner(code: string): string {
  return [
    "============================================================",
    "First-time setup: create the owner account using this code:",
    `  One-time setup code: ${code}`,
    "Once the owner account exists, this code stops working.",
    "============================================================",
  ].join("\n");
}

/**
 * Resolves the one-time setup code on server start-up:
 * - If an owner already exists, returns undefined (existing installs and upgrades are unaffected).
 * - Otherwise uses BOSSMAN_SETUP_CODE, then BOSSMAN_SETUP_CODE_FILE, then an encrypted code in `settings`
 *   (generated once and persisted so restarts before sign-up keep the same code).
 */
export async function resolveInitialSetupCode(opts: {
  db: Db;
  master: MasterKey;
  env: NodeJS.ProcessEnv;
  log?: (msg: string) => void;
  rand?: (n: number) => Buffer;
}): Promise<string | undefined> {
  const { db, master, env, log = console.log, rand } = opts;
  const [ownerCount] = await db.select({ n: count() }).from(owners);
  if ((ownerCount?.n ?? 0) > 0) return undefined;

  let code = env.BOSSMAN_SETUP_CODE?.trim() || (env.BOSSMAN_SETUP_CODE_FILE ? readSetupCodeFile(env.BOSSMAN_SETUP_CODE_FILE, log) : undefined);

  if (!code) {
    const [existing] = await db.select().from(settings).where(eq(settings.key, SETUP_CODE_SETTING_KEY));
    if (existing && isEncryptedSetting(existing.value)) {
      try {
        const decrypted = decryptSecret(master, existing.value).trim();
        if (decrypted) code = decrypted;
      } catch {
        // Unreadable with current master key: fall through and generate a fresh code.
      }
    }
  }

  if (!code) {
    const fresh = generateSetupCode(rand);
    const sealed = encryptSecret(master, fresh);
    await db.insert(settings).values({ key: SETUP_CODE_SETTING_KEY, value: sealed }).onConflictDoNothing();
    const [stored] = await db.select().from(settings).where(eq(settings.key, SETUP_CODE_SETTING_KEY));
    if (stored && isEncryptedSetting(stored.value)) {
      try {
        code = decryptSecret(master, stored.value).trim() || fresh;
      } catch {
        code = fresh;
      }
    } else {
      code = fresh;
    }
  }

  log(formatSetupCodeBanner(code));
  return code;
}

/** Removes any persisted setup code once the first owner account has been created. */
export async function clearStoredSetupCode(db: Db): Promise<void> {
  await db.delete(settings).where(eq(settings.key, SETUP_CODE_SETTING_KEY));
}
