// BOS-4180: one list of the shapes a secret takes in a server log line. A change to the redactor adds its shape here, and the second
// test keeps it at least as strict as the BOS-4025 patterns it replaced.
import { describe, expect, test } from "vitest";
import { redactEvidence } from "../src/redact.js";

/** A made-up secret. The parts that follow it in some cases (`TAIL`) are secret too. */
const S = "hunterSecret2";
const TAIL = "tailPart9";

const HIDDEN: Array<[string, string]> = [
  // Bare values
  ["key=value", `password=${S}`],
  ["key: value", `api_key: ${S}`],
  ["a longer key", `SMTP_PASSWORD_FILE_BODY=${S}`],
  ["a key and a space", `token ${S}`],
  ["a tab", `token:\t${S}`],
  ["an arrow", `password => ${S}`],
  ["a value with a single quote inside", `password=ab'${S}`],
  ["a value with a double quote inside", `password=ab"${S}`],
  ["Bearer", `Bearer ${S}`],
  ["Authorization: Bearer", `Authorization: Bearer ${S}`],
  ["Authorization: Basic", `Authorization: Basic ${S}`],
  ["Authorization with the token alone", `Authorization: ${S}`],
  ["a bearer token under a token key", `token: Bearer ${S}`],
  ["Bearer right after another secret", `token=abc;bearer ${S}`],
  ["a second key glued to the first value", `token=abc;password= ${S}`],
  // Quoted values
  ["key=\"value\"", `password="${S}"`],
  ["key='value'", `API_KEY='${S}'`],
  ["key: \"value\"", `password: "${S}"`],
  ["a quoted value with a space", `password="ab ${S}"`],
  ["a quoted value and more of the word", `password='ab'${S}`],
  ["a quoted value with no closing quote", `password="ab ${S}`],
  ["a quoted value on the next line", `password:\n    "${S}"`],
  ["Authorization: Bearer \"value\"", `Authorization: Bearer "${S}"`],
  ["Authorization: \"Bearer value\"", `Authorization: "Bearer ${S}"`],
  // Printed objects
  ["a printed object", `{ token: '${S}' }`],
  ["a printed object, no spaces", `{password:'${S}'}`],
  ["a printed object, tight brace", `{password: '${S}'}`],
  ["a printed object with more keys", `{ user: 'bob', password: '${S}', port: 5432 }`],
  // JSON
  ["JSON", `{"password":"${S}"}`],
  ["JSON with spaces", `{"password" : "a ${S}"}`],
  ["JSON, one of several keys", `{"level":"info","access_token":"${S}","port":1}`],
  ["JSON with an escaped quote in the value", `{"password":"a\\"${S}"}`],
  ["JSON with an escaped backslash at the end", `{"password":"${S}\\\\","port":1}`],
  ["JSON cut before the closing quote", `{"password": "ab ${S}`],
  ["JSON after a word that names a secret", `bad token {"password": "ab ${S}"}`],
  ["JSON with a bare value", `{"password":${S}}`],
  ["JSON with a list", `{"tokens":["abc","${S}"]}`],
  ["JSON with an object", `{"credentials":{"password":"${S}"}}`],
  ["escaped JSON", `{"body":"{\\"password\\":\\"${S}\\"}"}`],
  ["escaped JSON with an escaped quote in the value", `{"body":"{\\"password\\":\\"a\\\\\\"${S}\\"}"}`],
  ["escaped JSON, spaced", `{\\"password\\": \\"ab ${S}\\"}`],
  ["single-quoted keys", `{'passwd': '${S}'}`],
  ["a Ruby or PHP map", `{"api_key" => "${S}"}`],
  // URLs
  ["an https URL", `https://u:${S}@example.com/a`],
  ["an https URL with a quote in the password", `https://u:a'${S}@example.com/a`],
  ["a database URL", `DATABASE_URL=postgres://u:${S}@db:5432/x`],
  ["a database URL with a quote in the password", `postgres://u:pa'${S}@db/x`],
  ["a database URL with an @ in the password", `postgres://u:pa@${S}@db/x`],
  ["a URL with no user name", `redis://:${S}@cache.example.com:6379/0`],
  // Known token shapes on their own
  ["an ntfy token", ["tk", `${S.toLowerCase()}abcdefghijklmnop`].join("_")],
  ["a GitHub token", ["ghp", S].join("_")],
];

