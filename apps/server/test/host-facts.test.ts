import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { flattenImageContainers, hostFactsService, type ImageContainersReport } from "../src/services/host-facts.js";
import { checkAsk } from "../src/services/decisions.js";
import { fillHostTokens, hostTokensIn, sh, step as stepText } from "../src/services/steps.js";

// Host facts (BOS-427): what the host recorded about itself, read from outbox/host.json.

let dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
  dirs = [];
});

async function withHost(host: unknown): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "bm-hostfacts-"));
  dirs.push(dir);
  await mkdir(path.join(dir, "outbox"), { recursive: true });
  await writeFile(path.join(dir, "outbox", "host.json"), typeof host === "string" ? host : JSON.stringify(host));
  return dir;
}

describe("hostFactsService", () => {
  it("reads the host's name, login and folder ownership", async () => {
    const dir = await withHost({ version: 1, name: "nas01", writtenAt: "2026-11-05T00:00:00Z", login: "leon", ownership: [{ path: "/mnt/backups", owner: "root", group: "root", mode: "700" }] });
    const hosts = await hostFactsService({ dir }).hosts();
    expect(hosts).toEqual([{ name: "nas01", login: "leon", ownership: [{ path: "/mnt/backups", owner: "root", group: "root", mode: "700" }] }]);
  });

  it("leaves the login out when the host didn't record one", async () => {
    const dir = await withHost({ version: 1, name: "nas01", writtenAt: "2026-11-05T00:00:00Z", ownership: [] });
    expect(await hostFactsService({ dir }).hosts()).toEqual([{ name: "nas01", ownership: [] }]);
  });

  it("treats a missing file, half-written JSON, a wrong version or a bad mode as no facts", async () => {
    const empty = await mkdtemp(path.join(tmpdir(), "bm-hostfacts-"));
    dirs.push(empty);
    await mkdir(path.join(empty, "outbox"), { recursive: true });
    expect(await hostFactsService({ dir: empty }).hosts()).toEqual([]);
    expect(await hostFactsService({}).hosts()).toEqual([]);
    for (const bad of ["{not json", { version: 2, name: "nas01", writtenAt: "x" }, { version: 1, name: "", writtenAt: "x" }, { version: 1, name: "nas01", writtenAt: "x", ownership: [{ path: "relative", owner: "root", group: "root", mode: "700" }] }, { version: 1, name: "nas01", writtenAt: "x", ownership: [{ path: "/b", owner: "root", group: "root", mode: "abc" }] }])
      expect(await hostFactsService({ dir: await withHost(bad) }).hosts()).toEqual([]);
  });

  it("never reads the contents of a folder: only owner, group and mode are kept", async () => {
    const dir = await withHost({ version: 1, name: "nas01", writtenAt: "2026-11-05T00:00:00Z", ownership: [{ path: "/mnt/secrets", owner: "1000", group: "1000", mode: "700" }] });
    const [h] = await hostFactsService({ dir }).hosts();
    expect(h!.ownership[0]).toEqual({ path: "/mnt/secrets", owner: "1000", group: "1000", mode: "700" });
  });

  it("keeps a folder's role, and the strictest one when it has several (BOS-541)", async () => {
    const dir = await withHost({
      version: 1,
      name: "nas01",
      writtenAt: "2026-11-05T00:00:00Z",
      login: "leon",
      ownership: [
        { path: "/mnt/bm", owner: "root", group: "root", mode: "755", roles: ["install", "backups"] },
        { path: "/srv/boss-man/data", owner: "1000", group: "1000", mode: "700", roles: ["data"] },
        { path: "/mnt/bm/deployer", owner: "root", group: "root", mode: "755", role: "deployer" },
      ],
    });
    const [h] = await hostFactsService({ dir }).hosts();
    // The install folder is also where backups live by default: R6 must read it as backups.
    expect(h!.ownership[0]).toEqual({ path: "/mnt/bm", owner: "root", group: "root", mode: "755", role: "backups" });
    expect(h!.ownership[1]!.role).toBe("data");
    expect(h!.ownership[2]!.role).toBe("deployer");
  });

  it("still reads a record with no roles, and a bad role is no facts at all", async () => {
    const dir = await withHost({ version: 1, name: "nas01", writtenAt: "2026-11-05T00:00:00Z", ownership: [{ path: "/mnt/backups", owner: "root", group: "root", mode: "700" }] });
    const [h] = await hostFactsService({ dir }).hosts();
    expect(h!.ownership[0]).toEqual({ path: "/mnt/backups", owner: "root", group: "root", mode: "700" });
    const bad = await withHost({ version: 1, name: "nas01", writtenAt: "x", ownership: [{ path: "/b", owner: "root", group: "root", mode: "700", roles: ["admin"] }] });
    expect(await hostFactsService({ dir: bad }).hosts()).toEqual([]);
  });
});

