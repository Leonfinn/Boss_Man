import { describe, expect, it } from "vitest";
import { HOST_NAME, fenceWhere } from "../src/step-text.js";

// HOST_NAME is the host name a step's fence line may carry (BOS-427): a plain DNS-style name, so it
// can never break the fence or the shell. The parser round it is tested in step-text.test.ts; this
// file pins the constant's own value and the names it does and does not accept (BOS-3308).

const accepts = (name: string) => HOST_NAME.test(name);

describe("HOST_NAME: the host name a fence line may carry (BOS-3308)", () => {
  it("pins the exact pattern", () => {
    expect(HOST_NAME.source).toBe("^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$");
    expect(HOST_NAME.flags).toBe("");
  });

  it("accepts plain DNS-style names", () => {
    for (const name of ["a", "app01", "nas01", "host", "my-host", "my.host", "my_host", "a1.b2-c3_d4"]) {
      expect(accepts(name), name).toBe(true);
    }
  });

  it("accepts a name of exactly 64 characters and refuses one more", () => {
    expect(accepts("a".repeat(64))).toBe(true);
    expect(accepts("a".repeat(65))).toBe(false);
  });

  it("refuses an empty name or one that starts with anything but a letter or digit", () => {
    for (const name of ["", "-host", ".host", "_host", " host", "host name"]) {
      expect(accepts(name), JSON.stringify(name)).toBe(false);
    }
  });

  it("refuses characters that could break the fence or the shell", () => {
    for (const name of ['host"', "host'", "host`", "host$X", "host;rm", "host/x", "host:22", "host&", "host|x"]) {
      expect(accepts(name), JSON.stringify(name)).toBe(false);
    }
  });

  it("agrees with the fence parser's host reading", () => {
    for (const name of ["app01", "my-host", "my.host", "my_host", "a".repeat(64)]) {
      expect(fenceWhere(`sh host="${name}" as="root"`), name).toEqual({ host: name, as: "root" });
    }
    for (const name of ["host name", "host/x", "host:22", "-host", "a".repeat(65)]) {
      expect(fenceWhere(`sh host="${name}" as="root"`), name).toBeUndefined();
    }
  });
});
