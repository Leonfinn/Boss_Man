// BOS-4238: the pause after GitHub refuses the second account's token (suspended, blocked or revoked): stored in the database,
// ends by itself or on a new grant, and the owner has one card per refusal episode. GitHub wording here is MADE UP.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { openPglite } from "../src/db/client.js";
import { activity, companies, decisions, settings } from "../src/db/schema.js";
import { rerunRunWith } from "../src/services/ci-publish.js";
import { gitHostService } from "../src/services/git-hosts.js";
import { secretsService } from "../src/services/secrets.js";
import { SCREEN_DIFFERENT_OPTION } from "../src/services/steps.js";
import { ownerTodoFixKey } from "../src/services/decisions.js";
import { watchCiTokenGrant } from "../src/services/ci-identity-card.js";
import { CI_TOKEN_FALLBACK_DEDUPE_MS, CI_TOKEN_FALLBACK_KIND, CI_TOKEN_PAUSE_MS, activeCiPause, ciPauseCardKey, ciPauseGate, clearCiPause, pauseCiToken, raiseCiPauseCard, recordCiTokenFallback } from "../src/services/ci-token-pause.js";

async function withCompany<T>(slug: string, body: (db: Awaited<ReturnType<typeof openPglite>>["db"], companyId: string) => Promise<T>) {
  const { db, close } = await openPglite();
  try {
    const [co] = await db.insert(companies).values({ name: "Pause Co", slug } as never).returning();
    return await body(db, co!.id);
  } finally {
    await close();
  }
}
const cards = (db: Awaited<ReturnType<typeof openPglite>>["db"], companyId: string) => db.select().from(decisions).where(eq(decisions.companyId, companyId));

describe("the stored pause", () => {
  it("is on for six hours from the refusal, kept in the database, and ends by itself", async () => {
    await withCompany("pause-a", async (db, id) => {
      const t0 = new Date();
      expect(await activeCiPause(db, id, t0)).toBeNull();
      await pauseCiToken(db, id, { status: 401, said: "Bad credentials (made up)" }, t0);
      const p = await activeCiPause(db, id, new Date(t0.getTime() + CI_TOKEN_PAUSE_MS - 1));
      expect(p).toMatchObject({ said: "Bad credentials (made up)", status: 401 });
      expect(p!.until.getTime()).toBe(t0.getTime() + CI_TOKEN_PAUSE_MS);
      // A fresh reader (a restarted server) finds the same row.
      expect(await ciPauseGate(db, id).active()).not.toBeNull();
      expect(await activeCiPause(db, id, new Date(t0.getTime() + CI_TOKEN_PAUSE_MS))).toBeNull();
    });
  });

  it("is per company", async () => {
    await withCompany("pause-b", async (db, id) => {
      await pauseCiToken(db, id, { status: 401, said: "Bad credentials (made up)" });
      const [other] = await db.insert(companies).values({ name: "Other Co", slug: "pause-b-other" } as never).returning();
      expect(await activeCiPause(db, other!.id)).toBeNull();
    });
  });

  it("keeps GitHub's words redacted and cut", async () => {
    await withCompany("pause-c", async (db, id) => {
      const token = `ghp_${"C".repeat(36)}`;
      await pauseCiToken(db, id, { status: 403, said: `Your account was suspended ${token} ${"x".repeat(400)}` });
      const p = await activeCiPause(db, id);
      expect(p!.said).not.toContain(token);
      expect(p!.said.length).toBeLessThanOrEqual(200);
    });
  });
});

