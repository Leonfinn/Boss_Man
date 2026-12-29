import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildApp } from "../src/app.js";
import { openPglite, type Db } from "../src/db/client.js";
import { decisions, runs, ticketDependencies, tickets, wakes } from "../src/db/schema.js";
import { issueRunToken } from "../src/mcp.js";
import { checkAsk } from "../src/services/decisions.js";
import { lintOwnerSteps, sh, step, type CardLint, type SelfDeployFacts } from "../src/services/steps.js";

// The owner-step lint (BOS-417, DR-008 Q1): cards with steps for the owner are checked when they are raised.

const TRIED = "Checked the host from the runner; agents have no access to the owner's machine.";
const rules = (steps: string[]) => lintOwnerSteps(steps).refuse.map((f) => `${f.step}:${f.rule}`);
/** These cards have host commands; R11 (proof, card-lint-proof.test.ts) is not what they test. */
const REHEARSED = { rehearsed: true as const, script: "tailscale", commit: "0123abcd" };
/** Every command block says where and as whom (BOS-427, R6); these tests are about the other rules. */
const H = { host: "nas01", as: "root" as const };
/** BOS-1660: a card with steps opens with why and minutes; the tests that expect a raised card give them. */
const OPEN = { why: "The owner gets the change these steps make.", minutes: 5 };

describe("lintOwnerSteps", () => {
  it("refuses a step that points to another document (the 14:45 card)", () => {
    expect(rules(["Follow docs/06 with changes for the new host."])).toEqual(["1:R1"]);
    for (const s of ["See the install guide for the folder.", "The folder is in docs/06-install-truenas.md.", "Do it as before.", "Repeat step 3 of the move runbook.", "Use the commands on the previous card.", "Follow [[engineering/move]]."])
      expect(rules([s]), s).toContain("1:R1");
  });

  it("refuses a variable no step up to there sets (the $BOSSMAN_HOME card)", () => {
    expect(rules([step("Go to the install folder. This prints nothing:", sh("cd $BOSSMAN_HOME", H))])).toEqual(["1:R2"]);
    expect(rules([step("Go there. This prints nothing:", sh("cd ${BOSSMAN_HOME}/src", H))])).toEqual(["1:R2"]);
    // Unfenced, in a sentence, it is still a command the owner will paste.
    expect(rules(["Run sudo ls $BOSSMAN_HOME on the new host."])).toEqual(["1:R2"]);
    // Set later is set too late.
    expect(rules([step("Go: this prints nothing.", sh("cd $DIR", H)), step("Set it: this prints nothing.", sh("DIR=/srv/bm", H))])).toEqual(["1:R2"]);
  });

  it("accepts variables the card sets, inline assignments, and shell text that isn't a variable", () => {
    const ok = [
      step("Set the folder. This prints nothing:", sh("export DIR=/srv/bm", H)),
      step("Go there:", sh("cd $DIR/src && ls", H)),
      step("Build with a flag set just for this command:", sh("DOCKER_BUILDKIT=1 docker compose build", H)),
      step("Same command, inline:", sh("COMPOSE_FILE=a.yml docker compose ps && echo $COMPOSE_FILE", H)),
      step("Print the second column:", sh("docker ps | awk '{print $2}'", H)),
      step("Count:", sh("for f in a b; do echo $f; done", H)),
      step("Show home, the exit code and a default:", sh('echo "$HOME $? ${PORT:-3100} $(date) $1"', H)),
      step("Ask for it:", sh("read -r NAME && echo $NAME", H)),
      "Open Settings → Server and runner → Updates and press Build and update runners. It costs $5 a month.",
      "Follow the instructions on the screen to sign in.",
    ];
    // read still sets NAME for R2, but R10 refuses it: the owner would have to type the value (DR-024).
    expect(lintOwnerSteps(ok, undefined, REHEARSED).refuse).toEqual([expect.objectContaining({ step: 8, rule: "R10" })]);
  });

  it("refuses a command the owner would have to edit, and an unfilled {{token}}", () => {
    const F = '```sh host="nas01" as="root"\n';
    expect(rules([`Run this:\n\n${F}ssh root@<host-ip>\n\`\`\``])).toEqual(["1:R3"]);
    expect(rules(["Run `scp YOUR_KEY root@nas:/x` on the old host."])).toEqual(["1:R3"]);
    expect(rules([`Run this:\n\n${F}$ ls\n\`\`\``])).toEqual(["1:R3"]);
    expect(rules([`Go there (this prints nothing):\n\n${F}cd {{host.srcDir}}\n\`\`\``])).toEqual(["1:R4"]);
  });

  it("only warns about links, several commands in one step, hedging and long cards", () => {
    const r = lintOwnerSteps([
      "Background is on BOS-276; open Settings → Server and runner.",
      step("Check it:", sh("docker ps", H), "Then:", sh("docker logs --tail 5 server-blue", H)),
      step("It should be green by now:", sh("docker ps", H)),
    ], undefined, REHEARSED);
    expect(r.refuse).toEqual([]);
    expect(r.warn.map((f) => f.step)).toEqual([1, 2, 3]);
    expect(lintOwnerSteps(Array.from({ length: 13 }, () => "Open Settings.")).warn).toHaveLength(1);
  });

  // BOS-2874: a log read that prints everything can bury the owner in output; a warning, never a refusal.
  it("warns about a log read with no cut on its output, and not about one that has it", () => {
    const warns = (command: string) => lintOwnerSteps([step("Read the log:", sh(command, H))], undefined, REHEARSED);
    for (const c of ["docker logs server-blue", "docker compose logs server", "journalctl --no-pager -u bossman", "cat /var/log/app.log", "kubectl logs web-0"]) {
      const r = warns(c);
      expect(r.refuse, c).toEqual([]);
      expect(r.warn.map((f) => f.problem).join("\n"), c).toMatch(/tail -n 5/);
    }
    for (const c of ["docker logs server-blue 2>&1 | tail -n 5", "docker logs --tail 20 server-blue", "journalctl -u bossman -n 30", "docker logs server-blue 2>&1 | sort | uniq -c | sort -rn | head", "docker ps"]) expect(warns(c).warn, c).toEqual([]);
  });
});

