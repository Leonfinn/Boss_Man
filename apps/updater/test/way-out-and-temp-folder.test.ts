// BOS-4805: the two things an updater needs to download and check a release, a way out and a folder it can write to; how one that
// was made without them repairs itself when it starts; and what it says when it still cannot. Against FakeDaemon and a fake fetch.
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { causeCode, kindOf } from "../src/cause.js";
import type { UpdaterError } from "../src/config.js";
import { converge } from "../src/firststart.js";
import { fetchLimited, NO_ROUTE_MESSAGE } from "../src/release.js";
import { healEgress, selfUpdate, type EgressNote } from "../src/selfupdate.js";
import { ensureTempFolder } from "../src/startup.js";
import { DISK_MESSAGE, ROOT_MESSAGE, verifyRelease, type VerifyFn } from "../src/verify.js";
import { HELPER_CFG, swapConfig } from "./fake-daemon.js";
import { fixture, FIXTURE_REPO, sha, tmpDir } from "./helpers.js";
import { closeAll, setup } from "./swap-helpers.js";

let said: string[] = [];
beforeEach(() => {
  said = [];
  const keep = (...a: unknown[]) => void said.push(a.join(" "));
  vi.spyOn(console, "log").mockImplementation(keep);
  vi.spyOn(console, "error").mockImplementation(keep);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await closeAll();
});

const refuse = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as UpdaterError;
  }
  throw new Error("expected a refusal");
};
const coded = (code: string, message = code, cause?: unknown) => Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code });
/** The shape Node's fetch gives every connection problem. */
const fetchFailed = (cause: unknown) => new TypeError("fetch failed", { cause });

describe("the name of the way out", () => {
  test("is worked out from the project's own networks when nobody set it", () => {
    expect(swapConfig({ UPDATER_SELF_NETWORK: "acme-hq_updater", UPDATER_FRONT_NETWORK: "acme-hq_front" }).swap!.egressNetwork).toBe("acme-hq_egress");
  });
  test("is not guessed when the install's networks do not follow one project's names", () => {
    expect(swapConfig({ UPDATER_SELF_NETWORK: "acme_updater", UPDATER_FRONT_NETWORK: "other_front" }).swap!.egressNetwork).toBeNull();
    expect(swapConfig({ UPDATER_SELF_NETWORK: "private", UPDATER_FRONT_NETWORK: "private_front" }).swap!.egressNetwork).toBeNull();
  });
});

describe("joining the way out", () => {
  const note = (): EgressNote => ({ said: null });
  const missing = { status: 404, body: Buffer.from('{"message":"network test_egress not found"}') };

  test("an updater that is not on it joins it by itself, and says so once", async () => {
    const s = await setup();
    const u = s.daemon.addPlain("updater");
    const n = note();
    expect(await healEgress(s.deps, n)).toBe("joined");
    expect(u.networks["test_egress"]).toEqual([]);
    expect(said.join("\n")).toMatch(/joined test_egress/);
    const before = s.daemon.calls.length;
    expect(await healEgress(s.deps, n)).toBe("ok");
    expect(s.daemon.calls.slice(before).every((c) => c.method === "GET")).toBe(true);
  });

  test("an install without that network is told once, not every 5 minutes, and nothing stops", async () => {
    const s = await setup();
    s.daemon.addPlain("updater");
    s.daemon.failCall = (c) => (c.path === "/networks/test_egress/connect" ? missing : undefined);
    const n = note();
    for (let i = 0; i < 3; i++) expect(await healEgress(s.deps, n)).toBe("failed");
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/no network called test_egress/);
    // A different problem is news, and a network that appears later is joined.
    s.daemon.failCall = (c) => (c.path === "/networks/test_egress/connect" ? { status: 500, body: Buffer.from('{"message":"daemon busy"}') } : undefined);
    await healEgress(s.deps, n);
    expect(said).toHaveLength(2);
    s.daemon.failCall = undefined;
    expect(await healEgress(s.deps, n)).toBe("joined");
  });

  test("the hand-over says when the next updater could not be joined to it, and still hands over", async () => {
    const s = await setup();
    s.daemon.addPlain("updater", { "boss-man.install": "test" }, `ghcr.io/leonfinn/boss-man-updater@${sha("5")}`);
    s.daemon.failCall = (c) => (c.path === "/networks/test_egress/connect" ? missing : undefined);
    s.daemon.onStart = (name) => {
      if (name === "updater-next") void vi.waitFor(() => expect(s.gate.expecting).toBeTruthy()).then(() => s.gate.expecting!.run()).catch(() => undefined);
    };
    const release = { version: "0.2.0", commit: "a".repeat(40), registries: ["ghcr.io/leonfinn"], images: { "boss-man-updater": { name: "boss-man-updater" as const, digest: sha("2"), platformDigest: sha("2") } }, missing: [], packHash: null, installLayout: 1 };
    expect(await selfUpdate({ ...s.deps, cfg: s.cfg }, release, null)).toBe("handed-over");
    expect(said.join("\n")).toMatch(/no network called test_egress/);
    // The next one's own start repairs it once the network is there.
    s.daemon.failCall = undefined;
    expect(await healEgress(s.deps, note())).toBe("joined");
    expect(s.daemon.find("updater")!.networks["test_egress"]).toEqual([]);
  });
});

