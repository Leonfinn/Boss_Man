// BOS-4616: what counts as proof that agy's local server keeps other programs out, with a stand-in agy per behaviour.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGY_SERVER_ENV_NAME, agyPorts, agyStopText, checkAgyProgram, hideAgyToken, newAgyServerToken } from "../src/agy-server-check.js";
import { agyInMode, type AgyMode } from "./agy-modes.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "agy-check-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const root = () => path.join(dir, "check");
const check = (mode: AgyMode, opts: { timeoutMs: number; token?: boolean }) =>
  checkAgyProgram(agyInMode(dir, mode), root(), (home) => ({ PATH: process.env.PATH, HOME: home, ...(opts.token === false ? {} : { [AGY_SERVER_ENV_NAME]: newAgyServerToken() }) }), { timeoutMs: opts.timeoutMs });

// A clear answer ends the check at once, so this long limit is reached only when no clear answer comes.
const PATIENT = 60_000;
// The unclear ones always use up their limit. A slow machine may not have opened a port by then: still "couldn't tell".
const SHORT = 2_000;

describe("the check of agy's local server", () => {
  it("passes an agy that refuses callers without the token on both ports", async () => {
    expect(await check("enforces", { timeoutMs: PATIENT })).toEqual({ state: "enforced" });
    expect(readdirSync(root())).toEqual([]); // the throwaway folder is gone
  });

  it("passes one whose second port speaks HTTPS with its own certificate, as real agy's does", async () => {
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-keyout", path.join(dir, "key.pem"), "-out", path.join(dir, "cert.pem")], { stdio: ["ignore", "ignore", "pipe"] });
    expect(await check("tls", { timeoutMs: PATIENT })).toEqual({ state: "enforced" });
  });

  it("finds an agy that ignores the token open, and one that was given none (today's code)", async () => {
    expect(await check("ignores", { timeoutMs: PATIENT })).toEqual({ state: "open" });
    expect(await check("enforces", { timeoutMs: PATIENT, token: false })).toEqual({ state: "open" });
  });

  // Only a 401 from both ports is a pass: a 403, silence, one port or none is "couldn't tell".
  it.each<AgyMode>(["forbids", "silent", "one-port", "no-port"])("never passes an agy whose server is '%s'", async (mode) => {
    const v = await check(mode, { timeoutMs: SHORT });
    expect(v).toMatchObject({ state: "unknown", reason: expect.stringMatching(/\w/) });
    expect(readdirSync(root())).toEqual([]);
  });

  it("doesn't pass one that refuses Boss Man's own token too: its 401 proves nothing about the token", async () => {
    expect(await check("refuses-all", { timeoutMs: PATIENT })).toEqual({ state: "unknown", reason: "it refused Boss Man's own token too (401)" });
  });

  it("says so when the program can't be started", async () => {
    const v = await checkAgyProgram(path.join(dir, "no-such-agy"), root(), () => ({}), { timeoutMs: PATIENT });
    expect(v).toEqual({ state: "unknown", reason: "it couldn't be started" });
  });

  it("looks only at the ports of the process it is given", async () => {
    const server = http.createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as AddressInfo).port;
      expect(agyPorts(process.pid)).toContain(port);
      expect(agyPorts(process.ppid)).not.toContain(port);
    } finally {
      server.close();
    }
  });
});

describe("the token and the words", () => {
  it("is 256 random bits, new each time, and is taken out of text", () => {
    const a = newAgyServerToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(newAgyServerToken()).not.toBe(a);
    expect(hideAgyToken(`x ${a} y ${a}`, { [AGY_SERVER_ENV_NAME]: a })).toBe("x [removed] y [removed]");
    expect(hideAgyToken("plain", {})).toBe("plain");
  });

  it("says why in plain words, short enough for the usage reading's 300 characters", () => {
    expect(agyStopText("This Google run didn't start", "1.5.23", { state: "open" })).toBe(
      "This Google run didn't start because Google's agy tool 1.5.23 no longer keeps other programs on this machine away from its sign-in. Google agents stay stopped until Boss Man has a version that does. Other agents are not affected.",
    );
    const longest = agyStopText("The Google sign-in wasn't read", "1.5.23", { state: "unknown", reason: "it stopped before its local ports could be checked" });
    expect(longest).toMatch(/couldn't confirm.*It is checked again within 10 minutes\. Other agents are not affected\.$/);
    expect(longest.length).toBeLessThanOrEqual(300);
  });
});