describe("R6: where a command runs and as whom (BOS-427)", () => {
  const HOSTS = [
    {
      name: "nas01",
      ownership: [
        { path: "/mnt/bm", owner: "root", group: "root", mode: "755" },
        { path: "/mnt/backups", owner: "root", group: "root", mode: "700" },
        { path: "/mnt/bm/data", owner: "1000", group: "1000", mode: "700" },
      ],
    },
  ];
  const refuse = (steps: string[]) => lintOwnerSteps(steps, HOSTS).refuse.filter((f) => f.rule === "R6");
  const warn = (steps: string[]) => lintOwnerSteps(steps, HOSTS).warn;

  it("refuses a block that names neither host nor account (older cards), even when no host is recorded yet", () => {
    // checkAsk always passes the recorded hosts (an empty array when none is recorded yet), so the presence
    // check runs there; passing no facts at all is a caller that only wanted another rule, and skips R6.
    const f = lintOwnerSteps([step("Go:", sh("cd /mnt/bm/src"))], []).refuse.filter((x) => x.rule === "R6");
    expect(f).toHaveLength(1);
    expect(f[0]!.problem).toMatch(/doesn't say where it runs/);
    // The same card with a host and account passes.
    expect(refuse([step("Go:", sh("cd /mnt/bm/src", { host: "nas01", as: "root" }))])).toEqual([]);
  });

  it("refuses a block that names a host with no record while Boss Man knows the server's name (BOS-774)", () => {
    // The server is nas01; a block that names a host Boss Man has no record for is refused, never guessed at (the
    // old name from memory case). A real second host needs its own record from its own deployer.
    const f = lintOwnerSteps([step("Go:", sh("cd /mnt/bm", { host: "orange", as: "root" }))], { hosts: HOSTS, serverHost: "nas01" });
    expect(f.refuse.filter((x) => x.rule === "R6").map((x) => x.problem)).toEqual([expect.stringMatching(/runs on "orange", but Boss Man runs on "nas01"/)]);
  });

  it("warns, not refuses, on a host Boss Man hasn't recorded when it has no report of the server's name", () => {
    // No report of the server's own name yet (serverHost: null): the name can't be confirmed, so the first step
    // should be a read-only check rather than the card being refused (BOS-774).
    const f = lintOwnerSteps([step("Go:", sh("cd /mnt/bm", { host: "orange", as: "root" }))], { hosts: HOSTS, serverHost: null });
    expect(f.refuse.filter((x) => x.rule === "R6")).toEqual([]);
    expect(f.warn.some((x) => /no host report yet/.test(x.problem))).toBe(true);
  });

  it("refuses a login-run block that reads a folder the login can't read, and passes it once an earlier block staged a copy", () => {
    const read = step("Open the backups folder:", sh("ls -l /mnt/backups", { host: "nas01", as: "login" }));
    const f = refuse([read]);
    expect(f).toHaveLength(1);
    expect(f[0]!.problem).toMatch(/runs as the login on nas01 and reads \/mnt\/backups, which the login can't read/);
    // A root block can read it.
    expect(refuse([step("Open the backups folder:", sh("ls -l /mnt/backups", { host: "nas01", as: "root" }))])).toEqual([]);
    // A sudo command inside a login block reads as root, so it is allowed.
    expect(refuse([step("Look, using sudo:", sh("sudo ls -l /mnt/backups", { host: "nas01", as: "login" }))])).toEqual([]);
    // An earlier step makes a copy for the login (world-unreadable, but readable by its owner), and the listing passes.
    const staged = [step("Copy the backup for your account:", sh("sudo install -o leon -m 700 -D /mnt/backups/bossman.sql.gz /mnt/bm/mine.sql.gz", { host: "nas01", as: "root" })), step("Read your copy:", sh("cat /mnt/bm/mine.sql.gz", { host: "nas01", as: "login" }))];
    expect(refuse(staged)).toEqual([]);
    // The copy has to land in the folder that was opened; a copy elsewhere doesn't make the backups readable.
    const elsewhere = [step("Copy it:", sh("sudo install -o leon -m 700 -D /mnt/backups/bossman.sql.gz /tmp/x", { host: "nas01", as: "root" })), step("Read the backups:", sh("ls /mnt/backups", { host: "nas01", as: "login" }))];
    expect(refuse(elsewhere)).toHaveLength(1);
  });

  it("refuses a login-run copy whose source the login can't read, and doesn't let it unlock a later read", () => {
    const L = { host: "nas01", as: "login" as const };
    // cp/rsync read their source: a login copy out of the root-only backups folder is refused, whether the
    // destination is relative (which the path reader can't place) or an absolute unrecorded path.
    expect(refuse([step("Copy it home:", sh("cp /mnt/backups/bossman.sql.gz ./mine.sql.gz", L))])).toHaveLength(1);
    expect(refuse([step("Copy it home:", sh("cp /mnt/backups/bossman.sql.gz ~/x", L))])).toHaveLength(1);
    expect(refuse([step("Copy it out:", sh("cp -a /mnt/backups/bossman.sql.gz /tmp/x", L))])).toHaveLength(1);
    // The failed copy must not mark the backups folder readable: a later login listing is still refused.
    const failed = [step("Copy it home:", sh("cp /mnt/backups/bossman.sql.gz ./mine.sql.gz", L)), step("Look again:", sh("ls -l /mnt/backups", L))];
    expect(refuse(failed)).toHaveLength(2);
    // A login copy from a folder it can read is allowed, and stages a copy in the destination folder.
    const good = [step("Copy it:", sh("cp /mnt/bm/data/x /mnt/bm/mine.sql.gz", L)), step("Read it:", sh("cat /mnt/bm/mine.sql.gz", L))];
    expect(refuse(good)).toEqual([]);
    // A copy that stays root's (`install -o root`) stages nothing, so a later login read of the root-only folder is still refused.
    const rootCopy = [step("Copy it:", sh("sudo install -o root -m 700 -D /mnt/backups/x /mnt/backups/y", { host: "nas01", as: "root" })), step("Read it:", sh("cat /mnt/backups/y", L))];
    expect(refuse(rootCopy)).toHaveLength(1);
  });

  it("does not refuse a folder an ordinary account owns when the host hasn't recorded the login", () => {
    // The deployer doesn't write the login yet, so when it's unknown a 700 folder owned by uid 1000 could be the
    // login's own home: R6 lets it through rather than guess wrong. A root-owned 700 folder is still refused.
    const NO_LOGIN = [{ name: "nas01", ownership: [{ path: "/home/leon", owner: "1000", group: "1000", mode: "700" }, { path: "/mnt/backups", owner: "root", group: "root", mode: "700" }] }];
    const f = (steps: string[]) => lintOwnerSteps(steps, NO_LOGIN).refuse.filter((x) => x.rule === "R6");
    expect(f([step("Look:", sh("ls /home/leon", { host: "nas01", as: "login" }))])).toEqual([]);
    expect(f([step("Look:", sh("ls /mnt/backups", { host: "nas01", as: "login" }))])).toHaveLength(1);
  });

  it("never makes backups world-readable", () => {
    expect(refuse([step("Make it readable:", sh("chmod 755 /mnt/backups", { host: "nas01", as: "root" }))])).toHaveLength(1);
    expect(refuse([step("Copy it in readable:", sh("install -m 644 /mnt/bm/x /mnt/backups/x", { host: "nas01", as: "root" }))])).toHaveLength(1);
    // A mode that keeps it closed passes.
    expect(refuse([step("Keep it closed:", sh("chmod 700 /mnt/backups", { host: "nas01", as: "root" }))])).toEqual([]);
  });

  it("recognises a private folder by its role, not its name (BOS-541: backups live in the install folder)", () => {
    const ROLES = [
      {
        name: "nas01",
        ownership: [
          { path: "/mnt/bm", owner: "root", group: "root", mode: "700", role: "backups" as const },
          { path: "/mnt/bm/deployer", owner: "root", group: "root", mode: "755", role: "deployer" as const },
          { path: "/srv/boss-man/data", owner: "1000", group: "1000", mode: "700", role: "data" as const },
        ],
      },
    ];
    const f = (steps: string[]) => lintOwnerSteps(steps, ROLES).refuse.filter((x) => x.rule === "R6");
    // The install folder, recorded as holding the backups, is refused however it is named.
    expect(f([step("Open it up:", sh("chmod -R o+r /mnt/bm", { host: "nas01", as: "root" }))])).toHaveLength(1);
    expect(f([step("Open it up:", sh("chmod 755 -R /mnt/bm", { host: "nas01", as: "root" }))])).toHaveLength(1);
    expect(f([step("Copy in:", sh("install -m 644 /mnt/bm/deployer/x /mnt/bm/x", { host: "nas01", as: "root" }))])).toHaveLength(1);
    // The database's files are private too.
    expect(f([step("Open it up:", sh("chmod 755 /srv/boss-man/data", { host: "nas01", as: "root" }))])).toHaveLength(1);
    // The deployer folder alone is not private by role: only the roles the owner wants shut are refused.
    expect(f([step("List it:", sh("chmod 755 /mnt/bm/deployer", { host: "nas01", as: "root" }))])).toEqual([]);
  });

  it("refuses a copy of a private folder's file left open to everyone, even to an unrecorded destination (BOS-541)", () => {
    const ROLES = [{ name: "nas01", ownership: [{ path: "/mnt/bm", owner: "root", group: "root", mode: "700", role: "backups" as const }] }];
    const f = (steps: string[]) => lintOwnerSteps(steps, ROLES).refuse.filter((x) => x.rule === "R6");
    // The review's case: a world-readable copy staged at the owner's home, which has no recorded ownership.
    expect(f([step("Copy it home:", sh("sudo install -o leon -m 644 /mnt/bm/bossman-db.sql.gz /home/leon/", { host: "nas01", as: "root" }))])).toHaveLength(1);
    // A copy by root with NO mode keeps the source's 700 (cp keeps the mode), so it is closed.
    expect(f([step("Copy it:", sh("cp /mnt/bm/bossman-db.sql.gz /tmp/db.sql.gz", { host: "nas01", as: "root" }))])).toEqual([]);
    // A login copy out of a 700 root folder can't read the source, so that is refused by the read check already.
    expect(f([step("Copy it:", sh("cp /mnt/bm/bossman-db.sql.gz /tmp/db.sql.gz", { host: "nas01", as: "login" }))])).toHaveLength(1);
    // A relative destination is still a copy of a backup: the source decides, not where it lands.
    expect(f([step("Copy it:", sh("cp /mnt/bm/bossman-db.sql.gz ./db.sql.gz", { host: "nas01", as: "root" }))])).toEqual([]);
    // A closed copy passes, at a recorded or unrecorded destination.
    expect(f([step("Copy it home:", sh("sudo install -o leon -m 600 /mnt/bm/bossman-db.sql.gz /home/leon/", { host: "nas01", as: "root" }))])).toEqual([]);
    // A copy the login runs with `install -m 600` can't read the 700 source, so the read check refuses it; a root
    // copy with `install -m 600` is closed and passes.
    expect(f([step("Copy it:", sh("sudo install -m 600 /mnt/bm/bossman-db.sql.gz /tmp/db.sql.gz", { host: "nas01", as: "root" }))])).toEqual([]);
    // install with no -m applies the umask (022 default), so it is open and refused.
    expect(f([step("Copy it:", sh("sudo install /mnt/bm/bossman-db.sql.gz /tmp/db.sql.gz", { host: "nas01", as: "root" }))])).toHaveLength(1);
    // A copy out of an ordinary folder is untouched by this rule.
    const ORDINARY = [{ name: "nas01", ownership: [{ path: "/mnt/bm", owner: "root", group: "root", mode: "700", role: "install" as const }] }];
    expect(lintOwnerSteps([step("Copy it:", sh("sudo install -m 644 /mnt/bm/x /tmp/x", { host: "nas01", as: "root" }))], ORDINARY).refuse.filter((x) => x.rule === "R6")).toEqual([]);
  });

  it("warns when a copy step touches a path with no recorded ownership", () => {
    const w = warn([step("Copy it:", sh("cp /mnt/bm/x /srv/somewhere/x", { host: "nas01", as: "root" }))]);
    expect(w.some((f) => f.rule === "warn" && /no recorded ownership/.test(f.problem))).toBe(true);
  });
});

describe("R6: the server's name comes from the host report, never a remembered one (BOS-774)", () => {
  const HOSTS = [{ name: "Docker01", ownership: [] }];
  const R6 = (steps: string[], serverHost?: string | null) => lintOwnerSteps(steps, { hosts: HOSTS, ...(serverHost !== undefined ? { serverHost } : {}) });
  const one = (steps: string[], serverHost?: string | null) => R6(steps, serverHost);

  it("refuses a card that names \"truenas\" while the host report says \"Docker01\", and names the one on record", () => {
    const r = one([step("List the containers:", sh("DOCKER_HOST=unix:///run/docker.sock docker ps", { host: "truenas", as: "root" }))], "Docker01");
    const f = r.refuse.filter((x) => x.rule === "R6");
    expect(f).toHaveLength(1);
    expect(f[0]!.problem).toMatch(/runs on "truenas", but Boss Man runs on "Docker01"/);
  });

  it("accepts the reported name, case aside, and finds the record by it even when it differs in case", () => {
    expect(one([step("List the containers:", sh("docker ps", { host: "Docker01", as: "root" }))], "Docker01").refuse.filter((x) => x.rule === "R6")).toEqual([]);
    expect(one([step("List the containers:", sh("docker ps", { host: "docker01", as: "root" }))], "Docker01").refuse.filter((x) => x.rule === "R6")).toEqual([]);
  });

  it("uses the one recorded host's name when the caller gives no server name, so an old name is still refused", () => {
    const f = R6([step("List the containers:", sh("docker ps", { host: "truenas", as: "root" }))]).refuse.filter((x) => x.rule === "R6");
    expect(f).toHaveLength(1);
    expect(f[0]!.problem).toMatch(/but Boss Man runs on "Docker01"/);
  });

  it("flags a card as unconfirmed when Boss Man has no host report yet, rather than passing it", () => {
    const r = one([step("List the containers:", sh("docker ps", { host: "truenas", as: "root" }))], null);
    expect(r.refuse.filter((x) => x.rule === "R6")).toEqual([]);
    expect(r.warn.some((x) => /no host report yet/.test(x.problem))).toBe(true);
    // The same with no facts at all: the name can't be confirmed either.
    const none = lintOwnerSteps([step("List the containers:", sh("docker ps", { host: "truenas", as: "root" }))], { hosts: [], serverHost: null });
    expect(none.warn.some((x) => /no host report yet/.test(x.problem))).toBe(true);
  });

  it("still lets another recorded host through: a name Boss Man has a record for is that host, not a stand-in for the server", () => {
    const two = [{ name: "Docker01", ownership: [] }, { name: "nas01", ownership: [{ path: "/mnt/backups", owner: "root", group: "root", mode: "700" }] }];
    expect(lintOwnerSteps([step("List it:", sh("ls /mnt/backups", { host: "nas01", as: "root" }))], { hosts: two, serverHost: "Docker01" }).refuse.filter((x) => x.rule === "R6")).toEqual([]);
  });

  it("refuses a wrong server name on any step, not only the first (DR-046)", () => {
    // Brian's card: the old name was step 5 and said nothing. Now a later step is refused like the first.
    const steps = [
      step("Look first:", sh("df -h", { host: "Docker01", as: "root" })),
      step("Then list:", sh("docker ps", { host: "truenas", as: "root" })),
    ];
    const f = one(steps, "Docker01").refuse.filter((x) => x.rule === "R6");
    expect(f).toHaveLength(1);
    expect(f[0]!.step).toBe(2);
    expect(f[0]!.problem).toMatch(/runs on "truenas", but Boss Man runs on "Docker01"/);
  });

  it("checks as=\"login\" the same way as as=\"root\" (DR-046)", () => {
    const f = one([step("List:", sh("docker ps", { host: "truenas", as: "login" }))], "Docker01").refuse.filter((x) => x.rule === "R6");
    expect(f).toHaveLength(1);
    expect(f[0]!.problem).toMatch(/runs on "truenas", but Boss Man runs on "Docker01"/);
  });

  // `step` refuses a `{{host}}` fence line (it only accepts a plain name), so the token cases are written out.
  const tokenStep = "Look at the install folder:\n\n```sh host=\"{{host}}\" as=\"root\"\nls -ld /srv/bm\n```";

  it("fills host=\"{{host}}\" with the reported name (DR-046)", () => {
    // checkAsk fills the token from the report before the lint, so host="{{host}}" is the server's own name.
    const ok = checkAsk({ triedFirst: TRIED, ...OPEN,steps: [tokenStep], hosts: HOSTS, serverHost: "Docker01" });
    expect(ok.error).toBeNull();
    expect(ok.steps?.[0]).toContain('host="Docker01"');
  });

  it("refuses host=\"{{host}}\" with a plain message when Boss Man has no host report (DR-046)", () => {
    const r = checkAsk({ triedFirst: TRIED, ...OPEN,steps: [tokenStep], hosts: HOSTS, serverHost: null });
    expect(r.error).toMatch(/host deployer hasn't reported a name yet/);
  });

  it("fills the reported name into a block that names the account but leaves the host out (BOS-774 item 2)", () => {
    const noLabel = "Look at the install folder:\n\n```sh as=\"root\"\nls -ld /srv/bm\n```";
    const ok = checkAsk({ triedFirst: TRIED, ...OPEN,steps: [noLabel], hosts: HOSTS, serverHost: "Docker01" });
    expect(ok.error).toBeNull();
    expect(ok.steps?.[0]).toContain('host="Docker01" as="root"');
  });

  it("lets a CEO-raised card name the one host it is setting up (newHost), saying that host isn't known yet (DR-046)", () => {
    const steps = [step("Look at the new machine: this prints nothing.", sh("df -h", { host: "Proxmox01", as: "root" }))];
    const r = checkAsk({ triedFirst: TRIED, ...OPEN,steps, hosts: HOSTS, serverHost: "Docker01", newHost: "Proxmox01", byCeo: true });
    expect(r.error).toBeNull();
    expect(r.newHostUnconfirmed).toBeUndefined();
    expect(r.lint?.warn.some((w) => /isn't known to Boss Man yet/.test(w.problem))).toBe(true);
  });

  it("accepts a non-CEO's newHost as unconfirmed for the CEO to confirm and reissue (BOS-4483)", () => {
    const steps = [step("Look at the new machine: this prints nothing.", sh("df -h", { host: "Proxmox01", as: "root" }))];
    const r = checkAsk({ triedFirst: TRIED, ...OPEN,steps, hosts: HOSTS, serverHost: "Docker01", newHost: "Proxmox01", byCeo: false });
    expect(r.error).toBeNull();
    expect(r.newHostUnconfirmed).toBe("Proxmox01");
    expect(r.lint?.warn.some((w) => /isn't known to Boss Man yet/.test(w.problem))).toBe(true);
  });

  it("R6 tailors its newHost hint to the caller rather than pointing a new machine at the server (BOS-4483)", () => {
    const steps = [step("Look at the new machine: this prints nothing.", sh("df -h", { host: "spare-box", as: "root" }))];
    const agent = lintOwnerSteps(steps, { hosts: HOSTS, serverHost: "Docker01", newHostMode: "agent" }).refuse.filter((x) => x.rule === "R6");
    expect(agent).toHaveLength(1);
    expect(agent[0]!.problem).toMatch(/runs on "spare-box", but Boss Man runs on "Docker01"/);
    expect(agent[0]!.problem).toMatch(/If this is a new machine, pass newHost; the card goes to the CEO to confirm\./);
    const ceo = lintOwnerSteps(steps, { hosts: HOSTS, serverHost: "Docker01", newHostMode: "ceo" }).refuse.filter((x) => x.rule === "R6");
    expect(ceo).toHaveLength(1);
    expect(ceo[0]!.problem).toMatch(/If this is a new machine, pass newHost\./);
    expect(ceo[0]!.problem).not.toMatch(/goes to the CEO/);
    // Callers with no newHost input (ownerSetup, escalate) still don't point a new machine at the server, without mentioning newHost.
    const plain = lintOwnerSteps(steps, { hosts: HOSTS, serverHost: "Docker01" }).refuse.filter((x) => x.rule === "R6");
    expect(plain).toHaveLength(1);
    expect(plain[0]!.problem).toMatch(/and has no record of "spare-box"\. For the server itself, use host="Docker01"/);
    expect(plain[0]!.problem).not.toMatch(/pass newHost/);
  });

  it("refuses a name other than newHost on a new-host card (DR-046)", () => {
    // newHost may excuse exactly one unrecorded name; a different wrong name on the same card is still refused.
    const steps = [
      step("Look at the new machine: this prints nothing.", sh("df -h", { host: "Proxmox01", as: "root" })),
      step("Then on the old one:", sh("docker ps", { host: "truenas", as: "root" })),
    ];
    const f = lintOwnerSteps(steps, { hosts: HOSTS, serverHost: "Docker01", newHost: "Proxmox01" }).refuse.filter((x) => x.rule === "R6");
    expect(f.map((x) => x.step)).toEqual([2]);
    expect(f[0]!.problem).toMatch(/runs on "truenas", but Boss Man runs on "Docker01"/);
  });
});

describe("R14: git that writes the checkout runs in a (umask 022 && …) subshell (DR-028, the 6 Nov outage)", () => {
  const r14 = (command: string, where: { host: string; as: "root" | "login" } = H) => lintOwnerSteps([step("Run this:", sh(command, where))]).refuse.filter((f) => f.rule === "R14");

  it("refuses the 6 Nov card's bare pin and rollback, and passes them in the subshell", () => {
    expect(r14("cd /srv/bm/src && git checkout main && git fetch origin && git merge --ff-only abc1234 && git rev-parse HEAD").map((f) => f.problem.split(" ")[2])).toEqual(["checkout", "merge"]);
    expect(r14("cd /srv/bm/src && git checkout abc1234 && scripts/rebuild-live.sh")).toHaveLength(1);
    expect(r14("(umask 022 && cd /srv/bm/src && git checkout main && git fetch origin && git merge --ff-only abc1234 && git rev-parse HEAD)")).toEqual([]);
    expect(r14("(umask 022 && cd /srv/bm/src && git checkout abc1234) && cd /srv/bm/src && scripts/rebuild-live.sh")).toEqual([]);
    expect(r14("(umask 0022; git -C /srv/bm/src pull)")).toEqual([]);
  });

  it("refuses every writing git, however it is spelled, outside the subshell", () => {
    for (const c of [
      "git -C /srv/bm/src checkout main",
      "git -c core.x=y merge --ff-only abc1234",
      "sudo git reset --hard abc1234",
      "env GIT_DIR=/x git pull",
      "/usr/bin/git switch main",
      "git stash pop",
      "git clone https://example.com/bm.git /srv/bm/src",
      "cd /srv/bm/src; git restore apps",
      "(cd /srv/bm/src && git checkout main)", // a subshell without the umask
      "(umask 077 && cd /srv/bm/src && git checkout main)", // the outage's own umask
      "(umask 002 && git checkout main)",
      "echo $(git checkout main)",
      "(umask 022 && cd /srv/bm/src) && git checkout main", // the git is after the subshell closed
    ])
      expect(r14(c).length, c).toBeGreaterThan(0);
    // The login's blocks too: the rule is about the files git writes, not who runs it.
    expect(r14("git checkout main", { host: "nas01", as: "login" })).toHaveLength(1);
    // Inline code in a sentence is pasted too.
    expect(lintOwnerSteps(["Run `git checkout main` in the install folder."]).refuse.map((f) => f.rule)).toContain("R14");
  });

  it("refuses a bare umask, which would stay set in the owner's terminal", () => {
    expect(r14("umask 022")[0]!.problem).toMatch(/sets umask outside a subshell/);
    expect(r14("umask 022 && cd /srv/bm/src && git checkout main")).toHaveLength(2);
    // umask alone only prints the current one.
    expect(r14("umask")).toEqual([]);
  });

  it("passes a umask inside any subshell, such as the private backup our scripts make, but still refuses its git", () => {
    // The form deploy.sh, rebuild-live.sh and host-deployer.sh use for backups: the 077 ends with the subshell.
    expect(r14("(umask 077; cd /srv/bm/src && docker compose exec -T db pg_dump -U bossman bossman | gzip >/srv/bm/backups/b.sql.gz)")).toEqual([]);
    expect(lintOwnerSteps([step("Back up:", sh("(umask 077 && tar czf /srv/bm/backups/src.tgz -C /srv/bm src)", H))]).refuse).toEqual([]);
    // A git that writes, inside a subshell whose umask isn't 022, is refused once: for the git, not the umask.
    expect(r14("(umask 077 && cd /srv/bm/src && git checkout main)").map((f) => f.problem.split(" ")[2])).toEqual(["checkout"]);
    // Only the top-level umask of a mixed command is refused.
    expect(r14("umask 022; (umask 077; tar czf /srv/bm/backups/src.tgz -C /srv/bm src)")).toHaveLength(1);
  });

  it("passes git that writes nothing, and parentheses inside quotes", () => {
    for (const c of ["cd /srv/bm/src && git fetch origin && git rev-parse HEAD", "git -C /srv/bm/src status", "git log --oneline -5", "git stash list", "git worktree list", "git diff abc1234 def5678"]) expect(r14(c), c).toEqual([]);
    expect(r14(`(umask 022 && cd /srv/bm/src && git merge --ff-only abc1234 && echo "done (ok)") && docker compose exec -T server-blue node -e "fetch('x').then(r=>console.log(r))"`)).toEqual([]);
  });

  it("can't be overridden by the CEO: the fix is always the same subshell", () => {
    const r = checkAsk({ triedFirst: TRIED, ...OPEN,steps: [step("Pin it:", sh("cd /srv/bm/src && git checkout main", H))], lintOverride: "The owner's umask is 022 on this host.", byCeo: true });
    expect(r.error).toMatch(/runs git checkout outside a \(umask 022 && …\) subshell/);
  });
});

describe("R15: an agent card can't update the machine itself (DR-036, the 7 Nov duplicate cards)", () => {
  const r15 = (steps: string[], selfDeploy: SelfDeployFacts = { enabled: true, installDir: "/srv/bm/src", openCommit: "6d679f9a12" }) => lintOwnerSteps(steps, { selfDeploy }).refuse.filter((x) => x.rule === "R15");
  const card = (command: string) => [step("Run this:", sh(command, H))];

  it("refuses an update script, however it is called", () => {
    for (const c of [
      "cd /srv/bm/src && scripts/rebuild-live.sh",
      "/srv/bm/src/scripts/deploy.sh --commit 6d679f9a",
      "update-runner.sh",
      "sh scripts/deploy.sh --rollback",
      "bash -eu scripts/update-runner.sh",
    ])
      expect(r15(card(c)), c).toHaveLength(1);
    // The refusal points the agent at Boss Man's own card, not just saying no.
    expect(r15(card("scripts/rebuild-live.sh"))[0]!.problem).toMatch(/open "Apply this update on the machine that runs Boss Man" card \(version 6d679f9a\)/);
  });

  it("refuses a git write on the install folder, by -C, by cd, or from the host's reported folder", () => {
    for (const c of [
      "git -C /srv/bm/src checkout 6d679f9a",
      "cd /srv/bm/src && git merge --ff-only 6d679f9a",
      "(cd /srv/bm/src && git reset --hard 6d679f9a)",
      "git checkout main", // no cd: falls back to the reported install folder
    ])
      expect(r15(card(c)), c).toHaveLength(1);
    // Without a reported install folder a bare git is an agent's own checkout: left alone.
    expect(r15(card("git checkout main"), { enabled: true })).toEqual([]);
  });

  it("passes one-off setup cards, an agent's own checkout, and the read-only git the release notes use", () => {
    for (const c of ["cd /home/me/work && git checkout feature-x", "git -C /home/me/repo status", "git -C /srv/bm/src status", "git -C /srv/bm/src log --oneline -5", "git -C /srv/bm/src stash list"])
      expect(r15(card(c)), c).toEqual([]);
    expect(r15(["Add the secret in Settings → Secrets, then press Save."])).toEqual([]);
    // A config file the owner writes inside the install folder isn't a git write.
    expect(r15(card("cd /srv/bm/src && docker compose up -d db"))).toEqual([]);
  });

  it("is not checked at all when Boss Man doesn't raise its own card (an install without the deployer)", () => {
    expect(r15(card("cd /srv/bm/src && scripts/rebuild-live.sh"), { enabled: false })).toEqual([]);
  });

  it("can't be overridden by the CEO: the fix is to leave the update to Boss Man's card", () => {
    const r = checkAsk({ triedFirst: TRIED, ...OPEN,steps: [step("Update it:", sh("cd /srv/bm/src && scripts/rebuild-live.sh", H))], lintOverride: "The server card has no steps this time.", byCeo: true, selfDeploy: { enabled: true, installDir: "/srv/bm/src" } });
    expect(r.error).toMatch(/runs the machine's own update script/);
  });

  it("checkAsk passes the facts through, and the refusal names the open card", () => {
    const r = checkAsk({ triedFirst: TRIED, ...OPEN,steps: [step("Update it:", sh("cd /srv/bm/src && scripts/rebuild-live.sh", H))], selfDeploy: { enabled: true, openCommit: "6d679f9a" } });
    expect(r.error).toMatch(/Apply this update on the machine that runs Boss Man" card \(version 6d679f9a\)/);
    // No self-deploy facts at all: R15 is not checked, so the same card is only refused by the other rules (none here).
    expect(checkAsk({ triedFirst: TRIED, ...OPEN,steps: [step("Pin it:", sh("git -C /srv/bm/src status", H))] }).error).toBeNull();
  });
});

describe("R16: no 'Build and update runners' ask while an update is already pending (DR-046 part 2)", () => {
  // The 8 Nov card (d8983eb1) asked the owner to rebuild the runners while a rebuild was already waiting to swap in.
  const SETTINGS = "Open Settings → Server and runner → Updates and press Build and update runners.";
  const deploy = (hold: SelfDeployFacts["hold"]) => ({ enabled: true, installDir: "/srv/bm/src", hold });
  const r16 = (steps: string[], hold: SelfDeployFacts["hold"]) => lintOwnerSteps(steps, { selfDeploy: deploy(hold) }).refuse.filter((x) => x.rule === "R16");

  it("refuses a step that asks for Build and update runners while a runner image update is pending", () => {
    const f = r16([SETTINGS], { kind: "update", since: "2026-11-08T18:20:00.000Z" });
    expect(f).toHaveLength(1);
    expect(f[0]!.step).toBe(1);
    // It names the wait, so the agent knows it is under way rather than broken.
    expect(f[0]!.problem).toMatch(/already under way \(waiting for runs since 2026-11-08T18:20:00.000Z\)/);
    expect(f[0]!.problem).toMatch(/swaps each runner onto the new image by itself/);
  });

  it("matches the button's words anywhere in the step, not only behind 'press'", () => {
    for (const s of ["Go to Updates → Build and update runners.", "The override: Settings → Server and runner → Updates → Build and update runners."])
      expect(r16([s], { kind: "update" }), s).toHaveLength(1);
  });

  it("passes when no update is pending (hold null), and on an install without the deployer", () => {
    expect(r16([SETTINGS], null)).toEqual([]);
    expect(r16([SETTINGS], undefined)).toEqual([]);
    // Without self-deploy facts R16 isn't checked at all (an install with no Boss Man update of its own).
    expect(lintOwnerSteps([SETTINGS]).refuse.filter((x) => x.rule === "R16")).toEqual([]);
  });

  it("does not refuse the button for a setting change, which is not an image update", () => {
    expect(r16([SETTINGS], { kind: "settings", since: "2026-11-08T18:20:00.000Z" })).toEqual([]);
  });

  it("warns, never refuses, a look-only check of the runners Boss Man already shows", () => {
    const check = [step("Check the runners are on the new image:", sh("docker ps", H))];
    const r = lintOwnerSteps(check, { selfDeploy: deploy({ kind: "update" }) }, REHEARSED);
    expect(r.refuse.filter((x) => x.rule === "R16")).toEqual([]);
    expect(r.refuse.filter((x) => x.rule === "R15")).toEqual([]);
    expect(r.warn.some((x) => /server_status and Settings → Server and runner/.test(x.problem))).toBe(true);
  });

  it("lets the CEO override with a reason, for a pending image that is itself broken", () => {
    const r = checkAsk({ triedFirst: TRIED, ...OPEN,steps: [SETTINGS], selfDeploy: deploy({ kind: "update" }) });
    expect(r.error).toMatch(/already under way/);
    // Not a non-CEO's to override.
    expect(checkAsk({ triedFirst: TRIED, ...OPEN,steps: [SETTINGS], lintOverride: "The pending image is broken.", selfDeploy: deploy({ kind: "update" }) }).error).toMatch(/Only the CEO/);
    const ok = checkAsk({ triedFirst: TRIED, ...OPEN,steps: [SETTINGS], lintOverride: "The pending image is broken, rebuild it now.", byCeo: true, selfDeploy: deploy({ kind: "update" }) });
    expect(ok.error).toBeNull();
    expect(ok.lint?.override?.findings).toEqual([expect.objectContaining({ step: 1, rule: "R16" })]);
  });
});

describe("checkAsk with the lint", () => {
  const bad = ["Follow docs/06 for the folder, shown in Settings → Server and runner → This host."];
  it("returns the refusal with the step and the reason", () => {
    const r = checkAsk({ triedFirst: TRIED, ...OPEN,ownerMustDo: true, steps: bad });
    expect(r.error).toMatch(/Step 1: points to a doc in docs\/ \("docs\/06"\)/);
    expect(r.error).not.toMatch(/lintOverride/);
  });

  it("lets only the CEO override, with a reason, and keeps what it let through", () => {
    expect(checkAsk({ triedFirst: TRIED, ...OPEN,steps: bad, lintOverride: "The doc is right this time." }).error).toMatch(/Only the CEO/);
    expect(checkAsk({ triedFirst: TRIED, ...OPEN,steps: bad, lintOverride: "ok", byCeo: true }).error).toMatch(/at least 10/);
    expect(checkAsk({ triedFirst: TRIED, ...OPEN,steps: bad, byCeo: true }).error).toMatch(/pass lintOverride/);
    const r = checkAsk({ triedFirst: TRIED, ...OPEN,steps: bad, lintOverride: "  The owner asked for the doc  reference. ", byCeo: true });
    expect(r.error).toBeNull();
    const f = [expect.objectContaining({ step: 1, rule: "R1" })];
    expect(r.lint?.override).toEqual({ reason: "The owner asked for the doc reference.", findings: f, entries: [{ reason: "The owner asked for the doc reference.", findings: f }] });
  });

  describe("R35: an override names the steps and rules it covers", () => {
    const two = ["In Settings → Funding, follow docs/06 for the folder.", "Open Settings → Funding → Add funding source.", "In Settings → Funding, follow docs/07 for the other folder."];
    const why = "The docs are right for these steps.";
    it("a plain reason can't cover refusals on two steps (it used to clear both; this fails on the old code)", () => {
      const r = checkAsk({ triedFirst: TRIED, steps: two, lintOverride: why, byCeo: true });
      expect(r.error).toMatch(/name the steps it covers/);
      expect(r.lint).toBeUndefined();
    });

    it("a refused step the override doesn't name stays refused", () => {
      const r = checkAsk({ triedFirst: TRIED, steps: two, lintOverride: [{ steps: [1], reason: why }], byCeo: true });
      expect(r.error).toMatch(/Step 3: points to a doc/);
      expect(r.error).toMatch(/covers step 1; step 3 \(R1\) isn't covered/);
      expect(r.error).not.toMatch(/Step 1: points/);
    });

    it("a rule the entry doesn't list stays refused on a step it names", () => {
      const r = checkAsk({ triedFirst: TRIED, steps: bad, lintOverride: [{ steps: [1], rules: ["R19"], reason: why }], byCeo: true });
      expect(r.error).toMatch(/Step 1: points to a doc/);
    });

    it("naming every refused step lets them through, and the card keeps one entry per reason", () => {
      const r = checkAsk({ triedFirst: TRIED, ...OPEN, steps: two, lintOverride: [{ steps: [1], rules: ["R1"], reason: why },{ steps: [3], reason: "The seventh doc is right as well." }], byCeo: true });
      expect(r.error).toBeNull();
      expect(r.lint?.override?.entries).toEqual([
        { reason: why, findings: [expect.objectContaining({ step: 1, rule: "R1" })] },
        { reason: "The seventh doc is right as well.", findings: [expect.objectContaining({ step: 3, rule: "R1" })] },
      ]);
    });

    it("an override naming a step or rule with no refusal is itself refused", () => {
      expect(checkAsk({ triedFirst: TRIED, steps: two, lintOverride: [{ steps: [1, 2, 3], reason: why }], byCeo: true }).error).toMatch(/override for step 2 matches nothing/);
      expect(checkAsk({ triedFirst: TRIED, steps: bad, lintOverride: [{ steps: [1], rules: ["R1", "R19"], reason: why }], byCeo: true }).error).toMatch(/names R19 on step 1/);
    });

    it("a reason in a list is still 10 characters or more, and only the CEO's", () => {
      expect(checkAsk({ triedFirst: TRIED, steps: bad, lintOverride: [{ steps: [1], reason: "ok" }], byCeo: true }).error).toMatch(/at least 10/);
      expect(checkAsk({ triedFirst: TRIED, steps: bad, lintOverride: [{ steps: [1], reason: why }] }).error).toMatch(/Only the CEO/);
    });
  });

  it("never lets an override through a command that isn't copy-safe", () => {
    const r = checkAsk({ triedFirst: TRIED, ...OPEN,steps: ["Run `ssh root@<host-ip>`."], lintOverride: "Urgent, the owner knows the address.", byCeo: true });
    expect(r.error).toMatch(/placeholder/);
  });
});

let ctx: Awaited<ReturnType<typeof setup>> | undefined;
afterEach(async () => {
  ctx?.clients.forEach((c) => void c.close());
  await ctx?.app.close();
  await ctx?.close();
  if (ctx?.dir) await rm(ctx.dir, { recursive: true, force: true });
  ctx = undefined;
});

async function setup(dbWrap?: (db: Db) => Db) {
  const { db: rawDb, close } = await openPglite();
  const db = dbWrap ? dbWrap(rawDb) : rawDb;
  // What the host recorded about itself (BOS-427): host nas01, with a root-only backups folder.
  const dir = await mkdtemp(path.join(tmpdir(), "bm-lint-"));
  await mkdir(path.join(dir, "outbox"), { recursive: true });
  await writeFile(path.join(dir, "outbox", "host.json"), JSON.stringify({ version: 1, name: "nas01", writtenAt: "2026-11-05T00:00:00Z", ownership: [{ path: "/mnt/backups", owner: "root", group: "root", mode: "700" }] }));
  const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws", deployerDir: dir });
  await built.app.listen({ host: "127.0.0.1", port: 0 });
  const base = `127.0.0.1:${(built.app.server.address() as { port: number }).port}`;
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const { company, ceo } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string }; ceo: { id: string } };
  const worker = (await req("POST", `/api/companies/${company.id}/agents`, { name: "Engineer" })).json() as { id: string };
  const clients: Client[] = [];
  const mcp = async (agentId: string) => {
    const runId = randomUUID();
    // A token works only while its own run is live (BOS-513): give it a live run row.
    await rawDb.insert(runs).values({ id: runId, companyId: company.id, agentId });
    const token = await issueRunToken(rawDb, { companyId: company.id, agentId, runId });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    clients.push(c);
    return c;
  };
  return { ...built, db: rawDb, close, dir, company, ceo, worker, mcp, clients, req };
}

const textOf = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? "");
const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;

describe("raise_decision checks the owner's steps", () => {
  const card = (steps: string[], extra: Record<string, unknown> = {}) => ({ question: "Move Boss Man to the new host?", options: ["Done", "It failed"], recommended: "Done", recommendedWhy: "the new host runs Boss Man once these steps are done", triedFirst: TRIED, why: "The new host runs Boss Man once these steps are done.", minutes: 10, ownerMustDo: true, steps, ...extra });

  it("refuses an agent's card that says follow docs/06 or uses an unset variable, and raises nothing", async () => {
    const c = (ctx = await setup());
    const m = await c.mcp(c.worker.id);
    const doc = await m.callTool({ name: "raise_decision", arguments: card(["Follow docs/06 with changes on the new host."]) });
    expect(isError(doc)).toBe(true);
    expect(textOf(doc)).toMatch(/Step 1: points to a doc/);
    const unset = await m.callTool({ name: "raise_decision", arguments: card([step("Copy the backups:", sh("sudo cp -a $BOSSMAN_HOME/backups /mnt/new", H))]) });
    expect(isError(unset)).toBe(true);
    expect(textOf(unset)).toMatch(/\$BOSSMAN_HOME, which no step up to here sets/);
    // An agent that isn't the CEO can't override.
    const forced = await m.callTool({ name: "raise_decision", arguments: card(["Follow docs/06."], { lintOverride: "I am sure the doc is right." }) });
    expect(textOf(forced)).toMatch(/Only the CEO/);
    expect(await c.db.select().from(decisions)).toHaveLength(0);
  });

  it("raises a good card with its warnings stored, and a CEO override with its reason", async () => {
    const c = (ctx = await setup());
    const w = await c.mcp(c.worker.id);
    const steps = [step("On the new host, list the containers (background on BOS-276):", sh("DOCKER_HOST=unix:///run/docker.sock docker ps", H))];
    // A host command without proof is refused (R11, DR-024); with it, the card keeps the proof for its banner.
    expect(textOf(await w.callTool({ name: "raise_decision", arguments: card(steps) }))).toMatch(/Step 1: has a host command, so the card needs proof/);
    expect(textOf(await w.callTool({ name: "raise_decision", arguments: card(steps, { proof: "rehearsed" }) }))).toMatch(/proof must be/);
    const ok = await w.callTool({ name: "raise_decision", arguments: card(steps, { proof: "not rehearsed: the owner's new host, never tried there" }) });
    expect(isError(ok)).toBe(false);
    const ceo = await c.mcp(c.ceo.id);
    const over = await ceo.callTool({ name: "raise_decision", arguments: card(["Follow docs/06 on the new host, listed in Settings → Server and runner → This host."], { question: "Install on the new host?", lintOverride: "The owner asked to be pointed at the guide." }) });
    expect(isError(over)).toBe(false);
    const rows = await c.db.select().from(decisions);
    const lintOf = (q: string) => (rows.find((d) => d.question === q)!.context as { lint?: CardLint }).lint;
    expect(lintOf("Move Boss Man to the new host?")!.warn).toEqual([expect.objectContaining({ step: 1, rule: "warn", problem: expect.stringMatching(/links to a wiki page or ticket/) })]);
    expect(lintOf("Move Boss Man to the new host?")!.proof).toEqual({ rehearsed: false, part: "the owner's new host, never tried there" });
    expect(lintOf("Install on the new host?")!.override).toMatchObject({ reason: "The owner asked to be pointed at the guide.", findings: [{ step: 1, rule: "R1" }] });
    // The CEO's list shows both.
    const list = textOf(await ceo.callTool({ name: "decisions", arguments: { action: "list" } }));
    expect(list).toMatch(/Boss Man flagged its steps/);
    expect(list).toMatch(/Lint overridden by the CEO: [\s\S]*The owner asked to be pointed at the guide\./);
  });

  it("refuses a card whose login step reads a root-only folder, using the host facts (BOS-427)", async () => {
    const c = (ctx = await setup());
    const m = await c.mcp(c.worker.id);
    const loginRead = await m.callTool({ name: "raise_decision", arguments: card([step("Look at the backups:", sh("ls -l /mnt/backups", { host: "nas01", as: "login" }))]) });
    expect(isError(loginRead)).toBe(true);
    expect(textOf(loginRead)).toMatch(/Step 1: runs as the login on nas01 and reads \/mnt\/backups, which the login can't read/);
    // A root block on the same folder is fine, and reaches the owner.
    const rootRead = await m.callTool({ name: "raise_decision", arguments: card([step("Look at the backups:", sh("ls -l /mnt/backups", { host: "nas01", as: "root" }))], { question: "Check the backups folder?" }) });
    expect(isError(rootRead)).toBe(false);
  });

  it("BOS-4093: raise_decision accepts Board steps, lets CEO override an R21 refusal, and refuses an unmatched override", async () => {
    const c = (ctx = await setup());
    const ceo = await c.mcp(c.ceo.id);
    const boardCard = card(
      [
        "On your live Board, open the Blocked lane.",
        "On the Development Board, find a held approved ticket.",
        "In the Board's Blocked lane, check whether the heading matches its column.",
      ],
      { question: "Does the Blocked lane match the column?" },
    );
    const accepted = await ceo.callTool({ name: "raise_decision", arguments: boardCard });
    expect(isError(accepted)).toBe(false);

    // An unmatched override on a card with no refusals is refused (not silently ignored).
    const unneeded = await ceo.callTool({
      name: "raise_decision",
      arguments: { ...boardCard, question: "Second Board check?", lintOverride: [{ steps: [1], reason: "Nothing was refused here." }] },
    });
    expect(isError(unneeded)).toBe(true);
    expect(textOf(unneeded)).toMatch(/nothing was refused/);

    // A step that genuinely lacks a location is refused as R21, and a matching CEO lintOverride lets it through.
    const missingCard = card(["On your live Board, open the Blocked lane.", "Compare the heading with the column."], { question: "Check Blocked lane heading?" });
    const refused = await ceo.callTool({ name: "raise_decision", arguments: missingCard });
    expect(isError(refused)).toBe(true);
    expect(textOf(refused)).toMatch(/Step 2: doesn't say where it happens/);
    expect(textOf(refused)).toMatch(/R21/);

    const wrongOverride = await ceo.callTool({
      name: "raise_decision",
      arguments: { ...missingCard, lintOverride: [{ steps: [1], reason: "Wrong step targeted." }] },
    });
    expect(isError(wrongOverride)).toBe(true);
    expect(textOf(wrongOverride)).toMatch(/step 2 \(R21\) isn't covered/);

    const matched = await ceo.callTool({
      name: "raise_decision",
      arguments: { ...missingCard, lintOverride: [{ steps: [2], rules: ["R21"], reason: "Step 2 continues on the Board opened in step 1." }] },
    });
    expect(isError(matched)).toBe(false);
  });

  it("BOS-4483: a non-CEO card naming a new host is kept for the CEO, off the owner's queue, and the CEO reissues it with newHost", async () => {
    const c = (ctx = await setup());
    const project = (await c.req("POST", `/api/companies/${c.company.id}/projects`, { name: "Spare box" })).json() as { id: string };
    const ticket = (await c.req("POST", `/api/projects/${project.id}/tickets`, { title: "Set up the spare box" })).json() as { id: string };
    const steps = [step("Look at the new machine: this prints nothing.", sh("df -h", { host: "spare-box", as: "root" }))];
    const w = await c.mcp(c.worker.id);
    const ceo = await c.mcp(c.ceo.id);
    // Without newHost, R6 tailors the hint to the caller: non-CEO hears it goes to the CEO; CEO does not.
    const refusedWorker = await w.callTool({ name: "raise_decision", arguments: card(steps, { blocksTicketId: ticket.id, question: "Set up the spare box?" }) });
    expect(isError(refusedWorker)).toBe(true);
    expect(textOf(refusedWorker)).toMatch(/If this is a new machine, pass newHost; the card goes to the CEO to confirm\./);
    const refusedCeo = await ceo.callTool({ name: "raise_decision", arguments: card(steps, { blocksTicketId: ticket.id, question: "Set up the spare box?" }) });
    expect(isError(refusedCeo)).toBe(true);
    expect(textOf(refusedCeo)).toMatch(/If this is a new machine, pass newHost\./);
    expect(textOf(refusedCeo)).not.toMatch(/goes to the CEO/);
    const raised = await w.callTool({
      name: "raise_decision",
      arguments: card(steps, { newHost: "spare-box", blocksTicketId: ticket.id, question: "Set up the spare box?" }),
    });
    expect(isError(raised)).toBe(false);
    expect(textOf(raised)).toMatch(/sent to the CEO to confirm the new host "spare-box"/);
    const rows = (await c.db.select().from(decisions)).filter((x) => x.kind === "question" && x.raisedByAgentId === c.worker.id);
    expect(rows).toHaveLength(1);
    const d = rows[0]!;
    expect(d).toMatchObject({ status: "open", tier: "ceo" });
    expect(d.question).toMatch(/^Engineer asks to set up a host Boss Man has no record for: spare-box\. Check it is the owner's machine, then reissue it to the owner\./);
    const ctx0 = d.context as { hostConfirm?: { host: string }; ladder?: { rung?: string; topRung?: string } };
    expect(ctx0.hostConfirm).toEqual({ host: "spare-box" });
    expect(ctx0.ladder).toMatchObject({ rung: "ceo", topRung: "ceo" });
    // Only the CEO sees it; the owner's view and queue do not list it, and its time running out never hands it over.
    expect(textOf(await ceo.callTool({ name: "decisions", arguments: { action: "list" } }))).toContain(d.id);
    expect(textOf(await ceo.callTool({ name: "decisions", arguments: { action: "list", view: "owner" } }))).not.toContain(d.id);
    expect(((await c.req("GET", "/api/decisions")).json() as Array<{ id: string }>).map((x) => x.id)).not.toContain(d.id);
    expect((await c.alerts.sweep()).moved).toBe(0);
    // Passing it on as it stands would show the owner a host nobody confirmed: refused, naming the way that confirms it.
    const escalated = await ceo.callTool({ name: "decisions", arguments: { action: "escalate", id: d.id, triedFirst: TRIED } });
    expect(isError(escalated)).toBe(true);
    expect(textOf(escalated)).toMatch(/hasn't been confirmed.*outcome reissue, newHost: "spare-box"/);
    expect(((await c.req("GET", "/api/decisions")).json() as Array<{ id: string }>).map((x) => x.id)).not.toContain(d.id);
    // The CEO confirms the host by reissuing it with newHost; the new card reaches the owner's queue.
    const reissued = await ceo.callTool({
      name: "decisions",
      arguments: {
        action: "advise",
        id: d.id,
        outcome: "reissue",
        newHost: "spare-box",
        question: "Set up the spare box?",
        options: ["Done", "It failed"],
        recommended: "Done",
        recommendedWhy: "the spare box is set up once these steps are done",
        triedFirst: TRIED,
        openingWhy: "The spare box is set up once these steps are done.",
        minutes: 10,
        ownerMustDo: true,
        steps,
      },
    });
    expect(isError(reissued)).toBe(false);
    expect(textOf(reissued)).toMatch(/Reissued as decision/);
    const after = (await c.db.select().from(decisions)).filter((x) => x.kind === "question" && x.raisedByAgentId === c.worker.id);
    expect(after.find((x) => x.id === d.id)!.status).toBe("withdrawn");
    const fresh = after.find((x) => x.id !== d.id)!;
    expect(fresh).toMatchObject({ status: "open", tier: "owner" });
    const ownerIds = ((await c.req("GET", "/api/decisions")).json() as Array<{ id: string }>).map((x) => x.id);
    expect(ownerIds).toContain(fresh.id);
    expect(ownerIds).not.toContain(d.id);
  });

  it("BOS-4483: the CEO can withdraw an unconfirmed new-host card (with steps and ownerOnly), freeing its ticket and waking the raiser", async () => {
    const c = (ctx = await setup());
    const project = (await c.req("POST", `/api/companies/${c.company.id}/projects`, { name: "Spare box" })).json() as { id: string };
    const ticket = (await c.req("POST", `/api/projects/${project.id}/tickets`, { title: "Set up the spare box", assigneeAgentId: c.worker.id })).json() as { id: string };
    const steps = [step("Look at the new machine: this prints nothing.", sh("df -h", { host: "spare-box", as: "root" }))];
    const w = await c.mcp(c.worker.id);
    const raised = await w.callTool({
      name: "raise_decision",
      arguments: card(steps, { newHost: "spare-box", ownerOnly: "host", blocksTicketId: ticket.id, question: "Set up the spare box?" }),
    });
    expect(isError(raised)).toBe(false);
    const d = (await c.db.select().from(decisions)).find((x) => x.kind === "question" && x.raisedByAgentId === c.worker.id)!;
    expect(d).toMatchObject({ status: "open", tier: "ceo" });
    expect((await c.db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, ticket.id)))[0]!.state).toBe("blocked");
    const ceo = await c.mcp(c.ceo.id);
    const reason = "Not the owner's machine: spare-box is an old lab host we retired.";
    const withdrawn = await ceo.callTool({
      name: "decisions",
      arguments: { action: "withdraw", id: d.id, note: reason, replacedBy: "none" },
    });
    expect(isError(withdrawn)).toBe(false);
    expect((await c.db.select({ status: decisions.status }).from(decisions).where(eq(decisions.id, d.id)))[0]!.status).toBe("withdrawn");
    expect((await c.db.select({ state: tickets.systemState }).from(tickets).where(eq(tickets.id, ticket.id)))[0]!.state).toBe("ready");
    expect(await c.db.select().from(ticketDependencies).where(eq(ticketDependencies.blockerDecisionId, d.id))).toHaveLength(0);
    const raiserWakes = await c.db.select().from(wakes).where(eq(wakes.agentId, c.worker.id));
    expect(raiserWakes.filter((x) => x.reason === "decision answered")).toEqual([
      expect.objectContaining({ ticketId: ticket.id, note: expect.stringMatching(/did not confirm the new host "spare-box"[\s\S]*Not the owner's machine/) }),
    ]);
    expect(raiserWakes.filter((x) => x.reason === "unblocked")).toHaveLength(0);
  });

  it("BOS-4483: even a dropped CEO wake keeps an unconfirmed new-host card off the owner's queue", async () => {
    const dropping = (raw: Db) =>
      new Proxy(raw, {
        get(t, p) {
          const v = (t as unknown as Record<PropertyKey, unknown>)[p];
          if (p !== "insert") return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
          return (table: unknown) => {
            const b = (v as (x: unknown) => { values: (x: unknown) => unknown }).call(t, table);
            if (table !== wakes) return b;
            return new Proxy(b, {
              get(bt, bp) {
                const bv = (bt as unknown as Record<PropertyKey, unknown>)[bp];
                if (bp !== "values") return typeof bv === "function" ? (bv as (...a: unknown[]) => unknown).bind(bt) : bv;
                return (vals: unknown) => {
                  const row = vals as { reason?: string; status?: string };
                  return (bt as unknown as { values: (x: unknown) => unknown }).values(row.reason === "decision" || row.reason === "ceo reply" ? { ...row, status: "dropped", statusReason: "refused by the scheduler" } : vals);
                };
              },
            });
          };
        },
      });
    const c = (ctx = await setup(dropping));
    const steps = [step("Look at the new machine: this prints nothing.", sh("df -h", { host: "spare-box", as: "root" }))];
    const w = await c.mcp(c.worker.id);
    const raised = await w.callTool({ name: "raise_decision", arguments: card(steps, { newHost: "spare-box", question: "Set up the spare box?" }) });
    expect(isError(raised)).toBe(false);
    const d = (await c.db.select().from(decisions)).find((x) => x.kind === "question" && x.raisedByAgentId === c.worker.id)!;
    expect(d).toMatchObject({ status: "open", tier: "ceo" });
    const ladder = (d.context as { ladder?: { rung?: string; topRung?: string; parked?: string } }).ladder;
    expect(ladder).toMatchObject({ rung: "ceo", topRung: "ceo", parked: expect.stringContaining("wake was dropped") });
    expect(((await c.req("GET", "/api/decisions")).json() as Array<{ id: string }>).map((x) => x.id)).not.toContain(d.id);
    expect((await c.db.select().from(wakes).where(and(eq(wakes.agentId, c.ceo.id), eq(wakes.reason, "ceo reply"))))[0]).toMatchObject({ status: "dropped" });
  });
});
