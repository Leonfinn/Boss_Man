import { describe, expect, it } from "vitest";
import { AGY_PIN, agyPlatform } from "../src/agy-pin.js";

describe("agyPlatform", () => {
  it("gives Linux x64 the linux-x64 pin", () => {
    expect(agyPlatform("x64", "linux")).toBe("linux-x64");
  });

  it("gives Linux arm64 the linux-arm64 pin", () => {
    expect(agyPlatform("arm64", "linux")).toBe("linux-arm64");
  });

  it("gives every non-Linux machine none, whatever the arch", () => {
    for (const platform of ["darwin", "win32", "freebsd"]) {
      for (const arch of ["x64", "arm64"]) {
        expect(agyPlatform(arch, platform), `${platform}/${arch}`).toBeNull();
      }
    }
  });

  it("gives Linux on any other arch none", () => {
    for (const arch of ["arm", "ia32", "ppc64", "s390x", "riscv64", ""]) {
      expect(agyPlatform(arch, "linux"), arch).toBeNull();
    }
  });

  it("matches names exactly (no case folding)", () => {
    expect(agyPlatform("X64", "linux")).toBeNull();
    expect(agyPlatform("x64", "Linux")).toBeNull();
  });

  it("every platform it returns has an entry in the pin", () => {
    for (const arch of ["x64", "arm64"]) {
      const p = agyPlatform(arch, "linux");
      expect(p).not.toBeNull();
      expect(AGY_PIN.platforms[p!].url).toMatch(/^https:\/\//);
    }
  });
});