// BOS-419 slice 2: the settings record, owner confirmation and the add-on merge.
import { openPglite } from "../src/db/client.js";
import { mergeHostAddons, unknownAddons } from "../src/services/addons.js";
import { flattenHostRecord } from "../src/services/host-facts.js";

const REPORT = {
  version: 1, name: "box1", writtenAt: "2026-11-07T08:00:00Z", ownership: [],
  repo: { origin: "ssh", originHost: "github.com", embeddedCredentials: false, probe: "ok", probedAt: "2026-11-07T07:30:00Z" },
  paths: { install: "/opt/bm", src: "/opt/bm/src", deployer: "/opt/bm/deployer" },
  compose: { files: ["docker-compose.yml"], bluegreen: true, liveColour: "blue" },
  network: { addresses: ["192.168.1.5"], ports: { BOSSMAN_HOST_PORT: "3100" } },
  memory: { totalKb: 8000000, availableKb: 4000000 },
  addons: { tailscale: "running", ntfy: "not_set_up", penpot: "stopped" },
  checks: { restart_counts: { max: 0 } },
};

describe("host facts settings record (BOS-419)", () => {
  it("flattens the allowlisted fields and ignores a malformed section", async () => {
    const dir = await withHost({ ...REPORT, memory: { totalKb: "lots" } });
    const r = (await hostFactsService({ dir }).read())!;
    const flat = flattenHostRecord(r);
    expect(flat["repo.origin"]).toBe("ssh");
    expect(flat["network.port.BOSSMAN_HOST_PORT"]).toBe("3100");
    expect(flat["compose.liveColour"]).toBe("blue");
    expect(flat["check.restart_counts.max"]).toBe("0");
    expect(flat["memory.totalKb"]).toBeUndefined();
    expect(await hostFactsService({ dir }).hosts()).toHaveLength(1);
  });

  it("stores facts with their source, keeps an owner fact, records a conflict, and drops what the host stops reporting", async () => {
    const { db, close } = await openPglite();
    const dir = await withHost(REPORT);
    const svc = hostFactsService({ dir, db, now: () => new Date("2026-11-07T08:01:00Z") });
    const rec = await svc.sync();
    expect(rec.facts["compose.liveColour"]).toEqual({ value: "blue", source: "host", at: "2026-11-07T08:00:00Z" });
    expect(await svc.value("memory.totalKb")).toBe("8000000");
    expect(await svc.value("nope")).toBeNull();

    await svc.confirm("network.publicAddress", "box.example.com");
    await expect(svc.confirm("compose.liveColour", "green")).rejects.toThrow(/host reports/);
    expect((await svc.sync()).facts["network.publicAddress"]).toMatchObject({ value: "box.example.com", source: "owner" });

    // The host starts reporting that key with a different value: host wins, the disagreement is kept.
    await writeFile(path.join(dir, "outbox", "host.json"), JSON.stringify({ ...REPORT, network: { addresses: [], ports: {} }, extra: 1 }));
    const after = await svc.sync();
    expect(after.facts["network.port.BOSSMAN_HOST_PORT"]).toBeUndefined();
    expect(after.facts["network.publicAddress"]?.source).toBe("owner");
    await close();
  });

  it("names the stopped containers and carries the code-host read's reason (BOS-986)", async () => {
    // A real report from a deployer that names what is wrong: the containers that are down, and why the code-host read failed.
    const dir = await withHost({
      ...REPORT,
      repo: { origin: "ssh", originHost: "github.com", embeddedCredentials: false, probe: "failed", probedAt: "2026-11-09T15:20:00Z", probeWhy: "ssh: connect to host <code host> port 22: Connection timed out" },
      checks: {
        container_status: { total: 18, notRunning: 2, unhealthy: 0, stopped: [{ name: "bm-worker-1", status: "exited", exit: 137, since: "2 hours ago" }, { name: "bm-cache-1", status: "exited", exit: "255", since: "5 minutes ago" }] },
        restart_counts: { max: 0 },
      },
    });
    const flat = flattenHostRecord((await hostFactsService({ dir }).read())!);
    expect(flat["check.container_status.notRunning"]).toBe("2");
    expect(flat["check.container_status.stopped"]).toBe("2"); // the raw count stays, for the folded list
    expect(flat["check.container_status.stopped.names"]).toBe("bm-worker-1 (exited, exit 137, 2 hours ago); bm-cache-1 (exited, exit 255, 5 minutes ago)");
    expect(flat["repo.probeWhy"]).toContain("Connection timed out");
  });

  it("keeps the panel readable when inspect returned no exit code (BOS-986)", async () => {
    // The deployer now emits `exit` as a string, empty when inspect returned nothing. The name stays whole and the
    // empty exit is left out rather than shown as "exit ".
    const dir = await withHost({ ...REPORT, checks: { container_status: { total: 18, notRunning: 1, unhealthy: 0, stopped: [{ name: "bm-worker-1", status: "exited", exit: "", since: "2 hours ago" }] } } });
    const flat = flattenHostRecord((await hostFactsService({ dir }).read())!);
    expect(flat["check.container_status.stopped.names"]).toBe("bm-worker-1 (exited, 2 hours ago)");
  });

  it("still reads a report from an older deployer with no names and no reason (BOS-986)", async () => {
    const dir = await withHost({ ...REPORT, checks: { container_status: { total: 18, notRunning: 2, unhealthy: 0 } } });
    const flat = flattenHostRecord((await hostFactsService({ dir }).read())!);
    expect(flat["check.container_status.notRunning"]).toBe("2");
    expect(flat["check.container_status.stopped.names"]).toBeUndefined();
    expect(flat["repo.probeWhy"]).toBe(""); // present as a value, so the panel can say "no reason was given"
  });

  it("gives each container's memory in use, memory limit, log size and log limit as facts (BOS-4108)", async () => {
    // A real report from BOS-4095's follow-up: the server and database, a runner with a not-yet-set log limit, and a
    // container whose driver keeps no log file. The figures the BOS-4095 wiki page marked "not yet read" are here.
    const dir = await withHost({
      ...REPORT,
      containers: {
        "bm-server-1": { memoryBytes: 754974720, memoryLimitBytes: 2147483648, logBytes: 52428800, logLimitBytes: 52428800 },
        "bm-db-1": { memoryBytes: 268435456, memoryLimitBytes: 1073741824, logBytes: 10485760, logLimitBytes: 10485760 },
        "bm-runner-1": { memoryBytes: 3221225472, memoryLimitBytes: 6442450944, logBytes: 209715200 },
      },
    });
    const flat = flattenHostRecord((await hostFactsService({ dir }).read())!);
    expect(flat["container.bm-server-1.memoryBytes"]).toBe("754974720");
    expect(flat["container.bm-server-1.memoryLimitBytes"]).toBe("2147483648");
    expect(flat["container.bm-server-1.logBytes"]).toBe("52428800");
    expect(flat["container.bm-server-1.logLimitBytes"]).toBe("52428800");
    expect(flat["container.bm-db-1.memoryBytes"]).toBe("268435456");
    // A log with no limit: the size is there, the limit is missing (which is what the panel reports as "no limit").
    expect(flat["container.bm-runner-1.logBytes"]).toBe("209715200");
    expect(flat["container.bm-runner-1.logLimitBytes"]).toBeUndefined();
    // A container whose memory Docker could not read has no memoryBytes fact at all (never 0), while its other figures stay.
    const missing = await withHost({
      ...REPORT,
      compose: { ...REPORT.compose, project: "boss-man", stack: "" },
      containers: { "bm-db-1": { memoryLimitBytes: 1073741824, logBytes: 10485760, logLimitBytes: 10485760, project: "boss-man", service: "db" } },
    });
    const mflat = flattenHostRecord((await hostFactsService({ dir: missing }).read())!);
    expect(mflat["container.bm-db-1.memoryBytes"]).toBeUndefined();
    expect(mflat["container.bm-db-1.memoryLimitBytes"]).toBe("1073741824");
    expect(mflat["container.bm-db-1.logBytes"]).toBe("10485760");
    expect(mflat["container.bm-db-1.logLimitBytes"]).toBe("10485760");
    expect(await hostFactsService({ dir: missing }).containers()).toEqual([
      { name: "bm-db-1", memoryBytes: null, memoryLimitBytes: 1073741824, logBytes: 10485760, logLimitBytes: 10485760, part: "database" },
    ]);
    // The same facts an agent can read through server_status hostFacts (the synced settings record).
    const { db, close } = await openPglite();
    const rec = await hostFactsService({ dir, db, now: () => new Date("2026-11-07T08:01:00Z") }).sync();
    expect(rec.facts["container.bm-server-1.memoryBytes"]).toMatchObject({ value: "754974720", source: "host" });
    expect(rec.facts["container.bm-server-1.memoryLimitBytes"]?.value).toBe("2147483648");
    expect(rec.facts["container.bm-db-1.logBytes"]?.value).toBe("10485760");
    expect(rec.facts["container.bm-db-1.logLimitBytes"]?.value).toBe("10485760");
    expect(rec.facts["container.bm-runner-1.logBytes"]?.value).toBe("209715200");
    expect(rec.facts["container.bm-runner-1.logLimitBytes"]).toBeUndefined();
    await close();
  });

  it("reads back each container's figures and part from the report for the panel (BOS-4108)", async () => {
    const dir = await withHost({
      ...REPORT,
      compose: { ...REPORT.compose, project: "boss-man", stack: "" },
      containers: {
        "bm-server-1": { memoryBytes: 100, memoryLimitBytes: 200, logBytes: 30, logLimitBytes: 40, project: "boss-man", service: "server" },
        "bm-db-1": { memoryBytes: 150, logBytes: 10, logLimitBytes: 20, project: "boss-man", service: "db" },
        "bm-runner-1": { memoryBytes: 500, launcher: true },
        // Another project's Postgres and staging stack must stay "other", never Database or Server.
        "penpot-postgres": { memoryBytes: 70, logBytes: 1, logLimitBytes: 10, project: "penpot", service: "postgres" },
        "boss-man-staging-server-1": { memoryBytes: 80, project: "boss-man-staging", service: "server" },
        "boss-man-staging-db-1": { memoryBytes: 90, project: "boss-man-staging", service: "db" },
        "boss-man-staging-runner-s": { memoryBytes: 60, stack: "staging", launcher: true },
      },
    });
    const svc = hostFactsService({ dir });
    expect(await svc.containers()).toEqual([
      { name: "bm-server-1", memoryBytes: 100, memoryLimitBytes: 200, logBytes: 30, logLimitBytes: 40, part: "server" },
      { name: "bm-db-1", memoryBytes: 150, memoryLimitBytes: null, logBytes: 10, logLimitBytes: 20, part: "database" },
      { name: "bm-runner-1", memoryBytes: 500, memoryLimitBytes: null, logBytes: null, logLimitBytes: null, part: "runner" },
      { name: "penpot-postgres", memoryBytes: 70, memoryLimitBytes: null, logBytes: 1, logLimitBytes: 10, part: "other" },
      { name: "boss-man-staging-server-1", memoryBytes: 80, memoryLimitBytes: null, logBytes: null, logLimitBytes: null, part: "other" },
      { name: "boss-man-staging-db-1", memoryBytes: 90, memoryLimitBytes: null, logBytes: null, logLimitBytes: null, part: "other" },
      { name: "boss-man-staging-runner-s", memoryBytes: 60, memoryLimitBytes: null, logBytes: null, logLimitBytes: null, part: "other" },
    ]);
    // A report with no containers section (an older reporter) reads as an empty list, not "unknown".
    const old = await withHost(REPORT);
    expect(await hostFactsService({ dir: old }).containers()).toEqual([]);
  });

  it("uses the install's own project name for an image install (BOS-4108)", async () => {
    const dir = await withHost({
      ...REPORT,
      compose: { ...REPORT.compose, project: "ix-boss-man" },
      containers: {
        "ix-boss-man-db-1": { memoryBytes: 1, project: "ix-boss-man", service: "db" },
        "ix-boss-man-server-blue": { memoryBytes: 2, install: "ix-boss-man" },
        "ix-boss-man-runner-app": { memoryBytes: 3, install: "ix-boss-man", launcher: true },
        "other-app-db-1": { memoryBytes: 4, project: "other", service: "db" },
      },
    });
    const parts = Object.fromEntries((await hostFactsService({ dir }).containers()).map((c) => [c.name, c.part]));
    expect(parts).toEqual({ "ix-boss-man-db-1": "database", "ix-boss-man-server-blue": "server", "ix-boss-man-runner-app": "runner", "other-app-db-1": "other" });
  });

  it("never writes an empty no-log-limit fact when every log has a limit (BOS-4108)", async () => {
    const dir = await withHost({
      ...REPORT,
      containers: {
        "bm-server-1": { memoryBytes: 100, memoryLimitBytes: 200, logBytes: 30, logLimitBytes: 40, project: "boss-man", service: "server" },
        "bm-db-1": { memoryBytes: 150, logBytes: 10, logLimitBytes: 20, project: "boss-man", service: "db" },
      },
    });
    const flat = flattenHostRecord((await hostFactsService({ dir }).read())!);
    expect(flat["container.bm-server-1.logLimitBytes"]).toBe("40");
    expect(Object.keys(flat).filter((k) => k.startsWith("check.container_memory"))).toEqual([]);
    expect(Object.entries(flat).filter(([k, v]) => k !== "repo.probeWhy" && v === "")).toEqual([]);
  });

  it("merges host add-on states with the server's own, keeping the worse", () => {
    const own = unknownAddons("test");
    own.ntfy = { state: "running", since: null, source: "x" };
    own.tailscale = { state: "stopped", since: null, source: "x" };
    const m = mergeHostAddons(own, { tailscale: "running", ntfy: "stopped", penpot: "running", bogus: "running" }, "t");
    expect(m.tailscale.state).toBe("stopped");
    expect(m.ntfy.state).toBe("stopped");
    expect(m.penpot.state).toBe("running");
    // BOS-4485: a Penpot taken down on purpose is a known host state, not ignored as unknown.
    const down = mergeHostAddons(unknownAddons("test"), { penpot: "taken_down" }, "t");
    expect(down.penpot.state).toBe("taken_down");
  });
});

