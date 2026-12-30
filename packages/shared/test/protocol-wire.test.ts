// BOS-1615: pin the runner ↔ server wire helpers in packages/shared/src/protocol.ts.
// There is no protocol test file: only protocol-mcp-required.test.ts pins one schema, so the
// platform fingerprint, the toolchain wording and the id/ref/limit validators had no direct test.
import { describe, expect, it } from "vitest";
import {
  CheckLimits,
  CommitId,
  DEPLOY_REF,
  FENCE_DENIED_PATTERN,
  OriginRef,
  PlatformReport,
  Toolchain,
  ciBranchFor,
  hostKey,
  platformFingerprint,
  sameMachine,
  toolCompareVersion,
  toolchainDifferences,
  toolchainMissing,
} from "../src/protocol.js";

describe("platformFingerprint", () => {
  it("is null while the runner has not reported a platform", () => {
    expect(platformFingerprint(null)).toBeNull();
    expect(platformFingerprint(undefined)).toBeNull();
  });

  it("joins kernel, docker version and OS type in that order", () => {
    expect(platformFingerprint({ kernel: "6.8.0", dockerVersion: "27.0.1", osType: "linux" })).toBe("6.8.0|docker 27.0.1|linux");
  });

  it("still makes a fingerprint from empty fields, so an empty report is not 'no report'", () => {
    expect(platformFingerprint({ kernel: "", dockerVersion: "", osType: "" })).toBe("|docker |");
  });
});

describe("hostKey and sameMachine (BOS-5083)", () => {
  const ID_A = "a".repeat(32);
  const ID_B = "b".repeat(32);
  const hostA1 = { kernel: "6.1.0-test", dockerVersion: "27.0.1", osType: "linux", hostId: ID_A };
  const hostA2 = { kernel: "6.8.12-new", dockerVersion: "29.10.2", osType: "linux", hostId: ID_A };
  const hostB1 = { kernel: "6.1.0-test", dockerVersion: "27.0.1", osType: "linux", hostId: ID_B };
  const noId1 = { kernel: "6.1.0-test", dockerVersion: "27.0.1", osType: "linux" };
  const noId2 = { kernel: "6.8.12-new", dockerVersion: "27.0.1", osType: "linux" };

  it("PlatformReport validates optional 32-hex hostId", () => {
    expect(PlatformReport.safeParse(hostA1).success).toBe(true);
    expect(PlatformReport.safeParse(noId1).success).toBe(true);
    for (const bad of ["", "abc", "A".repeat(32), "g".repeat(32), "a".repeat(31), "a".repeat(33)]) {
      expect(PlatformReport.safeParse({ ...noId1, hostId: bad }).success, bad).toBe(false);
    }
  });

  it("hostKey pairs valid hostId with non-empty osType, else null", () => {
    expect(hostKey(hostA1)).toBe(`${ID_A}|linux`);
    expect(hostKey(noId1)).toBeNull();
    expect(hostKey({ ...hostA1, osType: "  " })).toBeNull();
    expect(hostKey({ ...noId1, hostId: "not-hex" } as never)).toBeNull();
    expect(hostKey(null)).toBeNull();
  });

  it("empty pins never match anything", () => {
    expect(sameMachine(null, null, null)).toBe(false);
    expect(sameMachine(null, null, undefined)).toBe(false);
    expect(sameMachine(null, null, hostA1)).toBe(false);
    expect(sameMachine("", "", hostA1)).toBe(false);
    expect(sameMachine(`${ID_A}|linux`, platformFingerprint(hostA1), null)).toBe(false);
  });

  it("matches the same hostKey across routine kernel and Docker updates", () => {
    expect(sameMachine(`${ID_A}|linux`, platformFingerprint(hostA1), hostA2)).toBe(true);
  });

  it("never falls through to fingerprint when two machines have different hostIds and identical versions", () => {
    expect(sameMachine(`${ID_A}|linux`, platformFingerprint(hostA1), hostB1)).toBe(false);
    expect(sameMachine(`${ID_A}|linux`, platformFingerprint(hostA1), { ...hostA1, osType: "windows" })).toBe(false);
  });

  it("falls back fail-closed to exact fingerprint when hostId is absent on either side", () => {
    // Legacy choice without hostId: exact version matches, changed kernel/Docker does not.
    expect(sameMachine(null, platformFingerprint(noId1), hostA1)).toBe(true);
    expect(sameMachine(null, platformFingerprint(noId1), hostA2)).toBe(false);
    // Runner without hostId against a hostId-pinned choice: exact version matches, changed kernel does not.
    expect(sameMachine(`${ID_A}|linux`, platformFingerprint(hostA1), noId1)).toBe(true);
    expect(sameMachine(`${ID_A}|linux`, platformFingerprint(hostA1), noId2)).toBe(false);
    // Saved hostId with no fingerprint fails closed when runner omits hostId.
    expect(sameMachine(`${ID_A}|linux`, null, noId1)).toBe(false);
  });
});

