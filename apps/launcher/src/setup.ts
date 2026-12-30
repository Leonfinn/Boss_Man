// `docker compose run --rm setup` (BOS-974): makes the secrets a pull-only install needs, inside a volume, with nothing on the host.
// Safe to run twice: a file that exists is never touched, because a new master key would make every stored secret unreadable.
import { accessSync, chownSync, closeSync, constants, existsSync, linkSync, openSync, readFileSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { socketModeProblem } from "./startup.js";

/** The user the server runs as; it must be able to read what it is given. */
const SERVER_UID = 1000;

/** Unambiguous 32-character alphabet (no 0/O or 1/I): 16 characters = 80 bits of entropy (BOS-4208). */
const SETUP_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

export function generateSetupCode(rand: (n: number) => Buffer = randomBytes): string {
  const bytes = rand(16);
  let chars = "";
  for (let i = 0; i < 16; i++) chars += SETUP_CODE_ALPHABET[bytes[i]! & 31];
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}-${chars.slice(12, 16)}`;
}

export function readSetupCode(dir: string): string | null {
  const file = path.join(dir, "setup.code");
  if (!existsSync(file)) return null;
  try {
    const code = readFileSync(file, "utf8").trim();
    return code || null;
  } catch (err) {
    // If permissions were manually tightened (no DAC_OVERRIDE in the setup container), don't crash setup.
    if ((err as NodeJS.ErrnoException).code === "EACCES") return null;
    throw err;
  }
}

export function setupCodeLines(code: string): string[] {
  return [
    `One-time setup code: ${code}`,
    "Enter this code when you create the owner account. If you already have an owner account, ignore it: it no longer works.",
  ];
}

export type SetupResult = { created: string[]; kept: string[] };

/** The lines setup prints for the owner: what it made or kept, and one plain line saying what "Kept" means (BOS-3769). */
export function setupLines(r: SetupResult): string[] {
  const lines = [...r.created.map((f) => `Created ${f}`), ...r.kept.map((f) => `Kept ${f} (already there; not changed)`)];
  if (r.kept.length) lines.push("Kept means it was made on an earlier install; nothing was lost.");
  return lines;
}

/** The database's own user (the postgres image). It may read the password file, and nothing else in the install. */
const DB_GID = 999;

/** Group 0 (setup's gid): setup runs as 0:0 with cap_drop: [ALL] and only CAP_CHOWN (no CAP_DAC_OVERRIDE), so 0440 with gid 0 lets setup read setup.code back on first run and reruns while uid 1000 (server) owns it and nobody else can read it. */
const SETUP_GID = 0;

type Chown = (f: string, uid: number, gid: number) => void;

/**
 * Writes `body` to `file` only if it doesn't exist (or is empty, the mark of a crashed earlier run).
 * The file is made complete under a temporary name (O_EXCL, so two setups at once can't both win the temp file), given its owner,
 * then moved into place with a link that fails if `file` appeared meanwhile. A crash or full disk therefore never leaves a
 * half-made key under the real name: at worst a stray `.tmp` file, which the next run removes.
 */
function writeOnce(file: string, body: string, chown: Chown, mode: number, gid: number): boolean {
  if (existsSync(file)) {
    const st = statSync(file);
    if (st.size > 0) {
      // A run killed between the link and the chown leaves a file only root can read: give it its owner now (same content, never rewritten).
      if (st.uid !== SERVER_UID || st.gid !== gid) chown(file, SERVER_UID, gid);
      return false;
    }
    unlinkSync(file); // empty = never finished; a key that was never used can be made again
  }
  const tmp = `${file}.tmp`;
  rmSync(tmp, { force: true });
  let fd: number;
  try {
    fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    try {
      writeSync(fd, body);
    } finally {
      closeSync(fd);
    }
    // Link first, chown after: once the temp file belongs to uid 1000 a root without DAC_OVERRIDE may not hard-link it
    // (kernel protected_hardlinks, seen on the arm64 CI runner).
    try {
      linkSync(tmp, file); // never replaces an existing file
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
    try {
      chown(file, SERVER_UID, gid);
    } catch (err) {
      rmSync(file, { force: true }); // never leave a key the server can't read
      throw err;
    }
  } finally {
    rmSync(tmp, { force: true });
  }
  return true;
}

/**
 * The master key goes in `dir` (the server mounts it, nothing else does). The database password goes in its own folder `dbDir`,
 * shared by the server and the database, so the third-party database image never sees the master key (BOS-974 security review F1).
 */
export function runSetup(dir: string, dbDir: string, chown: Chown = chownSync, rand: (n: number) => Buffer = randomBytes): SetupResult {
  for (const d of [dir, dbDir]) if (!existsSync(d) || !statSync(d).isDirectory()) throw new Error("Setup couldn't find its storage folder. Run docker compose up -d again; if it keeps failing, see the install guide's Setup section.");
  const filled = (f: string) => existsSync(f) && statSync(f).size > 0;
  // The master key is written first, so a password without it means the key was lost. Read the password first: a setup running
  // at the same time then can't be mistaken for that.
  if (filled(path.join(dbDir, "db_password")) && !filled(path.join(dir, "master.key")))
    throw new Error(
      "Setup stopped and made no new key. The database password is here but the master key is missing, so this install has run before and has lost its master key. A new key would leave every stored secret unreadable. Put your saved master.key back and start again, or remove the whole install and begin afresh. See \"If the master key is lost\" in docs/35-install-from-images.md.",
    );
  const result: SetupResult = { created: [], kept: [] };
  const files: [string, string, () => string, number, number][] = [
    // Same shape as `openssl rand -base64 32`, which docs and the server already expect. Server only (0400).
    ["master.key", dir, () => `${rand(32).toString("base64")}\n`, 0o400, SERVER_UID],
    // Hex only, so it needs no escaping in the database address. The database's group may read it too (0440): its start-up
    // script reads the file again after it drops to its own user.
    ["db_password", dbDir, () => `${rand(24).toString("hex")}\n`, 0o440, DB_GID],
    // One-time setup code for first-owner sign-up (BOS-4208). Owned by server (uid 1000) and readable by setup's group (gid 0, mode 0440)
    // because setup runs without CAP_DAC_OVERRIDE and reads the code back to print it. Inert once an owner exists.
    ["setup.code", dir, () => `${generateSetupCode(rand)}\n`, 0o440, SETUP_GID],
  ];
  for (const [name, where, make, mode, gid] of files) (writeOnce(path.join(where, name), make(), chown, mode, gid) ? result.created : result.kept).push(name);
  return result;
}

/**
 * The launcher key folder: the launcher (uid 1000) writes its key there on first start. Whichever container mounts a new volume
 * first decides its owner, and the server mounts it too (read-only, from an image with no such folder), so it can come out
 * root-owned and the launcher then cannot write its key (EACCES, seen on the arm64 CI runner). Give the folder to uid 1000 here.
 * Skipped when the volume is not mounted. Safe to repeat.
 */
export function prepareLauncherKeyDir(dir: string, chown: Chown = chownSync): boolean {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return false;
  const st = statSync(dir);
  if (st.uid !== SERVER_UID || st.gid !== SERVER_UID) chown(dir, SERVER_UID, SERVER_UID);
  return true;
}

/**
 * The updater's key (BOS-1227, 941c): the updater refuses to start without it, and nothing else makes it. Written once into its own
 * volume, given to uid 1000 (the updater's user), never rewritten. Returns true when it was made now; false when it was already
 * there or the volume is not mounted. 43 characters, the same shape as the launcher's key.
 */
export function prepareUpdaterKey(dir: string, chown: Chown = chownSync, rand: (n: number) => Buffer = randomBytes): boolean {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return false;
  // `up -d` on an empty machine (TrueNAS) makes every container before setup runs, so the new volume takes the owner of the updater
  // image's folder (uid 1000) and setup, root with only CHOWN, can't write in it (BOS-5125): take the folder, write, give it back.
  const before = statSync(dir);
  const take = !canWriteIn(dir);
  if (take) chown(dir, process.getuid!(), process.getgid!());
  try {
    return writeOnce(path.join(dir, "key"), `${rand(32).toString("base64url")}\n`, chown, 0o400, SERVER_UID);
  } finally {
    if (take) chown(dir, before.uid, before.gid);
  }
}

function canWriteIn(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Optional: if the Docker socket is mounted into setup at `socket` (it is not, by default: root in this container should not get it),
 * say now whether its group can read and write it, rather than at the launcher's first start. Returns the problem, or null.
 */
export function checkSocket(socket: string | undefined, stat: (p: string) => { mode: number } = statSync): string | null {
  if (!socket || !existsSync(socket)) return null;
  return socketModeProblem(socket, stat(socket));
}

/**
 * The last thing setup prints (BOS-2846): where the two keys are, why they matter, and one command that copies both to a file. Same
 * wording and command as the "Back up two volumes" section of docs/35-install-from-images.md. The volume names are the project name
 * plus the volume (compose passes the project name in; it is `boss-man` unless the owner set COMPOSE_PROJECT_NAME). The copy runs in the
 * database image, which is already on the machine. No host paths: it works on any Docker host.
 */
export function doneMessage(project?: string, dbImage?: string): string {
  const p = project && /^[a-z0-9][a-z0-9_-]*$/.test(project) ? project : "boss-man";
  const image = dbImage && /^[\w./:@-]+$/.test(dbImage) ? dbImage : "pgvector/pgvector:0.8.7-pg17-bookworm";
  return [
    "Setup is done. Two small keys were made, and you need a copy of both:",
    `  - master.key is in the Docker volume ${p}_config. Without it, the secrets Boss Man stores cannot be read again.`,
    `  - The database password is in the Docker volume ${p}_db-secret. Without it, the server cannot reach its database.`,
    "To copy both into one file (boss-man-keys.tgz) in the folder you are in, paste this:",
    `  (umask 077; docker run --rm -v ${p}_config:/from/config:ro -v ${p}_db-secret:/from/db-secret:ro ${image} tar czf - -C /from . > boss-man-keys.tgz)`,
    "Then move boss-man-keys.tgz to another machine or an external disk, not just another folder here: a copy on this machine is lost with it.",
    "Keep it as private as a password manager export. More in docs/35-install-from-images.md, \"Back up two volumes\".",
  ].join("\n");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const problem = checkSocket(process.env.BOSSMAN_SETUP_SOCKET);
    if (problem) throw new Error(problem);
    const configDir = process.env.BOSSMAN_CONFIG_DIR ?? "/config";
    const r = runSetup(configDir, process.env.BOSSMAN_DB_SECRET_DIR ?? "/db-secret");
    prepareLauncherKeyDir(process.env.BOSSMAN_LAUNCHER_KEY_DIR ?? "/launcher-key");
    if (prepareUpdaterKey(process.env.BOSSMAN_UPDATER_KEY_DIR ?? "/updater-key")) r.created.push("updater key");
    else r.kept.push("updater key");
    for (const line of setupLines(r)) console.log(line);
    const code = readSetupCode(configDir);
    if (code) for (const line of setupCodeLines(code)) console.log(line);
    console.log(doneMessage(process.env.BOSSMAN_PROJECT_NAME, process.env.BOSSMAN_DB_IMAGE));
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
}