describe("the folder for temporary files", () => {
  const notAFolder = () => {
    const f = path.join(tmpDir(), "file");
    writeFileSync(f, "");
    return f;
  };

  test("nothing changes when the usual one can be written to", () => {
    const state = tmpDir();
    const env: Record<string, string | undefined> = {};
    const usual = tmpDir();
    expect(ensureTempFolder(state, env, () => usual)).toBeNull();
    expect(env).toEqual({});
    expect(existsSync(path.join(state, "tmp"))).toBe(false);
    expect(readdirSync(usual)).toEqual([]);
  });

  test("without one, a private folder in the updater's state volume is used, emptied at every start, and the log says why", () => {
    const state = tmpDir();
    const own = path.join(state, "tmp");
    mkdirSync(path.join(own, "left-behind"), { recursive: true });
    writeFileSync(path.join(own, "left-behind", "half"), "x".repeat(100));
    writeFileSync(path.join(state, "state.json"), "{}");
    const env: Record<string, string | undefined> = {};
    const line = ensureTempFolder(state, env, notAFolder);
    expect(env).toEqual({ TMPDIR: own });
    expect(readdirSync(own)).toEqual([]);
    expect(readdirSync(state).sort()).toEqual(["state.json", "tmp"]);
    expect(line).toContain(`using ${own}`);
    expect(line).toMatch(/not writable \(ENOTDIR\)/);
  });

  test("a new folder is closed to everyone else", () => {
    const state = tmpDir();
    chmodSync(state, 0o755);
    ensureTempFolder(state, {}, notAFolder);
    expect(statSync(path.join(state, "tmp")).mode & 0o777).toBe(0o700);
  });

  test("when neither can be written to, it says so and the updater still starts", () => {
    const env: Record<string, string | undefined> = {};
    const line = ensureTempFolder(notAFolder(), env, notAFolder);
    expect(line).toMatch(/no temporary folder/);
    expect(env).toEqual({});
  });
});

describe("the real reason under a failure", () => {
  test.each<[string, unknown, string | null, string]>([
    ["a name that cannot be looked up (an internal network)", fetchFailed(coded("EAI_AGAIN")), "EAI_AGAIN", "no-route"],
    ["every address of the host has no route", fetchFailed(Object.assign(new AggregateError([coded("ENETUNREACH"), coded("EHOSTUNREACH")]), { code: "ENETUNREACH" })), "ENETUNREACH", "no-route"],
    ["no IPv6 on this machine, and the IPv4 address refused", fetchFailed(Object.assign(new AggregateError([coded("ENETUNREACH"), coded("ECONNREFUSED")]), { code: "ENETUNREACH" })), "ECONNREFUSED", "other"],
    ["the time limit", new DOMException("The operation was aborted due to timeout", "TimeoutError"), "TIMEOUT", "timeout"],
    ["the signature library, with the first error kept", coded("TUF_REFRESH_METADATA_ERROR", "error refreshing TUF metadata", coded("EROFS", "EROFS: read-only file system, mkdtemp '/tmp/x'")), "EROFS", "local-disk"],
    ["the signature library, with only its text kept", coded("TUF_READ_TARGET_ERROR", "error reading target", new Error("Failed to persist: Error: ENOSPC: no space left on device, write")), "ENOSPC", "local-disk"],
    ["nothing to go on", new Error("odd"), null, "other"],
    ["not an error", "text", null, "other"],
  ])("%s", (_n, e, code, kind) => {
    expect(causeCode(e)).toBe(code);
    expect(kindOf(code ?? "")).toBe(kind);
  });

  test("an error that is its own cause does not hang it", () => {
    const e = new Error("round");
    (e as { cause?: unknown }).cause = e;
    expect(causeCode(e)).toBeNull();
  });
});

