// BOS-4810: a blue/green copy that restarts does what it was last told. The real main.ts runs against a real Postgres, is
// signalled as the deployer signals it, is killed and started again on the same disk (HOME), with no updater or host
// deployer running. Needs TEST_DATABASE_URL (CI provides it).
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createRoleMemory } from "../src/role-memory.js";

const URL_ = process.env.TEST_DATABASE_URL;
const appDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("the saved instruction", () => {
  const home = process.env.HOME;
  afterEach(() => {
    process.env.HOME = home;
  });
  const fresh = () => (process.env.HOME = mkdtempSync(path.join(tmpdir(), "bm-role-")));

  it("beats BOSSMAN_ROLE, in a blue/green copy only", () => {
    fresh();
    const green = createRoleMemory({ BOSSMAN_COLOUR: "green", BOSSMAN_ROLE: "standby" }, () => undefined);
    expect(green.startRole()).toBe("standby");
    green.save("leader");
    expect(green.startRole()).toBe("auto");
    green.save("standby");
    expect(createRoleMemory({ BOSSMAN_COLOUR: "blue", BOSSMAN_ROLE: "auto" }, () => undefined).startRole()).toBe("standby");
    expect(createRoleMemory({ BOSSMAN_ROLE: "auto" }, () => undefined).startRole()).toBe("auto");
  });

  it("is ignored with a log line when it cannot be read or written", () => {
    const dir = fresh();
    const lines: string[] = [];
    const memory = createRoleMemory({ BOSSMAN_COLOUR: "green", BOSSMAN_ROLE: "standby" }, (m) => lines.push(m));
    writeFileSync(path.join(dir, ".bossman-role"), "nonsense");
    expect(memory.startRole()).toBe("standby");
    expect(lines.join("\n")).toContain("holds no instruction");
    process.env.HOME = path.join(dir, "missing");
    const lost = createRoleMemory({ BOSSMAN_COLOUR: "blue" }, (m) => lines.push(m));
    expect(() => lost.save("leader")).not.toThrow();
    expect(lines.join("\n")).toContain("could not save");
    expect(lost.startRole()).toBe("auto");
  });

  it("clears an earlier saved instruction when saving a new one fails", () => {
    const dir = fresh();
    const lines: string[] = [];
    const green = createRoleMemory({ BOSSMAN_COLOUR: "green", BOSSMAN_ROLE: "standby" }, (m) => lines.push(m));
    green.save("leader");
    expect(green.startRole()).toBe("auto");
    mkdirSync(path.join(dir, ".bossman-role.tmp"));
    expect(() => green.save("standby")).not.toThrow();
    expect(lines.join("\n")).toContain("could not save");
    expect(green.startRole()).toBe("standby");
  });
});

type Copy = { proc: ChildProcess; port: number; out: () => string };

