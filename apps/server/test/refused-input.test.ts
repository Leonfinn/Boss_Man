// BOS-3641: a refused form value reads as a sentence naming the field in words, never Zod's own text
// ("name: Too small: expected string to have >=1 characters") or the field as the code spells it.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { fieldWords, refusedInputMessage, REFUSED_INPUT_GENERAL } from "../src/refused-input.js";
import { makeApp, signIn, type TestApp } from "./helpers.js";

/** What the owner must never read in a refusal: Zod's words, or a camelCase key. */
function expectPlain(message: string) {
  expect(message).not.toMatch(/Too small|Too big|Invalid option|Invalid input|expected/i);
  expect(message).not.toMatch(/\b[a-z]+[A-Z][A-Za-z]*\b/);
}

describe("refused form values over HTTP (BOS-3641)", () => {
  let t: TestApp;
  let cookie: string;
  beforeEach(async () => {
    t = await makeApp();
    cookie = (await signIn(t)).cookie;
  });
  afterEach(async () => {
    await t.close();
  });
  const post = (url: string, payload: object) => t.app.inject({ method: "POST", url, headers: { cookie }, payload });

  it("an empty company name says the name can't be empty", async () => {
    const res = await post("/api/companies", { name: "" });
    expect(res.statusCode).toBe(400);
    const { error, message } = res.json() as { error: string; message: string };
    expect(error).toBe("invalid_request");
    expect(message).toBe("Name can't be empty.");
    expectPlain(message);
  });

  it("a wrong choice value names the field in words and asks for a fresh pick", async () => {
    const res = await post("/api/budget-policies", { scopeKind: "galaxy", windowKind: "lifetime", limitUsd: 3, onLimit: "pause" });
    expect(res.statusCode).toBe(400);
    const { message } = res.json() as { message: string };
    expect(message).toBe("Scope kind isn't one of the choices this form offers. Reload the page and pick again.");
    expectPlain(message);
  });

  it("a budget for a project with no project chosen gets its sentence, not the bare code", async () => {
    const res = await post("/api/budget-policies", { scopeKind: "project", windowKind: "lifetime", limitUsd: 3, onLimit: "pause" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "scope_id_required", message: "Choose the agent or project this budget is for." });
  });

  it("the first-run form, once an owner exists, says so in a sentence", async () => {
    const res = await t.app.inject({ method: "POST", url: "/api/setup", payload: { username: "someone", password: "a-long-enough-password" } });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: "already_set_up", message: "This Boss Man already has an owner account. Sign in instead." });
  });
});

describe("refusedInputMessage (BOS-3641)", () => {
  const first = (schema: z.ZodType, value: unknown) => refusedInputMessage(schema.safeParse(value).error?.issues[0]);

  it("words each kind of refusal with the field's name in words", () => {
    expect(first(z.object({ ticketPrefix: z.string().min(1) }), { ticketPrefix: "" })).toBe("Ticket prefix can't be empty.");
    expect(first(z.object({ title: z.string().min(3) }), { title: "a" })).toBe("Title is too short: it needs at least 3 characters.");
    expect(first(z.object({ title: z.string().max(5) }), { title: "abcdefg" })).toBe("Title is too long: it can have at most 5 characters.");
    expect(first(z.object({ limit_usd: z.number().min(1) }), { limit_usd: 0 })).toBe("Limit usd is too small: the lowest it can be is 1.");
    expect(first(z.object({ warnAt: z.number().lte(1) }), { warnAt: 2 })).toBe("Warn at is too large: the highest it can be is 1.");
    expect(first(z.object({ maxRunMinutes: z.number() }), {})).toBe("Max run minutes is missing.");
    expect(first(z.object({ maxRunMinutes: z.number() }), { maxRunMinutes: "ten" })).toBe("Max run minutes isn't the right kind of value.");
    expect(first(z.object({ ownerEmail: z.string().email() }), { ownerEmail: "nope" })).toBe("Owner email isn't written the right way. Check it and try again.");
    expect(first(z.object({ tags: z.array(z.string()).max(1) }), { tags: ["a", "b"] })).toBe("Tags has too many: at most 1.");
  });

  it("names the innermost field of a nested value, skipping list positions", () => {
    expect(first(z.object({ ceo: z.object({ name: z.string().min(1) }) }), { ceo: { name: "" } })).toBe("Name can't be empty.");
    expect(first(z.object({ steps: z.array(z.object({ runAt: z.string() })) }), { steps: [{ runAt: 1 }] })).toBe("Run at isn't the right kind of value.");
  });

  it("keeps our own refine sentence, and falls back to the general sentence with no field", () => {
    expect(first(z.object({ a: z.string() }).refine(() => false, { message: "Pick a source the model can run on." }), { a: "x" })).toBe("Pick a source the model can run on.");
    expect(first(z.object({ name: z.string().max(3, "A shortcut name can have at most 3 characters.") }), { name: "abcd" })).toBe("A shortcut name can have at most 3 characters.");
    // A refine left on Zod's default text gets the field-free general sentence.
    expect(first(z.string().refine(() => false), "x")).toBe(REFUSED_INPUT_GENERAL);
    expect(first(z.string().min(1), "")).toBe(REFUSED_INPUT_GENERAL);
    expect(refusedInputMessage(undefined)).toBe(REFUSED_INPUT_GENERAL);
    expect(fieldWords([0, 1])).toBeNull();
  });
});
