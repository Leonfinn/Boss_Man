// BOS-3060 (row 92 of the untested-helpers page): the pure `ticketTitle` helper in secret-scan.ts.
// The title is "Secret scan: <kind> in <cleanPath(file)>": a control character or a backtick in the
// file name becomes "?", and the finished title is at most 200 characters.
import { describe, expect, it } from "vitest";
import type { SecretScanFinding } from "@boss-man/shared";
import { cleanPath, ticketTitle } from "../src/services/secret-scan.js";

const finding = (file: string, kind = "private-key"): SecretScanFinding => ({
  kind,
  file,
  line: 1,
  commit: null,
  fingerprint: null,
  length: null,
});

const prefix = (kind = "private-key") => `Secret scan: ${kind} in `;

describe("ticketTitle", () => {
  it("reads \"Secret scan: <kind> in <file>\" for an ordinary file name", () => {
    expect(ticketTitle(finding("docs/guide.md", "tailscale-key"))).toBe("Secret scan: tailscale-key in docs/guide.md");
    expect(ticketTitle(finding("test/a.test.ts"))).toBe("Secret scan: private-key in test/a.test.ts");
  });

  it("uses the file name cleaned, so a backtick in it becomes \"?\"", () => {
    expect(ticketTitle(finding("docs/`odd`.md"))).toBe("Secret scan: private-key in docs/?odd?.md");
  });

  it("turns control characters in the file name into \"?\"", () => {
    expect(ticketTitle(finding("a\nb"))).toBe("Secret scan: private-key in a?b");
    expect(ticketTitle(finding("a\tb"))).toBe("Secret scan: private-key in a?b");
    expect(ticketTitle(finding("a\u0000b"))).toBe("Secret scan: private-key in a?b");
    expect(ticketTitle(finding("a\u007fb"))).toBe("Secret scan: private-key in a?b");
    expect(ticketTitle(finding("a`b\nc"))).toBe("Secret scan: private-key in a?b?c");
  });

  it("matches cleanPath for the file portion of the title", () => {
    const file = "docs/we`ird\nname.md";
    expect(ticketTitle(finding(file))).toBe(prefix() + cleanPath(file));
  });

  it("keeps the title to 200 characters when the file name is long", () => {
    const file = "x".repeat(190);
    const title = ticketTitle(finding(file));
    expect(title.length).toBe(200);
    expect(title).toBe((prefix() + file).slice(0, 200));
    expect(title.startsWith(prefix())).toBe(true);
  });

  it("keeps the title to 200 characters even for a very long file name", () => {
    const file = "a/very/deep/".repeat(1_000) + "secret.txt";
    const title = ticketTitle(finding(file));
    expect(title.length).toBe(200);
    expect(title).toBe(`${prefix()}${cleanPath(file)}`.slice(0, 200));
  });

  it("leaves a title of exactly 200 characters whole", () => {
    const room = 200 - prefix().length;
    const title = ticketTitle(finding("y".repeat(room)));
    expect(title.length).toBe(200);
    expect(title).toBe(prefix() + "y".repeat(room));
  });

  it("leaves a title shorter than 200 characters whole", () => {
    const room = 200 - prefix().length - 1;
    const title = ticketTitle(finding("z".repeat(room)));
    expect(title.length).toBe(199);
    expect(title).toBe(prefix() + "z".repeat(room));
  });
});