describe.skipIf(!URL_)("a restarted copy (real main.ts, real Postgres)", () => {
  const name = `bm_role_${randomBytes(6).toString("hex")}`;
  const dbUrl = () => Object.assign(new URL(URL_!), { pathname: `/${name}` }).toString();
  const running: Copy[] = [];

  async function admin(sql: string) {
    const c = new Client({ connectionString: URL_ });
    await c.connect();
    try {
      await c.query(sql);
    } finally {
      await c.end();
    }
  }
  beforeAll(() => admin(`create database ${name}`));
  afterEach(async () => {
    await Promise.all(running.splice(0).map(kill));
  });
  afterAll(() => admin(`drop database if exists ${name} with (force)`));

  const freePort = () =>
    new Promise<number>((resolve, reject) => {
      const s = createServer();
      s.once("error", reject);
      s.listen(0, "127.0.0.1", () => {
        const { port } = s.address() as { port: number };
        s.close(() => resolve(port));
      });
    });

  const disk = () => mkdtempSync(path.join(tmpdir(), "bm-disk-"));

  /** One container: its disk and the environment it was created with, which a restart does not change. */
  async function start(home: string, colour: "blue" | "green", role: "auto" | "standby"): Promise<Copy> {
    const port = await freePort();
    let out = "";
    const proc = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
      cwd: appDir,
      env: {
        PATH: process.env.PATH,
        TMPDIR: tmpdir(),
        HOME: home,
        HOST: "127.0.0.1",
        PORT: String(port),
        DATABASE_URL: dbUrl(),
        BOSSMAN_COLOUR: colour,
        BOSSMAN_ROLE: role,
        BOSSMAN_MASTER_KEY: MASTER_KEY,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    proc.stdout!.on("data", (d) => (out += d));
    proc.stderr!.on("data", (d) => (out += d));
    const copy = { proc, port, out: () => out };
    running.push(copy);
    await until(async () => (await roleOf(copy)) !== null, copy, "the server answers");
    return copy;
  }
  const MASTER_KEY = randomBytes(32).toString("base64");

  async function roleOf(c: Copy): Promise<string | null> {
    try {
      const r = await fetch(`http://127.0.0.1:${c.port}/api/ready`);
      return ((await r.json()) as { role?: string }).role ?? null;
    } catch {
      return null;
    }
  }
  /** 30 s is the ticket's limit for a restarted live server to be in charge; the standby retries the lock every second or so. */
  async function until(ok: () => Promise<boolean>, c: Copy, what: string, ms = 30_000) {
    const end = Date.now() + ms;
    while (!(await ok())) {
      if (c.proc.exitCode !== null || Date.now() > end) throw new Error(`not seen: ${what}\n${c.out().slice(-4000)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const leads = (c: Copy) => until(async () => (await roleOf(c)) === "leader", c, "leader");
  const standsBy = (c: Copy) => until(async () => (await roleOf(c)) === "standby", c, "standby");
  async function kill(c: Copy) {
    if (c.proc.exitCode !== null || c.proc.signalCode !== null) return;
    const gone = new Promise((r) => c.proc.once("exit", r));
    c.proc.kill("SIGKILL");
    await gone;
  }
  /** Only what the server does is watched; it saves the instruction before acting, so the kill after this cannot beat it. */
  async function tell(c: Copy, sig: "SIGUSR1" | "SIGUSR2") {
    c.proc.kill(sig);
    await (sig === "SIGUSR1" ? standsBy(c) : leads(c));
  }
  /** Longer than a standby that wrongly contests the lock needs to take it. */
  const stays = async (c: Copy, role: string) => {
    for (let i = 0; i < 30; i++) {
      expect(await roleOf(c)).toBe(role);
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  it("green told to take charge is in charge again after a restart, though it was created as a standby", async () => {
    const home = disk();
    const green = await start(home, "green", "standby");
    await standsBy(green);
    await tell(green, "SIGUSR2");
    await kill(green);
    await leads(await start(home, "green", "standby"));
  }, 120_000);

  it("blue told to stand down stays a standby after a restart, though it was created to contest", async () => {
    const home = disk();
    const blue = await start(home, "blue", "auto");
    await leads(blue);
    await tell(blue, "SIGUSR1");
    await kill(blue);
    const again = await start(home, "blue", "auto");
    await stays(again, "standby");
  }, 120_000);

  it("a new standby on a fresh disk does not contest the lock before it is told to", async () => {
    const home = disk();
    const green = await start(home, "green", "standby");
    await standsBy(green);
    await stays(green, "standby");
  }, 120_000);

  it("after a machine restart exactly one copy leads: the one told to, even when the other starts first", async () => {
    const blueDisk = disk();
    const greenDisk = disk();
    const blue = await start(blueDisk, "blue", "auto");
    await leads(blue);
    const green = await start(greenDisk, "green", "standby");
    await tell(blue, "SIGUSR1");
    await tell(green, "SIGUSR2");
    await Promise.all([kill(blue), kill(green)]);

    const blueAgain = await start(blueDisk, "blue", "auto");
    await stays(blueAgain, "standby");
    const greenAgain = await start(greenDisk, "green", "standby");
    await leads(greenAgain);
    await stays(blueAgain, "standby");
  }, 120_000);
});
