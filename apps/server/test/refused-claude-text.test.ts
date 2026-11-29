// BOS-3002: pin the pure wording helper for a refused Claude token (BOS-2825). It takes no database,
// so this file imports only the service. The owner must be told what Claude said, where to paste a new
// token, and that this is a dead login rather than a usage limit to wait out.
import { describe, expect, it } from "vitest";
import { CLAUDE_TOKEN_PLACE, REFUSED_CLAUDE } from "../src/services/loop-guards.js";

const what = "Engineer has hit the same failure 3 times in 2 hours on \"Add rate limiting\". Last output: 401 unauthorized";

describe("REFUSED_CLAUDE", () => {
  it("puts the given what last, after a blank line", () => {
    expect(REFUSED_CLAUDE(what).endsWith(`\n\n${what}`)).toBe(true);
  });

  it("keeps the whole what verbatim, even when it spans lines", () => {
    const multi = `${what}\nand a second line "with quotes"`;
    expect(REFUSED_CLAUDE(multi).endsWith(`\n\n${multi}`)).toBe(true);
  });

  it("names where the new token goes and the command that prints it", () => {
    const text = REFUSED_CLAUDE(what);
    expect(text).toContain(CLAUDE_TOKEN_PLACE);
    expect(text).toContain("claude setup-token");
  });

  it("says it is not a usage limit and that waiting will not clear it", () => {
    const text = REFUSED_CLAUDE(what).toLowerCase();
    expect(text).toContain("isn't a usage limit");
    expect(text).toContain("waiting won't clear it");
  });

  it("says the card closes by itself once a run on the account works again", () => {
    expect(REFUSED_CLAUDE(what)).toContain("closes by itself once a run on the account works again");
  });
});
