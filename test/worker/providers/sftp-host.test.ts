// Host and port rules for SFTP remotes (src/providers/sftp-host.ts; Plan 3B Task 5, Review Focus 5).
// Pure functions: every case passes `vars` explicitly, because the test Worker's own env has
// ALLOW_LOCAL_HTTP="true" (the default `vars`).
import { describe, expect, it } from "vitest";
import { normalizeSftpHost, SFTP_DEFAULT_PORT, sftpHostProblem, sftpPortProblem } from "../../../src/providers/sftp-host.js";

const NOT_A_HOST = "must be a host name or IP address, without a port";
const NOT_PUBLIC = "must be a public address — a Worker cannot reach private, local or loopback hosts";
const CLOUDFLARE = "must not be a Cloudflare address — a Worker cannot connect to Cloudflare's own network";

type Vars = { ALLOW_LOCAL_HTTP?: string };
/** Production: the switch is absent. */
const PROD: Vars = {};
const LOCAL: Vars = { ALLOW_LOCAL_HTTP: "true" };

function problems(hosts: string[], vars: Vars): Record<string, string | null> {
  return Object.fromEntries(hosts.map((h) => [h, sftpHostProblem(h, vars)]));
}

function all(hosts: string[], value: string | null): Record<string, string | null> {
  return Object.fromEntries(hosts.map((h) => [h, value]));
}

