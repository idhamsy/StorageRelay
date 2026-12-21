// Path mapping between source and destination names, the size the destination copy will have,
// and the destination's name/path length limits.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CHUNK_SIZE,
  LONG_NAME_SEGMENT,
  ciphertextSize,
  encryptName,
  encryptPath,
  encryptedNameLength,
  isPieceSegment,
  splitStoredName,
} from "@storagerelay/crypto";
import {
  BACKSLASH_IN_NAME,
  KNOWN_NAME_LIMITS,
  NAME_NOT_ALLOWED,
  NotEncryptedName,
  TEMP_NAME_BYTES,
  UNSUPPORTED_NAME,
  UnmappableName,
  checkLimits,
  clashCheckApplies,
  clashKey,
  clashKeyEnds,
  clashKeyFor,
  trimSegmentEnds,
  hasUnsupportedSegment,
  joinRel,
  pathMapper,
  recordablePath,
  restrictedNameError,
  splitLimit,
} from "../../../src/engine/paths.js";
import * as messages from "../../../shared/item-messages.js";
import { staticTokens } from "../../../src/oauth/tokens.js";
import { DROPBOX_MAX_NAME_BYTES, createDropboxProvider } from "../../../src/providers/dropbox.js";
import { withEncodedNames } from "../../../src/providers/encoded-names.js";
import { GDRIVE_MAX_NAME_BYTES, createGdriveProvider } from "../../../src/providers/gdrive.js";
import { NAME_CODECS } from "../../../src/providers/name-codec.js";
import { ONEDRIVE_MAX_NAME_BYTES, createOnedriveProvider } from "../../../src/providers/onedrive.js";
import { MAX_FORM_BYTES, PCLOUD_MAX_NAME_BYTES, PCLOUD_PATH_FORM_BYTES, createPcloudProvider } from "../../../src/providers/pcloud.js";
import { pathFormBytes } from "../../../src/providers/form-length.js";
import type { Capabilities } from "../../../src/providers/types.js";
import { TEMP_PREFIX, isTempName } from "../../../src/engine/streams.js";
import { VERSION_PATH_TOO_LONG, versionLimitError, versionPathFor } from "../../../src/engine/versions.js";
import { ONEDRIVE_ENCODED_CAPABILITIES, type RemoteType } from "../../../src/providers/registry.js";
import { createS3Provider } from "../../../src/providers/s3.js";
import { SFTP_MAX_NAME_BYTES, createSftpProvider } from "../../../src/providers/sftp.js";
import { WEBDAV_MAX_NAME_BYTES, createWebdavProvider } from "../../../src/providers/webdav.js";
import { getAppKeys } from "../../../src/secrets.js";
import { jobFixture } from "./helpers.js";

const subkeys = async () => (await getAppKeys(env)).subkeys;

const s3Caps = createS3Provider({
  endpoint: "https://s3.fake.test",
  region: "us-east-1",
  bucket: "t10-caps",
  accessKeyId: "AK",
  secretAccessKey: "SK",
  pathStyle: true,
  prefix: "",
  fixedPartSize: true,
}).capabilities;
const davCaps = createWebdavProvider({ baseUrl: "https://dav.fake.test/dav/", username: "u", password: "p" }).capabilities;
// No provider below makes a request: only their capabilities (and OneDrive's names) are read.
const sftpCaps = createSftpProvider({
  host: "sftp.fake.test",
  port: 22,
  username: "u",
  auth: "password",
  password: "p",
  privateKey: "",
  passphrase: "",
  hostKeySha256: `SHA256:${"a".repeat(43)}`,
  root: "",
}).capabilities;
const dropboxCaps = createDropboxProvider(
  { clientId: "dbxappkey0000001", clientSecret: "s", refreshToken: "r", accountId: "dbid:AAPathsTestAccount00000000000000000", account: "a@example.com" },
  { tokens: staticTokens("token") },
).capabilities;
const gdriveCaps = createGdriveProvider(
  { clientId: "client-id", clientSecret: "client-secret", refreshToken: "refresh-token", account: "me@example.com", accountId: "00000000000000000001" },
  { tokens: staticTokens("token") },
).capabilities;
const onedriveAdapter = createOnedriveProvider(
  {
    clientId: "client-id",
    clientSecret: "client-secret",
    refreshToken: "refresh-token",
    tenant: "consumers",
    driveId: "f00dfacade123456",
    driveType: "personal",
    account: "someone@example.com",
  },
  { tokens: staticTokens("token") },
);
const onedriveCaps = onedriveAdapter.capabilities;
const pcloudCaps = createPcloudProvider(
  { clientId: "client-id", clientSecret: "client-secret", accessToken: "token", region: "us", userId: "10000000000000012345", account: "a@example.com" },
  { tokens: staticTokens("token") },
).capabilities;
// "Encode special names" on, as createProvider builds it (registry.ts).
const onedriveEncoded = withEncodedNames(onedriveAdapter, NAME_CODECS.onedrive, ONEDRIVE_ENCODED_CAPABILITIES);

/** An ASCII name of `bytes` bytes (and characters). */
const nameOfBytes = (bytes: number) => "n".repeat(bytes);
const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