describe("toolchainMissing (one-way tools)", () => {
  it("names a playwright the runner has and the worker lacks, with both versions", () => {
    expect(toolchainMissing({ node: "22" }, { node: "22", playwright: "1.64.1" })).toEqual(["playwright missing here, 1.64.1 on your runner"]);
  });

  it("is empty when the worker has it too", () => {
    expect(toolchainMissing({ playwright: "1.64.1" }, { playwright: "1.64.1" })).toEqual([]);
  });

  it("is empty when the runner lacks it or neither side has it", () => {
    expect(toolchainMissing({}, {})).toEqual([]);
    expect(toolchainMissing({}, { node: "22" })).toEqual([]);
  });

  it("does not compare tools the worker has extra", () => {
    expect(toolchainMissing({ node: "22", playwright: "1.64.1" }, { node: "22" })).toEqual([]);
  });

  it("only names tools in the one-way list, not every missing tool", () => {
    expect(toolchainMissing({}, { node: "22", git: "2.39" })).toEqual([]);
  });
});

describe("toolchainDifferences (compared tools)", () => {
  it("is empty when the tool versions agree", () => {
    expect(toolchainDifferences({ node: "22.11", git: "2.39" }, { node: "22.11", git: "2.39" })).toEqual([]);
  });

  it("matches Node across compatible minor/patch versions of the same major, and names a differing major or other tool (BOS-4073)", () => {
    expect(toolCompareVersion("node", "22.23.0")).toBe("22");
    expect(toolCompareVersion("node", "22.24.0")).toBe("22");
    expect(toolCompareVersion("pnpm", "10.28.0")).toBe("10.28.0");
    expect(toolchainDifferences({ node: "22.23.0" }, { node: "22.24.0" })).toEqual([]);
    expect(toolchainDifferences({ node: "20.19.0" }, { node: "22.24.0" })).toEqual(["node 20.19.0 here, 22.24.0 on your runner"]);
    expect(toolchainDifferences({ pnpm: "10.27.0" }, { pnpm: "10.28.0" })).toEqual(["pnpm 10.27.0 here, 10.28.0 on your runner"]);
  });

  it("reports a tool missing on either side", () => {
    expect(toolchainDifferences({}, { git: "2.39" })).toEqual(["git missing here, 2.39 on your runner"]);
    expect(toolchainDifferences({ git: "2.39" }, {})).toEqual(["git 2.39 here, missing on your runner"]);
  });

  it("leaves out chromium, which is shown but never compared", () => {
    expect(toolchainDifferences({ chromium: "120" }, { chromium: "131" })).toEqual([]);
  });

  it("leaves out playwright, which is compared one way by toolchainMissing", () => {
    expect(toolchainDifferences({}, { playwright: "1.64.1" })).toEqual([]);
  });

  it("sorts the wording by tool name whatever order the records are in", () => {
    expect(toolchainDifferences({ zstd: "1", git: "2" }, { zstd: "9", git: "2" })).toEqual(["zstd 1 here, 9 on your runner"]);
    expect(toolchainDifferences({ zstd: "1", git: "3" }, { zstd: "9", git: "2" })).toEqual([
      "git 3 here, 2 on your runner",
      "zstd 1 here, 9 on your runner",
    ]);
  });
});

describe("CommitId", () => {
  it("accepts a full sha1 or sha256 commit id", () => {
    expect(CommitId.safeParse("a".repeat(40)).success).toBe(true);
    expect(CommitId.safeParse("0123456789abcdef".repeat(4)).success).toBe(true);
  });

  it("refuses short ids, uppercase hex and other text", () => {
    for (const bad of ["a".repeat(39), "a".repeat(41), "A".repeat(40), "g".repeat(40), "HEAD", ""]) {
      expect(CommitId.safeParse(bad).success, bad).toBe(false);
    }
  });
});