describe("the owner's card", () => {
  it("is raised once, in plain words, to the owner, and its steps pass the owner-card check", async () => {
    await withCompany("pause-d", async (db, id) => {
      await pauseCiToken(db, id, { status: 403, said: "Sorry. Your account was suspended. (made up)" });
      const all = await cards(db, id);
      // The card check turns a refused step list into a fix card for the CEO: that must not be what is here.
      expect(all.map((d) => `${d.dedupeKey}\n${d.question}`)).toEqual([expect.stringMatching(/^owner-todo:ci-token-paused:/)]);
      expect(all[0]!.options).toContain(SCREEN_DIFFERENT_OPTION);
      const [card] = all;
      expect(card).toMatchObject({ tier: "owner", status: "open" });
      expect(card!.question).toContain("Sorry. Your account was suspended. (made up)");
      expect(card!.question).toContain("will not use your own token");
      expect(card!.question).toContain("GitHub CI is paused");
      const steps = (card!.context as { steps: string[] }).steps.join("\n");
      expect(steps).toContain("Settings → Secrets");
      // Switching GitHub CI off is the other way out; it sits in the question, not in the steps that send the owner to GitHub.
      expect(card!.question).toContain('turn off "Wait for GitHub CI" in Settings → Server and runner → Limits and checks');
      expect(JSON.stringify(card)).not.toMatch(/ghp_|github_pat_/);
    });
  });

  it("is not raised again by a second refusal, nor by one after the pause ran out, nor after the owner answered it", async () => {
    await withCompany("pause-e", async (db, id) => {
      const t0 = new Date("2026-12-12T10:00:00Z");
      await pauseCiToken(db, id, { status: 401, said: "Bad credentials (made up)" }, t0);
      await pauseCiToken(db, id, { status: 401, said: "Bad credentials (made up)" }, new Date(t0.getTime() + 60_000));
      // After the six hours another refusal starts another pause in the same episode: the same card.
      await pauseCiToken(db, id, { status: 401, said: "Bad credentials (made up)" }, new Date(t0.getTime() + CI_TOKEN_PAUSE_MS + 60_000));
      expect(await cards(db, id)).toHaveLength(1);
      await db.update(decisions).set({ status: "answered", answer: "Done" }).where(eq(decisions.companyId, id));
      await pauseCiToken(db, id, { status: 401, said: "Bad credentials (made up)" }, new Date(t0.getTime() + 2 * CI_TOKEN_PAUSE_MS));
      expect(await cards(db, id)).toHaveLength(1);
    });
  });

  it("the pause card is held while GitHub's docs have misled the owner in the last 30 days, and the owner sees nothing", async () => {
    await withCompany("pause-h", async (db, id) => {
      // An earlier GitHub card the owner answered "My screen looks different" a week ago.
      await db.insert(decisions).values({
        companyId: id,
        kind: "question",
        question: "An earlier GitHub step",
        options: ["Done", SCREEN_DIFFERENT_OPTION],
        recommendedOption: "Done",
        tier: "owner",
        status: "answered",
        answer: SCREEN_DIFFERENT_OPTION,
        answeredAt: new Date(Date.now() - 7 * 86_400_000),
        context: { type: "owner_todo", ofDecisionId: "system", steps: ["On GitHub, open Settings."], ownerMustDo: true },
      } as never);
      // The old code raised the card whatever the record said.
      expect(await raiseCiPauseCard(db, id, { said: "Sorry. Your account was suspended. (made up)", until: new Date(), episodeAt: "episode-held" })).toBe(false);
      const open = (await cards(db, id)).filter((d) => d.status === "open");
      expect(open.filter((d) => d.dedupeKey === ciPauseCardKey(id, "episode-held"))).toHaveLength(0);
      const fix = open.filter((d) => d.dedupeKey === ownerTodoFixKey(ciPauseCardKey(id, "episode-held")));
      expect(fix).toHaveLength(1);
      expect(fix[0]!.tier).toBe("ceo");
    });
  });

  it("raising the card never throws", async () => {
    await withCompany("pause-f", async (db, id) => {
      // The episode is only a label that keeps the card's key apart from another episode's.
      expect(await raiseCiPauseCard(db, id, { said: "x", until: new Date(), episodeAt: "episode-one" })).toBe(true);
      expect(await raiseCiPauseCard(db, id, { said: "x", until: new Date(), episodeAt: "episode-one" })).toBe(false);
      expect(await raiseCiPauseCard(db, "not-a-company", { said: "x", until: new Date(), episodeAt: "e" })).toBe(false);
    });
  });
});

describe("one episode, one card", () => {
  // Round 1 (adversarial review): two refusals at the same moment each read "no row" and each started its own episode.
  it("two refusals at the same moment share one episode and one card, and a new token closes it", async () => {
    await withCompany("pause-race", async (db, id) => {
      const t0 = new Date("2026-12-12T10:00:00Z");
      await Promise.all([pauseCiToken(db, id, { status: 401, said: "Bad credentials (made up)" }, t0), pauseCiToken(db, id, { status: 403, said: "Account suspended (made up)" }, new Date(t0.getTime() + 5))]);
      expect(await cards(db, id)).toHaveLength(1);
      await clearCiPause(db, id);
      expect((await cards(db, id)).map((d) => d.status)).toEqual(["answered"]);
    });
  });
});