describe("sftpHostProblem", () => {
  it("accepts public names and addresses", () => {
    const hosts = ["sftp.example.com", "u123.your-storagebox.de", "9.9.9.9", "2001:4860:4860::8888", "xn--bcher-kva.example", "8.8.8.8", "::ffff:8.8.8.8"];
    expect(problems(hosts, PROD)).toEqual(all(hosts, null));
    expect(SFTP_DEFAULT_PORT).toBe(22);
  });

  it("refuses every private, loopback, link-local, CGNAT, multicast and reserved IPv4 and IPv6 literal", () => {
    const v4 = [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.5",
      "10.255.255.255",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "127.1.2.3",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.255",
      "192.0.0.8",
      "192.168.1.1",
      "198.18.0.1",
      "198.19.255.255",
      "224.0.0.1",
      "239.255.255.250",
      "240.0.0.1",
      "255.255.255.255",
    ];
    const v6 = ["::", "::1", "0:0:0:0:0:0:0:1", "fc00::1", "fd12:3456::1", "fe80::1", "febf::1", "fec0::1", "ff02::1", "::127.0.0.1"];
    expect(problems([...v4, ...v6], PROD)).toEqual(all([...v4, ...v6], NOT_PUBLIC));
    // The edges just outside a range stay public.
    const edges = ["100.63.255.255", "100.128.0.0", "172.15.255.255", "172.32.0.0", "198.17.255.255", "198.20.0.0", "223.255.255.255", "192.0.1.1"];
    expect(problems(edges, PROD)).toEqual(all(edges, null));
  });

  it("refuses IP literals in Cloudflare's published ranges", () => {
    const hosts = ["104.16.0.1", "172.67.1.1", "162.159.200.1", "2606:4700::6810:84e5", "2400:cb00::1", "::ffff:104.16.0.1"];
    expect(problems(hosts, PROD)).toEqual(all(hosts, CLOUDFLARE));
    // Neighbours outside them.
    const outside = ["104.15.255.255", "172.72.0.1", "2606:4701::1"];
    expect(problems(outside, PROD)).toEqual(all(outside, null));
  });

  it("refuses localhost, .local, .internal, .lan, .home.arpa and single-label names", () => {
    const hosts = ["localhost", "app.localhost", "nas.local", "db.internal", "box.lan", "router.home.arpa", "nas", "intranet"];
    expect(problems(hosts, PROD)).toEqual(all(hosts, NOT_PUBLIC));
    // A name that merely contains one of the words is public.
    const fine = ["local.example.com", "internal.example.org", "lan.example.net"];
    expect(problems(fine, PROD)).toEqual(all(fine, null));
  });

  it("normalises by itself: LOCALHOST, ' Localhost ', localhost. and [::1] are refused without the switch, and with it only localhost-in-any-case passes", () => {
    expect(problems(["LOCALHOST", " Localhost ", "localhost."], PROD)).toEqual({
      LOCALHOST: NOT_PUBLIC,
      " Localhost ": NOT_PUBLIC,
      "localhost.": NOT_A_HOST,
    });
    expect(sftpHostProblem("[::1]", PROD)).toBe(NOT_A_HOST);
    expect(problems(["LOCALHOST", " Localhost ", "localhost", "127.0.0.1", " 127.0.0.1 "], LOCAL)).toEqual(
      all(["LOCALHOST", " Localhost ", "localhost", "127.0.0.1", " 127.0.0.1 "], null),
    );
    // The switch opens exactly two spellings, nothing else that is local.
    expect(problems(["localhost.", "[::1]", "::1", "127.0.0.2", "::ffff:7f00:1", "app.localhost", "10.0.0.5"], LOCAL)).toEqual({
      "localhost.": NOT_A_HOST,
      "[::1]": NOT_A_HOST,
      "::1": NOT_PUBLIC,
      "127.0.0.2": NOT_PUBLIC,
      "::ffff:7f00:1": NOT_PUBLIC,
      "app.localhost": NOT_PUBLIC,
      "10.0.0.5": NOT_PUBLIC,
    });
  });

  it("::ffff:7f00:1, ::ffff:127.0.0.1, 0:0:0:0:0:ffff:a00:1, 64:ff9b::a00:1 (NAT64 of 10.0.0.1) and 2002:c0a8:101:: (6to4 of 192.168.1.1) are refused", () => {
    const hosts = [
      "::ffff:7f00:1",
      "::ffff:127.0.0.1",
      "0:0:0:0:0:ffff:7f00:1",
      "0:0:0:0:0:ffff:a00:1",
      "::FFFF:A9FE:A9FE", // 169.254.169.254, upper case
      "::ffff:0:a00:1", // IPv4-translated form of 10.0.0.1
      "64:ff9b::a00:1",
      "64:ff9b::808:808", // NAT64 is refused whole: it reaches an IPv4 host through a relay
      "64:ff9b:1::1",
      "2002:c0a8:101::",
      "2002:808:808::1", // 6to4, refused whole
      "2001:0:4136:e378:8000:63bf:3fff:fdd2", // Teredo
    ];
    expect(problems(hosts, PROD)).toEqual(all(hosts, NOT_PUBLIC));
  });

  it("a trailing dot and square brackets are refused on public names and addresses too: example.com. and [2001:db8::1]", () => {
    const hosts = ["example.com.", "[2001:db8::1]", "[203.0.113.7]", "sftp.example.com..", ".example.com"];
    expect(problems(hosts, PROD)).toEqual(all(hosts, NOT_A_HOST));
  });

  it("normalizeSftpHost lower-cases and trims", () => {
    expect(normalizeSftpHost("  SFTP.Example.COM\t")).toBe("sftp.example.com");
    expect(normalizeSftpHost("2001:DB8::1")).toBe("2001:db8::1");
    expect(sftpHostProblem("  SFTP.Example.COM\t", PROD)).toBeNull();
  });

  it("refuses decimal, octal and hex IPv4 spellings, a port, a scheme, a path and credentials in the host", () => {
    const hosts = [
      "2130706433", // 127.0.0.1 as one decimal number
      "0x7f.1",
      "0x7f000001",
      "0177.0.0.1",
      "127.1",
      "127.0.1",
      "010.0.0.5",
      "1.2.3.256",
      "example.123",
      "example.0x1f",
      "sftp.example.com:22",
      "203.0.113.7:22",
      "sftp://sftp.example.com",
      "sftp.example.com/backups",
      "user@sftp.example.com",
      "user:pw@sftp.example.com",
      "sftp example.com",
      "sftp.exa\nmple.com",
      "",
      "   ",
      "-sftp.example.com",
      "sftp-.example.com",
      "sftp_x.example.com",
      "fe80::1%eth0",
      "1::2::3",
      "1:2:3:4:5:6:7:8:9",
      "1:2:3:4:5:6:7",
      "12345::1",
      "1.2.3.4::1",
      `${"a".repeat(64)}.example.com`,
      `${"a.".repeat(126)}com`, // 255 characters
    ];
    expect(problems(hosts, PROD)).toEqual(all(hosts, NOT_A_HOST));
    // 253 characters is the most a name may have.
    const longest = `${"a.".repeat(125)}com`;
    expect(longest.length).toBe(253);
    expect(sftpHostProblem(longest, PROD)).toBeNull();
  });

  it("allows 127.0.0.1 and localhost only with ALLOW_LOCAL_HTTP=true", () => {
    const off: Vars[] = [PROD, { ALLOW_LOCAL_HTTP: "false" }, { ALLOW_LOCAL_HTTP: "1" }, { ALLOW_LOCAL_HTTP: "TRUE" }];
    for (const vars of off) {
      expect(problems(["127.0.0.1", "localhost"], vars)).toEqual(all(["127.0.0.1", "localhost"], NOT_PUBLIC));
    }
    expect(problems(["127.0.0.1", "localhost"], LOCAL)).toEqual(all(["127.0.0.1", "localhost"], null));
  });
});