/** main's patterns before this ticket (BOS-4025), kept here only to compare with. */
const bos4025 = (text: string) =>
  text
    .replace(/(authorization[=: ]+)(bearer|basic)[ ]+[^ \r\n]+/gi, "$1[redacted]")
    .replace(/(bearer[ ]+)[^ \r\n]+/gi, "$1[redacted]")
    .replace(/((?:token|secret|password|passwd|api[_-]?key|authorization|bearer|credential)[A-Za-z0-9_-]*[=: ]+)[^ \r\n]+/gi, "$1[redacted]")
    .replace(/(?:tk_[a-z0-9]{29}|ghp_|github_pat_|sk-|xox[bp]-)[A-Za-z0-9_-]*/g, "[redacted]")
    .replace(/(https?:\/\/)[^/@ \r\n]+@/g, "$1[redacted]@");

describe("BOS-4180: secrets in the evidence log", () => {
  test.each(HIDDEN)("hides %s", (_name, line) => {
    const out = redactEvidence(`before ${line}\nafter`);
    expect(out.toLowerCase()).not.toContain(S.toLowerCase());
    expect(out).toContain("[redacted]");
    // The lines around it stay readable.
    expect(out.startsWith("before ")).toBe(true);
    expect(out.endsWith("\nafter")).toBe(true);
  });

  test("keeps what is not a secret, and the shape of the line around one", () => {
    expect(redactEvidence("GET /api/ready 200 in 4 ms\nhttps://example.com/a?b=c")).toBe("GET /api/ready 200 in 4 ms\nhttps://example.com/a?b=c");
    expect(redactEvidence(`{"level":"info","password":"a\\"${TAIL}","port":5432}`)).toBe('{"level":"info","password":"[redacted]","port":5432}');
    expect(redactEvidence(`{ user: 'bob', password: '${S}', port: 5432 }`)).toBe("{ user: 'bob', password: '[redacted]' port: 5432 }");
    expect(redactEvidence(`postgres://u:a'${TAIL}@db:5432/x`)).toBe("postgres://[redacted]@db:5432/x");
  });

  test("reads a very long run of secret words once, so evidence never holds recovery up, and still hides the value after it", () => {
    // 40 log lines of 16 KB is the most the watchman reads. Reading the run again from every word in it takes over 10 s on a fast
    // machine at this length; reading it once takes milliseconds, so the limit leaves a slow machine plenty of room.
    const LIMIT_MS = 4_000;
    const run = "token".repeat(60_000);
    const startedAt = performance.now();
    const out = redactEvidence(`${run}\n${run}=${S}\nafter`);
    const took = performance.now() - startedAt;
    // Compared here, not by the matcher: a failure would print 600 KB.
    expect(out === `${run}\n${run}=[redacted]\nafter`).toBe(true);
    expect(took).toBeLessThan(LIMIT_MS);
  });

  test("hides everything the BOS-4025 patterns hid, over 20,000 mixed lines", () => {
    // A fixed seed: the same lines on every run and every machine.
    let seed = 4180;
    const next = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * n);
    };
    const parts = [
      "password", "token", "API_KEY", "Authorization", "bearer", "Bearer ", "basic ", "credential", "secret_id", "=", ":", ": ", " ", "  ",
      '"', "'", '\\"', "\\", "{", "}", "[", "]", ",", ";", ">", "\t", "\n", "https://", "http://u:", "@", "@host/", "/", "sk-", "x", "user",
    ];
    let compared = 0;
    for (let i = 0; i < 20_000; i += 1) {
      let line = "";
      const marks: string[] = [];
      const count = 3 + next(12);
      for (let k = 0; k < count; k += 1) {
        if (next(4) === 0) {
          const mark = `Zq${marks.length}Zq`;
          marks.push(mark);
          line += mark;
        } else {
          line += parts[next(parts.length)]!;
        }
      }
      const old = bos4025(line);
      const now = redactEvidence(line);
      for (const mark of marks) {
        if (old.includes(mark)) continue;
        compared += 1;
        expect(now.includes(mark), `${JSON.stringify(line)} left ${mark} readable: ${JSON.stringify(now)}`).toBe(false);
      }
    }
    expect(compared).toBeGreaterThan(5_000);
  });
});