describe("{{host.…}} tokens in card steps", () => {
  it("fills known facts, names missing ones and refuses values that would break a command block", () => {
    const vals = { "paths.src": "/srv/bm/src", "bad.nl": "a\nb", "bad.tick": "a`b" };
    expect(fillHostTokens(["cd {{host.paths.src}} && ls {{ host.paths.src }}"], vals)).toEqual({ steps: ["cd /srv/bm/src && ls /srv/bm/src"], missing: [] });
    const r = fillHostTokens(["{{host.network.publicAddress}}", "{{host.bad.nl}} {{host.bad.tick}}", "{{other}}"], vals);
    expect(r.missing.sort()).toEqual(["bad.nl", "bad.tick", "network.publicAddress"]);
    expect(r.steps[2]).toBe("{{other}}");
    expect(hostTokensIn(["{{host.a.b}} {{host.a.b}}", "x"])).toEqual(["a.b"]);
  });

  it("checkAsk fills the token, refuses a missing fact, and still refuses tokens when it has no facts", () => {
    const tried = "Checked the host from the runner; agents have no access to the owner's machine.";
    const step = stepText("Open the source folder. This prints nothing:", sh("cd {{host.paths.src}}", { host: "nas01", as: "root" }));
    const ok = checkAsk({ triedFirst: tried, why: "The owner gets the folder path.", minutes: 2, steps: [step], hostValues: { "paths.src": "/srv/bm/src" } });
    expect(ok.error).toBeNull();
    expect(ok.steps?.[0]).toContain("cd /srv/bm/src");
    const miss = checkAsk({ triedFirst: tried, why: "The owner gets the folder path.", minutes: 2, steps: [step], hostValues: {} });
    expect(miss.error).toContain("{{host.paths.src}}");
    expect(checkAsk({ triedFirst: tried, why: "The owner gets the folder path.", minutes: 2, steps: [step] }).error).toContain("{{host.paths.src}}");
  });

  it("valuesFor reads the record only when a step has a token", async () => {
    const svc = hostFactsService({});
    expect(await svc.valuesFor(["no token"])).toBeUndefined();
    expect(await svc.valuesFor(["{{host.x}}"])).toEqual({});
  });
});

