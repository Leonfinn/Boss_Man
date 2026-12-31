import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { scanShellText } from "./check-pipefail-pipe.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const guard = path.join(here, "check-pipefail-pipe.mjs");

test("refuses printf/echo/tail/sed/cat/awk piped into grep -q under pipefail", () => {
  const bad = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "printf '%s\\n' \"$inst\" | grep -qx '          - arch: amd64' || fail missing",
    "echo \"$out\" | grep -q 'ok' || fail missing",
    "tail -n 1 \"$f\" | grep -qF 'done' || fail missing",
    "sed -n '1,10p' \"$f\" | grep --quiet 'match' || fail missing",
    "cat \"$f\" | awk '{print $1}' | grep -Eq 'foo|bar' || fail missing",
    "grep 'a' \"$f\" | grep -v 'b' | grep -q 'c' || fail missing",
    "printf '%s\\n' \"$text\" |",
    "  grep -q 'split-line'",
  ].join("\n");
  const hits = scanShellText(bad);
  assert.deepEqual(
    hits.map((h) => [h.line, h.rule]),
    [
      [3, "pipe-grep-q"],
      [4, "pipe-grep-q"],
      [5, "pipe-grep-q"],
      [6, "pipe-grep-q"],
      [7, "pipe-grep-q"],
      [8, "pipe-grep-q"],
      [10, "pipe-grep-q"],
    ],
  );
});

test("refuses pipes into head and grep -m under pipefail (including inside $(...))", () => {
  const bad = [
    "#!/usr/bin/env bash",
    "set -uo pipefail",
    "line=\"$(grep -n 'foo' \"$f\" | head -n 1 | cut -d: -f1)\"",
    "first=\"$(find \"$d\" -type f | head -1)\"",
    "m=$(tail -n +2 \"$f\" | grep -n -m1 -- \"$pat\" | cut -d: -f1)",
  ].join("\n");
  const hits = scanShellText(bad);
  assert.deepEqual(
    hits.map((h) => [h.line, h.rule]),
    [
      [3, "pipe-head"],
      [4, "pipe-head"],
      [5, "pipe-grep-m"],
    ],
  );
});

test("allows safe forms, non-pipefail scripts, comments, heredocs and explicit opt-out", () => {
  const safe = [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "grep -qx '          - arch: amd64' <<<\"$inst\" || fail missing",
    "printf '%s\\n' \"$inst\" | grep -x '          - arch: amd64' >/dev/null || fail missing",
    "tail -n 1 \"$f\" | grep 'done' > /dev/null || fail missing",
    "grep -q 'ok' \"$f\" || grep -q 'also ok' \"$f\"",
    "line=\"$(grep -n -m 1 'foo' \"$f\" | cut -d: -f1)\"",
    "first=\"$(find \"$d\" -type f -print -quit)\"",
    "first=\"$(sed -n 's/a/b/p' \"$f\" | awk 'NR==1')\"",
    "# comment mentioning printf '%s\\n' \"$x\" | grep -q foo",
    "echo 'printf x | grep -q y'",
    "cat >\"$t/fixture\" <<'EOF'",
    "printf '%s\\n' \"$x\" | grep -q 'inside heredoc'",
    "curl -fsSL https://example.test | head -n 1",
    "EOF",
    "printf '%s\\n' \"$x\" | grep -q 'explicitly allowed' # pipefail-pipe-ok: test opt-out",
  ].join("\n");
  assert.deepEqual(scanShellText(safe), []);

  const noPipefail = [
    "#!/usr/bin/env bash",
    "set -eu",
    "printf '%s\\n' \"$x\" | grep -q 'foo'",
    "find \"$d\" | head -n 1",
  ].join("\n");
  assert.deepEqual(scanShellText(noPipefail), []);
});

test("CLI refuses a shell test with pipefail + pipe into grep -q with safe-form guidance, and passes safe forms", () => {
  const root = mkdtempSync(path.join(tmpdir(), "pipefail-pipe-"));
  try {
    mkdirSync(path.join(root, "scripts"), { recursive: true });
    writeFileSync(
      path.join(root, "scripts", "bad.test.sh"),
      "#!/usr/bin/env bash\nset -euo pipefail\nprintf '%s\\n' \"$text\" | grep -qx 'arch: amd64'\n",
    );
    let err = "";
    let status = 0;
    try {
      execFileSync(process.execPath, [guard, "--root", root], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      status = e.status ?? 1;
      err = String(e.stderr ?? "");
    }
    assert.equal(status, 1, "bad test file must exit 1");
    assert.match(err, /bad\.test\.sh:3 \[pipe-grep-q\]/);
    assert.match(err, /<<<"\$var"/);
    assert.match(err, />\/dev\/null/);

    // Replace with the two safe forms: the guard must pass.
    writeFileSync(
      path.join(root, "scripts", "bad.test.sh"),
      [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        "grep -qx 'arch: amd64' <<<\"$text\"",
        "printf '%s\\n' \"$text\" | grep -x 'arch: amd64' >/dev/null",
        "",
      ].join("\n"),
    );
    const out = execFileSync(process.execPath, [guard, "--root", root], { encoding: "utf8" });
    assert.match(out, /check-pipefail-pipe: ok \(1 shell tests\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