describe("pathMapper", () => {
  it("encrypt with names: every segment is encrypted on its own, with no extension added", async () => {
    const keys = await subkeys();
    const m = await pathMapper(jobFixture({ transform: "encrypt", encryptNames: true }), keys);
    const dst = await m.toDst("photos/2024/a.jpg");
    const segments = dst.split("/");
    expect(segments).toHaveLength(3);
    expect(segments).toEqual([
      await encryptName(keys, "photos"),
      await encryptName(keys, "2024"),
      await encryptName(keys, "a.jpg"),
    ]);
    expect(dst).not.toContain(".");
    expect(m.expectedDstSize(100)).toBe(ciphertextSize(100, DEFAULT_CHUNK_SIZE));
    expect(m.expectedDstSize(0)).toBe(ciphertextSize(0, DEFAULT_CHUNK_SIZE));
  });

  it("encrypt without names keeps the path; sizes still grow", async () => {
    const m = await pathMapper(jobFixture({ transform: "encrypt", encryptNames: false }), await subkeys());
    expect(await m.toDst("photos/a.jpg")).toBe("photos/a.jpg");
    expect(m.expectedDstSize(5)).toBe(ciphertextSize(5, DEFAULT_CHUNK_SIZE));
  });

  it("decrypt reverses encrypt, names and sizes", async () => {
    const keys = await subkeys();
    const enc = await pathMapper(jobFixture({ transform: "encrypt" }), keys);
    const dec = await pathMapper(jobFixture({ transform: "decrypt" }), keys);
    const stored = await enc.toDst("photos/2024/a b.jpg");
    expect(await dec.toDst(stored)).toBe("photos/2024/a b.jpg");
    for (const size of [0, 1, DEFAULT_CHUNK_SIZE, 3 * DEFAULT_CHUNK_SIZE + 7]) {
      expect(dec.expectedDstSize(enc.expectedDstSize(size))).toBe(size);
    }
  });

  it("decrypt refuses a name that is not an encrypted name, without echoing it", async () => {
    const keys = await subkeys();
    const dec = await pathMapper(jobFixture({ transform: "decrypt" }), keys);
    const err = await dec.toDst("holiday/plain-name.jpg").catch((e: unknown) => e);
    // NotEncryptedName (the plan skips such a file, goal 5), still an UnmappableName.
    expect(err).toBeInstanceOf(NotEncryptedName);
    expect(err).toBeInstanceOf(UnmappableName);
    expect((err as Error).message).toBe(messages.NOT_ENCRYPTED_BY_APP);
    expect((err as Error).message).not.toContain("plain-name");
    // A well-formed base32 name under another key is not ours either.
    const forged = (await encryptPath(keys, "x")).replace(/^./, (c) => (c === "A" ? "B" : "A"));
    await expect(dec.toDst(forged)).rejects.toBeInstanceOf(NotEncryptedName);
  });

  it("decrypt without names keeps the path", async () => {
    const m = await pathMapper(jobFixture({ transform: "decrypt", encryptNames: false }), await subkeys());
    expect(await m.toDst("a/b.bin")).toBe("a/b.bin");
  });

  it("plain is the identity for names and sizes, whatever encryptNames says", async () => {
    const m = await pathMapper(jobFixture({ transform: "plain", encryptNames: true }), await subkeys());
    expect(await m.toDst("a/b.bin")).toBe("a/b.bin");
    expect(m.expectedDstSize(1234)).toBe(1234);
  });
});

describe("splitLimit and KNOWN_NAME_LIMITS (plan 2026-12-04 Rulings 1 and 2)", () => {
  it("255 on WebDAV, SFTP, Dropbox and OneDrive; 1,000 on Google Drive and pCloud; none on S3", () => {
    for (const caps of [davCaps, sftpCaps, dropboxCaps, onedriveCaps, onedriveEncoded.capabilities]) expect(splitLimit(caps)).toBe(255);
    expect(splitLimit(gdriveCaps)).toBe(1000);
    // pCloud plan R17: its path limit (4,000) is above its name limit, so a longer name is split.
    expect(splitLimit(pcloudCaps)).toBe(1000);
    // S3: one key, so one limit for the name and the path (the key room); never split.
    expect(s3Caps.maxNameBytes).toBe(s3Caps.maxPathBytes);
    expect(splitLimit(s3Caps)).toBeUndefined();
    const prefixed = createS3Provider({
      endpoint: "https://s3.fake.test",
      region: "us-east-1",
      bucket: "t10-caps",
      accessKeyId: "AK",
      secretAccessKey: "SK",
      pathStyle: true,
      prefix: "some/prefix",
      fixedPartSize: true,
    }).capabilities;
    expect(prefixed.maxNameBytes).toBeLessThan(1024);
    expect(splitLimit(prefixed)).toBeUndefined();
    expect(splitLimit({ maxNameBytes: 300, maxPathBytes: 300 })).toBeUndefined();
    expect(splitLimit({ maxNameBytes: 300, maxPathBytes: 301 })).toBe(300);
  });

  it("every adapter's declared name limit is listed, or is S3's; the list holds 255 and 1,000", () => {
    // The constants are what the adapters declare. Typed by remote type, so an adapter added to
    // RemoteType fails to compile here until its limit is listed.
    const declared: Record<Exclude<RemoteType, "s3">, [number, number]> = {
      webdav: [WEBDAV_MAX_NAME_BYTES, davCaps.maxNameBytes],
      sftp: [SFTP_MAX_NAME_BYTES, sftpCaps.maxNameBytes],
      dropbox: [DROPBOX_MAX_NAME_BYTES, dropboxCaps.maxNameBytes],
      onedrive: [ONEDRIVE_MAX_NAME_BYTES, onedriveCaps.maxNameBytes],
      gdrive: [GDRIVE_MAX_NAME_BYTES, gdriveCaps.maxNameBytes],
      // pCloud plan R17: 1,000 (the owner's decision of 2026-12-08), a value already in the list.
      pcloud: [PCLOUD_MAX_NAME_BYTES, pcloudCaps.maxNameBytes],
    };
    const rows: [string, [number, number]][] = [
      ...Object.entries(declared),
      // OneDrive with "Encode special names" on declares capabilities of its own.
      ["onedrive, Encode special names on", [ONEDRIVE_MAX_NAME_BYTES, onedriveEncoded.capabilities.maxNameBytes]],
    ];
    expect(rows).toHaveLength(7);
    for (const [type, [constant, caps]] of rows) {
      expect(caps, type).toBe(constant);
      expect(KNOWN_NAME_LIMITS, type).toContain(constant);
    }
    // S3 is the one adapter whose name limit is not listed: it never splits.
    expect(splitLimit(s3Caps)).toBeUndefined();
    // A value is never removed (a tree written at it must still be found).
    expect(KNOWN_NAME_LIMITS).toEqual(expect.arrayContaining([255, 1000]));
    // pCloud added no value (R17): the list is still exactly these two.
    expect(KNOWN_NAME_LIMITS).toEqual([255, 1000]);
    // Each is a valid limit for encryptPath (an integer of at least 143).
    for (const limit of KNOWN_NAME_LIMITS) {
      expect(Number.isInteger(limit), String(limit)).toBe(true);
      expect(limit).toBeGreaterThanOrEqual(LONG_NAME_SEGMENT);
    }
    expect(Object.isFrozen(KNOWN_NAME_LIMITS)).toBe(true);
  });
});

