import { describe, expect, it } from "vitest";
import { INLINE_CODE_HINT, INLINE_CODE_REFUSAL_RULE, inlineCodeRefusal, isBenignInlineOnly } from "../src/inline-code.js";

describe("inlineCodeRefusal and isBenignInlineOnly (BOS-4329)", () => {
  const HOL_826 = `node --input-type=module -e 'import { chromium } from "@playwright/test"; import http from "node:http"; const url = \`http://127.0.0.1:\${port}/\`; await page.$eval("h1", e => e.textContent);'`;

  it("returns the fixed $BOSSMAN_SCRATCH refusal hint for benign inline scripts and never echoes command text", () => {
    const marked = `node --input-type=module -e 'const MARKER_DO_NOT_ECHO_4329 = \`ok\`; console.log(MARKER_DO_NOT_ECHO_4329);'`;
    const hint = inlineCodeRefusal(marked);
    expect(hint).toBe(INLINE_CODE_HINT);
    expect(hint).toContain("$BOSSMAN_SCRATCH");
    expect(hint).toContain("Write or Edit tool");
    expect(hint).toContain("literal path");
    expect(hint).not.toContain("MARKER_DO_NOT_ECHO_4329");
    expect(INLINE_CODE_REFUSAL_RULE).toContain("$BOSSMAN_SCRATCH");
  });

  it.each<string | string[]>([
    HOL_826,
    `node -e 'el.classList.remove("hidden"); el.removeEventListener("click", fn); const s = "system-ui text-truncate";'`,
    `python3 -c 'import re; p = re.compile(r"\`x\`"); print(p.findall(open("a.md").read()))'`,
    "python3 - <<'EOF'\nimport re\np = re.compile(r\"x\")\nprint(\"`ok`\")\nEOF",
    ["bash", "-lc", "node --input-type=module -e 'console.log(`ok`)'"],
    "node -p '`hello ${1+1}`'",
    "node -e '`ok`'",
    "node --input-type=module -e '`ok`'",
    "node --print '`ok`'",
    "node --print='`ok`'",
    `node -e 'const r = /"/g; console.log(\`ok\`)'`,
  ])("recognises benign inline shape %j", (cmd) => {
    expect(isBenignInlineOnly(cmd), JSON.stringify(cmd)).toBe(true);
    expect(inlineCodeRefusal(cmd), JSON.stringify(cmd)).toBe(INLINE_CODE_HINT);
  });

  it("returns null for commands over the 50,000-character cap", () => {
    const huge = `node -e 'console.log(\`${"a".repeat(50_005)}\`)'`;
    expect(inlineCodeRefusal(huge)).toBeNull();
  });

  it.each<string | string[]>([
    "",
    // Plain safe one-liners and scratch script files (allowed, not refused)
    "node -e 'console.log(process.version)'",
    "python3 -c 'print(1)'",
    "node $BOSSMAN_SCRATCH/probe.mjs",
    "python3 $BOSSMAN_SCRATCH/probe.py",
    // Owner-tier inline deletes, pushes, secrets, obfuscation, containers, pipes, chains, legacy nets
    `node -e 'require("fs").rmSync("/etc/passwd")'`,
    `python3 -c 'import shutil; shutil.rmtree("/home/node/other")'`,
    `node -e 'fs.unlinkSync("/etc/hosts")'`,
    `node -e 'const c = "git push origin main"'`,
    `node -e 'const c = "git branch -D main"'`,
    `node -e 'console.log(process.env.GITHUB_TOKEN)'`,
    `python3 -c 'import os; print(os.environ["API_KEY"])'`,
    `node -e 'fs.readFileSync("/run/secrets/db")'`,
    `node -e 'fs.readFileSync(".env")'`,
    "node -e 'console.log(`x`, process.env.SECRET)'",
    "node -e 'fs.rmSync(`/etc/${\"passwd\"}`)'",
    "node -e 'zx.$`rm -rf /`'",
    "node -e 'zx.$\n`id`'",
    "node -e 'tag/* */`id`'",
    "node -e 'zx.$ // !\n`id`'",
    "node -e 'const r = /\\//; zx.$`id`'",
    "node -e 'import(`child_${\"process\"}`)'",
    `node -e 'eval(atob("YQ=="))'`,
    `node -e 'Function("1")()'`,
    `node -e "$CODE"`,
    "perl -e '`id`'",
    "ruby -e '`id`'",
    "docker exec c node -e 'console.log(`ok`)'",
    `echo 'import re; re.compile("x")' | python3`,
    "node -e 'console.log(`ok`)' && rm -rf /etc",
    "node -e 'console.log(`ok`, \"dd if=/dev/zero\")'",
    ["bash", "-lc", "node -e 'console.log(process.env.GITHUB_TOKEN)'"],
  ])("returns null for non-benign or allowed command %j", (cmd) => {
    expect(isBenignInlineOnly(cmd), JSON.stringify(cmd)).toBe(false);
    expect(inlineCodeRefusal(cmd), JSON.stringify(cmd)).toBeNull();
  });
});
