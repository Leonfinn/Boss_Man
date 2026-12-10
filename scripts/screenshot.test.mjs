// screenshot.mjs --click / --wait-after (BOS-2547). A fake page records the calls, so this needs no browser:
// GitHub's script-test job (node --test scripts/*.test.mjs in ci.yml's check job) installs no Playwright.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { afterLoad, beforeArgs, beforePath, parseArgs, runBefore } from "./screenshot.mjs";

const here = dirname(fileURLToPath(import.meta.url));

// Selectors in `missing` never appear; selectors in `unclickable` appear but the click throws.
function fakePage({ missing = [], unclickable = [] } = {}) {
  const calls = [];
  return {
    calls,
    async waitForSelector(sel, opts) {
      calls.push(["wait", sel, opts.state, opts.timeout]);
      if (missing.includes(sel)) throw new Error(`Timeout ${opts.timeout}ms exceeded.\n=========================== logs`);
    },
    async click(sel) {
      calls.push(["click", sel]);
      if (unclickable.includes(sel)) throw new Error("element is not enabled\nCall log:\n  - waiting for locator");
    },
    keyboard: {
      async press(key) {
        calls.push(["press", key]);
      },
    },
    async screenshot(opts) {
      calls.push(["screenshot", opts.path]);
    },
  };
}

const base = ["--wait", "#page", "--out", "/nonexistent-dir-bos2547/shot.png"];

test("--click is repeatable and kept in order; --wait-after is optional", () => {
  assert.deepEqual(parseArgs(base).clicks, []);
  assert.equal(parseArgs(base).waitAfter, undefined);
  const o = parseArgs([...base, "--click", "#b", "--click", "#a", "--wait-after", ".done"]);
  assert.deepEqual(o.clicks, ["#b", "#a"]);
  assert.equal(o.waitAfter, ".done");
  assert.throws(() => parseArgs([...base, "--click"]), /--click needs a value/);
  assert.throws(() => parseArgs([...base, "--wait-after"]), /--wait-after needs a value/);
});

test("--attach is repeatable, filled into the file input after --wait and before the clicks (BOS-3426)", async () => {
  assert.deepEqual(parseArgs(base).attach, []);
  const o = parseArgs([...base, "--attach", "/a/one.png", "--attach", "/a/two.png", "--click", "#tab"]);
  assert.deepEqual(o.attach, ["/a/one.png", "/a/two.png"]);
  assert.throws(() => parseArgs([...base, "--attach"]), /--attach needs a value/);
  const page = fakePage();
  const files = [];
  page.setInputFiles = async (sel, f) => {
    page.calls.push(["files", sel]);
    files.push(...f);
  };
  await afterLoad(page, o, "U");
  assert.deepEqual(page.calls.map((c) => c[0]), ["wait", "files", "wait", "click"]);
  assert.deepEqual(files, ["/a/one.png", "/a/two.png"]);
  const bad = fakePage();
  bad.setInputFiles = async () => {
    throw new Error("no element\nCall log");
  };
  await assert.rejects(afterLoad(bad, o, "U"), /--attach could not fill a file input at U: no element$/);
});

test("waits for --wait, then waits for and clicks each --click in order, then waits for --wait-after", async () => {
  const page = fakePage();
  const o = parseArgs([...base, "--timeout", "1234", "--click", "#tab", "--click", "#run", "--wait-after", ".result"]);
  await afterLoad(page, o, "http://127.0.0.1:1/#x");
  assert.deepEqual(page.calls, [
    ["wait", "#page", "visible", 1234],
    ["wait", "#tab", "visible", 1234],
    ["click", "#tab"],
    ["wait", "#run", "visible", 1234],
    ["click", "#run"],
    ["wait", ".result", "visible", 1234],
  ]);
});

