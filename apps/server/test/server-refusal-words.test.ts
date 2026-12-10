// BOS-3641: every refusal the server sends from app.ts and routes/ carries a plain sentence the
// web app can show, unless it is a code the web app already words itself or one only a machine reads.
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

const SRC = new URL("../src/", import.meta.url);
const WEB_API = new URL("../../web/src/api.ts", import.meta.url);

/** Codes apps/web/src/api.ts (plainStatus) turns into a sentence, so a bare code is fine for them. */
const WORDED_BY_WEB = ["not_found", "already_exists", "unknown_reference", "constraint_violated", "internal_error", "not_open"];
/** 401 refusals: plainStatus answers every 401 with "You have been signed out…". */
const WORDED_BY_401 = ["not_signed_in"];
/** Read only by the runner, a check worker or a run's own token, never by the owner's browser. */
const MACHINE_ONLY = ["unknown_runner", "unknown_worker", "worker_off", "octet_stream_only", "unknown_or_expired_run_token"];
/** The socket routes' "standby" (the runner and check worker retry on 503); app.ts's own one has a sentence. */
const MACHINE_FILES = ["routes/runner-socket.ts", "routes/check-worker-socket.ts", "routes/check-bundles.ts"];

function sourceFiles(): string[] {
  const routes = readdirSync(new URL("routes/", SRC)).filter((f) => f.endsWith(".ts")).map((f) => `routes/${f}`);
  return ["app.ts", ...routes];
}

/** Each `.send({ … })` object literal in the text, braces balanced, with its line number. */
function sentObjects(text: string): { line: number; body: string }[] {
  const out: { line: number; body: string }[] = [];
  let at = text.indexOf(".send({");
  while (at >= 0) {
    const start = at + ".send(".length;
    let depth = 0;
    let end = start;
    for (; end < text.length; end++) {
      const c = text[end];
      if (c === "{") depth++;
      else if (c === "}" && --depth === 0) break;
    }
    out.push({ line: text.slice(0, at).split("\n").length, body: text.slice(start, end + 1) });
    at = text.indexOf(".send({", end);
  }
  return out;
}