describe("OriginRef", () => {
  it("accepts a full refs/remotes/origin branch", () => {
    for (const ref of ["refs/remotes/origin/main", "refs/remotes/origin/feature/x-1.2", "refs/remotes/origin/a_b"]) {
      expect(OriginRef.safeParse(ref).success, ref).toBe(true);
    }
  });

  it("refuses a local ref, a parent step and the origin HEAD shorthand", () => {
    for (const ref of ["refs/heads/main", "main", "refs/remotes/origin/../main", "refs/remotes/origin/a..b", "refs/remotes/origin/HEAD"]) {
      expect(OriginRef.safeParse(ref).success, ref).toBe(false);
    }
  });

  it("refuses spaces and refs over the length limit", () => {
    expect(OriginRef.safeParse("refs/remotes/origin/two words").success).toBe(false);
    expect(OriginRef.safeParse(`refs/remotes/origin/${"a".repeat(200)}`).success).toBe(false);
    expect(OriginRef.safeParse(`refs/remotes/origin/${"a".repeat(178)}`).success).toBe(true);
  });
});

describe("CheckLimits", () => {
  it("accepts an empty object: both limits are optional", () => {
    expect(CheckLimits.safeParse({}).success).toBe(true);
  });

  it("accepts whole numbers at both ends of each range", () => {
    expect(CheckLimits.safeParse({ threads: 1, memoryMb: 256 }).success).toBe(true);
    expect(CheckLimits.safeParse({ threads: 256, memoryMb: 1_048_576 }).success).toBe(true);
  });

  it("refuses a value outside a range or a fraction", () => {
    for (const bad of [{ threads: 0 }, { threads: 257 }, { threads: 1.5 }, { memoryMb: 255 }, { memoryMb: 1_048_577 }, { memoryMb: 512.5 }]) {
      expect(CheckLimits.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("refuses a limit sent as a string", () => {
    expect(CheckLimits.safeParse({ threads: "4" }).success).toBe(false);
  });
});

describe("Toolchain", () => {
  const print = "a".repeat(64);

  it("accepts a sha256 fingerprint with a tools map", () => {
    expect(Toolchain.safeParse({ fingerprint: print, tools: { node: "22.11" } }).success).toBe(true);
    expect(Toolchain.safeParse({ fingerprint: print, tools: {} }).success).toBe(true);
  });

  it("refuses a fingerprint that is not 64 lowercase hex characters", () => {
    for (const bad of ["a".repeat(63), "A".repeat(64), "g".repeat(64), ""]) {
      expect(Toolchain.safeParse({ fingerprint: bad, tools: {} }).success, bad).toBe(false);
    }
  });

  it("refuses more than 40 tools", () => {
    const tools = Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`t${i}`, "1"]));
    expect(Toolchain.safeParse({ fingerprint: print, tools }).success).toBe(false);
    const forty = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`t${i}`, "1"]));
    expect(Toolchain.safeParse({ fingerprint: print, tools: forty }).success).toBe(true);
  });
});

describe("deploy ref and fence denial patterns", () => {
  it("accepts a plain deploy ref with slashes, dots and a plus", () => {
    for (const ref of ["main", "_scratch", "feature/x-1.2", "a+b", "v1.0.0"]) {
      expect(DEPLOY_REF.test(ref), ref).toBe(true);
    }
  });

  it("refuses a ref that starts with a dash, holds a space, is empty or is over 200 characters", () => {
    for (const ref of ["-bad", "two words", "", "a".repeat(201)]) {
      expect(DEPLOY_REF.test(ref), ref).toBe(false);
    }
  });

  it("recognises the ways a fence refuses a write, whatever the case", () => {
    for (const line of ["bash: Permission denied", "Operation not permitted", "open(): EACCES", "readlink EPERM"]) {
      expect(FENCE_DENIED_PATTERN.test(line), line).toBe(true);
    }
  });

  it("does not take ordinary output or a longer word for a denial", () => {
    for (const line of ["content written", "EACCESIBLE", "no error here"]) {
      expect(FENCE_DENIED_PATTERN.test(line), line).toBe(false);
    }
  });
});

describe("ciBranchFor (BOS-2354)", () => {
  const ticketId = "50c5a589-8144-4018-90e3-70d49382cf25";

  it("puts the ticket id under the bossman-ci prefix, keeping it verbatim", () => {
    expect(ciBranchFor(ticketId)).toBe(`bossman-ci/${ticketId}`);
  });

  it("is not the ticket's own bossman/<ticket> branch, which means something else in the agents' view", () => {
    expect(ciBranchFor(ticketId)).not.toBe(`bossman/${ticketId}`);
    expect(ciBranchFor(ticketId).startsWith("bossman-ci/")).toBe(true);
  });

  it("gives each ticket its own CI branch", () => {
    expect(ciBranchFor("ticket-a")).not.toBe(ciBranchFor("ticket-b"));
  });
});
