// BOS-4167: the server works out which tickets a card names with the same whole-word rule as the web linker, so a
// number inside a page name or address ("engineering/bos-3455-…", "#/wiki/<company>/bos-3455-…") is never handed to
// the card as a ticket, while a real standalone reference still is.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { openPglite } from "../src/db/client.js";
import { decisions } from "../src/db/schema.js";
import { CARD_REF_PATTERN } from "../src/services/decisions.js";

const found = (text: string) => [...text.matchAll(CARD_REF_PATTERN)].flatMap((m) => m[0].split("/").map((r) => r.toUpperCase()));

let ctx: { close: () => Promise<void> } | undefined;
afterEach(async () => {
  await ctx?.close();
  ctx = undefined;
});

describe("CARD_REF_PATTERN: which ticket numbers a card names (BOS-4167)", () => {
  it("finds a real standalone reference, including #BOS-12 and a slash-separated list", () => {
    expect(found("Done in BOS-3455.")).toEqual(["BOS-3455"]);
    expect(found("See APP-12 and BOS-3455")).toEqual(["APP-12", "BOS-3455"]);
    expect(found("See #BOS-12.")).toEqual(["BOS-12"]);
    expect(found("BOS-12/BOS-13")).toEqual(["BOS-12", "BOS-13"]);
    expect(found("bos-12")).toEqual(["BOS-12"]);
  });

  it("never reads a number out of a page name, after a slash, dash or hash", () => {
    expect(found("engineering/bos-3455-where-the-253-gb-goes")).toEqual([]);
    expect(found("(page [[engineering/bos-3455-where-the-253-gb-goes]])")).toEqual([]);
    expect(found("[[bos-3455]]")).toEqual([]);
    expect(found("[Where the 253 GB goes](#/wiki/c1/engineering/bos-3455-where-the-253-gb-goes)")).toEqual([]);
    expect(found("#/wiki/c1/bos-3455-where-the-253-gb-goes")).toEqual([]);
    expect(found("a-bos-3455 page")).toEqual([]);
  });

  it("does not take half of a longer reference or a long number", () => {
    expect(found("BOS-3455-3")).toEqual([]);
    expect(found("The backup backup-20261224120000 failed. See BOS-1.")).toEqual(["BOS-1"]);
  });

  it("a card with a long number still loads through the decisions list", async () => {
    const { db, close } = await openPglite();
    const built = await buildApp({ db, master: { version: 1, key: randomBytes(32) }, secureCookies: false, tickOnWake: false, limits: { quickBatchMs: 0 }, workspaceRoot: "/ws" });
    ctx = { close: async () => (await built.app.close(), await close()) };
    const s = await built.app.inject({ method: "POST", url: "/api/setup", payload: { username: "leon", password: "correct horse battery" } });
    const cookie = `bm_session=${s.cookies.find((c) => c.name === "bm_session")!.value}`;
    const req = (method: "GET" | "POST", url: string, payload?: unknown) => built.app.inject({ method, url, headers: { cookie }, ...(payload !== undefined ? { payload: payload as object } : {}) });
    const { company } = (await req("POST", "/api/companies", { name: "App Co" })).json() as { company: { id: string } };
    await db.insert(decisions).values({ companyId: company.id, kind: "question", question: "The backup backup-20261224120000 failed. See APP-1.", options: ["OK"], recommendedOption: "OK", tier: "owner", context: { type: "question" } });
    const res = await req("GET", "/api/decisions");
    expect(res.statusCode).toBe(200);
    const cards = res.json() as Array<{ question: string }>;
    expect(cards).toHaveLength(1);
    expect(cards[0]!.question).toContain("backup-20261224120000");
  });
});