describe("pathMapper with the destination's limits (plan 2026-12-04 Rulings 1 and 4)", () => {
  const at255 = [davCaps, sftpCaps, dropboxCaps, onedriveCaps];

  it("encrypt with encrypted names: a 132-byte name is two segments at 255, one on Google Drive and S3", async () => {
    const keys = await subkeys();
    const job = jobFixture({ transform: "encrypt", encryptNames: true });
    const long = nameOfBytes(132);
    const whole = await encryptName(keys, long);
    expect(whole).toHaveLength(encryptedNameLength(132));
    expect(whole).toHaveLength(256);
    const docs = await encryptName(keys, "docs");
    const [piece, last, ...rest] = splitStoredName(whole);
    expect(rest).toEqual([]);
    expect(isPieceSegment(piece!)).toBe(true);
    expect(last).toBe(`1${whole.slice(142)}`);
    expect(last).toHaveLength(115);
    for (const caps of at255) {
      const m = await pathMapper(job, keys, caps);
      expect(await m.toDst(`docs/${long}`)).toBe(`${docs}/${piece}/${last}`);
      expect(await m.toDst(long)).toBe(`${piece}/${last}`);
      expect(m.expectedDstSize(100)).toBe(ciphertextSize(100, DEFAULT_CHUNK_SIZE));
    }
    for (const caps of [gdriveCaps, pcloudCaps, s3Caps]) {
      expect(await (await pathMapper(job, keys, caps)).toDst(`docs/${long}`)).toBe(`${docs}/${whole}`);
    }
    // Without the destination's limits (a caller with none at hand): never split.
    expect(await (await pathMapper(job, keys)).toDst(`docs/${long}`)).toBe(`${docs}/${whole}`);
  });

  it("Google Drive and pCloud split a name over 1,000 characters: a 598-byte name is 8 segments", async () => {
    const keys = await subkeys();
    const job = jobFixture({ transform: "encrypt", encryptNames: true });
    const long = nameOfBytes(598);
    const whole = await encryptName(keys, long);
    expect(whole).toHaveLength(1002);
    const stored = await (await pathMapper(job, keys, gdriveCaps)).toDst(long);
    expect(stored).toBe(splitStoredName(whole).join("/"));
    expect(stored.split("/")).toHaveLength(8);
    // pCloud (plan R17): the same limit, the same stored form.
    expect(await (await pathMapper(job, keys, pcloudCaps)).toDst(long)).toBe(stored);
    // 597 bytes: 1,000 characters, whole.
    const within = nameOfBytes(597);
    expect(await (await pathMapper(job, keys, gdriveCaps)).toDst(within)).toBe(await encryptName(keys, within));
    expect(await (await pathMapper(job, keys, pcloudCaps)).toDst(within)).toBe(await encryptName(keys, within));
  });

  it("a name within the limit maps as it does without the limits, on every destination", async () => {
    const keys = await subkeys();
    const job = jobFixture({ transform: "encrypt", encryptNames: true });
    const edge = nameOfBytes(131); // 255 characters encrypted: the most a 255 storage holds whole
    expect(await encryptName(keys, edge)).toHaveLength(255);
    const plain = await pathMapper(job, keys);
    for (const caps of [...at255, gdriveCaps, pcloudCaps, s3Caps]) {
      const m = await pathMapper(job, keys, caps);
      for (const path of ["photos/2024/a.jpg", edge, `photos/${edge}`]) {
        expect(await m.toDst(path)).toBe(await plain.toDst(path));
        expect(await m.toDst(path)).toBe(await encryptPath(keys, path));
      }
    }
  });

  it("encrypt with plain names, plain jobs and decrypt jobs ignore the limit", async () => {
    const keys = await subkeys();
    const long = nameOfBytes(200);
    for (const caps of at255) {
      for (const job of [
        jobFixture({ transform: "encrypt", encryptNames: false }),
        jobFixture({ transform: "plain", encryptNames: true }),
        jobFixture({ transform: "plain", encryptNames: false }),
        jobFixture({ transform: "decrypt", encryptNames: false }),
      ]) {
        expect(await (await pathMapper(job, keys, caps)).toDst(`a/${long}`), job.transform).toBe(`a/${long}`);
      }
    }
  });

  it("decrypt maps a split path and a whole path of one name to the same plain path", async () => {
    const keys = await subkeys();
    const job = jobFixture({ transform: "decrypt", encryptNames: true });
    for (const bytes of [132, 150, 255]) {
      const long = nameOfBytes(bytes);
      const whole = await encryptPath(keys, `docs/${long}/a.txt`);
      const split = await encryptPath(keys, `docs/${long}/a.txt`, { splitOver: 255 });
      expect(split).not.toBe(whole);
      for (const m of [await pathMapper(job, keys), await pathMapper(job, keys, davCaps), await pathMapper(job, keys, s3Caps)]) {
        expect(await m.toDst(whole), `${bytes} whole`).toBe(`docs/${long}/a.txt`);
        expect(await m.toDst(split), `${bytes} split`).toBe(`docs/${long}/a.txt`);
      }
    }
  });

  it("decrypt: pieces with no last piece, or a last piece with no piece, are not encrypted names", async () => {
    const keys = await subkeys();
    const dec = await pathMapper(jobFixture({ transform: "decrypt", encryptNames: true }), keys, davCaps);
    const segments = splitStoredName(await encryptName(keys, nameOfBytes(255)));
    expect(segments).toHaveLength(4);
    const docs = await encryptName(keys, "docs");
    for (const path of [
      segments.slice(0, -1).join("/"),
      `${docs}/${segments.slice(0, -1).join("/")}`,
      segments[0]!,
      segments[3]!,
      `${docs}/${segments[3]!}`,
      segments.slice(1).join("/"), // the first piece missing: the joined name is not this name
    ]) {
      const err = await dec.toDst(path).catch((e: unknown) => e);
      expect(err, path.slice(0, 20)).toBeInstanceOf(NotEncryptedName);
      expect((err as Error).message).toBe(messages.NOT_ENCRYPTED_BY_APP);
    }
  });
});

describe("a decrypt job's source folder and long names (plan 2026-12-04 Ruling 20)", () => {
  it("a source folder that ends in a piece adds nothing to its children: they are not encrypted names", async () => {
    const keys = await subkeys();
    const [piece, last] = splitStoredName(await encryptName(keys, nameOfBytes(132)));
    const child = await encryptName(keys, "x");
    for (const srcPath of [`backup/${piece!}`, piece!]) {
      const job = jobFixture({ transform: "decrypt", encryptNames: true, srcPath });
      for (const m of [await pathMapper(job, keys), await pathMapper(job, keys, davCaps)]) {
        await expect(m.toDst(last!)).rejects.toBeInstanceOf(NotEncryptedName);
        await expect(m.toDst(`${last!}/${child}`)).rejects.toBeInstanceOf(NotEncryptedName);
      }
    }
  });

  it("a source folder that ends in a whole group maps its children as any other folder", async () => {
    const keys = await subkeys();
    const [piece, last] = splitStoredName(await encryptName(keys, nameOfBytes(132)));
    const job = jobFixture({ transform: "decrypt", encryptNames: true, srcPath: `backup/${piece!}/${last!}` });
    const m = await pathMapper(job, keys, davCaps);
    expect(await m.toDst(await encryptPath(keys, "a/b.txt"))).toBe("a/b.txt");
    const long = nameOfBytes(140);
    expect(await m.toDst(await encryptPath(keys, `a/${long}`, { splitOver: 255 }))).toBe(`a/${long}`);
  });
});

describe("clashKey", () => {
  it("paths that differ only in case or Unicode form share a key; other paths do not", () => {
    expect(clashKey("Docs/A.txt")).toBe(clashKey("docs/a.txt"));
    const nfc = "caf\u00e9.txt";
    const nfd = "cafe\u0301.txt";
    expect(nfc).not.toBe(nfd);
    expect(clashKey(nfc)).toBe(clashKey(nfd));
    expect(clashKey("CAFE\u0301.TXT")).toBe(clashKey(nfc)); // case and form at once
    expect(clashKey("a.txt")).not.toBe(clashKey("b.txt"));
    expect(clashKey("a/b.txt")).not.toBe(clashKey("ab.txt"));
  });
});

