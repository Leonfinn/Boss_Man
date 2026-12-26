// BOS-4228: a GitHub Release's install-result.json appearing wakes the Release Manager once, with no server deploy near it.
// The releases list is a fake (the public GitHub list, as the live one answers it); the database, tickets and wakes are real.
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, rm as rmFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { agents, decisions, projects, settings, tickets, wakes } from "../src/db/schema.js";
import { clearWhenOf } from "../src/services/alert-clearing.js";
import { gitHostService } from "../src/services/git-hosts.js";
import { RELEASE_REASON } from "../src/services/release-log.js";
import { FAILED_ALERT_MS, INSTALL_RESULT_ASSET, NEWS_WINDOW_MS, releaseResultKey, releaseResultWatchService, SITE_TICKET_PREFIX, releaseResultWatchOkReason } from "../src/services/release-result-watch.js";
import type { PublishedRelease } from "../src/services/git-hosts.js";

let ctx: Awaited<ReturnType<typeof setupApp>> | undefined;
afterEach(async () => {
  await ctx?.app.close();
  await ctx?.close();
  if (ctx?.dir) await rmFile(ctx.dir, { recursive: true, force: true });
  ctx = undefined;
});

const T0 = new Date();
const SHA = "4".repeat(40);
const resultAt = (at: Date) => ({ name: INSTALL_RESULT_ASSET, updatedAt: at.toISOString() });