describe("sftpHostProblem on the shared host rules (host-rules.ts)", () => {
  it("the documentation ranges are refused (192.0.2.1, 198.51.100.1, 203.0.113.1, 192.88.99.1, 2001:db8::1)", () => {
    const hosts = [
      "192.0.2.1",
      "198.51.100.1",
      "203.0.113.1",
      "203.0.113.7",
      "192.88.99.1",
      "2001:db8::1",
      "2001:db8:ffff::1",
      "::ffff:192.0.2.1",
    ];
    expect(problems(hosts, PROD)).toEqual(all(hosts, NOT_PUBLIC));
    expect(problems(hosts, LOCAL)).toEqual(all(hosts, NOT_PUBLIC));
    // The edges just outside them stay public.
    const edges = ["192.0.3.1", "198.51.99.255", "198.51.101.0", "203.0.112.255", "203.0.114.0", "192.88.100.1", "2001:db9::1"];
    expect(problems(edges, PROD)).toEqual(all(edges, null));
  });

  it("the unroutable special-purpose IPv6 blocks are refused (100::/64, 2001:2::/48, 2001:10::/28, 2001:20::/28, 3fff::/20, 5f00::/16)", () => {
    const hosts = ["100::1", "2001:2::1", "2001:10::1", "2001:1f::1", "2001:20::1", "2001:2f::1", "3fff::1", "3fff:fff::1", "5f00::1"];
    expect(problems(hosts, PROD)).toEqual(all(hosts, NOT_PUBLIC));
    const edges = ["100:0:0:1::1", "2001:2:1::1", "2001:f::1", "2001:30::1", "3fff:1000::1", "5f01::1"];
    expect(problems(edges, PROD)).toEqual(all(edges, null));
  });

  it("the shared classifier gives SFTP the texts it gave before", () => {
    expect(sftpHostProblem("sftp.example.com:22", PROD)).toBe(NOT_A_HOST);
    expect(sftpHostProblem("10.0.0.5", PROD)).toBe(NOT_PUBLIC);
    expect(sftpHostProblem("104.16.0.1", PROD)).toBe(CLOUDFLARE);
    expect(sftpHostProblem("sftp.example.com", PROD)).toBeNull();
  });
});

describe("sftpPortProblem", () => {
  it("port: 22 and 2222 pass; 0, 25, 65536 and 1.5 are refused", () => {
    expect(sftpPortProblem(22)).toBeNull();
    expect(sftpPortProblem(2222)).toBeNull();
    expect(sftpPortProblem(1)).toBeNull();
    expect(sftpPortProblem(65_535)).toBeNull();
    for (const port of [0, -22, 65_536, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(sftpPortProblem(port), String(port)).toBe("must be a whole number from 1 to 65535");
    }
    expect(sftpPortProblem(25)).toBe("must not be 25 — a Worker cannot connect to port 25");
  });
});
