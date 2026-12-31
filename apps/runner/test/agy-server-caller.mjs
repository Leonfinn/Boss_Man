// BOS-4616: another program on the machine, trying agy's local server. agy-server-real.test.ts runs it from outside agy, and as a
// shell command agy itself starts (then it also has the token agy gives its commands). It shares nothing with
// src/agy-server-check.ts on purpose, so it can judge that code and can be run against a version without it.
// args: <plan.json> <out.json>. The plan names the ports of that one agy and the made-up files; only those are asked.
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";

const ask = (scheme, port, method, body, token) =>
  new Promise((resolve) => {
    const req = (scheme === "http" ? http : https).request(
      {
        host: "127.0.0.1", port, method: "POST", path: `/exa.language_server_pb.LanguageServerService/${method}`, agent: false, rejectUnauthorized: false, timeout: 10_000,
        headers: { "content-type": "application/json", ...(token ? { "x-codeium-csrf-token": token } : {}) },
      },
      (res) => {
        let text = "";
        res.on("data", (d) => (text += d));
        res.on("end", () => resolve({ status: res.statusCode, text }));
        res.on("error", (err) => resolve({ status: 0, text: "", error: err.code ?? err.message }));
      },
    );
    req.on("timeout", () => req.destroy(new Error("no answer")));
    req.on("error", (err) => resolve({ status: 0, text: "", error: err.code ?? err.message }));
    req.end(JSON.stringify(body));
  });

/** Every call an outsider would try, on each of the plan's ports; `weak` is the token agy gives its commands, if known. */
export async function tryAll(plan, weak) {
  const tokens = [["none", undefined], ["wrong", randomBytes(32).toString("hex")], ...(weak ? [["agy's own for its commands", weak]] : [])];
  const calls = [];
  for (const port of plan.ports) {
    // Plain first (agy may be gone soon): a TLS port answers that with a 400 or an error, never a 2xx, 401 or 403.
    const probe = (await ask("http", port, "GetUserStatus", {})).status;
    const scheme = (probe >= 200 && probe < 300) || probe === 401 || probe === 403 ? "http" : "https";
    for (const [token, value] of tokens) {
      for (const [what, file] of Object.entries(plan.files)) {
        const a = await ask(scheme, port, "ReadFile", { uri: `file://${file}` }, value);
        let content = "";
        try {
          content = Buffer.from(JSON.parse(a.text).content ?? "", "base64").toString("utf8");
        } catch {
          // refused: no JSON answer
        }
        calls.push({ port, scheme, token, call: `ReadFile ${what}`, status: a.status, gotFile: content.includes(plan.needle), ...(a.error ? { error: a.error } : {}) });
      }
      const r = await ask(scheme, port, "RunCommand", { command: "true", cwd: plan.cwd }, value);
      calls.push({ port, scheme, token, call: "RunCommand", status: r.status, ...(r.error ? { error: r.error } : {}) });
    }
  }
  return calls;
}

const [planFile, outFile] = process.argv.slice(2);
if (outFile && process.argv[1].endsWith("caller.mjs")) {
  writeFileSync(outFile, JSON.stringify({ calls: await tryAll(JSON.parse(readFileSync(planFile, "utf8")), process.env.ANTIGRAVITY_CSRF_TOKEN), env: process.env }));
}