/** The refusals in one file that send a short code with no sentence (no message, no problems list). */
function bareRefusals(file: string, text: string): string[] {
  const allowed = new Set([...WORDED_BY_WEB, ...WORDED_BY_401, ...(MACHINE_FILES.includes(file) ? [...MACHINE_ONLY, "standby"] : MACHINE_ONLY)]);
  const bare: string[] = [];
  for (const { line, body } of sentObjects(text)) {
    const code = /^\{\s*error:\s*"([a-z][a-z0-9_]*)"/.exec(body)?.[1];
    if (!code || allowed.has(code)) continue;
    if (/\bmessage\b|\bproblems\b/.test(body)) continue;
    bare.push(`${file}:${line} ${code}`);
  }
  return bare;
}

describe("server refusals carry a plain sentence (BOS-3641)", () => {
  it("app.ts and every file in routes/ send no refusal that is only a code", () => {
    const bare = sourceFiles().flatMap((f) => bareRefusals(f, readFileSync(new URL(f, SRC), "utf8")));
    expect(bare).toEqual([]);
  });

  it("the codes left to the web app are ones it really words", () => {
    const web = readFileSync(WEB_API, "utf8");
    for (const code of WORDED_BY_WEB) expect(web, code).toMatch(new RegExp(`\\b${code}\\b`));
    expect(web).toMatch(/status === 401\) return "You have been signed out/);
  });

  it("the scanner catches a bare code, and passes a worded or allowed one", () => {
    const text = [
      'reply.code(409).send({ error: "already_set_up" });',
      'reply.code(409).send({ error: "already_set_up", message: "This Boss Man already has an owner account." });',
      'reply.code(404).send({ error: "not_found" });',
      'reply.code(401).send({ error: "unknown_runner" });',
      'reply.code(503).send({ error: "standby" });',
      'reply.code(400).send({\n  error: "bad_range",\n  detail: { a: 1 },\n});',
    ].join("\n");
    expect(bareRefusals("app.ts", text)).toEqual(["app.ts:1 already_set_up", "app.ts:5 standby", "app.ts:6 bad_range"]);
    expect(bareRefusals("routes/runner-socket.ts", 'x.send({ error: "standby" })')).toEqual([]);
  });

  it("the five codes from the plain-words sweep each carry a sentence", () => {
    const all = sourceFiles().map((f) => readFileSync(new URL(f, SRC), "utf8")).join("\n");
    for (const code of ["already_set_up", "no_runner", "scope_id_required", "bad_range", "confirm_payg"]) {
      const sends = sentObjects(all).filter((s) => s.body.includes(`error: "${code}"`));
      expect(sends.length, code).toBeGreaterThan(0);
      for (const s of sends) expect(s.body, code).toMatch(/\bmessage\b/);
    }
  });
});

describe("app.ts messages use no internal words (BOS-3641)", () => {
  /**
   * The string literals of a source file, comments skipped. A template's text parts are one string each;
   * the code inside its ${…} is scanned like any other code. Regex literals are rare in app.ts and hold no quotes.
   */
  function strings(text: string): string[] {
    const out: string[] = [];
    let i = 0;
    /** Scans code until an unmatched "}" (inside a template's ${…}) or the end. */
    function code(): void {
      let depth = 0;
      while (i < text.length) {
        const c = text[i]!;
        if (c === "/" && text[i + 1] === "/") i = text.indexOf("\n", i) < 0 ? text.length : text.indexOf("\n", i);
        else if (c === "/" && text[i + 1] === "*") i = text.indexOf("*/", i + 2) < 0 ? text.length : text.indexOf("*/", i + 2) + 2;
        else if (c === '"' || c === "'") quoted(c);
        else if (c === "`") template();
        else if (c === "{") (depth++, i++);
        else if (c === "}") {
          if (depth === 0) return;
          depth--;
          i++;
        } else i++;
      }
    }
    function quoted(q: string): void {
      let s = "";
      for (i++; i < text.length && text[i] !== q && text[i] !== "\n"; i++) s += text[i] === "\\" ? text[++i] : text[i];
      i++;
      out.push(s);
    }
    function template(): void {
      let s = "";
      for (i++; i < text.length && text[i] !== "`"; i++) {
        if (text[i] === "\\") s += text[++i];
        else if (text[i] === "$" && text[i + 1] === "{") {
          out.push(s);
          s = "";
          i += 2;
          code();
        } else s += text[i];
      }
      i++;
      out.push(s);
    }
    while (i < text.length) {
      code();
      i++;
    }
    return out;
  }
  const BANNED: [string, RegExp][] = [
    ["a ticket number", /\bBOS-\d+/],
    ["merge train", /merge train/i],
    ["the leader", /\bthe leader\b/i],
    ["ask Infrastructure", /ask Infrastructure/i],
  ];

  it("no string in app.ts names a ticket number, the merge train, the leader or Infrastructure", () => {
    const found = strings(readFileSync(new URL("app.ts", SRC), "utf8")).flatMap((s) => BANNED.filter(([, re]) => re.test(s)).map(([name]) => `${name}: ${s.slice(0, 120)}`));
    expect(found).toEqual([]);
  });

  it("the check finds each banned word in a string, and ignores comments", () => {
    const text = '// BOS-12 merge train\nconst a = "waits for BOS-323";\nconst b = `the ${x ? "merge train" : `the leader`} isn\'t`;\n/* the leader */\nconst c = \'changes go to the leader\';\nconst d = "ask Infrastructure"; // BOS-1';
    expect(strings(text).filter((s) => BANNED.some(([, re]) => re.test(s)))).toEqual(["waits for BOS-323", "merge train", "the leader", "changes go to the leader", "ask Infrastructure"]);
  });
});
