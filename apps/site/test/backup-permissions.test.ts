import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// BOS-4375: every backup and key archive the website guides tell a reader to make must be readable by its owner only.
// The old commands let the root container write 644 files into a mounted folder, and the restore copy and older-backup
// lock-down missed files. This checks the published commands themselves: static rules plus running them under a shell
// umask of 022 with a stubbed Docker on a clean fixture, so a regression to 644 fails here.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const readGuide = (name: string) => readFileSync(path.join(root, "apps/site/src/guides", name), "utf8");
const updates = readGuide("updates-and-backups.md");
const troubleshooting = readGuide("troubleshooting.md");

function fencedBlock(text: string, needle: string): string {
  for (const m of text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
    if (m[1].includes(needle)) return m[1].trim();
  }
  throw new Error(`no code block mentions ${needle}`);
}

function inlineCode(text: string, needle: string): string {
  const line = text.split("\n").find((l) => l.includes(needle));
  if (!line) throw new Error(`no line mentions ${needle}`);
  const hit = [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1]).find((c) => c.includes(needle));
  if (!hit) throw new Error(`the line mentioning ${needle} has no inline command for it`);
  return hit;
}

function privateArchiveProblems(command: string, archive: string): string[] {
  const problems: string[] = [];
  if (!/(?:^|\()umask 077 (?:&&|;)/.test(command)) problems.push("it does not run under umask 077");
  if (!/tar czf - /.test(command)) problems.push("it does not stream the archive to stdout");
  if (/-v "\$PWD":\/to|> \/to\//.test(command)) problems.push("it lets the root container write the archive itself");
  if (!command.includes(`> ${archive}`)) problems.push(`it does not redirect the host shell into ${archive}`);
  return problems;
}

function privateDumpProblems(command: string): string[] {
  const problems: string[] = [];
  if (!/^\(umask 077; /.test(command)) problems.push("it does not run under umask 077");
  if (!/pg_dump -U bossman bossman \| gzip > \.\.\/before-restore-/.test(command)) problems.push("it does not pipe the dump through gzip into ../before-restore-*.sql.gz");
  return problems;
}

const OLDER_BACKUP_PATTERNS = [
  "bossman-*.sql.gz",
  "rebuild-*.sql.gz",
  "restore-test-*.sql.gz",
  "before-*.sql.gz",
  "db-backup-before-*.sql.gz",
  "opencode-data-backup-*.tar.gz",
  "penpot-*.tar",
];

function lockDownProblems(command: string): string[] {
  return OLDER_BACKUP_PATTERNS.filter((name) => !command.includes(`-name '${name}'`)).map(
    (name) => `it does not include ${name}`,
  );
}

function dockerStub(dir: string): string {
  const bin = path.join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const file = path.join(bin, "docker");
  writeFileSync(
    file,
    `#!/bin/sh
case " $* " in
  *" tar czf - -C /from . "*) exec tar czf - -C "$FAKE_DOCKER_FROM" . ;;
  *" pg_dump "*) printf '%s\\n' 'CREATE TABLE restored (id int);' ;;
  *)
    echo "unexpected docker call: $*" >&2
    exit 9
    ;;
esac
`,
  );
  chmodSync(file, 0o755);
  return bin;
}

function runShell(command: string, cwd: string, bin: string, env: Record<string, string> = {}) {
  return execFileSync("/bin/sh", ["-c", `umask 022\n${command}`], {
    cwd,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env },
    encoding: "utf8",
  });
}

const mode = (file: string) => statSync(file).mode & 0o777;

describe("the website backup commands keep their files private (BOS-4375)", () => {
  const keysCommand = fencedBlock(updates, "boss-man-keys.tgz");
  const backupsCommand = fencedBlock(updates, "boss-man-backups.tgz");
  const beforeRestoreCommand = inlineCode(updates, "before-restore-");
  const findCommand = fencedBlock(troubleshooting, "opencode-data-backup-*.tar.gz");

  it("the guide commands run under umask 077 and stream archives to the host shell", () => {
    expect(privateArchiveProblems(keysCommand, "boss-man-keys.tgz")).toEqual([]);
    expect(privateArchiveProblems(backupsCommand, "boss-man-backups.tgz")).toEqual([]);
    expect(privateDumpProblems(beforeRestoreCommand)).toEqual([]);
    expect(lockDownProblems(findCommand)).toEqual([]);
  });

  it("the old public shapes fail the rules", () => {
    expect(
      privateArchiveProblems(
        'docker run --rm -v boss-man_config:/from/config:ro -v "$PWD":/to pgvector/pgvector:0.8.7-pg17-bookworm tar czf /to/boss-man-keys.tgz -C /from .',
        "boss-man-keys.tgz",
      ),
    ).not.toEqual([]);
    expect(privateDumpProblems("docker compose exec -T db pg_dump -U bossman bossman | gzip > ../before-restore-$(date +%F-%H%M).sql.gz")).not.toEqual([]);
    expect(lockDownProblems("find $B -maxdepth 1 -type f \\( -name 'bossman-*.sql.gz' -o -name 'penpot-*.tar' \\) -perm /077 -print")).not.toEqual([]);
  });

  it("the keys and backups commands write their archives at mode 600", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "guide-backup-archives-"));
    try {
      const bin = dockerStub(tmp);
      const keysFrom = path.join(tmp, "from-keys");
      mkdirSync(path.join(keysFrom, "config"), { recursive: true });
      mkdirSync(path.join(keysFrom, "db-secret"), { recursive: true });
      writeFileSync(path.join(keysFrom, "config", "master.key"), "test-master-key");
      writeFileSync(path.join(keysFrom, "db-secret", "password"), "test-password");
      const keysDir = path.join(tmp, "keys-work");
      mkdirSync(keysDir);
      runShell(keysCommand, keysDir, bin, { FAKE_DOCKER_FROM: keysFrom });
      const keysArchive = path.join(keysDir, "boss-man-keys.tgz");
      expect(mode(keysArchive)).toBe(0o600);
      const keysList = execFileSync("tar", ["tzf", keysArchive], { encoding: "utf8" });
      expect(keysList).toContain("config/master.key");
      expect(keysList).toContain("db-secret/password");

      const backupsFrom = path.join(tmp, "from-backups");
      mkdirSync(backupsFrom, { recursive: true });
      writeFileSync(path.join(backupsFrom, "daily-2026-01-01-0300.sql.gz"), "daily");
      writeFileSync(path.join(backupsFrom, "bossman-2026-01-01-0300.sql.gz"), "update");
      const backupsDir = path.join(tmp, "backups-work");
      mkdirSync(backupsDir);
      runShell(backupsCommand, backupsDir, bin, { FAKE_DOCKER_FROM: backupsFrom });
      const backupsArchive = path.join(backupsDir, "boss-man-backups.tgz");
      expect(mode(backupsArchive)).toBe(0o600);
      const backupsList = execFileSync("tar", ["tzf", backupsArchive], { encoding: "utf8" });
      expect(backupsList).toContain("daily-2026-01-01-0300.sql.gz");
      expect(backupsList).toContain("bossman-2026-01-01-0300.sql.gz");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("the restore copy writes a mode 600 gzipped dump", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "guide-restore-dump-"));
    try {
      const bin = dockerStub(tmp);
      const src = path.join(tmp, "src");
      mkdirSync(src);
      runShell(beforeRestoreCommand, src, bin);
      const files = execFileSync("find", [tmp, "-maxdepth", "1", "-name", "before-restore-*.sql.gz", "-type", "f"], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
      expect(files).toHaveLength(1);
      expect(mode(files[0])).toBe(0o600);
      expect(execFileSync("gunzip", ["-c", files[0]], { encoding: "utf8" })).toBe("CREATE TABLE restored (id int);\n");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("the lock-down commands find and make private every older backup type", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "guide-old-backups-"));
    try {
      const backupDir = path.join(tmp, "backups");
      mkdirSync(backupDir);
      const old = [
        "bossman-2026-01-01-0100.sql.gz",
        "rebuild-2026-01-01-0100.sql.gz",
        "restore-test-2026-01-01-010000.sql.gz",
        "before-bluegreen.sql.gz",
        "db-backup-before-2026-01-01.sql.gz",
        "opencode-data-backup-2026-01-01.tar.gz",
        "penpot-2026-01-01-0100.tar",
      ];
      for (const name of old) {
        writeFileSync(path.join(backupDir, name), "old");
        chmodSync(path.join(backupDir, name), 0o644);
      }
      const alreadyPrivate = path.join(backupDir, "bossman-2026-01-02-0100.sql.gz");
      writeFileSync(alreadyPrivate, "private");
      chmodSync(alreadyPrivate, 0o600);
      writeFileSync(path.join(backupDir, "unrelated.txt"), "text");
      chmodSync(path.join(backupDir, "unrelated.txt"), 0o644);

      const env = { ...process.env, B: backupDir };
      const listed = execFileSync("/bin/sh", ["-c", findCommand], { encoding: "utf8", env }).trim().split("\n").filter(Boolean).sort();
      expect(listed).toEqual(old.map((name) => path.join(backupDir, name)).sort());

      expect(findCommand).toContain("-perm /077 -print");
      const lockDown = findCommand.replace("-perm /077 -print", "-perm /077 -exec chmod 600 {} +");
      execFileSync("/bin/sh", ["-c", lockDown], { encoding: "utf8", env });
      for (const name of old) expect(mode(path.join(backupDir, name)), name).toBe(0o600);
      expect(mode(alreadyPrivate)).toBe(0o600);
      expect(mode(path.join(backupDir, "unrelated.txt"))).toBe(0o644);
      expect(execFileSync("/bin/sh", ["-c", findCommand], { encoding: "utf8", env })).toBe("");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
