/**
 * Which hosts the app may connect to: one classifier for SFTP hosts (sftp-host.ts), S3 endpoints
 * and WebDAV base URLs (`parseServiceUrl`, http.ts) and the URLs a provider returns (`providerUrl`,
 * json-http.ts). Pure: no I/O, no DNS, no imports. Each caller checks when a remote is saved and
 * again when it is used (SFTP before every dial, sftp-conn.ts; S3 and WebDAV every time an adapter
 * is built; a provider URL before it is fetched), so a stored value that slipped past one check
 * still never reaches the network.
 *
 * `classifyHost` takes a host already trimmed and lower-cased, an IPv6 literal without its square
 * brackets: `normalizeSftpHost(host)`, or a URL's `hostname` with the brackets stripped. The URL
 * parser has already folded decimal, octal, hex and percent-encoded IPv4 into a dotted quad and
 * compressed IPv6, so a URL reaches here in one spelling of its address. What it refuses:
 * - `not_a_host`: anything that is not a bare host name or IP address: a scheme, slash, `@`,
 *   whitespace, a port, square brackets (an IPv6 address is written bare), a trailing dot (so no
 *   rule below can be dodged with `localhost.`), and decimal / octal / hex spellings of an IPv4
 *   address (`2130706433`, `0x7f.1`, `0177.0.0.1`), which some resolvers read as an address;
 * - `not_public`: private, loopback, link-local, CGNAT, benchmark, documentation, multicast and
 *   reserved IPv4 literals, and their IPv6 counterparts (with the other unroutable special-purpose
 *   IPv6 blocks: discard-only, ORCHID, SRv6 SIDs); an IPv6 literal is parsed to its 16 bytes
 *   first, so every spelling of one address (`::ffff:7f00:1`, `::ffff:127.0.0.1`,
 *   `0:0:0:0:0:ffff:7f00:1`) is the same; IPv4-mapped / -translated addresses are judged by their
 *   embedded IPv4 address; the NAT64, 6to4 and Teredo prefixes are refused whole (each reaches an
 *   IPv4 host through a relay); and local names: `localhost`, `*.localhost`, `*.local`,
 *   `*.internal`, `*.lan`, `*.home.arpa` and any single-label name;
 * - `cloudflare`, only with `refuseCloudflare` (SFTP): IP literals in Cloudflare's published
 *   ranges. A Worker cannot connect to Cloudflare's own network over TCP, and a clear refusal
 *   beats an opaque connect() failure. The HTTP callers leave them to the platform: R2 and other
 *   Cloudflare-hosted endpoints are legitimate (and are names). The lists below are a SNAPSHOT of
 *   https://www.cloudflare.com/ips-v4 and https://www.cloudflare.com/ips-v6 taken 2026-11-12;
 *   refresh them from there if Cloudflare adds ranges.
 * A NAME that resolves to a Cloudflare-proxied or private address cannot be known here; the
 * platform refuses it when it connects.
 *
 * The one exception (`allowLoopback`: ALLOW_LOCAL_HTTP="true", the workerd tests and local
 * development; `wrangler.jsonc` never declares it): exactly `localhost` and `127.0.0.1` pass. They
 * are compared as strings before the host is parsed, so `::1`, `::ffff:127.0.0.1`,
 * `64:ff9b::7f00:1`, `127.0.0.2`, `localhost.` and `foo.localhost` stay refused.
 */

export type HostVerdict = "ok" | "not_a_host" | "not_public" | "cloudflare";

export interface HostRuleOptions {
  /** Exactly "localhost" and "127.0.0.1" pass (ALLOW_LOCAL_HTTP; tests and local development). */
  allowLoopback: boolean;
  /** Refuse IP literals in Cloudflare's published ranges (SFTP: a Worker cannot connect there). */
  refuseCloudflare: boolean;
}

/** `host` trimmed and lower-cased, an IPv6 literal without brackets. No I/O, no DNS. */
export function classifyHost(host: string, opts: HostRuleOptions): HostVerdict {
  if (opts.allowLoopback && (host === "localhost" || host === "127.0.0.1")) return "ok";
  if (host.length < 1 || host.length > 253) return "not_a_host";

  if (host.includes(":")) {
    const bytes = parseIpv6(host);
    if (bytes === null) return "not_a_host";
    return ipv6Verdict(bytes, opts);
  }

  const quad = parseIpv4(host);
  if (quad !== null) return ipv4Verdict(quad, opts);

  if (!isHostName(host)) return "not_a_host";
  if (!host.includes(".")) return "not_public"; // single label, localhost included
  for (const suffix of [".localhost", ".local", ".internal", ".lan", ".home.arpa"]) {
    if (host.endsWith(suffix)) return "not_public";
  }
  return "ok";
}

// ---------------------------------------------------------------------------------------------

/**
 * Labels of letters, digits and hyphens (IDNs in their xn-- form), 1–63 each, no empty label
 * (so no trailing dot), not starting or ending with a hyphen; and the last label is not
 * numeric or hex, so no resolver can take the name for an IPv4 address (`2130706433`, `0x7f.1`,
 * `127.1`, `0177.0.0.1`: a strict dotted quad was already tried before this).
 */
function isHostName(h: string): boolean {
  const labels = h.split(".");
  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return false;
  }
  const last = labels[labels.length - 1]!;
  return !/^(?:\d+|0x[0-9a-f]*)$/.test(last);
}

