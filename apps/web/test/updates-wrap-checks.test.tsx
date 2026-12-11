import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { wrapUpBannerText } from "../src/pages/settings/updates";

// BOS-4091: on 10 Dec the banner said "Waiting for 1 run" for 23 minutes after the last run had ended, while a merge check on
// the runner held the swap. The wrap-up banner now gets the running checks' tickets from the server's list and names them.
const since = "2026-12-10T09:13:00.000Z";
const tie = { since, runner: { queuedAt: since, stage: "swapping" as const } };
const text = (m: Parameters<typeof wrapUpBannerText>[0]) => renderToStaticMarkup(<>{wrapUpBannerText(m)}</>);

describe("the wrap-up banner names the checks the runner update waits for (BOS-4091)", () => {
  it("only a check left: says check, with its ticket, and no run", () => {
    const t = text({ runs: 0, checks: 1, checksList: [{ ticket: "BOS-4073" }], wrapSince: since, wrapTie: tie });
    expect(t).toContain("Waiting for 1 check (BOS-4073) to finish.");
    expect(t).not.toMatch(/\d+ runs? /);
  });

  it("runs and checks both going: both counts", () => {
    const t = text({ runs: 2, checks: 1, checksList: [{ ticket: "BOS-4073" }], wrapSince: since, wrapTie: tie });
    expect(t).toContain("Waiting for 2 runs and 1 check (BOS-4073) to finish.");
  });

  it("an older server sends no list: the count stands alone", () => {
    expect(text({ runs: 0, checks: 1, wrapSince: since, wrapTie: tie })).toContain("Waiting for 1 check to finish.");
  });
});