describe("clashCheckApplies", () => {
  const mayMerge = { caseSensitiveNames: false }; // WebDAV, SFTP, OneDrive, Dropbox
  const keepsApart = { caseSensitiveNames: true }; // S3, R2, Google Drive
  it("plain names to a destination that may merge names: checked", () => {
    expect(clashCheckApplies({ transform: "plain", encryptNames: false }, mayMerge)).toBe(true);
    expect(clashCheckApplies({ transform: "plain", encryptNames: true }, mayMerge)).toBe(true);
  });
  it("a destination that keeps names apart: checked only for a decrypt job with encrypted names", () => {
    expect(clashCheckApplies({ transform: "plain", encryptNames: false }, keepsApart)).toBe(false);
    expect(clashCheckApplies({ transform: "plain", encryptNames: true }, keepsApart)).toBe(false);
    expect(clashCheckApplies({ transform: "encrypt", encryptNames: false }, keepsApart)).toBe(false);
    expect(clashCheckApplies({ transform: "encrypt", encryptNames: true }, keepsApart)).toBe(false);
    expect(clashCheckApplies({ transform: "decrypt", encryptNames: false }, keepsApart)).toBe(false);
    // Plan 2026-12-04 Ruling 17: two stored forms of one long name decrypt to one path.
    expect(clashCheckApplies({ transform: "decrypt", encryptNames: true }, keepsApart)).toBe(true);
  });
  it("encrypt with encrypted names: never checked; encrypt without them, and decrypt, are", () => {
    expect(clashCheckApplies({ transform: "encrypt", encryptNames: true }, mayMerge)).toBe(false);
    expect(clashCheckApplies({ transform: "encrypt", encryptNames: false }, mayMerge)).toBe(true);
    expect(clashCheckApplies({ transform: "decrypt", encryptNames: true }, mayMerge)).toBe(true);
    expect(clashCheckApplies({ transform: "decrypt", encryptNames: false }, mayMerge)).toBe(true);
  });
});

describe("clashKeyFor (plan 2026-12-04 Ruling 17)", () => {
  const decrypting = { transform: "decrypt", encryptNames: true } as const;
  it("on a destination that keeps names apart the key is the exact path: names that differ only in case or form differ", () => {
    const key = clashKeyFor(decrypting, { caseSensitiveNames: true });
    expect(key("A/b.txt")).toBe("A/b.txt");
    expect(key("A/b.txt")).not.toBe(key("a/B.txt"));
    expect(key("caf\u00e9.txt")).not.toBe(key("cafe\u0301.txt"));
    expect(key("a/b.txt")).toBe(key("a/b.txt"));
  });
  it("on one that may merge names it is clashKey, as for any job checked there", () => {
    const dst = { caseSensitiveNames: false };
    const key = clashKeyFor(decrypting, dst);
    expect(key("A/b.txt")).toBe(key("a/B.txt"));
    expect(key("A/b.txt")).toBe(clashKey("A/b.txt"));
    expect(key("caf\u00e9.txt")).toBe(key("cafe\u0301.txt"));
    expect(clashKeyFor({ transform: "plain", encryptNames: false }, dst)("Docs/A.txt")).toBe(clashKey("Docs/A.txt"));
  });
  it("F2: on one that may drop dots and spaces at the end of a name (WebDAV, SFTP), the key drops them from each segment too", () => {
    const plain = { transform: "plain", encryptNames: false } as const;
    const key = clashKeyFor(plain, { caseSensitiveNames: false, trailingDotsSpacesMayFold: true });
    expect(key("contract.pdf.")).toBe(key("contract.pdf"));
    expect(key("Contract.PDF . ")).toBe(key("contract.pdf"));
    expect(key("dir./f")).toBe(key("dir/f"));
    expect(key("dir /F")).toBe(key("DIR/f"));
    expect(key("a.b/c")).not.toBe(key("ab/c")); // a dot inside a name stays
    expect(key("x .y")).not.toBe(key("x.y"));
    expect(key("A/b.txt")).toBe(clashKeyEnds("A/b.txt"));
    // Without the flag, today's key; with caseSensitiveNames, the exact path, flag or not.
    expect(clashKeyFor(plain, { caseSensitiveNames: false })("x.")).toBe(clashKey("x."));
    expect(clashKeyFor(plain, { caseSensitiveNames: true, trailingDotsSpacesMayFold: true })("x.")).toBe("x.");
  });
});

describe("trimSegmentEnds and clashKeyEnds (F2)", () => {
  it("drops the dots and spaces at the end of every segment, and nothing else", () => {
    expect(trimSegmentEnds("a. /b../c . .")).toBe("a/b/c");
    expect(trimSegmentEnds("a.b/ c/d")).toBe("a.b/ c/d");
    expect(trimSegmentEnds("...")).toBe("");
    expect(trimSegmentEnds("")).toBe("");
    expect(trimSegmentEnds("a//b.")).toBe("a//b");
    expect(clashKeyEnds("Café ./X.")).toBe(clashKey("café/x"));
  });

  it("is linear: a segment of many spaces followed by a letter, repeated, is read at once", () => {
    const hostile = `${" ".repeat(200_000)}x/`.repeat(5);
    expect(trimSegmentEnds(hostile)).toBe(hostile);
  });
});

describe("joinRel", () => {
  it("joins relative paths; an empty base or rel is dropped", () => {
    expect(joinRel("", "a/b")).toBe("a/b");
    expect(joinRel("backup", "a/b")).toBe("backup/a/b");
    expect(joinRel("backup/x", "")).toBe("backup/x");
  });
});