/** A strict dotted quad: four decimal octets 0–255, no leading zeros. Else null. */
function parseIpv4(s: string): number[] | null {
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

/** An IPv6 literal (hex groups, at most one "::", an optional dotted-quad tail) as 16 bytes. Else null. */
function parseIpv6(s: string): number[] | null {
  if (!/^[0-9a-f:.]+$/.test(s)) return null;
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const groupsOf = (part: string): number[] | null => {
    if (part === "") return [];
    const out: number[] = [];
    const pieces = part.split(":");
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]!;
      if (piece.includes(".")) {
        if (i !== pieces.length - 1) return null;
        const quad = parseIpv4(piece);
        if (quad === null) return null;
        out.push((quad[0]! << 8) | quad[1]!, (quad[2]! << 8) | quad[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(piece)) return null;
        out.push(parseInt(piece, 16));
      }
    }
    return out;
  };
  const head = groupsOf(halves[0]!);
  const tail = halves.length === 2 ? groupsOf(halves[1]!) : [];
  if (head === null || tail === null) return null;
  // A dotted quad may only end the address.
  if (halves.length === 2 && halves[0]!.includes(".")) return null;
  let groups: number[];
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    groups = [...head, ...new Array<number>(missing).fill(0), ...tail];
  } else {
    if (head.length !== 8) return null;
    groups = head;
  }
  const bytes: number[] = [];
  for (const g of groups) bytes.push(g >> 8, g & 0xff);
  return bytes;
}

/** True when the first `bits` bits of `addr` equal those of `prefix`. */
function inPrefix(addr: readonly number[], prefix: readonly number[], bits: number): boolean {
  for (let i = 0; i < bits; i++) {
    const byte = i >> 3;
    const mask = 0x80 >> (i & 7);
    if (((addr[byte] ?? 0) & mask) !== ((prefix[byte] ?? 0) & mask)) return false;
  }
  return true;
}

type Range = readonly [prefix: readonly number[], bits: number];

const v4 = (cidr: string): Range => {
  const [addr, bits] = cidr.split("/") as [string, string];
  return [addr.split(".").map(Number), Number(bits)];
};
const v6 = (cidr: string): Range => {
  const [addr, bits] = cidr.split("/") as [string, string];
  return [parseIpv6(addr)!, Number(bits)];
};

/**
 * Not public: this network, private, CGNAT, loopback, link-local, IETF protocol assignments,
 * documentation (TEST-NET-1/2/3 and the old 6to4 relay anycast), benchmarking, multicast and
 * reserved.
 */
const IPV4_NOT_PUBLIC: readonly Range[] = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
].map(v4);

/** Snapshot of https://www.cloudflare.com/ips-v4 (2026-11-12). */
const IPV4_CLOUDFLARE: readonly Range[] = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
].map(v4);

/**
 * Refused whole: ::/96 (unspecified, loopback and the deprecated IPv4-compatible form), NAT64
 * (64:ff9b::/96 and the local-use 64:ff9b:1::/48), discard-only (100::/64), 6to4 (2002::/16),
 * Teredo (2001::/32), benchmarking (2001:2::/48), ORCHID and ORCHIDv2 (2001:10::/28,
 * 2001:20::/28), documentation (2001:db8::/32 and 3fff::/20), SRv6 SIDs (5f00::/16), unique
 * local (fc00::/7), link-local (fe80::/10), the old site-local (fec0::/10) and multicast
 * (ff00::/8).
 */
const IPV6_NOT_PUBLIC: readonly Range[] = [
  "::/96",
  "64:ff9b::/96",
  "64:ff9b:1::/48",
  "100::/64",
  "2002::/16",
  "2001::/32",
  "2001:2::/48",
  "2001:10::/28",
  "2001:20::/28",
  "2001:db8::/32",
  "3fff::/20",
  "5f00::/16",
  "fc00::/7",
  "fe80::/10",
  "fec0::/10",
  "ff00::/8",
].map(v6);

/** IPv4-mapped (::ffff:0:0/96) and IPv4-translated (::ffff:0:0:0/96): judged by the embedded IPv4 address. */
const IPV6_EMBEDS_IPV4: readonly Range[] = ["::ffff:0:0/96", "::ffff:0:0:0/96"].map(v6);

/** Snapshot of https://www.cloudflare.com/ips-v6 (2026-11-12). */
const IPV6_CLOUDFLARE: readonly Range[] = [
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
].map(v6);

function ipv4Verdict(addr: readonly number[], opts: HostRuleOptions): HostVerdict {
  if (IPV4_NOT_PUBLIC.some(([p, bits]) => inPrefix(addr, p, bits))) return "not_public";
  if (opts.refuseCloudflare && IPV4_CLOUDFLARE.some(([p, bits]) => inPrefix(addr, p, bits))) return "cloudflare";
  return "ok";
}

function ipv6Verdict(addr: readonly number[], opts: HostRuleOptions): HostVerdict {
  if (IPV6_EMBEDS_IPV4.some(([p, bits]) => inPrefix(addr, p, bits))) return ipv4Verdict(addr.slice(12), opts);
  if (IPV6_NOT_PUBLIC.some(([p, bits]) => inPrefix(addr, p, bits))) return "not_public";
  if (opts.refuseCloudflare && IPV6_CLOUDFLARE.some(([p, bits]) => inPrefix(addr, p, bits))) return "cloudflare";
  return "ok";
}