describe("a new token ends the pause", () => {
  it("removing the GIT_CI_TOKEN grant ends it too, and closes the card", async () => {
    await withCompany("pause-removed", async (db, id) => {
      const secrets = secretsService(db, { version: 1, key: randomBytes(32) });
      watchCiTokenGrant(secrets, db);
      const made = await secrets.create({ name: "Merge gate token (second account)", kind: "generic", value: "made-up-token" } as never);
      await secrets.grant(made.secret.id, id, "GIT_CI_TOKEN");
      await pauseCiToken(db, id, { status: 401, said: "Bad credentials (made up)" });
      expect(await activeCiPause(db, id)).not.toBeNull();
      await secrets.remove(made.secret.id);
      const deadline = Date.now() + 10_000;
      while ((await activeCiPause(db, id)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(await activeCiPause(db, id)).toBeNull();
      expect((await cards(db, id)).filter((d) => d.status === "open")).toEqual([]);
    });
  });

  it("clearCiPause drops the row and closes the card; a later refusal starts a new episode with a new card", async () => {
    await withCompany("pause-g", async (db, id) => {
      const t0 = new Date("2026-12-12T10:00:00Z");
      await pauseCiToken(db, id, { status: 401, said: "Bad credentials (made up)" }, t0);
      const [first] = await cards(db, id);
      await clearCiPause(db, id);
      expect(await db.select().from(settings).where(eq(settings.key, `ci_token_pause:${id}`))).toEqual([]);
      expect((await cards(db, id))[0]!).toMatchObject({ id: first!.id, status: "answered" });
      await pauseCiToken(db, id, { status: 401, said: "Bad credentials (made up)" }, new Date(t0.getTime() + 24 * 3_600_000));
      const all = await cards(db, id);
      expect(all).toHaveLength(2);
      // The first card is answered, the new episode's is the one open card.
      expect(all.filter((d) => d.status === "open")).toHaveLength(1);
      expect(ciPauseCardKey(id, "a")).not.toBe(ciPauseCardKey(id, "b"));
    });
  });

  it("granting GIT_CI_TOKEN does it, with no merge run", async () => {
    await withCompany("pause-h", async (db, id) => {
      const secrets = secretsService(db, { version: 1, key: randomBytes(32) });
      watchCiTokenGrant(secrets, db);
      await pauseCiToken(db, id, { status: 401, said: "Bad credentials (made up)" });
      const other = await secrets.create({ name: "Other", kind: "generic", value: "made-up-other" } as never);
      await secrets.grant(other.secret.id, id, "SOME_OTHER_ENV");
      expect(await activeCiPause(db, id)).not.toBeNull();
      const made = await secrets.create({ name: "Merge gate token (second account)", kind: "generic", value: "made-up-token" } as never);
      await secrets.grant(made.secret.id, id, "GIT_CI_TOKEN");
      // The listener works in the background: wait for the pause to end, with a deadline.
      const deadline = Date.now() + 10_000;
      while ((await activeCiPause(db, id)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(await activeCiPause(db, id)).toBeNull();
      expect((await cards(db, id))[0]!.status).toBe("answered");
    });
  });
});

// BOS-4265: the activity row written when the owner's token is used after a refusal that was not read as a suspension.
describe("the fall back record (BOS-4265)", () => {
  const rows = (db: Awaited<ReturnType<typeof openPglite>>["db"], companyId: string) =>
    db.select().from(activity).where(and(eq(activity.companyId, companyId), eq(activity.kind, CI_TOKEN_FALLBACK_KIND)));
  const t0 = new Date();

  it("says refused only for a 4xx: a GitHub 5xx and no answer at all are named as what they were", async () => {
    await withCompany("fallback-e", async (db, id) => {
      const cases = [
        { refusal: { status: 404, said: "Not Found" }, starts: "HTTP 404: Not Found. GitHub refused the second account's token" },
        { refusal: { status: 502, said: "Server Error" }, starts: "HTTP 502: Server Error. GitHub did not refuse the second account's token" },
        { refusal: { status: 0, said: "fetch failed" }, starts: "No answer from GitHub: fetch failed. The call with the second account's token got no answer" },
        { refusal: { said: "couldn't read the runs on abc (no answer)" }, starts: "No answer from GitHub: couldn't read the runs on abc (no answer)." },
        { refusal: null, starts: "GitHub's words were not kept. The call with the second account's token did not succeed" },
      ];
      for (const c of cases) expect(await recordCiTokenFallback(db, id, c.refusal, "cancel", t0)).toBe(true);
      const summaries = (await rows(db, id)).map((r) => r.summary);
      for (const c of cases) expect(summaries.filter((s) => s.startsWith(c.starts))).toHaveLength(1);
      // Only the 404 is a refusal.
      expect(summaries.filter((s) => /GitHub refused|read this as a suspension/.test(s))).toHaveLength(1);
    });
  });

  it("through the real GitHub client, a network that is down is not recorded as a refusal", async () => {
    await withCompany("fallback-f", async (db, id) => {
      const hosts = gitHostService({
        fetch: (async () => {
          throw new TypeError("fetch failed");
        }) as typeof fetch,
      });
      const cfg = { kind: "github" as const, owner: "acme", repo: "app", apiBase: "https://api.example.com" };
      await rerunRunWith(hosts, { cfg, token: "main-token", actionsToken: "ci-token", pause: ciPauseGate(db, id) }, 7);
      const [row] = await rows(db, id);
      expect(row!.summary).toMatch(/^No answer from GitHub: fetch failed\./);
      expect(row!.summary).not.toContain("refused");
    });
  });

  it("one row with GitHub's status and words, once for the same wording twice in a window, again after 6 hours, and twice for two wordings", async () => {
    await withCompany("fallback-a", async (db, id) => {
      const gate = ciPauseGate(db, id);
      expect(await recordCiTokenFallback(db, id, { status: 404, said: "Not Found" }, "cancel", t0)).toBe(true);
      expect(await recordCiTokenFallback(db, id, { status: 404, said: "Not Found" }, "re-run", new Date(t0.getTime() + 60_000))).toBe(false);
      expect(await rows(db, id)).toHaveLength(1);
      // A different wording is its own row.
      expect(await recordCiTokenFallback(db, id, { status: 403, said: "Resource not accessible by personal access token" }, "re-run", new Date(t0.getTime() + 120_000))).toBe(true);
      expect(await rows(db, id)).toHaveLength(2);
      // Past the window the same wording is written again.
      expect(await recordCiTokenFallback(db, id, { status: 404, said: "Not Found" }, "cancel", new Date(t0.getTime() + CI_TOKEN_FALLBACK_DEDUPE_MS + 1))).toBe(true);
      const all = await rows(db, id);
      expect(all).toHaveLength(3);
      expect(all.every((r) => r.kind === CI_TOKEN_FALLBACK_KIND && r.agentId === null && r.ticketId === null)).toBe(true);
      const first = all.find((r) => (r.detail as { wording: string }).wording === "HTTP 404: Not Found")!;
      expect(first.detail).toMatchObject({ status: 404, said: "Not Found", what: "cancel" });
      expect(first.summary).toContain("HTTP 404: Not Found");
      expect(first.summary).toContain("GIT_TOKEN");
      expect(first.summary).toContain("githubstatus.com");
      // The gate's own hook writes the same row (a different company has its own).
      await gate.fellBack!({ status: 500, said: "Server Error" }, "cancel");
      expect(await rows(db, id)).toHaveLength(4);
    });
  });

  it("keeps GitHub's words redacted and cut to 200 characters, and the whole summary within what an activity row keeps", async () => {
    await withCompany("fallback-b", async (db, id) => {
      const token = `ghp_${"D".repeat(36)}`;
      await recordCiTokenFallback(db, id, { status: 403, said: `Something new ${token} ${"y".repeat(400)}` }, "re-run failed jobs", t0);
      const [row] = await rows(db, id);
      expect(JSON.stringify(row)).not.toContain(token);
      expect((row!.detail as { said: string }).said.length).toBeLessThanOrEqual(200);
      expect(row!.summary.length).toBeLessThanOrEqual(300);
      expect(row!.summary).toContain("githubstatus.com");
    });
  });

  it("a refusal with no status or words says so, and the same again is not written twice", async () => {
    await withCompany("fallback-c", async (db, id) => {
      expect(await recordCiTokenFallback(db, id, null, "re-run", t0)).toBe(true);
      expect(await recordCiTokenFallback(db, id, null, "cancel", new Date(t0.getTime() + 1_000))).toBe(false);
      const [row] = await rows(db, id);
      expect(row!.summary).toContain("GitHub's words were not kept");
    });
  });

  it("is per company, and a failing database does not throw", async () => {
    await withCompany("fallback-d", async (db, id) => {
      const [other] = await db.insert(companies).values({ name: "Other Co", slug: "fallback-d-other" } as never).returning();
      await recordCiTokenFallback(db, id, { status: 404, said: "Not Found" }, "cancel", t0);
      expect(await recordCiTokenFallback(db, other!.id, { status: 404, said: "Not Found" }, "cancel", t0)).toBe(true);
      expect(await recordCiTokenFallback(db, "not-a-company-id", { status: 404, said: "Not Found" }, "cancel", t0)).toBe(false);
    });
  });
});