describe("hasUnsupportedSegment and recordablePath (audit C L-3)", () => {
  it("hasUnsupportedSegment refuses U+0000 and unpaired surrogates", () => {
    // The last two: a high surrogate followed by another high one (both lone), and a low one
    // before a high one.
    for (const p of ["a\u0000b", "dir/\u0000", "a\uD800b", "a\uDC00", "x/\uD83D", "a\uD800\uD83Db", "\uDE00\uD83D"]) {
      expect(hasUnsupportedSegment(p), JSON.stringify(p)).toBe(true);
    }
    // The empty, "." and ".." segments are still refused.
    for (const p of ["a//b", "./a", "a/..", ""]) expect(hasUnsupportedSegment(p), JSON.stringify(p)).toBe(true);
    expect(UNSUPPORTED_NAME).toBe(messages.UNSUPPORTED_NAME);
  });

  it("allows other controls and paired surrogates", () => {
    for (const p of ["a\tb", "a\nb", "a\u001fb", "a\u007fb", "😀.txt", "dir/\uD83D\uDE00/x", "a.txt"]) {
      expect(hasUnsupportedSegment(p), JSON.stringify(p)).toBe(false);
    }
  });

  it("recordablePath replaces exactly U+0000 and unpaired surrogates with U+FFFD and keeps paired ones", () => {
    expect(recordablePath("a\u0000b")).toBe("a\uFFFDb");
    expect(recordablePath("dir/\u0000\u0000")).toBe("dir/\uFFFD\uFFFD");
    expect(recordablePath("a\uD800b")).toBe("a\uFFFDb");
    expect(recordablePath("a\uDC00")).toBe("a\uFFFD");
    expect(recordablePath("x/\uD83D")).toBe("x/\uFFFD");
    // A low surrogate before a high one: both unpaired.
    expect(recordablePath("\uDC00\uD800")).toBe("\uFFFD\uFFFD");
    // A lone high surrogate before a valid pair: only the lone one is replaced.
    expect(recordablePath("\uD800\uD83D\uDE00")).toBe("\uFFFD😀");
    // Two high surrogates in a row: both lone.
    expect(recordablePath("a\uD800\uD83Db")).toBe("a\uFFFD\uFFFDb");
    // Paired surrogates, other controls and plain text are kept, and the result is supported.
    for (const p of ["😀.txt", "a\tb\n\u001f\u007f", "dir/plain.txt"]) expect(recordablePath(p)).toBe(p);
    expect(hasUnsupportedSegment(recordablePath("d/a\u0000\uD800b"))).toBe(false);
    // Repeated calls give the same answer (no regex state carried between calls).
    expect(recordablePath("a\u0000")).toBe("a\uFFFD");
    expect(recordablePath("a\u0000")).toBe("a\uFFFD");
    expect(hasUnsupportedSegment("a\u0000")).toBe(true);
    expect(hasUnsupportedSegment("a\u0000")).toBe(true);
  });
});

describe("checkLimits", () => {
  it("flags a 300-byte segment for WebDAV (255) but not for S3", () => {
    const long = "x".repeat(300);
    expect(checkLimits(`dir/${long}`, davCaps)).toBe(messages.nameTooLong(300, 255, false));
    expect(checkLimits(`dir/${long}`, s3Caps)).toBeNull();
  });

  it("(M12) refuses a backslash in a name bound for WebDAV, never for S3", () => {
    expect(checkLimits("backup/..\\..\\x", davCaps)).toBe(BACKSLASH_IN_NAME);
    expect(checkLimits("backup/a\\b.txt", davCaps)).toBe(BACKSLASH_IN_NAME);
    expect(checkLimits("backup/..\\..\\x", s3Caps)).toBeNull();
    expect(BACKSLASH_IN_NAME).not.toContain("backup");
  });

  it("counts UTF-8 bytes, not characters", () => {
    expect(checkLimits("é".repeat(150), davCaps)).toBe(messages.nameTooLong(300, 255, false));
    expect(checkLimits("é".repeat(127), davCaps)).toBeNull();
  });

  it("flags a path longer than the destination allows", () => {
    const path = Array.from({ length: 20 }, () => "y".repeat(250)).join("/"); // 5019 bytes
    expect(checkLimits(path, davCaps)).toBe(messages.pathTooLong(5019, 4096, false));
    expect(checkLimits(path, s3Caps)).toBe(messages.pathTooLong(5019, 1024, false));
  });

  it("too long with encrypted names names the remedy", () => {
    const long = "x".repeat(270);
    expect(checkLimits(`dir/${long}`, davCaps, { encryptedNames: true })).toBe(
      "name too long for this destination with encrypted names: 270 bytes, the limit is 255. Shorten the name, use plain names, or back up to S3, R2 or Google Drive",
    );
    const path = Array.from({ length: 20 }, () => "y".repeat(250)).join("/"); // 5019 bytes
    expect(checkLimits(path, davCaps, { encryptedNames: true })).toBe(
      "path too long for this destination with encrypted names: 5019 bytes, the limit is 4096. Use a shorter destination folder or fewer folder levels, use plain names, or back up to S3, R2 or Google Drive",
    );
  });

  it("too long with plain names", () => {
    const long = "x".repeat(270);
    for (const opts of [{}, { encryptedNames: false }]) {
      expect(checkLimits(`dir/${long}`, davCaps, opts)).toBe(
        "name too long for this destination: 270 bytes, the limit is 255. Shorten the name, or back up to S3, R2 or Google Drive",
      );
    }
    const path = Array.from({ length: 20 }, () => "y".repeat(250)).join("/");
    expect(checkLimits(path, davCaps)).toBe(
      "path too long for this destination: 5019 bytes, the limit is 4096. Use a shorter destination folder or fewer folder levels, or back up to S3, R2 or Google Drive",
    );
  });

  it("names neither the file nor the path in its message", () => {
    const secret = "tax-return-".padEnd(300, "z");
    expect(checkLimits(secret, davCaps)).not.toContain("tax");
  });

  it("limits are measured on the native name", () => {
    const caps = { ...s3Caps, maxNameBytes: 4 };
    const names = { native: (s: string) => `‛${s}`, display: (s: string) => s };
    // "‛ab" is 3 + 2 = 5 bytes natively; "ab" alone fits.
    expect(checkLimits("ab", caps, { names })).toBe(messages.nameTooLong(5, 4, false));
    expect(checkLimits("ab", caps)).toBeNull();
    // The path is the native segments joined with "/": "‛a/‛b" is 9 bytes.
    const short = { ...s3Caps, maxPathBytes: 8 };
    expect(checkLimits("a/b", short, { names })).toBe(messages.pathTooLong(9, 8, false));
    expect(checkLimits("a/b", short)).toBeNull();
  });

  it("an empty native segment counts zero bytes", () => {
    const names = { native: (s: string) => (s === "‛" ? "" : s), display: (s: string) => s };
    const caps = { ...s3Caps, maxNameBytes: 1, maxPathBytes: 2 };
    // Natively "a/" (2 bytes; its segments 1 and 0 bytes); as written "‛" is 3 bytes.
    expect(checkLimits("a/‛", caps, { names })).toBeNull();
    expect(checkLimits("a/‛", caps)).toBe(messages.nameTooLong(3, 1, false));
    expect(checkLimits("‛/‛", caps, { names })).toBeNull(); // "/": 1 byte
  });
});