async function setupApp(opts: { fetch?: typeof fetch; now?: () => Date } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "bm-relresult-"));
  await mkdir(path.join(dir, "inbox"));
  await mkdir(path.join(dir, "outbox"));
  const { db, close } = await openPglite();
  const built = await buildApp({
    db,
    master: { version: 1, key: randomBytes(32) },
    secureCookies: false,
    tickOnWake: false,
    deployerDir: dir,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
  const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
  const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
  const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
  return { ...built, db, close, dir, req };
}

/** The home company: a Release Manager and a Releases project whose repo is on GitHub. */
async function homeCompany(c: Awaited<ReturnType<typeof setupApp>>, opts: { agent?: boolean } = {}) {
  const { company } = (await c.req("POST", "/api/companies", { name: "Release Co" })).json() as { company: { id: string } };
  const project = (await c.req("POST", `/api/companies/${company.id}/projects`, { name: "Releases" })).json() as { id: string };
  await c.db.update(projects).set({ repoUrl: "https://github.com/example-org/example-repo", gitHost: "github", gitApiBase: "https://api.github.com" }).where(eq(projects.id, project.id));
  let rmId: string | null = null;
  if (opts.agent !== false) {
    await c.db.insert(agents).values({ companyId: company.id, name: "Holly", role: "worker", agentKind: "claude", template: "release-manager", title: "Release Manager" });
    rmId = (await c.db.select({ id: agents.id }).from(agents).where(eq(agents.template, "release-manager")))[0]!.id;
  }
  return { companyId: company.id, projectId: project.id, rmId };
}

const release = (tag: string, over: Partial<PublishedRelease> = {}, withResult = true): PublishedRelease => ({
  tag,
  name: `Boss Man ${tag.slice(1)}`,
  url: `https://github.com/example-org/example-repo/releases/tag/${tag}`,
  commit: SHA,
  publishedAt: T0.toISOString(),
  prerelease: true,
  assets: [{ name: "release.json", updatedAt: T0.toISOString() }, ...(withResult ? [resultAt(T0)] : [])],
  ...over,
});

/** A watch over a list the test changes between passes. `now` follows the test's clock. */
function watcher(c: Awaited<ReturnType<typeof setupApp>>, state: { list: PublishedRelease[] | Error; now: Date; reads: number }) {
  return releaseResultWatchService(c.db, {
    gitHosts: {
      releases: async () => {
        state.reads++;
        if (state.list instanceof Error) throw state.list;
        return state.list;
      },
    },
    createTicket: (projectId, input) => c.work.createTicket(projectId, input),
    notify: (agentId, input) => c.scheduler.notify(agentId, input),
    now: () => state.now,
  });
}

const siteTickets = (c: Awaited<ReturnType<typeof setupApp>>) => c.db.select().from(tickets).then((r) => r.filter((x) => x.title.startsWith(SITE_TICKET_PREFIX)));

describe("the Release Manager is woken when a release's install result lands (BOS-4228)", () => {
  it("wakes once for a new release with an install-result.json and no deploy near it; a second look does not wake again", async () => {
    const c = (ctx = await setupApp());
    const { companyId, rmId } = await homeCompany(c);
    const state = { list: [release("v0.1.0-beta.4")] as PublishedRelease[] | Error, now: T0, reads: 0 };
    const watch = watcher(c, state);
    expect(await watch.run()).toBe(0); // the first look only records what already has a result
    expect(await siteTickets(c)).toHaveLength(0);

    // beta.5 is published with its result 1.3 minutes later (the 11 December case). No server deploy happens.
    state.list = [release("v0.1.0-beta.5", { commit: SHA }), release("v0.1.0-beta.4")];
    state.now = new Date(T0.getTime() + 2 * 60_000);
    expect(await watch.run()).toBe(1);

    const made = await siteTickets(c);
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ companyId, assigneeAgentId: rmId, noCode: true, title: `${SITE_TICKET_PREFIX}0.1.0-beta.5` });
    expect(made[0]!.body).toContain(SHA);
    expect(made[0]!.body).toContain("scripts/publish-site.sh");
    const waiting = await c.db.select().from(wakes).where(eq(wakes.ticketId, made[0]!.id));
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({ agentId: rmId, reason: RELEASE_REASON });
    expect(waiting[0]!.note).toContain(`commit ${SHA}`);
    expect(waiting[0]!.note).toContain("scripts/publish-site.sh");
    // Publishing the release's commit alone would take pages back when a later deploy has already published.
    for (const text of [waiting[0]!.note, made[0]!.body]) expect(text).toContain("or from the commit the site was last published from if that is newer");
    // No "Release log: record" ticket was needed: nothing deployed.
    expect((await c.db.select().from(tickets)).filter((x) => x.title.startsWith("Release log:"))).toHaveLength(0);

    // The same release seen again, by the same watch and by a fresh one (a restart): nothing new.
    state.now = new Date(T0.getTime() + 12 * 60_000);
    expect(await watch.run()).toBe(0);
    expect(await watcher(c, state).run()).toBe(0);
    expect(await siteTickets(c)).toHaveLength(1);
    expect(await c.db.select().from(wakes).where(eq(wakes.ticketId, made[0]!.id))).toHaveLength(1);
  });

  it("waits for the result: a release with no install-result.json wakes nobody, and wakes once when the file appears", async () => {
    const c = (ctx = await setupApp());
    await homeCompany(c);
    const state = { list: [release("v0.1.0-beta.4")] as PublishedRelease[] | Error, now: T0, reads: 0 };
    const watch = watcher(c, state);
    await watch.run();
    state.list = [release("v0.1.0-beta.5", {}, false), release("v0.1.0-beta.4")];
    expect(await watch.run()).toBe(0);
    expect(await watch.run()).toBe(0);
    expect(await siteTickets(c)).toHaveLength(0);

    state.list = [release("v0.1.0-beta.5"), release("v0.1.0-beta.4")];
    expect(await watch.run()).toBe(1);
    expect(await watch.run()).toBe(0);
    expect(await siteTickets(c)).toHaveLength(1);
  });

  it("a failed install test wakes too, and the note says it failed", async () => {
    const c = (ctx = await setupApp());
    await homeCompany(c);
    const state = { list: [] as PublishedRelease[] | Error, now: T0, reads: 0 };
    const watch = watcher(c, state);
    await watch.run();
    state.list = [release("v0.1.0-beta.5", { name: "Boss Man 0.1.0-beta.5 (install test FAILED)" })];
    expect(await watch.run()).toBe(1);
    const [t] = await siteTickets(c);
    const [w] = await c.db.select().from(wakes).where(eq(wakes.ticketId, t!.id));
    expect(w!.note).toContain("install test FAILED");
  });

  it("a re-run Install test replaces the file: the same file wakes once, the replaced one exactly once more, also after a restart", async () => {
    const c = (ctx = await setupApp());
    await homeCompany(c);
    const failed = release("v0.1.0-beta.5", { name: "Boss Man 0.1.0-beta.5 (install test FAILED)" });
    const state = { list: [] as PublishedRelease[] | Error, now: T0, reads: 0 };
    const watch = watcher(c, state);
    await watch.run();
    state.list = [failed];
    expect(await watch.run()).toBe(1);
    expect(await watch.run()).toBe(0);
    const [first] = await siteTickets(c);
    // The Release Manager has had that wake; the ticket is still open.
    await c.db.update(wakes).set({ status: "launched" }).where(eq(wakes.ticketId, first!.id));

    const rerun = new Date(T0.getTime() + 3_600_000);
    state.now = rerun;
    state.list = [release("v0.1.0-beta.5", { assets: [resultAt(rerun)] })];
    expect(await watcher(c, state).run()).toBe(1);
    expect(await watch.run()).toBe(0);
    expect(await watcher(c, state).run()).toBe(0);
    expect(await siteTickets(c)).toHaveLength(1);
    const waiting = (await c.db.select().from(wakes).where(eq(wakes.ticketId, first!.id))).filter((w) => w.status === "queued");
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.note).not.toContain("install test FAILED");

    // Its ticket finished: a later re-run opens a new one, even long after the release itself was published.
    await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, first!.id));
    const late = new Date(T0.getTime() + NEWS_WINDOW_MS + 24 * 3_600_000);
    state.now = late;
    state.list = [release("v0.1.0-beta.5", { assets: [resultAt(late)] })];
    expect(await watch.run()).toBe(1);
    expect(await watch.run()).toBe(0);
    expect(await siteTickets(c)).toHaveLength(2);
  });

  it("a release whose tag is not a version is skipped, so no unchecked tag reaches the command in the note", async () => {
    const c = (ctx = await setupApp());
    await homeCompany(c);
    const state = { list: [] as PublishedRelease[] | Error, now: T0, reads: 0 };
    const watch = watcher(c, state);
    await watch.run();
    state.list = [release("v0.1.0$(id)", { commit: "main" }), release("nightly"), release("v0.1.0;echo", { commit: "main" })];
    expect(await watch.run()).toBe(0);
    expect(await siteTickets(c)).toHaveLength(0);

    state.list = [...state.list, release("v0.1.0-beta.5")];
    expect(await watch.run()).toBe(1);
    expect((await siteTickets(c)).map((t) => t.title)).toEqual([`${SITE_TICKET_PREFIX}0.1.0-beta.5`]);
  });

  it("the note and the ticket say to confirm the release's commit is on origin/main before publishing", async () => {
    const c = (ctx = await setupApp());
    await homeCompany(c);
    const state = { list: [] as PublishedRelease[] | Error, now: T0, reads: 0 };
    const watch = watcher(c, state);
    await watch.run();
    // One release names its commit; the other names a branch, so the check is on what its tag points at.
    state.list = [release("v0.1.0-beta.6", { commit: "main" }), release("v0.1.0-beta.5")];
    expect(await watch.run()).toBe(2);
    for (const [version, target] of [["0.1.0-beta.5", SHA], ["0.1.0-beta.6", "v0.1.0-beta.6^{commit}"]]) {
      const t = (await siteTickets(c)).find((x) => x.title === `${SITE_TICKET_PREFIX}${version}`)!;
      const [w] = await c.db.select().from(wakes).where(eq(wakes.ticketId, t.id));
      for (const text of [w!.note, t.body]) {
        expect(text).toContain(`git merge-base --is-ancestor ${target} origin/main`);
        expect(text).toContain("If it is not, publish nothing");
      }
    }
  });

  it("the releases list is read with each file's upload time, which is what tells a replaced file apart", async () => {
    const at = T0.toISOString();
    const host = gitHostService({
      fetch: async () =>
        new Response(JSON.stringify([{ tag_name: "v0.1.0-beta.5", assets: [{ name: INSTALL_RESULT_ASSET, updated_at: at }] }]), { headers: { "content-type": "application/json" } }),
    });
    const [r] = await host.releases({ kind: "github", apiBase: "https://api.github.com", owner: "example-org", repo: "example-repo", companyId: "c", projectId: "p" }, null);
    expect(r!.assets).toEqual([{ name: INSTALL_RESULT_ASSET, updatedAt: at }]);
  });

  it("a release already carrying a result when the watch first looks, or whose result is over a week old, wakes nobody", async () => {
    const c = (ctx = await setupApp());
    await homeCompany(c);
    const state = { list: [release("v0.1.0-beta.3")] as PublishedRelease[] | Error, now: T0, reads: 0 };
    const watch = watcher(c, state);
    expect(await watch.run()).toBe(0);
    const old = new Date(T0.getTime() - NEWS_WINDOW_MS - 3_600_000);
    state.list = [release("v0.1.0-beta.2", { publishedAt: old.toISOString(), assets: [resultAt(old)] }), release("v0.1.0-beta.3")];
    expect(await watch.run()).toBe(0);
    expect(await siteTickets(c)).toHaveLength(0);
  });

  it("an unreadable list wakes nobody and forgets nothing: the release is woken for once the list reads again", async () => {
    const c = (ctx = await setupApp());
    const { companyId } = await homeCompany(c);
    const state = { list: [release("v0.1.0-beta.4")] as PublishedRelease[] | Error, now: T0, reads: 0 };
    const logs: string[] = [];
    const watch = releaseResultWatchService(c.db, {
      gitHosts: { releases: async () => { if (state.list instanceof Error) throw state.list; return state.list; } },
      createTicket: (p, input) => c.work.createTicket(p, input),
      notify: (a, input) => c.scheduler.notify(a, input),
      now: () => state.now,
      log: (m) => logs.push(m),
    });
    await watch.run();
    state.list = new Error("Couldn't read the releases: HTTP 502");
    expect(await watch.run()).toBe(0);
    expect(await watch.run()).toBe(0);
    expect(logs).toHaveLength(1); // said once, not on every pass
    const [row] = await c.db.select().from(settings).where(eq(settings.key, releaseResultKey(companyId, "example-org", "example-repo")));
    expect((row!.value as { seen: string[] }).seen).toEqual([`v0.1.0-beta.4@${T0.toISOString()}`]);

    state.list = [release("v0.1.0-beta.5"), release("v0.1.0-beta.4")];
    expect(await watch.run()).toBe(1);
    expect(await watch.run()).toBe(0);
  });

  it("a failed first read is not the first look: the first good read only records, and a later release wakes once", async () => {
    const c = (ctx = await setupApp());
    await homeCompany(c);
    const state = { list: new Error("Couldn't read the releases: HTTP 502") as PublishedRelease[] | Error, now: T0, reads: 0 };
    const watch = watcher(c, state);
    expect(await watch.run()).toBe(0);
    expect(await watch.run()).toBe(0);
    state.list = [release("v0.1.0-beta.4"), release("v0.1.0-beta.3")];
    expect(await watch.run()).toBe(0);
    expect(await siteTickets(c)).toHaveLength(0);

    state.list = [release("v0.1.0-beta.5"), release("v0.1.0-beta.4"), release("v0.1.0-beta.3")];
    expect(await watch.run()).toBe(1);
    expect(await siteTickets(c)).toHaveLength(1);
  });

  it("two projects on one repository are one watch: one read a pass, and a finished release ticket is not opened again", async () => {
    const c = (ctx = await setupApp());
    const { companyId } = await homeCompany(c);
    const second = (await c.req("POST", `/api/companies/${companyId}/projects`, { name: "Website" })).json() as { id: string };
    await c.db.update(projects).set({ repoUrl: "https://github.com/Example-Org/example-repo", gitHost: "github", gitApiBase: "https://api.github.com" }).where(eq(projects.id, second.id));
    let reads = 0;
    let list = [release("v0.1.0-beta.4")];
    let failAfterFirstRead = false;
    const watch = releaseResultWatchService(c.db, {
      gitHosts: {
        releases: async () => {
          if (++reads > 1 && failAfterFirstRead) throw new Error("Couldn't read the releases: HTTP 502");
          return list;
        },
      },
      createTicket: (p, input) => c.work.createTicket(p, input),
      notify: (a, input) => c.scheduler.notify(a, input),
      now: () => T0,
    });
    await watch.run();
    expect(reads).toBe(1);

    list = [release("v0.1.0-beta.5"), release("v0.1.0-beta.4")];
    reads = 0;
    failAfterFirstRead = true;
    expect(await watch.run()).toBe(1);
    const [t] = await siteTickets(c);
    await c.db.update(tickets).set({ systemState: "done" }).where(eq(tickets.id, t!.id));
    failAfterFirstRead = false;
    expect(await watch.run()).toBe(0);
    expect(await siteTickets(c)).toHaveLength(1);
  });

  it("a company with no Release Manager is not woken for, and one hired later is not woken for old news", async () => {
    const c = (ctx = await setupApp());
    const { companyId } = await homeCompany(c, { agent: false });
    const state = { list: [] as PublishedRelease[] | Error, now: T0, reads: 0 };
    const watch = watcher(c, state);
    await watch.run();
    state.list = [release("v0.1.0-beta.5")];
    expect(await watch.run()).toBe(0);
    await c.db.insert(agents).values({ companyId, name: "Holly", role: "worker", agentKind: "claude", template: "release-manager", title: "Release Manager" });
    expect(await watch.run()).toBe(0);
    expect(await siteTickets(c)).toHaveLength(0);
  });

  it("only the company that ships Boss Man's own code is watched; another company's repo is not read", async () => {
    const c = (ctx = await setupApp());
    await homeCompany(c);
    const other = (await c.req("POST", "/api/companies", { name: "Other Co" })).json() as { company: { id: string } };
    const op = (await c.req("POST", `/api/companies/${other.company.id}/projects`, { name: "Site" })).json() as { id: string };
    await c.db.update(projects).set({ repoUrl: "https://github.com/example-org/other-repo", gitHost: "github", gitApiBase: "https://api.github.com" }).where(eq(projects.id, op.id));
    const seenRepos: string[] = [];
    const watch = releaseResultWatchService(c.db, {
      gitHosts: { releases: async (cfg) => { seenRepos.push(`${cfg.owner}/${cfg.repo}`); return []; } },
      createTicket: (p, input) => c.work.createTicket(p, input),
      notify: (a, input) => c.scheduler.notify(a, input),
    });
    await watch.run();
    expect(seenRepos).toEqual(["example-org/example-repo"]);
  });

  it("a project that is not on GitHub, or has no repo, is left alone", async () => {
    const c = (ctx = await setupApp());
    const { projectId } = await homeCompany(c);
    await c.db.update(projects).set({ gitHost: "gitea", gitApiBase: "https://git.example.com/api/v1" }).where(eq(projects.id, projectId));
    const state = { list: [release("v0.1.0-beta.5")] as PublishedRelease[] | Error, now: T0, reads: 0 };
    expect(await watcher(c, state).run()).toBe(0);
    expect(state.reads).toBe(0);
  });

  it("after a day of failed reads the CEO is told once, and a good read closes the card (BOS-4769)", async () => {
    const clock = { at: T0 };
    let fail = true;
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/releases")) {
        return fail
          ? new Response(JSON.stringify({ message: "Not Found" }), { status: 404, headers: { "content-type": "application/json" } })
          : new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ message: "unexpected request" }), { status: 500, headers: { "content-type": "application/json" } });
    };
    const c = (ctx = await setupApp({ fetch: fetchImpl, now: () => clock.at }));
    const { companyId } = await homeCompany(c);
    const key = releaseResultKey(companyId, "example-org", "example-repo");
    const watchCards = async () =>
      (await c.db.select().from(decisions)).filter((d) => (d.context as { ladder?: { kind?: string } }).ladder?.kind === "release_result_watch_unreadable");

    // The first failed read starts the clock; a day has not passed yet.
    expect(await c.releaseResultWatch.run()).toBe(0);
    clock.at = new Date(clock.at.getTime() + 23 * 3_600_000);
    expect(await c.releaseResultWatch.run()).toBe(0);
    expect(await watchCards()).toHaveLength(0);

    // A day of failures: one alert naming the repository and the last error.
    clock.at = new Date(T0.getTime() + FAILED_ALERT_MS + 60_000);
    expect(await c.releaseResultWatch.run()).toBe(0);
    expect(await watchCards()).toHaveLength(1);
    const [card] = await watchCards();
    expect(card!.status).toBe("open");
    expect(card!.question).toContain("example-org/example-repo");
    expect(card!.question).toContain("Couldn't read the releases: Not Found");
    expect(card!.question).toContain("closes by itself once the list is read again");
    expect(clearWhenOf(card!.context)).toEqual([{ kind: "releaseResultWatchOk", key }]);
    expect(await releaseResultWatchOkReason(c.db, key)).toBeNull();

    // Later failed passes while it stays unreadable raise nothing more.
    clock.at = new Date(clock.at.getTime() + 10 * 60_000);
    expect(await c.releaseResultWatch.run()).toBe(0);
    expect(await watchCards()).toHaveLength(1);

    // A good read clears the card by itself.
    fail = false;
    clock.at = new Date(clock.at.getTime() + 10 * 60_000);
    expect(await c.releaseResultWatch.run()).toBe(0);
    expect(await releaseResultWatchOkReason(c.db, key)).toContain("read successfully");
    await c.alerts.sweep();
    const closed = (await watchCards()).find((d) => d.id === card!.id)!;
    expect(closed.status).toBe("withdrawn");
    expect((closed.context as { withdrawn?: { note?: string } }).withdrawn?.note).toMatch(/read successfully/);

    // Another failing spell of a day is news again.
    fail = true;
    clock.at = new Date(clock.at.getTime() + 10 * 60_000);
    await c.releaseResultWatch.run();
    clock.at = new Date(clock.at.getTime() + FAILED_ALERT_MS + 60_000);
    await c.releaseResultWatch.run();
    expect(await watchCards()).toHaveLength(2);
  });

  it("a repository that is no longer watched ends its failing spell, so its card closes by itself and a later watch starts fresh (BOS-4769)", async () => {
    const clock = { at: T0 };
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/releases")) return new Response(JSON.stringify({ message: "Not Found" }), { status: 404, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({ message: "unexpected request" }), { status: 500, headers: { "content-type": "application/json" } });
    };
    const c = (ctx = await setupApp({ fetch: fetchImpl, now: () => clock.at }));
    const { companyId, projectId } = await homeCompany(c);
    const key = releaseResultKey(companyId, "example-org", "example-repo");
    const watchCards = async () =>
      (await c.db.select().from(decisions)).filter((d) => (d.context as { ladder?: { kind?: string } }).ladder?.kind === "release_result_watch_unreadable");

    await c.releaseResultWatch.run();
    clock.at = new Date(T0.getTime() + FAILED_ALERT_MS + 60_000);
    await c.releaseResultWatch.run();
    expect(await watchCards()).toHaveLength(1);
    const [card] = await watchCards();

    // Correcting the project's repository address takes the old repository out of the watched set (as archiving it would).
    await c.db.update(projects).set({ repoUrl: "https://github.com/example-org/fixed-repo" }).where(eq(projects.id, projectId));
    await c.releaseResultWatch.run();
    expect(await releaseResultWatchOkReason(c.db, key)).toBe("the release-result watch no longer watches that repository");
    const [row] = await c.db.select().from(settings).where(eq(settings.key, key));
    const state = row!.value as { seen?: string[]; error?: string; failedSince?: string; alertedAt?: string };
    expect(state.error).toBeUndefined();
    expect(state.failedSince).toBeUndefined();
    expect(state.alertedAt).toBeUndefined();
    await c.alerts.sweep();
    const closed = (await watchCards()).find((d) => d.id === card!.id)!;
    expect(closed.status).toBe("withdrawn");
    expect((closed.context as { withdrawn?: { note?: string } }).withdrawn?.note).toMatch(/no longer watches/);

    // Watched again weeks later, the first failed read starts a new day rather than inheriting the old failing spell.
    await c.db.update(projects).set({ repoUrl: "https://github.com/example-org/example-repo" }).where(eq(projects.id, projectId));
    clock.at = new Date(T0.getTime() + 14 * 24 * 3_600_000);
    await c.releaseResultWatch.run();
    const [again] = await c.db.select().from(settings).where(eq(settings.key, key));
    expect((again!.value as { failedSince?: string; alertedAt?: string })).toMatchObject({ failedSince: clock.at.toISOString() });
    expect((again!.value as { alertedAt?: string }).alertedAt).toBeUndefined();
    await c.alerts.sweep();
    expect(await watchCards()).toHaveLength(1);
  });
});
