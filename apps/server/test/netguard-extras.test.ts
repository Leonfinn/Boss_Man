// BOS-3267: what the per-company "Extra addresses" form accepts and refuses. Made-up addresses only; a made-up DNS, so
// nothing here reaches the network.
import { describe, expect, it } from "vitest";
import { checkExtraAddress, MAX_PORTS_PER_ENTRY } from "../src/services/netguard-extras.js";

/** A name not in the table fails to look up, like a name that doesn't exist. */
const dns = (table: Record<string, string[]> = {}) => async (host: string) => {
  const r = table[host];
  if (!r) throw new Error("ENOTFOUND");
  return r;
};
const check = (raw: string, table?: Record<string, string[]>) => checkExtraAddress(raw, dns(table));
const reason = async (raw: string, table?: Record<string, string[]>) => {
  const r = await check(raw, table);
  return r.ok ? "accepted" : r.reason;
};

describe("checkExtraAddress: accepts one home-network service", () => {
  it("takes a private IPv4 address with one port, and trusts it for private answers", async () => {
    expect(await check("192.168.1.50:8443")).toEqual({ ok: true, host: "192.168.1.50", ports: [8443], addresses: ["192.168.1.50:8443"], allowPrivate: true, needsDockerTick: false });
    expect(await check("  10.0.0.7:80 ")).toMatchObject({ ok: true, addresses: ["10.0.0.7:80"] });
    // Tailscale-style CGNAT addresses are a home network too.
    expect(await check("100.100.1.2:443")).toMatchObject({ ok: true, allowPrivate: true });
  });

  it("takes a port list and makes one address per port (no repeats)", async () => {
    expect(await check("192.168.1.50:80,443,80")).toMatchObject({ ok: true, ports: [80, 443], addresses: ["192.168.1.50:80", "192.168.1.50:443"] });
  });

  it("takes a LAN-style name without needing a lookup, and a name that resolves private", async () => {
    expect(await check("nas.local:5000")).toMatchObject({ ok: true, host: "nas.local", allowPrivate: true });
    expect(await check("Router.Home.arpa:443")).toMatchObject({ ok: true, host: "router.home.arpa" });
    expect(await check("nas.example.com:443", { "nas.example.com": ["192.168.1.50"] })).toMatchObject({ ok: true, allowPrivate: true, needsDockerTick: false });
  });

  it("asks for a tick on the range Docker's own networks use", async () => {
    expect(await check("172.20.0.5:8080")).toMatchObject({ ok: true, needsDockerTick: true });
    expect(await check("nas.example.com:443", { "nas.example.com": ["172.17.0.4"] })).toMatchObject({ ok: true, needsDockerTick: true });
    expect(await check("172.32.0.1:80")).toMatchObject({ ok: false }); // outside 172.16/12: a public address
  });
});

describe("checkExtraAddress: refuses what would open more than one service", () => {
  const cases: [string, string, RegExp][] = [
    ["a web address", "http://192.168.1.50:8443/path", /only the address and port/],
    ["a path", "192.168.1.50:8443/x", /only the address and port/],
    ["a login", "user@192.168.1.50:80", /only the address and port/],
    ["a space inside", "192.168.1.50 :80", /only the address and port/],
    ["a CIDR range", "192.168.1.0/24:80", /only the address and port/],
    ["a wildcard host", "*.example.com:443", /Wildcards/],
    ["a wildcard port", "192.168.1.50:*", /Wildcards/],
    ["a port range", "192.168.1.50:80-90", /Port ranges/],
    ["no port", "192.168.1.50", /Add the port/],
    ["an empty host", ":80", /before the port/],
    ["a bad port", "192.168.1.50:http", /must be a number/],
    ["port 0", "192.168.1.50:0", /1 to 65535/],
    ["a port over 65535", "192.168.1.50:65536", /1 to 65535/],
    ["an empty port", "192.168.1.50:", /must be a number/],
    ["an IPv6 literal", "[fd00::1]:80", /IPv6/],
    ["a bare IPv6", "fd00::1:80", /IPv6/],
    ["a trailing dot", "nas.local.:80", /written correctly/],
    ["two dots", "nas..local:80", /written correctly/],
    ["an underscore", "my_nas.local:80", /letters, digits/],
    ["this machine", "127.0.0.1:5432", /never opened/],
    ["the whole 127 range", "127.9.9.9:80", /never opened/],
    ["the cloud metadata address", "169.254.169.254:80", /never opened/],
    ["the unspecified address", "0.0.0.0:80", /never opened/],
    ["multicast", "224.0.0.251:5353", /never opened/],
    ["broadcast", "255.255.255.255:80", /never opened/],
    ["a public address", "93.184.216.34:443", /public address/],
    ["a short number read as an address", "127.1:80", /valid IPv4/],
    ["a number with no dots", "2130706433:80", /valid IPv4/],
    ["a hex address", "0x7f.0.0.1:80", /valid IPv4/],
    ["a short name (could be a container)", "nas:80", /full name/],
    ["a name that does not exist", "db.example.com:5432", /look that name up/],
  ];
  for (const [what, raw, why] of cases) {
    it(`refuses ${what}`, async () => {
      const r = await check(raw);
      expect(r.ok, raw).toBe(false);
      expect(await reason(raw), raw).toMatch(why);
    });
  }

  it("refuses Boss Man's own services and the Docker host by name", async () => {
    for (const raw of ["server:3100", "db:5432", "launcher:3105", "netguard:80", "runner-app-co:80", "localhost:80", "host.docker.internal:80", "gateway.docker.internal:80", "x.localhost:80", "x.docker:80"]) {
      expect((await check(raw)).ok, raw).toBe(false);
    }
  });

  it("refuses a name that points at this machine or a reserved range, even a LAN-style one", async () => {
    expect(await reason("nas.example.com:443", { "nas.example.com": ["127.0.0.1"] })).toMatch(/never opened/);
    expect(await reason("nas.example.com:443", { "nas.example.com": ["169.254.169.254"] })).toMatch(/never opened/);
    expect(await reason("nas.local:443", { "nas.local": ["127.0.0.1"] })).toMatch(/never opened/);
  });

  it("refuses a name that points only at a public address, or that cannot be looked up", async () => {
    expect(await reason("www.example.com:443", { "www.example.com": ["93.184.216.34"] })).toMatch(/public address/);
    expect(await reason("typo.example.com:443")).toMatch(/Check the spelling/);
    expect(await reason("empty.example.com:443", { "empty.example.com": [] })).toMatch(/Check the spelling/);
  });

  it("refuses too many ports in one go", async () => {
    const many = Array.from({ length: MAX_PORTS_PER_ENTRY + 1 }, (_, i) => 8000 + i).join(",");
    expect(await reason(`192.168.1.50:${many}`)).toMatch(/At most/);
    expect(await check(`192.168.1.50:${many.split(",").slice(0, MAX_PORTS_PER_ENTRY).join(",")}`)).toMatchObject({ ok: true });
  });

  it("does not trust a name that resolves to both public and private answers for private ones", async () => {
    expect(await check("mixed.example.com:443", { "mixed.example.com": ["192.168.1.50", "93.184.216.34"] })).toMatchObject({ ok: true, allowPrivate: false });
  });

  it("refuses an empty entry and one that is far too long", async () => {
    expect(await reason("   ")).toMatch(/Type an address/);
    expect(await reason(`${"a".repeat(400)}.local:80`)).toMatch(/too long/);
  });
});