// BOS-2890 review, item 5: the panel can say the report has gone quiet, from the live file (not the kept record, which
// outlives a report that stops coming), so a stuck report is noticed without someone watching it.
describe("reportAge (BOS-2890)", () => {
  it("is not stale just after a report and stale once it is older than the threshold; null with no report", async () => {
    const dir = await withHost({ version: 1, name: "nas01", writtenAt: "2026-11-05T00:00:00Z", ownership: [] });
    const fresh = hostFactsService({ dir, now: () => new Date("2026-11-05T00:05:00Z") });
    expect(await fresh.reportAge()).toEqual({ ageMs: 5 * 60_000, stale: false, reportedAt: "2026-11-05T00:00:00Z" });
    const quiet = hostFactsService({ dir, now: () => new Date("2026-11-05T00:20:00Z") });
    expect(await quiet.reportAge()).toEqual({ ageMs: 20 * 60_000, stale: true, reportedAt: "2026-11-05T00:00:00Z" });
    expect(await hostFactsService({}).reportAge()).toBeNull();
  });

  it("is not stale while a deploy holds the deployer's lock (up to 15 minutes with no report)", async () => {
    const dir = await withHost({ version: 1, name: "nas01", writtenAt: "2026-11-05T00:00:00Z", ownership: [] });
    expect((await hostFactsService({ dir, now: () => new Date("2026-11-05T00:14:59Z") }).reportAge())?.stale).toBe(false);
  });
});