test("--key is repeatable and pressed in order after the clicks and before --wait-after (BOS-2690)", async () => {
  assert.deepEqual(parseArgs(base).keys, []);
  const page = fakePage();
  const o = parseArgs([...base, "--click", "#tab", "--key", "Tab", "--key", "Control+k", "--wait-after", ".tip"]);
  await afterLoad(page, o, "http://127.0.0.1:1/#x");
  assert.deepEqual(page.calls, [
    ["wait", "#page", "visible", 20000],
    ["wait", "#tab", "visible", 20000],
    ["click", "#tab"],
    ["press", "Tab"],
    ["press", "Control+k"],
    ["wait", ".tip", "visible", 20000],
  ]);
  assert.throws(() => parseArgs([...base, "--key"]), /--key needs a value/);
});

test("a --click selector that never appears fails with one line naming it, keeps OUT.failed.png and clicks nothing after", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bm-shot-test-"));
  try {
    const out = join(dir, "sub", "shot.png");
    const page = fakePage({ missing: ["#run"] });
    const o = parseArgs(["--wait", "#page", "--out", out, "--timeout", "500", "--click", "#tab", "--click", "#run", "--click", "#later"]);
    await assert.rejects(afterLoad(page, o, "http://t/#x"), (e) => {
      assert.equal(e.message, '--click "#run" did not appear within 500 ms at http://t/#x');
      return true;
    });
    assert.deepEqual(page.calls.at(-1), ["screenshot", `${out}.failed.png`]);
    assert.ok(existsSync(join(dir, "sub")), "the out folder is made so the failed shot can be written");
    assert.ok(!page.calls.some((c) => c[1] === "#later"), "no step runs after the failing one");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--wait and --wait-after failures name their selector; the --wait line is unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bm-shot-test-"));
  try {
    const out = join(dir, "shot.png");
    await assert.rejects(afterLoad(fakePage({ missing: ["#page"] }), parseArgs(["--wait", "#page", "--out", out, "--timeout", "500"]), "U"), {
      message: '"#page" did not appear within 500 ms at U',
    });
    await assert.rejects(afterLoad(fakePage({ missing: [".result"] }), parseArgs(["--wait", "#page", "--out", out, "--timeout", "500", "--wait-after", ".result"]), "U"), {
      message: '--wait-after ".result" did not appear within 500 ms at U',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a click that throws becomes one line naming the selector", async () => {
  const o = parseArgs([...base, "--click", "#off"]);
  await assert.rejects(afterLoad(fakePage({ unclickable: ["#off"] }), o, "U"), (e) => {
    assert.equal(e.message, '--click "#off" could not be clicked at U: element is not enabled');
    return true;
  });
});

test("--before: before-<name> beside --out, same options forwarded, --dist/--out replaced, --url refused (BOS-3094)", () => {
  assert.equal(parseArgs([...base, "--before"]).before, true);
  assert.throws(() => parseArgs([...base, "--before", "--url", "http://x/"]), /can't be used with --url/);
  assert.equal(beforePath("/a/b/board.png"), "/a/b/before-board.png");
  assert.deepEqual(beforeArgs(["--before", "--route", "#b", "--api", "f.json", "--out", "/a/s.png", "--click", "#t", "--width", "380"], "/c/dist", "/a/before-s.png"), ["--route", "#b", "--api", "f.json", "--click", "#t", "--width", "380", "--dist", "/c/dist", "--out", "/a/before-s.png"]);
});

function fakeRun(scratch, { failAt } = {}) {
  const calls = [];
  return {
    calls,
    deps: {
      scratch,
      root: "/checkout",
      read: (cmd, args) => (cmd === "git" ? "abc123" : "/store"),
      run: (cmd, args, opts) => {
        calls.push([cmd, ...args]);
        if (cmd === "git" && args[0] === "clone") mkdirSync(args.at(-1), { recursive: true });
        if (failAt && args.includes(failAt)) throw new Error("boom");
      },
    },
  };
}

test("--before clones the checkout shared at origin/main's commit, builds there, shoots and deletes the clone; the checkout gets no git write", () => {
  const scratch = mkdtempSync(join(tmpdir(), "bm-before-test-"));
  try {
    const f = fakeRun(scratch);
    const out = runBefore(parseArgs([...base, "--before", "--api", "f.json"]), [...base, "--before", "--api", "f.json"], f.deps);
    assert.match(out, /before-shot\.png$/);
    const clone = f.calls[0].at(-1);
    assert.deepEqual(f.calls[0].slice(0, 4), ["git", "clone", "--shared", "--no-checkout"]);
    assert.deepEqual(f.calls[1], ["git", "-C", clone, "checkout", "--quiet", "--detach", "abc123"]);
    assert.deepEqual(f.calls[2].slice(0, 5), ["pnpm", "install", "--frozen-lockfile", "--offline", "--store-dir"]);
    assert.equal(f.calls[2][5], "/store");
    assert.deepEqual(f.calls[3], ["pnpm", "--filter", "@boss-man/web", "build"]);
    assert.ok(f.calls[4].includes(join(clone, "apps/web/dist")));
    assert.ok(f.calls.every((c) => !c.includes("/checkout") || (c[0] === "git" && c[1] === "clone")), "only the clone command names the checkout");
    assert.ok(!existsSync(clone), "the clone is deleted after the shot");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("--before deletes the clone when the build fails", () => {
  const scratch = mkdtempSync(join(tmpdir(), "bm-before-test-"));
  try {
    const f = fakeRun(scratch, { failAt: "build" });
    assert.throws(() => runBefore(parseArgs([...base, "--before"]), [...base, "--before"], f.deps), /boom/);
    assert.ok(!existsSync(f.calls[0].at(-1)), "the clone is deleted after a failure");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// BOS-3860: an agent's Write tool can't always put a fixture JSON in its scratch folder, so the ticket page's seeded
// data is checked in under scripts/fixtures (made-up values only) and passed as --api, with nothing written outside the repo.
test("the checked-in ticket-page fixtures are made-up /api maps for the same paths, one per ticket state (BOS-3860)", () => {
  const read = (name) => JSON.parse(readFileSync(join(here, "fixtures", name), "utf8"));
  const review = read("ticket-page-review.json");
  const inProgress = read("ticket-page-in-progress.json");
  assert.deepEqual(Object.keys(inProgress).sort(), Object.keys(review).sort(), "both fixtures answer the same paths");
  for (const key of Object.keys(review)) assert.match(key, /^\/api\//, `${key} is an API path`);
  for (const path of ["/api/tickets/t1", "/api/tickets/t1/messages", "/api/tickets/t1/state-history", "/api/companies/c1/start-block"]) assert.ok(path in review, `${path} is answered`);
  assert.equal(review["/api/tickets/t1"].systemState, "review");
  assert.equal(review["/api/tickets/t1"].waitingOnOwner, true);
  assert.equal(inProgress["/api/tickets/t1"].systemState, "in_progress");
  // Made-up on purpose: no address, token or host in what is checked in.
  const text = readFileSync(join(here, "fixtures", "ticket-page-review.json"), "utf8") + readFileSync(join(here, "fixtures", "ticket-page-in-progress.json"), "utf8");
  assert.doesNotMatch(text, /https?:\/\/|token|secret|password|\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/i);
});

test("--forced-colours is off by default and turns on with the flag (BOS-3800)", () => {
  assert.equal(parseArgs(base).forcedColours, false);
  assert.equal(parseArgs([...base, "--forced-colours"]).forcedColours, true);
});

test("run as a script it still parses options (importing it above did not start a capture)", () => {
  let err = "";
  try {
    execFileSync(process.execPath, [join(here, "screenshot.mjs"), "--click", "#a", "--out", "x.png"], { encoding: "utf8", stdio: "pipe" });
  } catch (e) {
    err = e.stderr;
    assert.equal(e.status, 1);
  }
  assert.match(err, /^screenshot: --wait SELECTOR is required/);
});
