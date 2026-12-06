// BOS-3662: a skill link's host used to be resolved once by the guard and then again by the download, so a
// host answering public then private (DNS rebinding) could send the download to a private address. The download
// now connects through a lookup pinned to the addresses the guard checked, and refuses a private one.
import { afterEach, describe, expect, it } from "vitest";
import { isPrivateAddress } from "@boss-man/shared";
import { openPglite } from "../src/db/client.js";
import { skillsService, guardLookup } from "../src/services/skills.js";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

type Answer = { err: NodeJS.ErrnoException | null; addresses: Array<{ address: string; family: number }> };
const answer = (lookup: ReturnType<typeof guardLookup>): Promise<Answer> =>
  new Promise((resolve) => lookup("rebind.example", {}, (err, addresses) => resolve({ err, addresses })));

describe("BOS-3662: the download's connection uses only the addresses the guard checked", () => {
  it("connects to the checked public address and never a fresh DNS answer", async () => {
    // The guard saw only the public address; a second DNS answer (a private one) must not reach the connector.
    let calls = 0;
    const lookup = guardLookup("rebind.example", async () => {
      calls++;
      return ["93.184.216.34"];
    });
    const r = await answer(lookup);
    expect(r.err).toBeNull();
    expect(r.addresses).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect(calls).toBe(1);
  });

  it("refuses the connection when the checked answer holds a private address", async () => {
    for (const bad of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "::1"]) {
      const r = await answer(guardLookup("rebind.example", async () => [bad]));
      expect(r.err, bad).not.toBeNull();
      expect(r.addresses, bad).toEqual([]);
    }
  });

  it("refuses a mixed answer (a public and a private address together)", async () => {
    const r = await answer(guardLookup("rebind.example", async () => ["93.184.216.34", "10.1.2.3"]));
    expect(r.err).not.toBeNull();
    expect(r.addresses).toEqual([]);
  });

  it("refuses an empty answer", async () => {
    const r = await answer(guardLookup("rebind.example", async () => []));
    expect(r.err).not.toBeNull();
  });

  it("the service resolves a host once per download and reuses that answer across files", async () => {
    const { db, close: c } = await openPglite();
    close = c;
    // A lookup that mimics rebinding: the first answer is public, every later one private.
    let n = 0;
    const lookup = async () => (n++ === 0 ? ["93.184.216.34"] : ["10.1.2.3"]);
    const svc = skillsService(db, { lookup, fetch: (async () => new Response("ok")) as typeof fetch });
    // Three separate links to the same host within the 60 s cache window must not be sent to the rebinding answer.
    for (let i = 0; i < 3; i++) {
      expect((await svc.fetchBytes(`https://rebind.example/f${i}`)).toString()).toBe("ok");
    }
    expect(n).toBe(1);
  });

  it("every private address is refused, matching the one non-public table", async () => {
    for (const ip of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "172.16.0.1", "192.168.1.1", "100.64.0.1", "fd00::1"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
      const r = await answer(guardLookup("rebind.example", async () => [ip]));
      expect(r.err, ip).not.toBeNull();
    }
  });
});