describe("backupsReport (BOS-4053)", () => {
  it("reads the backup folder sizes from host.json and returns null when absent or malformed", async () => {
    const backups = {
      totalBytes: 32_000_000_000,
      bossman: { bytes: 15_000_000_000, files: 8 },
      rebuild: { bytes: 1_000_000_000, files: 1 },
      daily: { bytes: 16_000_000_000, files: 9 },
    };
    const dir = await withHost({ version: 1, name: "nas01", writtenAt: "2026-11-05T00:00:00Z", ownership: [], backups });
    expect(await hostFactsService({ dir }).backupsReport()).toEqual(backups);
    const absent = await withHost({ version: 1, name: "nas01", writtenAt: "2026-11-05T00:00:00Z", ownership: [] });
    expect(await hostFactsService({ dir: absent }).backupsReport()).toBeNull();
    const bad = await withHost({ version: 1, name: "nas01", writtenAt: "2026-11-05T00:00:00Z", ownership: [], backups: { totalBytes: "big" } });
    expect(await hostFactsService({ dir: bad }).backupsReport()).toBeNull();
    // The limit in use comes along (0: off); one that cannot be read never costs the sizes.
    const withLimit = async (limitBytes: unknown) =>
      hostFactsService({ dir: await withHost({ version: 1, name: "nas01", writtenAt: "2026-11-05T00:00:00Z", ownership: [], backups: { ...backups, limitBytes } }) }).backupsReport();
    expect(await withLimit(0)).toEqual({ ...backups, limitBytes: 0 });
    expect(await withLimit(64_424_509_440)).toEqual({ ...backups, limitBytes: 64_424_509_440 });
    const unread = await withLimit("lots");
    expect(unread).toMatchObject(backups);
    expect(unread?.limitBytes).toBeUndefined();
  });
});

