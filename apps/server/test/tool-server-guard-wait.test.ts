import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

// BOS-4527: after a reboot or a Docker restart depends_on does not apply, so the example's tool server waits by itself.
// This runs the shell text in deploy/tool-servers.yml as written; only the shared folder's path is moved.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const compose = parseYaml(readFileSync(path.join(root, "deploy/tool-servers.yml"), "utf8"), { merge: true, logLevel: "error" });
const guard = compose.services["tool-server-example-guard"];
const tool = compose.services["tool-server-example"];

let dir: string;
let child: ChildProcess | undefined;
let out = "";
let err = "";

const inContainer = (text: string) => text.replaceAll("$$", "$").replaceAll("/run/netguard-ready", dir);
const env = () => ({ PATH: `${dir}:${process.env.PATH}` });
const read = (name: string) => (existsSync(path.join(dir, name)) ? readFileSync(path.join(dir, name), "utf8") : "");
const polls = () => read("polls").length;

function fake(name: string, body: string) {
  writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`);
  chmodSync(path.join(dir, name), 0o755);
}

async function waitFor(what: string, done: () => boolean) {
  const deadline = Date.now() + 20_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${out}\n${err}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function startToolServer(command: string[]) {
  const [shell, ...args] = tool.entrypoint as string[];
  child = spawn(shell!, [...args.map(inContainer), ...command], { env: env() });
  child.stdout!.on("data", (d) => (out += d));
  child.stderr!.on("data", (d) => (err += d));
  return new Promise<number | null>((resolve) => child!.on("close", resolve));
}

// One run of the guard's health check, with the firewall table loaded or not.
function healthCheck(tableLoaded: boolean) {
  fake("nft", `exit ${tableLoaded ? 0 : 1}`);
  const [kind, script] = guard.healthcheck.test as string[];
  expect(kind).toBe("CMD-SHELL");
  return spawnSync("sh", ["-c", inContainer(script!)], { env: env() }).status;
}

async function morePolls() {
  const from = polls();
  await waitFor("the wait to look again", () => polls() >= from + 3);
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "guard-wait-"));
  out = err = "";
  // The wait's own pause, shortened and counted, so the test knows it looked again.
  fake("sleep", `printf . >>"${dir}/polls"\nexec /bin/sleep 0.02`); // test-lines-ok: the fake pause inside the polled wait
});
afterEach(() => {
  child?.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

describe("deploy/tool-servers.yml: the tool server waits for the guard after a restart", () => {
  it("does not start on the value left from before the restart, or while the table is not loaded", async () => {
    expect(healthCheck(true)).toBe(0);
    const before = read("beat");
    const exit = startToolServer(["printf", "[%s]", "started", "two words"]);
    await morePolls();
    expect(healthCheck(false)).not.toBe(0);
    expect(read("beat")).toBe(before);
    await morePolls();
    expect(out).not.toContain("[started]");

    expect(healthCheck(true)).toBe(0);
    expect(await exit).toBe(0);
    expect(out).toContain("[started][two words]");
  });

  it("waits on a first start, when there is no value yet", async () => {
    const exit = startToolServer(["printf", "[%s]", "started"]);
    await morePolls();
    expect(out).not.toContain("[started]");
    expect(healthCheck(true)).toBe(0);
    expect(await exit).toBe(0);
    expect(out).toContain("[started]");
  });

  it("stops with the name of the setting when no command is given", async () => {
    expect(await startToolServer([])).toBe(64);
    expect(err).toContain("BOSSMAN_TOOLSERVER_COMMAND");
  });

  it("stops when Docker asks it to while it is still waiting", async () => {
    const exit = startToolServer(["printf", "never"]);
    await morePolls();
    child!.kill("SIGTERM");
    expect(await exit).toBe(143);
  });

  it("shares the value through a volume the tool server can only read", () => {
    expect(guard.volumes).toContain("tool-server-example-ready:/run/netguard-ready");
    expect(tool.volumes).toContain("tool-server-example-ready:/run/netguard-ready:ro");
    expect(Object.keys(compose.volumes)).toContain("tool-server-example-ready");
  });

  // BOS-4817: crawl4ai 0.9.7 listens on loopback only without CRAWL4AI_API_TOKEN; pass it through from .env when set,
  // with no token value (real or sample) in the repo, and leave it unset for tool servers that do not use it.
  it("passes optional CRAWL4AI_API_TOKEN through from .env with no token value in the file", () => {
    expect(tool.environment).toEqual(["CRAWL4AI_API_TOKEN"]);
  });
});