describe("checkLimits and long encrypted names (plan 2026-12-04 Rulings 3 and 5)", () => {
  const enc = { encryptedNames: true };

  it("passes the split path of a 255-byte name on WebDAV, SFTP and Dropbox; on OneDrive it alone is over the 400-byte path", async () => {
    const keys = await subkeys();
    const rel = await encryptPath(keys, nameOfBytes(255), { splitOver: 255 });
    expect(rel.split("/")).toHaveLength(4);
    expect(utf8Bytes(rel)).toBe(460);
    for (const caps of [davCaps, sftpCaps, dropboxCaps]) {
      expect(checkLimits(`backup/${rel}`, caps, enc)).toBeNull();
      expect(checkLimits(`backup/${rel}`, caps)).toBeNull();
    }
    expect(onedriveCaps.maxPathBytes).toBe(400);
    expect(checkLimits(rel, onedriveCaps, enc)).toBe(messages.longNameOverPath(460, 400));
    expect(checkLimits(`backup/${rel}`, onedriveCaps, enc)).toBe(messages.longNameOverPath(460, 400));
    // With "Encode special names" on: measured on the native names, which are the same.
    expect(checkLimits(rel, onedriveEncoded.capabilities, { ...enc, names: onedriveEncoded.names! })).toBe(
      messages.longNameOverPath(460, 400),
    );
  });

  it("under a 400-byte path limit: a 132-byte name in a deep folder gets the path text, a 219-byte name the long-name text", async () => {
    const keys = await subkeys();
    const caps = { ...davCaps, maxPathBytes: 400 };
    // 132 bytes: 256 characters, 259 bytes as two segments; three folders of 47 characters above it.
    const deep = `backup/${await encryptPath(keys, `a/b/c/${nameOfBytes(132)}`, { splitOver: 255 })}`;
    expect(utf8Bytes(deep)).toBe(410);
    expect(checkLimits(deep, caps, enc)).toBe(messages.pathTooLong(410, 400, true));
    expect(checkLimits(await encryptPath(keys, nameOfBytes(132), { splitOver: 255 }), caps, enc)).toBeNull();
    // 219 bytes: 396 characters, 401 bytes as three segments; at the root or in a folder.
    const alone = await encryptPath(keys, nameOfBytes(219), { splitOver: 255 });
    expect(utf8Bytes(alone)).toBe(401);
    expect(checkLimits(alone, caps, enc)).toBe(messages.longNameOverPath(401, 400));
    expect(checkLimits(`backup/${alone}`, caps, enc)).toBe(messages.longNameOverPath(401, 400));
    // 218 bytes: 394 characters, 399 bytes: fits at the root, not in a folder.
    const fits = await encryptPath(keys, nameOfBytes(218), { splitOver: 255 });
    expect(utf8Bytes(fits)).toBe(399);
    expect(checkLimits(fits, caps, enc)).toBeNull();
    expect(checkLimits(`backup/${fits}`, caps, enc)).toBe(messages.pathTooLong(406, 400, true));
    // The text of plain names is unchanged: a plain job never splits.
    expect(checkLimits(alone, caps)).toBe(messages.pathTooLong(401, 400, false));
  });

  it("every name codec stores a piece and a last piece unchanged (Ruling 3)", () => {
    const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
    let seed = 0x5eed1234;
    const next = () => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed >>> 16;
    };
    const content = (n: number) => Array.from({ length: n }, () => ALPHABET[next() % 32]).join("");
    const cases = [
      ["0".padEnd(143, "a"), "1a", "1".padEnd(143, "7")],
      ...Array.from({ length: 40 }, () => [`0${content(142)}`, `1${content(1)}`, `1${content(142)}`]),
    ];
    for (const [piece, shortLast, longLast] of cases) {
      expect(isPieceSegment(piece!)).toBe(true);
      expect(piece).toHaveLength(LONG_NAME_SEGMENT);
      expect(longLast).toHaveLength(LONG_NAME_SEGMENT);
      for (const set of ["s3", "gdrive", "onedrive"] as const) {
        for (const segment of [piece!, shortLast!, longLast!]) {
          expect(NAME_CODECS[set].toNative(segment), `${set} ${segment}`).toBe(segment);
          expect(NAME_CODECS[set].toStandard(segment), `${set} ${segment}`).toBe(segment);
        }
      }
      // OneDrive with the option off: its own rules (restrictedNameError) pass them too.
      expect(restrictedNameError(`${piece}/${shortLast}/${longLast}`)).toBeNull();
    }
  });
});

describe("restrictedNameError (OneDrive's Windows-style name rules, plan 3C D10)", () => {
  // As OneDrive's capabilities will be: S3's limits, plus restricted names.
  const oneDriveCaps = { ...s3Caps, backslashInNames: false, restrictedNames: true };

  it.each([["a?b"], ["a:b"], ["a."], ["a "], [" a"], ["CON"], ["con.txt"], ["a|b"], ["a\u0001b"]])(
    "restrictedNameError refuses %j",
    (name) => {
      expect(restrictedNameError(name)).toBe(NAME_NOT_ALLOWED);
      expect(restrictedNameError(`backup/${name}/x.bin`)).toBe(NAME_NOT_ALLOWED); // any segment
    },
  );

  it.each([['a"b'], ["a*b"], ["a<b"], ["a>b"], ["a\\b"], ["a\u001fb"], ["a\u0000b"], ["PRN"], ["aux.tar.gz"], ["Nul"], ["com1"], ["LPT9.txt"]])(
    "also refuses %j",
    (name) => expect(restrictedNameError(name)).toBe(NAME_NOT_ALLOWED),
  );

  it("restrictedNameError accepts base32 names, #, %, &, +, ', unicode", async () => {
    for (const name of ["a#b", "50%", "a&b", "a+b", "it's", "ünïcödé 🚀.txt", "a.b.c", "console", "con-x.txt", "com10", ".hidden", "x .txt"]) {
      expect(restrictedNameError(`backup/${name}`), name).toBeNull();
    }
    // Encrypted names (lower-case base32, no padding) never trip it.
    const k = await subkeys();
    for (const name of ["CON", "a?b", "trailing.", " lead", "x".repeat(50)]) {
      const encrypted = await encryptName(k, name);
      expect(restrictedNameError(encrypted), name).toBeNull();
    }
    expect(restrictedNameError(await encryptPath(k, "CON/a?b/c."))).toBeNull();
  });

  it("checkLimits applies it only when caps.restrictedNames", () => {
    expect(checkLimits("backup/a?b.txt", oneDriveCaps)).toBe(NAME_NOT_ALLOWED);
    expect(checkLimits("backup/con.txt", oneDriveCaps)).toBe(NAME_NOT_ALLOWED);
    expect(checkLimits("backup/a?b.txt", s3Caps)).toBeNull();
    expect(checkLimits("backup/con.txt", { ...s3Caps, restrictedNames: false })).toBeNull();
    expect(checkLimits("backup/fine.txt", oneDriveCaps)).toBeNull();
    // The message never names the file.
    expect(NAME_NOT_ALLOWED).not.toContain("backup");
  });
});