describe("what the owner is told when a release cannot be downloaded", () => {
  const limits = { allowedHosts: ["github.example.com"], maxReleaseBytes: 1000, fetchTimeoutMs: 2000 };
  const get = (fail: unknown) => refuse(fetchLimited("https://github.example.com/a/release.json?token=canary123", limits, (async () => Promise.reject(fail)) as typeof fetch));

  test("no way out: not \"try again later\", but what to look at", async () => {
    const e = await get(fetchFailed(coded("EAI_AGAIN", "getaddrinfo EAI_AGAIN github.example.com")));
    expect(e.code).toBe("no_route");
    expect(e.message).toBe(NO_ROUTE_MESSAGE);
    expect(e.message).not.toMatch(/try again later/);
  });
  test("no answer in time, and a refused connection, are told apart and may be tried again", async () => {
    const slow = await get(new DOMException("aborted", "TimeoutError"));
    expect(slow.code).toBe("fetch_failed");
    expect(slow.message).toMatch(/no answer in time/);
    const refused = await get(fetchFailed(coded("ECONNREFUSED")));
    expect(refused.message).toMatch(/the connection failed/);
    for (const e of [slow, refused]) expect(e.message).toMatch(/Nothing was changed; try again later/);
  });
  test("the log has the host and the code, and nothing else of the address", async () => {
    await get(fetchFailed(coded("EAI_AGAIN", "getaddrinfo EAI_AGAIN github.example.com")));
    expect(said).toEqual(["[updater] could not download the release (github.example.com): EAI_AGAIN"]);
  });
  test("a download that breaks off logs why", async () => {
    const body = new ReadableStream({ pull: (c) => c.error(fetchFailed(coded("ECONNRESET"))) });
    const e = await refuse(fetchLimited("https://github.example.com/a", limits, (async () => new Response(body)) as typeof fetch));
    expect(e.message).toMatch(/broke off/);
    expect(said).toEqual(["[updater] the download from GitHub broke off (github.example.com): ECONNRESET"]);
  });
});

describe("what the owner is told when the signature cannot be checked", () => {
  const data = fixture("release.json");
  const bundle = JSON.parse(fixture("release.json.sigstore.json").toString("utf8"));
  /** `first` fails the check that refreshes the list of signers, `second` the one with the list already held. */
  const run = (first: unknown, second?: unknown) => {
    const fn: VerifyFn = async (_b, _d, o) => {
      const e = o.tufForceCache ? second : first;
      if (e) throw e;
    };
    return verifyRelease({ repo: FIXTURE_REPO, data, bundle, tufCachePath: tmpDir() }, fn);
  };
  const readOnly = coded("TUF_REFRESH_METADATA_ERROR", "error refreshing TUF metadata", coded("EROFS"));

  test("a disk it cannot write to is a fault here, not the signers' mirror", async () => {
    for (const second of [readOnly, coded("CERTIFICATE_ERROR")]) {
      const e = await refuse(run(readOnly, second));
      expect(e.code).toBe("no_temp_space");
      expect(e.message).toBe(DISK_MESSAGE);
      expect(e.message).not.toMatch(/mirror/);
    }
    expect(said[0]).toBe("[updater] could not refresh the list of trusted signers (tuf-repo-cdn.sigstore.dev): EROFS");
  });
  test("a cache folder that cannot be made is a fault here, not a changed release", async () => {
    const e = await refuse(run(coded("EACCES", "EACCES: permission denied, mkdir '/state/tuf'"), coded("EACCES")));
    expect(e.code).toBe("no_temp_space");
  });
  test("a full disk does not stop a release the held list can still prove", async () => {
    await run(coded("TUF_DOWNLOAD_TARGET_ERROR", "x", new Error("Error: ENOSPC: no space left on device")));
  });
  test("a mirror that cannot be reached keeps its own message, and the log has the code", async () => {
    const e = await refuse(run(coded("TUF_REFRESH_METADATA_ERROR", "x", fetchFailed(coded("EAI_AGAIN"))), coded("CERTIFICATE_ERROR")));
    expect(e.message).toBe(ROOT_MESSAGE);
    expect(said[0]).toMatch(/EAI_AGAIN$/);
  });
  test("a disk fault never excuses a wrong signer or a changed file", async () => {
    for (const code of ["UNTRUSTED_SIGNER_ERROR", "SIGNATURE_ERROR"]) expect((await refuse(run(readOnly, coded(code)))).code).toBe("not_signed");
  });
});

test("work that waits for a release it cannot check says so in the log", async () => {
  const s = await setup({ cfg: HELPER_CFG });
  s.daemon.addPlain("updater");
  s.state.update({ currentVersion: "0.2.0" });
  const down = (async () => Promise.reject(fetchFailed(coded("EAI_AGAIN")))) as typeof fetch;
  await converge({ ...s.deps, release: { ...s.deps.release, fetch: down } });
  expect(said.join("\n")).toMatch(/release 0\.2\.0 could not be checked.*can't reach GitHub/);
});
