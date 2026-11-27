// BOS-2890: the "This host" facts block is kept in ONE piece by scripts/sync-host-report-facts.mjs. The real files
// must agree (tests/host-report.test.sh asks for --check), and this checks the tool itself: it finds the block, and it
// refuses a file whose markers are missing rather than copying something wrong.
import { test } from "node:test";
import assert from "node:assert/strict";
import { factsBlock } from "./sync-host-report-facts.mjs";

const sample = "# a note\n# BOS-419 (DR-008, DR-023, DR-024): more allowlisted host facts, as a JSON fragment\nf() { echo hi; }\n# DEPLOYER_FACTS_END (BOS-2890): copied to the reporter\n# after\n";

test("the block runs from the BOS-419 note to the DEPLOYER_FACTS_END line, both included", () => {
  assert.equal(
    factsBlock(sample, "x.sh"),
    "# BOS-419 (DR-008, DR-023, DR-024): more allowlisted host facts, as a JSON fragment\nf() { echo hi; }\n# DEPLOYER_FACTS_END (BOS-2890): copied to the reporter",
  );
});

test("the same block is the same text whatever surrounds it, so a test can compare two files' blocks", () => {
  const other = `${sample}\nmore things\n`;
  assert.equal(factsBlock(other, "y.sh"), factsBlock(sample, "x.sh"));
});

test("a file with no start note, no end line, or the end before the start is refused, naming the file", () => {
  assert.throws(() => factsBlock("# nothing here\n", "no-start.sh"), /no-start\.sh/);
  assert.throws(() => factsBlock("# BOS-419 (DR-008, DR-023, DR-024): more allowlisted host facts\nf() {\n", "no-end.sh"), /no-end\.sh/);
  assert.throws(() => factsBlock("# DEPLOYER_FACTS_END x\n# BOS-419 (DR-008, DR-023, DR-024): more allowlisted host facts\n", "backwards.sh"), /backwards\.sh/);
});