describe("image install container readings (BOS-4655)", () => {
  const MB = 1024 ** 2;
  const GB = 1024 ** 3;
  const sampleReport = (checkedAt: string): ImageContainersReport => ({
    install: "my-bm",
    checkedAt,
    containers: {
      "my-bm-server-blue": { memoryBytes: 900 * MB, memoryLimitBytes: 2 * GB, logDriver: "json-file", logLimitBytes: 10 * MB, logLimited: true, service: "server-blue", install: "my-bm" },
      "my-bm-db-1": { memoryBytes: 300 * MB, logDriver: "json-file", logLimited: false, project: "my-bm", service: "db", install: "my-bm" },
      "boss-man-mybm-runner-acme": { memoryBytes: 3 * GB, memoryLimitBytes: 6 * GB, logDriver: "json-file", logLimitBytes: 50 * MB, logLimited: true, install: "my-bm", launcher: true },
      "my-bm-launcher": { memoryLimitBytes: 512 * MB, logDriver: "json-file", logLimitBytes: 10 * MB, logLimited: true, install: "my-bm" },
      "my-bm-proxy-1": { memoryBytes: 64 * MB, memoryLimitBytes: 256 * MB, logDriver: "local", logLimited: true, project: "my-bm", service: "proxy", install: "my-bm" },
    },
  });

  it("folds image-install container memory, memory limit and log limit into agent-readable host facts and leaves logBytes out (never 0)", async () => {
    const opened = await openPglite();
    try {
      const baseMs = Date.now();
      const firstAt = new Date(baseMs - 60_000).toISOString();
      const secondAt = new Date(baseMs).toISOString();
      let report: ImageContainersReport | null = sampleReport(firstAt);
      const svc = hostFactsService({ db: opened.db, now: () => new Date(baseMs), imageContainers: async () => report });
      const synced = await svc.sync();
      expect(synced.hostName).toBeNull();
      expect(synced.reportedAt).toBe(firstAt);

      expect(synced.facts["container.my-bm-server-blue.memoryBytes"]?.value).toBe(String(900 * MB));
      expect(synced.facts["container.my-bm-server-blue.memoryLimitBytes"]?.value).toBe(String(2 * GB));
      expect(synced.facts["container.my-bm-server-blue.logLimitBytes"]?.value).toBe(String(10 * MB));
      expect(synced.facts["container.my-bm-db-1.memoryBytes"]?.value).toBe(String(300 * MB));
      expect(synced.facts["container.boss-man-mybm-runner-acme.memoryBytes"]?.value).toBe(String(3 * GB));
      expect(synced.facts["container.boss-man-mybm-runner-acme.memoryLimitBytes"]?.value).toBe(String(6 * GB));
      expect(synced.facts["container.boss-man-mybm-runner-acme.logLimitBytes"]?.value).toBe(String(50 * MB));
      // Unread memory (failed stats) and unset limits are left out, never 0.
      expect(synced.facts["container.my-bm-launcher.memoryBytes"]).toBeUndefined();
      expect(synced.facts["container.my-bm-launcher.memoryLimitBytes"]?.value).toBe(String(512 * MB));
      expect(synced.facts["container.my-bm-db-1.memoryLimitBytes"]).toBeUndefined();
      expect(synced.facts["container.my-bm-db-1.logLimitBytes"]).toBeUndefined();
      // logBytes is never written on an image install (never 0).
      expect(Object.keys(synced.facts).filter((k) => k.endsWith(".logBytes"))).toEqual([]);

      // Image installs have no host deployer: deployerScript() stays null (never flags "deployer too old").
      expect(await svc.deployerScript()).toBeNull();
      expect(await svc.serverHost()).toBeNull();

      // When a container is removed in a later reading, its stale facts are dropped while owner facts stay.
      await svc.confirm("network.publicAddress", "https://example.com");
      report = {
        install: "my-bm",
        checkedAt: secondAt,
        containers: { "my-bm-server-blue": sampleReport(secondAt).containers["my-bm-server-blue"]! },
      };
      const updated = await svc.sync();
      expect(updated.facts["container.my-bm-server-blue.memoryBytes"]?.value).toBe(String(900 * MB));
      expect(updated.facts["container.my-bm-db-1.memoryBytes"]).toBeUndefined();
      expect(updated.facts["network.publicAddress"]?.value).toBe("https://example.com");
    } finally {
      await opened.close();
    }
  });

  it("preserves an owner confirmation that lands while a slow imageContainers() sync is in flight (BOS-4655)", async () => {
    const opened = await openPglite();
    try {
      const baseMs = Date.now();
      const at = new Date(baseMs - 30_000).toISOString();
      let holdNext = true;
      let releaseSlow: () => void = () => undefined;
      const slowGate = new Promise<void>((r) => (releaseSlow = r));
      let enteredSlow: () => void = () => undefined;
      const slowStarted = new Promise<void>((r) => (enteredSlow = r));

      const svc = hostFactsService({
        db: opened.db,
        now: () => new Date(baseMs),
        imageContainers: async () => {
          if (holdNext) {
            holdNext = false;
            enteredSlow();
            await slowGate;
          }
          return sampleReport(at);
        },
      });

      const slowSync = svc.sync();
      await slowStarted;
      await svc.confirm("ntfy.baseUrl", "https://ntfy.example.com");
      expect(await svc.value("ntfy.baseUrl")).toBe("https://ntfy.example.com");

      releaseSlow();
      await slowSync;
      // The slow sync must not overwrite the owner fact confirmed while it waited on the updater.
      expect(await svc.value("ntfy.baseUrl")).toBe("https://ntfy.example.com");
      expect(await svc.value("container.my-bm-server-blue.memoryBytes")).toBe(String(900 * MB));

      // Two concurrent owner confirmations both survive under the shared write lock.
      await Promise.all([
        svc.confirm("network.publicAddress", "https://bossman.example.com"),
        svc.confirm("repo.deployKeyAdded", "true"),
      ]);
      expect(await svc.value("network.publicAddress")).toBe("https://bossman.example.com");
      expect(await svc.value("repo.deployKeyAdded")).toBe("true");
    } finally {
      await opened.close();
    }
  });

  it("classifies image-install containers by part and preserves logLimited with logBytes null", async () => {
    const baseMs = Date.now();
    const at = new Date(baseMs - 30_000).toISOString();
    const svc = hostFactsService({ now: () => new Date(baseMs), imageContainers: async () => sampleReport(at) });
    const rows = await svc.containers();
    const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(byName["my-bm-server-blue"]).toMatchObject({ part: "server", memoryBytes: 900 * MB, memoryLimitBytes: 2 * GB, logBytes: null, logLimitBytes: 10 * MB, logLimited: true });
    expect(byName["my-bm-db-1"]).toMatchObject({ part: "database", memoryBytes: 300 * MB, memoryLimitBytes: null, logBytes: null, logLimitBytes: null, logLimited: false });
    expect(byName["boss-man-mybm-runner-acme"]).toMatchObject({ part: "runner", memoryBytes: 3 * GB, memoryLimitBytes: 6 * GB, logBytes: null, logLimitBytes: 50 * MB, logLimited: true });
    expect(byName["my-bm-launcher"]).toMatchObject({ part: "other", memoryBytes: null, memoryLimitBytes: 512 * MB, logBytes: null, logLimitBytes: 10 * MB, logLimited: true });
    expect(byName["my-bm-proxy-1"]).toMatchObject({ part: "other", memoryBytes: 64 * MB, memoryLimitBytes: 256 * MB, logBytes: null, logLimitBytes: null, logLimited: true });
    const status = await svc.containersStatus();
    expect(status.stale).toBe(false);
    expect(status.readAt).toBe(at);
    expect(status.readings).toHaveLength(5);
  });

  it("withholds old image-install readings past the staleness limit and reports readAt so Server health can say not read since (BOS-4655)", async () => {
    const opened = await openPglite();
    try {
      const baseMs = Date.now();
      const oldAt = new Date(baseMs - 2 * 3_600_000).toISOString();
      const staleSvc = hostFactsService({
        db: opened.db,
        now: () => new Date(baseMs),
        imageContainers: async () => sampleReport(oldAt),
      });
      expect(await staleSvc.containers()).toEqual([]);
      expect(await staleSvc.containersStatus()).toEqual({ readings: [], readAt: oldAt, stale: true });

      // Even if imageContainers() returns null after a server restart, the last persisted container reportedAt is surfaced as stale.
      const freshAt = new Date(baseMs - 60_000).toISOString();
      let nowMs = baseMs;
      let live: ImageContainersReport | null = sampleReport(freshAt);
      const persisted = hostFactsService({
        db: opened.db,
        now: () => new Date(nowMs),
        imageContainers: async () => live,
      });
      await persisted.sync();
      live = null;
      nowMs = baseMs + 2 * 3_600_000;
      expect(await persisted.containersStatus()).toEqual({ readings: [], readAt: freshAt, stale: true });
    } finally {
      await opened.close();
    }
  });

  it("flattenImageContainers ignores zero limits and never emits logBytes even if extra properties exist", () => {
    const flat = flattenImageContainers({
      install: "boss-man",
      checkedAt: new Date().toISOString(),
      containers: {
        "boss-man-db-1": { memoryBytes: 100, memoryLimitBytes: 0, logLimitBytes: 0, ...({ logBytes: 999 } as object) },
      },
    });
    expect(flat).toEqual({ "container.boss-man-db-1.memoryBytes": "100" });
  });
});