describe("checkLimits for OneDrive with encodeNames on", () => {
  const onedrive = createOnedriveProvider(
    {
      clientId: "client-id",
      clientSecret: "client-secret",
      refreshToken: "refresh-token",
      tenant: "consumers",
      driveId: "f00dfacade123456",
      driveType: "personal",
      account: "someone@example.com",
    },
    { tokens: staticTokens("token") },
  );
  // As createProvider builds it (registry.ts).
  const encoded = withEncodedNames(onedrive, NAME_CODECS.onedrive, ONEDRIVE_ENCODED_CAPABILITIES);
  const caps = encoded.capabilities;
  const names = encoded.names!;

  it("with OneDrive's encoded capabilities no name is refused for its characters", () => {
    expect(caps).toMatchObject({ restrictedNames: false, backslashInNames: true, maxNameBytes: 255, maxPathBytes: 400 });
    expect(checkLimits("a:b/con.txt/x. ", caps, { names })).toBeNull();
    for (const name of ['a"b*c<d>e?f|g', "a\\b", "trail.", "trail ", " lead", "CON", "lpt1.tar.gz", "~$Report.docx", "desktop.ini", "a\u0001b"]) {
      expect(checkLimits(`backup/${name}`, caps, { names }), JSON.stringify(name)).toBeNull();
    }
    // Option off: the adapter's own capabilities, checks unchanged.
    expect(checkLimits("a:b/con.txt/x. ", onedrive.capabilities)).toBe(NAME_NOT_ALLOWED);
    expect(checkLimits("backup/a\\b", onedrive.capabilities)).toBe(BACKSLASH_IN_NAME);
  });

  it("a name that grows past 255 bytes when encoded is too long", () => {
    const name = `con.${"a".repeat(250)}`; // 254 bytes; natively `‛con.…`, 257
    expect(names.native(name)).toBe(`‛${name}`);
    expect(checkLimits(`backup/${name}`, caps, { names })).toContain("257 bytes");
    expect(checkLimits(`backup/${name}`, caps)).toBeNull(); // measured as written it would fit
  });
});

describe("checkLimits where the destination declares maxPathFormBytes (the pCloud plan of 2026-11-29, 10.1, R21)", () => {
  // The rule is a capability's, not pCloud's number: these rows use the form limit the adapter had
  // before E1 (4,096 less the fixed part of its longest one-path form), where step 7's paths meet it.
  const FIXED = MAX_FORM_BYTES - PCLOUD_PATH_FORM_BYTES;
  const narrow: Capabilities = { ...pcloudCaps, maxPathFormBytes: 4096 - FIXED };
  const LIMIT = 4096 - FIXED;
  /** pCloud's own capabilities without the field: every other type's rule (Ruling 19 of the long-names plan). */
  const { maxPathFormBytes: _dropped, ...withoutField } = pcloudCaps;
  /** A name of 40 bytes: longer than the 34-byte temp name, so the temp's path is never the longer one. */
  const LONG_NAME = `${"f".repeat(36)}.txt`;

  /** A path of `total` UTF-8 bytes: `folders` folders of `unit` (padded with "x"), then `name`. */
  function pathOf(total: number, folders: number, name: string, unit = "d"): string {
    const unitBytes = utf8Bytes(unit);
    let room = total - utf8Bytes(name) - folders; // one "/" after each folder
    const segs: string[] = [];
    for (let i = 0; i < folders; i++) {
      const bytes = Math.floor(room / (folders - i));
      segs.push(unit.repeat(Math.floor(bytes / unitBytes)) + "x".repeat(bytes % unitBytes));
      room -= bytes;
    }
    const path = [...segs, name].join("/");
    expect(utf8Bytes(path)).toBe(total);
    return path;
  }

  it("the field is pCloud's: MAX_FORM_BYTES (12,288, E1) less the longest fixed part; no other adapter declares it", () => {
    expect(MAX_FORM_BYTES).toBe(12_288);
    expect(pcloudCaps.maxPathFormBytes).toBe(PCLOUD_PATH_FORM_BYTES);
    expect(FIXED).toBeGreaterThan(0);
    for (const caps of [s3Caps, davCaps, sftpCaps, dropboxCaps, gdriveCaps, onedriveCaps, onedriveEncoded.capabilities]) {
      expect(caps.maxPathFormBytes).toBeUndefined();
    }
  });

  it("pathFormBytes is URLSearchParams's own length of '/' + the path: '/' is 3, a space 1, a two-byte letter 6", () => {
    expect(pathFormBytes("a/b")).toBe(new URLSearchParams({ path: "/a/b" }).toString().length - 5);
    expect(pathFormBytes("a/b")).toBe(3 + 1 + 3 + 1);
    expect(pathFormBytes("a b")).toBe(3 + 3);
    expect(pathFormBytes("é")).toBe(3 + 6);
    expect(pathFormBytes("a-b_c.d*e")).toBe(3 + 9);
  });

  it("the engine's temp name is TEMP_NAME_BYTES long (34), and the temp rule measures that", () => {
    const temp = `${TEMP_PREFIX}${"0".repeat(8)}-${"0".repeat(16)}`;
    expect(isTempName(temp)).toBe(true);
    expect(utf8Bytes(temp)).toBe(TEMP_NAME_BYTES);
    expect(TEMP_NAME_BYTES).toBe(34);
    expect(pathFormBytes(`d/${temp}`)).toBe(pathFormBytes(`d/${"x".repeat(34)}`));
  });

  it("an ASCII path of 3,966 bytes in 30 folders answers pathTooLongAsSent with its two numbers; the same bytes in 4 folders fit", () => {
    const deep = pathOf(3966, 30, LONG_NAME);
    const n = pathFormBytes(deep);
    expect(n).toBe(3966 + 30 * 2 + 3); // the 30 "/" inside count 3 instead of 1; the one in front (not in the path's own bytes) 3
    expect(n).toBeGreaterThan(LIMIT);
    expect(checkLimits(deep, narrow)).toBe(messages.pathTooLongAsSent(n, LIMIT, false));
    expect(checkLimits(deep, narrow, { encryptedNames: true })).toBe(messages.pathTooLongAsSent(n, LIMIT, true));
    // Four folders, not three: each folder stays under the 1,000-byte name limit.
    const shallow = pathOf(3966, 4, LONG_NAME);
    expect(pathFormBytes(shallow)).toBeLessThanOrEqual(LIMIT);
    expect(checkLimits(shallow, narrow)).toBeNull();
  });

  it("a non-ASCII path of 1,508 bytes is refused as sent (each byte 3)", () => {
    // A name of 44 bytes, longer than the temp's 34: the number is the path's own (with a shorter
    // name the temp's path beside it is the larger, and checkLimits answers that one).
    const p = pathOf(1508, 6, `${"é".repeat(20)}.txt`, "é");
    const n = pathFormBytes(p);
    expect(n).toBeGreaterThan(LIMIT);
    expect(checkLimits(p, narrow)).toBe(messages.pathTooLongAsSent(n, LIMIT, false));
  });

  it("a short name in a folder so deep that only the temp name's path is over the form: refused with the temp's number", () => {
    // A folder whose own form is 3,981 (3,960 bytes, 9 "/" inside at 3, and the "/" in front): the
    // path ("/a.bin") fits, the temp (34 bytes) does not.
    const dir = pathOf(3960, 9, "d".repeat(100));
    expect(pathFormBytes(dir)).toBe(3981);
    const path = `${dir}/a.bin`;
    const temp = `${dir}/${"x".repeat(TEMP_NAME_BYTES)}`;
    expect(pathFormBytes(path)).toBeLessThanOrEqual(LIMIT);
    expect(pathFormBytes(temp)).toBeGreaterThan(LIMIT);
    expect(utf8Bytes(temp)).toBeLessThanOrEqual(narrow.maxPathBytes);
    expect(checkLimits(path, narrow)).toBe(messages.pathTooLongAsSent(pathFormBytes(temp), LIMIT, false));
  });

  it("a space is measured as 1 byte, as URLSearchParams writes it (the expected number is its own)", () => {
    const p = pathOf(3966, 4, LONG_NAME, "a b ");
    const n = new URLSearchParams({ path: `/${p}` }).toString().length - "path=".length;
    expect(pathFormBytes(p)).toBe(n);
    expect(n).toBeLessThanOrEqual(LIMIT);
    expect(checkLimits(p, narrow)).toBeNull();
    // Counted at 3, its spaces would put it over.
    const spaces = p.split(" ").length - 1;
    expect(n + spaces * 2).toBeGreaterThan(LIMIT);
  });

  it("with previous versions on, a path that fits while its version path does not answers VERSION_PATH_TOO_LONG", () => {
    // The version path adds "/.ecs-versions" and "/<stamp>": 38 bytes more as sent. 30 folders: the
    // path's form is 69 bytes over its own bytes, so the version path is refused by the form alone.
    const rel = pathOf(LIMIT - 79, 30, LONG_NAME);
    const dst = `out/${rel}`;
    expect(pathFormBytes(dst)).toBe(LIMIT - 10);
    expect(checkLimits(dst, narrow)).toBeNull();
    const vpath = versionPathFor({ dstPath: "out" }, dst, 0);
    expect(pathFormBytes(vpath)).toBe(LIMIT + 28);
    expect(utf8Bytes(vpath)).toBeLessThanOrEqual(narrow.maxPathBytes);
    expect(versionLimitError({ dstPath: "out" }, dst, narrow)).toBe(VERSION_PATH_TOO_LONG);
    expect(versionLimitError({ dstPath: "out" }, dst, withoutField)).toBeNull();
  });

  it("(a) versionLimitError measures no temp: a version path whose own form fits while a temp beside it would not is null; checkLimits without the option refuses it", () => {
    // The version's name is the 19-character stamp; a temp beside it would be 15 bytes longer.
    let rel = pathOf(LIMIT - 60, 4, LONG_NAME);
    const versionOf = (r: string) => versionPathFor({ dstPath: "out" }, `out/${r}`, 0);
    // Grow the last folder until the version path's own form is the limit.
    while (pathFormBytes(versionOf(rel)) < LIMIT) rel = `d${rel}`;
    const vpath = versionOf(rel);
    expect(pathFormBytes(vpath)).toBe(LIMIT);
    expect(utf8Bytes(vpath)).toBeLessThanOrEqual(narrow.maxPathBytes);
    expect(versionLimitError({ dstPath: "out" }, `out/${rel}`, narrow)).toBeNull();
    expect(checkLimits(vpath, narrow, { noTemp: true })).toBeNull();
    expect(checkLimits(vpath, narrow)).toBe(messages.pathTooLongAsSent(LIMIT - 19 + TEMP_NAME_BYTES, LIMIT, false));
  });

  it("(b) with the field declared, a path within maxPathBytes whose temp's path is over it (a name of 5 bytes in a folder of 3,990) answers pathTooLongForTemp; without the field it fits as before", () => {
    const dir = pathOf(3990, 4, "d".repeat(200));
    const path = `${dir}/a.bin`;
    expect(utf8Bytes(path)).toBe(3996);
    expect(checkLimits(path, pcloudCaps)).toBe(messages.pathTooLongForTemp(3990 + 1 + TEMP_NAME_BYTES, 4000, false));
    expect(checkLimits(path, pcloudCaps, { encryptedNames: true })).toBe(messages.pathTooLongForTemp(4025, 4000, true));
    expect(checkLimits(path, withoutField)).toBeNull();
    // The 30-folder path of the first row, too: refused only where the field is declared.
    expect(checkLimits(pathOf(3966, 30, LONG_NAME), withoutField)).toBeNull();
    // A name of 34 bytes or more: its temp is never longer than the path itself.
    expect(checkLimits(`${pathOf(3955, 4, "d".repeat(100))}/${"n".repeat(TEMP_NAME_BYTES)}`, pcloudCaps)).toBeNull();
  });

  it("(c) with pCloud's real numbers (MAX_FORM_BYTES 12,288, maxPathBytes 4,000) no path of at most 4,000 bytes is refused by the form rule: ASCII, spaces, '/' in every other place, two-, three- and four-byte characters", () => {
    const families: [string, (total: number) => string][] = [
      ["ascii", (t) => pathOf(t, 4, LONG_NAME)],
      ["spaces", (t) => pathOf(t, 4, LONG_NAME, " ")],
      ["slashes", (t) => `${"a/".repeat(Math.floor((t - 40) / 2))}${"a".repeat((t - 40) % 2)}${LONG_NAME}`],
      ["two-byte", (t) => pathOf(t, 5, LONG_NAME, "é")],
      ["three-byte", (t) => pathOf(t, 5, LONG_NAME, "日")],
      ["four-byte", (t) => pathOf(t, 5, LONG_NAME, String.fromCodePoint(0x1f600))],
      ["short names", (t) => pathOf(t, 5, "a.bin", String.fromCodePoint(0x1f600))],
    ];
    for (const [label, make] of families) {
      for (const total of [100, 1000, 2954, 3966, 3990, 3999, 4000]) {
        const p = make(total);
        expect(utf8Bytes(p), `${label} ${total}`).toBeLessThanOrEqual(4000);
        expect(pathFormBytes(p), `${label} ${total}`).toBeLessThanOrEqual(PCLOUD_PATH_FORM_BYTES);
        const answer = checkLimits(p, pcloudCaps);
        expect(answer ?? "", `${label} ${total}`).not.toContain("in the encoded form");
      }
    }
    // The worst case of all: every byte 3 as sent, 4,000 bytes and the leading "/".
    expect(3 * 4001).toBeLessThanOrEqual(PCLOUD_PATH_FORM_BYTES);
  });
});
