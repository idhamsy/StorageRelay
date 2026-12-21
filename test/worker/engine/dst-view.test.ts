// The plan step's view of the destination (plan 2026-11-23 "transfer speed", Task 4, R12, R13):
// `lookup` answers what `dst.stat` would, from one listing of the job's destination folder where
// that listing settles it, and with `dst.stat` itself wherever it does not (a folder or a deeper
// path under a listed name, a doubtful name, a spelling the server may fold onto a listed one).
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { DstView, ENTRY_OVERHEAD_BYTES, PLAN_LIST_ENTRIES, PLAN_LIST_PAGES, PLAN_VIEW_PATH_BYTES } from "../../../src/engine/dst-view.js";
import { staticTokens } from "../../../src/oauth/tokens.js";
import { withEncodedNames } from "../../../src/providers/encoded-names.js";
import { createGdriveProvider } from "../../../src/providers/gdrive.js";
import type { ExportSizeCache } from "../../../src/providers/gdrive-export.js";
import { boundedText } from "../../../src/providers/http.js";
import { NAME_CODECS } from "../../../src/providers/name-codec.js";
import { createOnedriveProvider } from "../../../src/providers/onedrive.js";
import { ONEDRIVE_ENCODED_CAPABILITIES } from "../../../src/providers/registry.js";
import {
  Fatal,
  Transient,
  connectFatal,
  type Capabilities,
  type Entry,
  type ListPage,
  type Provider,
} from "../../../src/providers/types.js";
import { createFakeGdrive } from "../../fakes/fake-gdrive.js";
import { createFakeGraph } from "../../fakes/fake-graph.js";
import { cleanUpSftp, closeSftpProviders, privateDropbox, privatePcloud, privateS3, privateSftp, privateWebdav } from "./helpers.js";

afterEach(async () => {
  await closeSftpProviders();
});

afterAll(async () => {
  await cleanUpSftp();
});

type Viewed = Pick<Provider, "list" | "stat" | "capabilities" | "names">;

interface Calls {
  list: number;
  stat: number;
  /** Listings in flight now, and the most ever at once. */
  inFlight: number;
  maxInFlight: number;
  /** The folder of every `list` call (each page), and the path of every `stat` call, in order. */
  lists: string[];
  stats: string[];
}

/** `p`, counting its `list` and `stat` calls and the listings in flight. */
function recording<P extends Viewed>(p: P): { provider: P; calls: Calls } {
  const calls: Calls = { list: 0, stat: 0, inFlight: 0, maxInFlight: 0, lists: [], stats: [] };
  const provider = new Proxy(p, {
    get(target, key) {
      if (key === "list") {
        return async (dir: string, cursor?: string) => {
          calls.list++;
          calls.lists.push(dir);
          calls.inFlight++;
          calls.maxInFlight = Math.max(calls.maxInFlight, calls.inFlight);
          try {
            // A turn of the event loop, so overlapping listings would show.
            await new Promise((resolve) => setTimeout(resolve, 1));
            return await target.list(dir, cursor);
          } finally {
            calls.inFlight--;
          }
        };
      }
      if (key === "stat") {
        return async (path: string) => {
          calls.stat++;
          calls.stats.push(path);
          return target.stat(path);
        };
      }
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  return { provider, calls };
}

/** `p` with `list` replaced. */
function withList<P extends Viewed>(p: P, list: (dir: string, cursor?: string) => Promise<ListPage>): P {
  return new Proxy(p, {
    get(target, key) {
      if (key === "list") return list;
      const v = Reflect.get(target, key) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

/** What the plan reads of an entry: the path, size, kind and mtime to the second (listings may carry milliseconds). */
const seen = (e: Entry | null) =>
  e === null ? null : { path: e.path, size: e.size, isDir: e.isDir, second: e.mtime === null ? null : Math.floor(e.mtime / 1000) };

const file = (path: string, size = 1, extra: Partial<Entry> = {}): Entry => ({ path, size, mtime: 1_700_000_000_000, isDir: false, validator: null, ...extra });

/** A provider answering `list` and `stat` from a script (case-sensitive unless told otherwise). */
function scripted(
  list: (dir: string, cursor?: string) => Promise<ListPage>,
  opts: { caseSensitiveNames?: boolean; stat?: (path: string) => Promise<Entry | null> } = {},
): Viewed {
  return {
    capabilities: { caseSensitiveNames: opts.caseSensitiveNames ?? true } as Capabilities,
    list,
    stat: opts.stat ?? (async (path: string) => file(path, 42)),
  };
}

const NEWER = 1_700_000_000_000 + 86_400_000;

// ------------------------------------------------------------------------------- OneDrive fake

const DRIVE = "f00dfacade123456";

/** A private fake drive (names fold without case, as OneDrive's do) and a provider over it. */
function privateOnedrive(): { provider: Provider; put(path: string, size: number): Promise<void> } {
  const fake = createFakeGraph({ driveId: DRIVE });
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => fake.handle(new Request(input, init))) as typeof fetch;
  const provider = createOnedriveProvider(
    {
      clientId: "client-id",
      clientSecret: "client-secret",
      refreshToken: "refresh-token",
      tenant: "consumers",
      driveId: DRIVE,
      driveType: "personal",
      account: "someone@example.com",
    },
    { fetch: fetchFn, tokens: staticTokens("token"), retry: { sleep: async () => {} }, sleep: async () => {} },
  );
  return {
    provider,
    async put(path, size) {
      const r = await fake.handle(
        new Request("https://graph.microsoft.com/__mutate", {
          method: "POST",
          body: JSON.stringify({ path: `/${path}`, bytes: btoa("x".repeat(size)) }),
          headers: { "content-type": "application/json" },
        }),
      );
      await r.body?.cancel();
      expect(r.status).toBe(204);
    },
  };
}

// ---------------------------------------------------------------------------- Google Drive fake

const GDRIVE_ORIGIN = "https://www.googleapis.com";
const GDRIVE_TOKEN = "view-token-gdrive";
const GOOGLE_DOC = "application/vnd.google-apps.document";

/**
 * A private fake Drive (names kept apart by case; a name may be listed twice) and a provider over
 * it, with an export-size cache in memory, so Google documents are listed under their exported
 * names with `sizeMayDiffer` (as the registry builds every Drive provider).
 */
function privateGdrive(): {
  provider: Provider;
  put(path: string, size: number): Promise<void>;
  mutate(body: Record<string, unknown>): Promise<void>;
} {
  const fake = createFakeGdrive({ isLive: (t) => t === GDRIVE_TOKEN });
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => fake.handle(new Request(input, init))) as typeof fetch;
  const rows = new Map<string, { modifiedTime: string; size: number }>();
  const exportSizes: ExportSizeCache = {
    get: async (fileId) => rows.get(fileId) ?? null,
    put: async (fileId, modifiedTime, size) => {
      rows.set(fileId, { modifiedTime, size });
    },
  };
  const provider = createGdriveProvider(
    { clientId: "client-id", clientSecret: "client-secret", refreshToken: "refresh-token", account: "me@example.com", accountId: "00000000000000000001" },
    { fetch: fetchFn, tokens: staticTokens(GDRIVE_TOKEN), retry: { sleep: async () => {} }, exportSizes },
  );
  const mutate = async (body: Record<string, unknown>) => {
    const r = await fake.handle(
      new Request(`${GDRIVE_ORIGIN}/__mutate`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    );
    await r.body?.cancel();
    expect([200, 204]).toContain(r.status);
  };
  return {
    provider,
    mutate,
    put: (path, size) => {
      const slash = path.lastIndexOf("/");
      return mutate({ parent: `/${path.slice(0, slash)}`, name: path.slice(slash + 1), bytes: btoa("x".repeat(size)) });
    },
  };
}

// ------------------------------------------------------------------------------------- tests

describe("DstView: a destination folder that is missing or empty (R12)", () => {
  it("(1) the root missing (WebDAV): 20 lookups in 5 folders are null after one list, no stat", async () => {
    const fake = privateWebdav("view-missing");
    const { provider, calls } = recording(fake.provider);
    const view = new DstView(provider, "backup");
    const paths = Array.from({ length: 20 }, (_, i) => `backup/f${i % 5}/x${i}.bin`);
    expect(await Promise.all(paths.map((p) => view.lookup(p)))).toEqual(paths.map(() => null));
    expect(calls).toMatchObject({ list: 1, stat: 0 });
    expect(view.requests).toBe(1);
    // Today's answers too.
    for (const p of paths.slice(0, 3)) expect(await fake.provider.stat(p)).toBeNull();
  });

  it("(2) the root there and empty: the same counts (WebDAV); S3 with nothing under the prefix: 1 list, 0 stat", async () => {
    const dav = privateWebdav("view-empty");
    // An empty "backup": the fake creates the remote's base folder and "backup" with the file
    // (a MKCOL would get 409, the private fake has no base folder), then the file goes.
    await dav.put("backup/seed.bin", 1);
    await dav.remove("backup/seed.bin");
    const s3 = privateS3("view-empty");
    for (const fake of [dav, s3]) {
      const { provider, calls } = recording(fake.provider);
      const view = new DstView(provider, "backup");
      const paths = Array.from({ length: 20 }, (_, i) => `backup/f${i % 5}/x${i}.bin`);
      expect(await Promise.all(paths.map((p) => view.lookup(p)))).toEqual(paths.map(() => null));
      expect(calls).toMatchObject({ list: 1, stat: 0 });
      expect(view.requests).toBe(1);
    }
  });

  it("listNothing: every lookup is one stat, no listing (today's plan)", async () => {
    const fake = privateWebdav("view-nothing");
    await fake.put("backup/a.bin", 3);
    const { provider, calls } = recording(fake.provider);
    const view = new DstView(provider, "backup", { listNothing: true });
    expect(seen(await view.lookup("backup/a.bin"))).toEqual(seen(await fake.provider.stat("backup/a.bin")));
    expect(await view.lookup("backup/new/b.bin")).toBeNull();
    expect(calls).toMatchObject({ list: 0, stat: 2 });
    expect(view.requests).toBe(2);
  });

  it("the constants are the plan's (R13)", () => {
    expect(PLAN_LIST_PAGES).toBe(5);
    expect(PLAN_LIST_ENTRIES).toBe(10_000);
    expect(PLAN_VIEW_PATH_BYTES).toBe(16 * 1024 * 1024);
    expect(ENTRY_OVERHEAD_BYTES).toBe(160);
  });

  it("(Task 4 review I1) every listed name counts its fixed share: a root of 100 one-letter names does not fit in 100 × ENTRY_OVERHEAD_BYTES", async () => {
    const names = Array.from({ length: 100 }, (_, i) => `n${i}`);
    const dst = scripted(async (dir) => ({ entries: names.map((n) => file(`${dir}/${n}`)) }));
    const { provider, calls } = recording(dst);
    // Paths and keys alone are about 1,000 bytes: far under the cap without the fixed share.
    const view = new DstView(provider, "backup", { maxPathBytes: 100 * ENTRY_OVERHEAD_BYTES });
    expect(await view.lookup("backup/n1")).toEqual(file("backup/n1", 42)); // unlistable: asked with stat
    expect(calls).toMatchObject({ list: 1, stat: 1 });
  });
});

describe("DstView: a listed root", () => {
  for (const kind of ["webdav", "s3"] as const) {
    it(`(3) ${kind}: a root-level file from the listing; a new folder null; under a listed folder and the folder itself, stat`, async () => {
      const fake = kind === "webdav" ? privateWebdav("view-listed") : privateS3("view-listed");
      await fake.put("backup/a.bin", 7, NEWER);
      await fake.put("backup/kept/x.bin", 9, NEWER);
      const { provider, calls } = recording(fake.provider);
      const view = new DstView(provider, "backup");

      const a = await view.lookup("backup/a.bin");
      expect(a).not.toBeNull();
      expect(seen(a)).toEqual(seen(await fake.provider.stat("backup/a.bin")));
      expect(calls).toMatchObject({ list: 1, stat: 0 });

      expect(await view.lookup("backup/new/y.bin")).toBeNull();
      expect(calls.stat).toBe(0);

      expect(seen(await view.lookup("backup/kept/x.bin"))).toEqual(seen(await fake.provider.stat("backup/kept/x.bin")));
      expect(calls.stat).toBe(1);

      // A folder at the name is never taken from the listing: what `stat` answers is what the plan sees.
      const kept = await view.lookup("backup/kept");
      expect(seen(kept)).toEqual(seen(await fake.provider.stat("backup/kept")));
      if (kind === "webdav") expect(kept?.isDir).toBe(true);
      else expect(kept).toBeNull(); // S3: the prefix kept/ is no object kept; HEAD answers null
      expect(calls).toMatchObject({ list: 1, stat: 2 });
      expect(view.requests).toBe(3);
    });
  }

  it("(4) six lookups at once on a fresh view: one list, never more than one listing in flight", async () => {
    const fake = privateWebdav("view-once");
    await fake.put("backup/a.bin", 7);
    await fake.put("backup/kept/x.bin", 9);
    const { provider, calls } = recording(fake.provider);
    const view = new DstView(provider, "backup");
    const paths = ["backup/a.bin", "backup/b.bin", "backup/new/c.bin", "backup/kept/x.bin", "backup/a.bin", "backup/new/d.bin"];
    const answers = await Promise.all(paths.map((p) => view.lookup(p)));
    for (const [i, p] of paths.entries()) expect(seen(answers[i] ?? null), p).toEqual(seen(await fake.provider.stat(p)));
    expect(calls.list).toBe(1);
    expect(calls.maxInFlight).toBe(1);
    expect(calls.stat).toBe(1); // kept/x.bin only
  });

  it("(5) a root listing over PLAN_LIST_ENTRIES (3 pages of 4,000): unlistable; every later lookup is a stat and nothing lists again", async () => {
    const pages: string[] = [];
    const dst = scripted(async (dir, cursor) => {
      pages.push(cursor ?? "");
      const n = cursor === undefined ? 0 : Number(cursor);
      return {
        entries: Array.from({ length: 4000 }, (_, i) => file(`${dir}/p${n}-${i}.bin`)),
        cursor: String(n + 1),
      };
    });
    const { provider, calls } = recording(dst);
    const view = new DstView(provider, "backup");
    expect(await view.lookup("backup/p0-1.bin")).toEqual(file("backup/p0-1.bin", 42));
    expect(await view.lookup("backup/new.bin")).toEqual(file("backup/new.bin", 42));
    expect(await view.lookup("backup/new/x.bin")).toEqual(file("backup/new/x.bin", 42));
    expect(pages).toEqual(["", "1", "2"]); // 12,000 > 10,000 after the third page: no fourth
    expect(calls).toMatchObject({ list: 3, stat: 3 });
    expect(view.requests).toBe(6);
  });

  it("a listing still paging after PLAN_LIST_PAGES pages is unlistable without a further request", async () => {
    const dst = scripted(async (dir, cursor) => ({
      entries: [file(`${dir}/c${cursor ?? "0"}.bin`)],
      cursor: String(Number(cursor ?? "0") + 1),
    }));
    const { provider, calls } = recording(dst);
    const view = new DstView(provider, "backup");
    expect(await view.lookup("backup/c0.bin")).toEqual(file("backup/c0.bin", 42));
    expect(calls).toMatchObject({ list: PLAN_LIST_PAGES, stat: 1 });
  });

  it("a listing of several pages within the budgets is listed: names on every page are found", async () => {
    const dst = scripted(async (dir, cursor) =>
      cursor === undefined ? { entries: [file(`${dir}/one.bin`, 5)], cursor: "2" } : { entries: [file(`${dir}/two.bin`, 6)] },
    );
    const { provider, calls } = recording(dst);
    const view = new DstView(provider, "backup");
    expect(await view.lookup("backup/one.bin")).toEqual(file("backup/one.bin", 5));
    expect(await view.lookup("backup/two.bin")).toEqual(file("backup/two.bin", 6));
    expect(await view.lookup("backup/three.bin")).toBeNull();
    expect(calls).toMatchObject({ list: 2, stat: 0 });
  });

  it("(6) the root is a file: a listing that fails Fatal makes every lookup a stat", async () => {
    const fake = privateWebdav("view-file-root");
    await fake.put("backup", 5);
    const failing = withList(fake.provider, async () => {
      throw new Fatal("webdav PROPFIND did not describe the requested folder");
    });
    const { provider, calls } = recording(failing);
    const view = new DstView(provider, "backup");
    for (const p of ["backup/a.bin", "backup/new/b.bin"]) {
      expect(seen(await view.lookup(p))).toEqual(seen(await fake.provider.stat(p)));
    }
    expect(calls).toMatchObject({ list: 1, stat: 2 });
    expect(view.requests).toBe(3);

    // The WebDAV fake itself lists a file as an empty folder: its answers are still stat's (null).
    const real = recording(fake.provider);
    const direct = new DstView(real.provider, "backup");
    for (const p of ["backup/a.bin", "backup/new/b.bin"]) {
      expect(seen(await direct.lookup(p))).toEqual(seen(await fake.provider.stat(p)));
    }
  });

  it("(6) a Transient listing rejects the lookup, leaves no state, and a later lookup lists again", async () => {
    const fake = privateWebdav("view-transient");
    await fake.put("backup/a.bin", 5);
    let fail = true;
    const flaky = withList(fake.provider, async (dir, cursor) => {
      if (fail) {
        fail = false;
        throw new Transient("webdav PROPFIND failed: HTTP 503", { status: 503 });
      }
      return fake.provider.list(dir, cursor);
    });
    const { provider, calls } = recording(flaky);
    const view = new DstView(provider, "backup");
    await expect(view.lookup("backup/a.bin")).rejects.toBeInstanceOf(Transient);
    expect(seen(await view.lookup("backup/a.bin"))).toEqual(seen(await fake.provider.stat("backup/a.bin")));
    expect(calls).toMatchObject({ list: 2, stat: 0 });
  });

  it("a connect failure no retry fixes (HostNotAllowed and the like) is thrown, never taken for an unlistable folder", async () => {
    const dst = scripted(async () => {
      throw connectFatal("HostKeyMismatch", "sftp connect failed");
    });
    const { provider, calls } = recording(dst);
    const view = new DstView(provider, "backup");
    await expect(view.lookup("backup/a.bin")).rejects.toMatchObject({ code: "HostKeyMismatch" });
    expect(calls.stat).toBe(0);
  });

  it("(7) a name reported unsupported, listed twice, or whose size is settled only when read: stat; an unaddressable name: the whole root is unlistable", async () => {
    const dst = scripted(async (dir) => ({
      entries: [
        file(`${dir}/a.bin`, 3),
        file(`${dir}/twice.bin`, 3),
        file(`${dir}/twice.bin`, 4),
        file(`${dir}/doc.docx`, 3, { sizeMayDiffer: true }),
      ],
      unsupported: [{ path: `${dir}/link`, isDir: true, reason: "link" }],
    }));
    const { provider, calls } = recording(dst);
    const view = new DstView(provider, "backup");
    expect(await view.lookup("backup/a.bin")).toEqual(file("backup/a.bin", 3));
    expect(calls.stat).toBe(0);
    expect(await view.lookup("backup/twice.bin")).toEqual(file("backup/twice.bin", 42));
    expect(await view.lookup("backup/doc.docx")).toEqual(file("backup/doc.docx", 42));
    expect(await view.lookup("backup/link")).toEqual(file("backup/link", 42));
    expect(await view.lookup("backup/link/x.bin")).toEqual(file("backup/link/x.bin", 42));
    expect(await view.lookup("backup/other.bin")).toBeNull();
    expect(calls).toMatchObject({ list: 1, stat: 4 });

    const odd = recording(
      scripted(async (dir) => ({ entries: [file(`${dir}/a.bin`)], unsupported: [{ path: `${dir}/%FF`, isDir: false, reason: "unaddressable" }] })),
    );
    const v2 = new DstView(odd.provider, "backup");
    expect(await v2.lookup("backup/new.bin")).toEqual(file("backup/new.bin", 42));
    expect(await v2.lookup("backup/a.bin")).toEqual(file("backup/a.bin", 42));
    expect(odd.calls).toMatchObject({ list: 1, stat: 2 });
  });

  it("an empty-name unsupported (S3 'dir//') is no name a lookup can hold: the root stays listed", async () => {
    const dst = scripted(async (dir) => ({ entries: [file(`${dir}/a.bin`, 3)], unsupported: [{ path: `${dir}/`, isDir: true, encodable: true }] }));
    const { provider, calls } = recording(dst);
    const view = new DstView(provider, "backup");
    expect(await view.lookup("backup/a.bin")).toEqual(file("backup/a.bin", 3));
    expect(await view.lookup("backup/b.bin")).toBeNull();
    expect(calls).toMatchObject({ list: 1, stat: 0 });
  });

  it("an entry the listing places outside the folder: the root is unlistable (never guessed)", async () => {
    const dst = scripted(async () => ({ entries: [file("elsewhere/a.bin", 3)] }));
    const { provider, calls } = recording(dst);
    const view = new DstView(provider, "backup");
    expect(await view.lookup("backup/b.bin")).toEqual(file("backup/b.bin", 42));
    expect(calls).toMatchObject({ list: 1, stat: 1 });
  });

  it("the remote's root as the job's folder (''): lookups below it work the same", async () => {
    const fake = privateS3("view-remote-root");
    await fake.put("a.bin", 4);
    const { provider, calls } = recording(fake.provider);
    const view = new DstView(provider, "");
    expect(seen(await view.lookup("a.bin"))).toEqual(seen(await fake.provider.stat("a.bin")));
    expect(await view.lookup("new/b.bin")).toBeNull();
    expect(calls).toMatchObject({ list: 1, stat: 0 });
  });
});

describe("DstView: the memory caps (R13)", () => {
  it("(8) a listing that fails Fatal 'response is too large' (MAX_LISTING_BYTES): unlistable, lookups are stats, nothing retried", async () => {
    // What WebDAV's and SFTP's adapters throw past MAX_LISTING_BYTES: a Fatal, never retryable.
    const tooLarge = await boundedText(new Response("x".repeat(64)), "webdav PROPFIND", 16).then(
      () => null,
      (e: unknown) => e,
    );
    expect(tooLarge).toBeInstanceOf(Fatal);
    expect((tooLarge as Fatal).retryable).toBe(false);
    expect((tooLarge as Fatal).message).toBe("webdav PROPFIND response is too large");

    const fake = privateWebdav("view-too-large");
    await fake.put("backup/a.bin", 5);
    const { provider, calls } = recording(
      withList(fake.provider, async () => {
        throw new Fatal("webdav PROPFIND response is too large");
      }),
    );
    const view = new DstView(provider, "backup");
    for (const p of ["backup/a.bin", "backup/b.bin", "backup/new/c.bin"]) {
      expect(seen(await view.lookup(p))).toEqual(seen(await fake.provider.stat(p)));
    }
    expect(calls).toMatchObject({ list: 1, stat: 3 });
  });

  it("(8) maxPathBytes 1000 and a root listing of about 2,000 path bytes: unlistable, the entries read are not kept", async () => {
    const fake = privateWebdav("view-path-bytes");
    const names = Array.from({ length: 20 }, (_, i) => `${"n".repeat(90)}${String(i).padStart(2, "0")}.bin`);
    for (const n of names) await fake.put(`backup/${n}`, 3);
    const { provider, calls } = recording(fake.provider);
    const view = new DstView(provider, "backup", { maxPathBytes: 1000 });
    expect(seen(await view.lookup(`backup/${names[0]}`))).toEqual(seen(await fake.provider.stat(`backup/${names[0]}`)));
    expect(await view.lookup("backup/new.bin")).toBeNull(); // stat's answer, asked
    expect(calls).toMatchObject({ list: 1, stat: 2 });

    // The same listing within the default cap: answered from it.
    const wide = recording(fake.provider);
    const v2 = new DstView(wide.provider, "backup");
    expect(seen(await v2.lookup(`backup/${names[0]}`))).toEqual(seen(await fake.provider.stat(`backup/${names[0]}`)));
    expect(wide.calls).toMatchObject({ list: 1, stat: 0 });
  });
});

describe("DstView: a destination that lists two folders at once at most (scanConcurrency <= 2: pCloud; Task 4 review F1)", () => {
  // Measured 2026-12-18 (test/measure/pcloud-listing-memory.test.ts, SR_VIEW=full): a view full to
  // PLAN_VIEW_PATH_BYTES held ~24 MiB over the baseline, and an 8 MiB pCloud listing of wide names
  // parsed beside it did not fit the 64 MiB budget. So on such a destination a listing below the
  // root first gives back every other listed folder below the root; only the root's stays.
  async function twoFolders(side: { put(path: string, size: number): Promise<void> }): Promise<void> {
    await side.put("backup/a/a1.bin", 3);
    await side.put("backup/a/a2.bin", 4);
    await side.put("backup/b/b1.bin", 5);
    await side.put("backup/b/b2.bin", 6);
  }

  it("pCloud: listing b gives back a's listing; a later lookup in a lists it again, and every answer equals dst.stat's", async () => {
    const pc = privatePcloud();
    expect(pc.provider.capabilities.scanConcurrency).toBeLessThanOrEqual(2);
    await twoFolders({ put: (p, n) => pc.seed(p, new Uint8Array(n)) });
    const { provider, calls } = recording(pc.provider);
    const view = new DstView(provider, "backup");
    const asks = ["backup/a/a1.bin", "backup/a/a2.bin", "backup/b/b1.bin", "backup/b/b2.bin"];
    for (const p of asks) expect(seen(await view.lookup(p)), p).toEqual(seen(await pc.provider.stat(p)));
    expect(calls.lists).toEqual(["backup", "backup/a", "backup/b"]);
    expect(calls.stats).toEqual(["backup/a/a1.bin", "backup/b/b1.bin"]);
    // a was forgotten when b was listed: its next lookup lists it again (b goes), answers stay right.
    expect(seen(await view.lookup("backup/a/a1.bin"))).toEqual(seen(await pc.provider.stat("backup/a/a1.bin")));
    expect(await view.lookup("backup/a/new.bin")).toBeNull();
    expect(await pc.provider.stat("backup/a/new.bin")).toBeNull();
    expect(calls.lists).toEqual(["backup", "backup/a", "backup/b", "backup/a"]);
    // b, forgotten in turn, is listed again too; the root is never listed twice.
    expect(seen(await view.lookup("backup/b/b2.bin"))).toEqual(seen(await pc.provider.stat("backup/b/b2.bin")));
    expect(await view.lookup("backup/c.bin")).toBeNull();
    expect(calls.lists).toEqual(["backup", "backup/a", "backup/b", "backup/a", "backup/b"]);
    expect(calls).toMatchObject({ stat: 2 });
  });

  it("(review M1) files of a and two-file subfolders of a in path order: a is listed twice (given back twice, it is asked with stat), every answer equal to dst.stat's", async () => {
    const pc = privatePcloud();
    const asks: string[] = [];
    for (let n = 1; n <= 6; n++) {
      // ORDER BY path: a/1.bin, a/1d/x.bin, a/1d/y.bin, a/2.bin, …
      for (const p of [`backup/a/${n}.bin`, `backup/a/${n}d/x.bin`, `backup/a/${n}d/y.bin`]) {
        await pc.seed(p, new Uint8Array(n));
        asks.push(p);
      }
    }
    asks.push("backup/a/new.bin", "backup/a/7d/x.bin");
    const { provider, calls } = recording(pc.provider);
    const view = new DstView(provider, "backup");
    for (const p of asks) expect(seen(await view.lookup(p)), p).toEqual(seen(await pc.provider.stat(p)));
    expect(count(calls.lists, "backup/a")).toBe(2);
    expect(count(calls.lists, "backup")).toBe(1);
  });

  it("(review m4) lookups in flight across a give-back (4 at once, as the plan's STAT_CONCURRENCY): every answer equal to dst.stat's", async () => {
    const pc = privatePcloud();
    const asks: string[] = [];
    for (let n = 0; n < 12; n++) {
      for (const dir of ["a", "b", "c"]) {
        await pc.seed(`backup/${dir}/f${String(n).padStart(2, "0")}.bin`, new Uint8Array(n + 1));
      }
    }
    // a, b and c interleaved (each batch of 4 spans two or three folders), plus names that are not
    // there, so listings start and are given back while lookups of the other folders wait.
    for (let n = 0; n < 12; n++) {
      for (const dir of ["a", "b", "c"]) asks.push(`backup/${dir}/f${String(n).padStart(2, "0")}.bin`);
      if (n % 3 === 2) for (const dir of ["a", "b", "c"]) asks.push(`backup/${dir}/missing-${n}.bin`);
    }
    const { provider, calls } = recording(pc.provider);
    const view = new DstView(provider, "backup");
    for (let i = 0; i < asks.length; i += 4) {
      const batch = asks.slice(i, i + 4);
      const got = await Promise.all(batch.map((p) => view.lookup(p)));
      for (const [j, p] of batch.entries()) expect(seen(got[j] ?? null), p).toEqual(seen(await pc.provider.stat(p)));
    }
    expect(calls.maxInFlight).toBe(1);
    expect(calls.lists.filter((d) => d !== "backup").length).toBeGreaterThan(3); // give-backs happened
  });

  it("S3 (scanConcurrency 6): both listings are kept; the same lookups ask nothing more", async () => {
    const fake = privateS3("view-narrow-s3");
    expect(fake.provider.capabilities.scanConcurrency).toBeGreaterThan(2);
    await twoFolders(fake);
    const { provider, calls } = recording(fake.provider);
    const view = new DstView(provider, "backup");
    const asks = ["backup/a/a1.bin", "backup/a/a2.bin", "backup/b/b1.bin", "backup/b/b2.bin"];
    for (const p of asks) expect(seen(await view.lookup(p)), p).toEqual(seen(await fake.provider.stat(p)));
    expect(seen(await view.lookup("backup/a/a1.bin"))).toEqual(seen(await fake.provider.stat("backup/a/a1.bin")));
    expect(await view.lookup("backup/a/new.bin")).toBeNull();
    expect(seen(await view.lookup("backup/b/b2.bin"))).toEqual(seen(await fake.provider.stat("backup/b/b2.bin")));
    expect(calls.lists).toEqual(["backup", "backup/a", "backup/b"]);
    expect(calls).toMatchObject({ stat: 2 });
  });
});

describe("DstView: the fold rule at the root (R13)", () => {
  /** A side with `Report.txt` and `Docs/x.txt` in the job's folder. */
  async function sides(): Promise<{ name: string; provider: Provider; put(path: string, size: number): Promise<void> }[]> {
    const dav = privateWebdav("view-fold");
    const sftp = await privateSftp("view-fold");
    const od = privateOnedrive();
    const dbx = privateDropbox();
    return [
      { name: "onedrive", provider: od.provider, put: od.put },
      { name: "webdav", provider: dav.provider, put: (p, n) => dav.put(p, n) },
      { name: "sftp", provider: sftp.provider, put: (p, n) => sftp.putBytes(p, new Uint8Array(n)) },
      // Dropbox plan Task 9: Dropbox ignores case too (caseSensitiveNames false).
      { name: "dropbox", provider: dbx.provider, put: (p, n) => dbx.seed(p, new Uint8Array(n)) },
    ];
  }

  it("(9) OneDrive, WebDAV, SFTP and Dropbox (caseSensitiveNames false): a name listed in another case asks stat; unlisted names are null with no request", async () => {
    for (const side of await sides()) {
      expect(side.provider.capabilities.caseSensitiveNames, side.name).toBe(false);
      await side.put("backup/Report.txt", 6);
      await side.put("backup/Docs/x.txt", 2);
      const { provider, calls } = recording(side.provider);
      const view = new DstView(provider, "backup");

      const report = await view.lookup("backup/report.txt");
      expect(seen(report), side.name).toEqual(seen(await side.provider.stat("backup/report.txt")));
      expect(calls.stat, side.name).toBe(1);
      expect(seen(await view.lookup("backup/docs/a.txt")), side.name).toEqual(seen(await side.provider.stat("backup/docs/a.txt")));
      expect(calls.stat, side.name).toBe(2);
      expect(await view.lookup("backup/other.txt"), side.name).toBeNull();
      expect(await view.lookup("backup/new/a.txt"), side.name).toBeNull();
      expect(calls, side.name).toMatchObject({ list: 1, stat: 2 });
      if (side.name === "onedrive" || side.name === "dropbox") {
        // OneDrive and Dropbox resolve any case: today's plan sees the file, under the path asked.
        expect(report, side.name).toMatchObject({ path: "backup/report.txt", size: 6, isDir: false });
      }
    }
  });

  it("(9) S3 (caseSensitiveNames true): Report.txt listed, report.txt is null with no request", async () => {
    const fake = privateS3("view-fold-s3");
    await fake.put("backup/Report.txt", 6);
    const { provider, calls } = recording(fake.provider);
    const view = new DstView(provider, "backup");
    expect(await view.lookup("backup/report.txt")).toBeNull();
    expect(await fake.provider.stat("backup/report.txt")).toBeNull();
    expect(calls).toMatchObject({ list: 1, stat: 0 });
  });

  it("(9) pCloud (caseSensitiveNames true, measured): Report.txt listed, report.txt is null with no request; Report.txt is the listed file", async () => {
    // pCloud plan Task 9 (R17): A.txt and a.txt are two files at pCloud, as on S3.
    const pc = privatePcloud();
    await pc.seed("backup/Report.txt", new Uint8Array(6));
    await pc.seed("backup/Docs/x.txt", new Uint8Array(2));
    expect(pc.provider.capabilities.caseSensitiveNames).toBe(true);
    const { provider, calls } = recording(pc.provider);
    const view = new DstView(provider, "backup");
    expect(await view.lookup("backup/report.txt")).toBeNull();
    expect(await pc.provider.stat("backup/report.txt")).toBeNull();
    expect(await view.lookup("backup/Report.txt")).toMatchObject({ path: "backup/Report.txt", size: 6, isDir: false });
    expect(await view.lookup("backup/docs/x.txt")).toBeNull();
    expect(calls).toMatchObject({ list: 1, stat: 0 });
  });

  it("(9) an NFD spelling listed and its NFC spelling asked: stat (WebDAV, whose own stat compares NFC forms; S3 too)", async () => {
    const nfd = "Café.txt";
    const nfc = "Café.txt";
    for (const fake of [privateWebdav("view-nfd"), privateS3("view-nfd")]) {
      await fake.put(`backup/${nfd}`, 4);
      const { provider, calls } = recording(fake.provider);
      const view = new DstView(provider, "backup");
      expect(seen(await view.lookup(`backup/${nfc}`))).toEqual(seen(await fake.provider.stat(`backup/${nfc}`)));
      expect(calls).toMatchObject({ list: 1, stat: 1 });
    }
  });

  it("two listed names with one key (a server that keeps both): neither is taken from the listing", async () => {
    const dst = scripted(async (dir) => ({ entries: [file(`${dir}/Report.txt`, 3), file(`${dir}/report.txt`, 4)] }), {
      caseSensitiveNames: false,
    });
    const { provider, calls } = recording(dst);
    const view = new DstView(provider, "backup");
    expect(await view.lookup("backup/report.txt")).toEqual(file("backup/report.txt", 42));
    expect(await view.lookup("backup/Report.txt")).toEqual(file("backup/Report.txt", 42));
    expect(calls).toMatchObject({ list: 1, stat: 2 });
  });

  it("the fold key is wider than clashKey: ſ, ı and ς meet s, i and σ (a server folding through upper case)", async () => {
    const dst = scripted(async (dir) => ({ entries: [file(`${dir}/ſ.txt`), file(`${dir}/ı.txt`), file(`${dir}/ς.txt`)] }), {
      caseSensitiveNames: false,
    });
    const { provider, calls } = recording(dst);
    const view = new DstView(provider, "backup");
    for (const n of ["s.txt", "S.txt", "i.txt", "I.txt", "σ.txt", "Σ.txt"]) {
      expect(await view.lookup(`backup/${n}`), n).toEqual(file(`backup/${n}`, 42));
    }
    expect(calls).toMatchObject({ list: 1, stat: 6 });
  });

  it("(Task 4 review M1) the fold key is a fixpoint: ẞ, ß and ss meet whichever of them is listed", async () => {
    // One pass of upper then lower case takes ẞ to ß, and ß to ss: folded once, ẞ and ss had
    // different keys, so `ss.txt` beside a listed `ẞ.txt` was taken for "nothing there".
    for (const listed of ["ẞ.txt", "ß.txt", "ss.txt"]) {
      const dst = scripted(async (dir) => ({ entries: [file(`${dir}/${listed}`)] }), { caseSensitiveNames: false });
      const { provider, calls } = recording(dst);
      const view = new DstView(provider, "backup");
      const asked = ["ẞ.txt", "ß.txt", "ss.txt", "SS.txt", "Ss.txt"].filter((n) => n !== listed);
      for (const n of asked) expect(await view.lookup(`backup/${n}`), `${listed} listed, ${n} asked`).toEqual(file(`backup/${n}`, 42));
      expect(calls, listed).toMatchObject({ list: 1, stat: asked.length });
      // The listed spelling itself is answered from the listing.
      expect(await view.lookup(`backup/${listed}`), listed).toEqual(file(`backup/${listed}`));
      expect(calls, listed).toMatchObject({ list: 1, stat: asked.length });
    }
  });

  it("a destination with a name set folds the names it stores (names.native), not the standard ones", async () => {
    // A name set storing ":" as a full-width colon: the asked "a:b" is stored as "a：b", which
    // folds onto the listed "A：B" although the standard names "a:b" and "A：B" do not fold together.
    const dst: Viewed = {
      ...scripted(async (dir) => ({ entries: [file(`${dir}/A：B`)] }), { caseSensitiveNames: false }),
      names: { native: (s: string) => s.replace(/:/g, "："), display: (s: string) => s },
    };
    const { provider, calls } = recording(dst);
    const view = new DstView(provider, "backup");
    expect(await view.lookup("backup/a:b")).toEqual(file("backup/a:b", 42));
    expect(await view.lookup("backup/c:d")).toBeNull();
    expect(calls).toMatchObject({ list: 1, stat: 1 });
  });
});

// ------------------------------------------------------------ folders below the root (Task 8)
//
// Plan 2026-11-23 "transfer speed", Task 8 (built as Task 4 of the speed plan of 2026-12-18): a
// folder below the root is asked with `stat` on its first lookup and listed on its second; a
// listed folder answers for the names in it, a folder that answered NotFound answers null for
// everything below it, and every rule of the root (a folder at the name, doubtful and
// fold-doubtful names, the budgets) holds below it too.

interface Side {
  name: string;
  provider: Provider;
  put(path: string, size: number): Promise<void>;
}

/**
 * One side of each storage type test 1 runs on (Task 4's test 14: Dropbox and Google Drive too;
 * test 15, the rebase onto the merged main: pCloud too).
 */
function everySide(label: string): Side[] {
  const dav = privateWebdav(`${label}-dav`);
  const s3 = privateS3(`${label}-s3`);
  const od = privateOnedrive();
  const dbx = privateDropbox();
  const gd = privateGdrive();
  const pc = privatePcloud();
  return [
    { name: "webdav", provider: dav.provider, put: (p, n) => dav.put(p, n) },
    { name: "s3", provider: s3.provider, put: (p, n) => s3.put(p, n) },
    { name: "onedrive", provider: od.provider, put: od.put },
    { name: "dropbox", provider: dbx.provider, put: (p, n) => dbx.seed(p, new Uint8Array(n)) },
    { name: "gdrive", provider: gd.provider, put: gd.put },
    { name: "pcloud", provider: pc.provider, put: (p, n) => pc.seed(p, new Uint8Array(n)) },
  ];
}

const count = (xs: readonly string[], x: string) => xs.filter((y) => y === x).length;

describe("DstView: folders below the root (Task 8)", () => {
  it("(1) a folder with 15 files, 15 lookups in path order: 1 stat, 1 listing of the folder, every answer equal to dst.stat's (WebDAV, S3, OneDrive, Dropbox, Google Drive, pCloud)", async () => {
    for (const side of everySide("view-15")) {
      const paths = Array.from({ length: 15 }, (_, i) => `backup/docs/f${String(i).padStart(2, "0")}.bin`);
      for (const [i, p] of paths.entries()) await side.put(p, 10 + i);
      const { provider, calls } = recording(side.provider);
      const view = new DstView(provider, "backup");
      const answers: (Entry | null)[] = [];
      for (const p of paths) answers.push(await view.lookup(p));
      for (const [i, p] of paths.entries()) {
        expect(answers[i], `${side.name} ${p}`).not.toBeNull();
        expect(seen(answers[i] ?? null), `${side.name} ${p}`).toEqual(seen(await side.provider.stat(p)));
      }
      expect(calls.stats, side.name).toEqual([paths[0]]);
      expect(count(calls.lists, "backup/docs"), side.name).toBe(1);
      expect(count(calls.lists, "backup"), side.name).toBe(1);
      expect(calls.list, side.name).toBe(2);
      expect(view.requests, side.name).toBe(3);
    }
  });

  it("(2) a folder that is not there, under a listed folder: one stat, one listing (NotFound), the other 13 and a subfolder of it ask nothing", async () => {
    const fake = privateWebdav("view-sub-missing");
    await fake.put("backup/a/keep.bin", 3);
    const { provider, calls } = recording(fake.provider);
    const view = new DstView(provider, "backup");
    const paths = Array.from({ length: 15 }, (_, i) => `backup/a/missing/f${i}.bin`);
    for (const p of paths) expect(await view.lookup(p), p).toBeNull();
    expect(calls.stats).toEqual([paths[0]]);
    expect(calls.lists).toEqual(["backup", "backup/a/missing"]);
    expect(await view.lookup("backup/a/missing/sub/x.bin")).toBeNull();
    expect(calls).toMatchObject({ list: 2, stat: 1 });
    for (const p of [paths[1]!, "backup/a/missing/sub/x.bin"]) expect(await fake.provider.stat(p)).toBeNull();
  });

  it("(3) a listed folder a/ without a subfolder b: a lookup of a/b/c/x.bin is null with no request", async () => {
    const fake = privateWebdav("view-sub-nob");
    await fake.put("backup/a/x1.bin", 3);
    await fake.put("backup/a/x2.bin", 4);
    const { provider, calls } = recording(fake.provider);
    const view = new DstView(provider, "backup");
    expect(seen(await view.lookup("backup/a/x1.bin"))).toEqual(seen(await fake.provider.stat("backup/a/x1.bin")));
    expect(seen(await view.lookup("backup/a/x2.bin"))).toEqual(seen(await fake.provider.stat("backup/a/x2.bin")));
    expect(calls.lists).toEqual(["backup", "backup/a"]);
    const before = { list: calls.list, stat: calls.stat };
    expect(await view.lookup("backup/a/b/c/x.bin")).toBeNull();
    expect(await fake.provider.stat("backup/a/b/c/x.bin")).toBeNull();
    expect({ list: calls.list, stat: calls.stat }).toEqual(before);
  });

  it("(4) a folder of 12,000 entries (S3, pages of 1,000): after 5 pages it is unlistable, every lookup in it is a stat, no later lookup lists it again", { timeout: 180_000 }, async () => {
    const fake = privateS3("view-sub-big");
    await fake.putMany(Array.from({ length: 12_000 }, (_, i) => ({ path: `backup/big/f${String(i).padStart(5, "0")}.bin`, size: 1 })));
    const { provider, calls } = recording(fake.provider);
    const view = new DstView(provider, "backup");
    const paths = ["backup/big/f00000.bin", "backup/big/f00001.bin", "backup/big/f11999.bin", "backup/big/new.bin", "backup/big/f00002.bin"];
    for (const p of paths) expect(seen(await view.lookup(p)), p).toEqual(seen(await fake.provider.stat(p)));
    expect(count(calls.lists, "backup/big")).toBe(PLAN_LIST_PAGES);
    expect(calls.stats).toEqual(paths);
    expect(view.requests).toBe(1 + PLAN_LIST_PAGES + paths.length);
  });

  it("(5) the fold rule below the root: OneDrive, WebDAV, SFTP and Dropbox, a folder holding Report.txt: report.txt asks stat, other.txt is null with no request", async () => {
    const dav = privateWebdav("view-sub-fold");
    const sftp = await privateSftp("view-sub-fold");
    const od = privateOnedrive();
    const dbx = privateDropbox();
    const sides: Side[] = [
      { name: "onedrive", provider: od.provider, put: od.put },
      { name: "webdav", provider: dav.provider, put: (p, n) => dav.put(p, n) },
      { name: "sftp", provider: sftp.provider, put: (p, n) => sftp.putBytes(p, new Uint8Array(n)) },
      { name: "dropbox", provider: dbx.provider, put: (p, n) => dbx.seed(p, new Uint8Array(n)) },
    ];
    for (const side of sides) {
      expect(side.provider.capabilities.caseSensitiveNames, side.name).toBe(false);
      await side.put("backup/sub/Report.txt", 6);
      await side.put("backup/sub/seed.txt", 2);
      const { provider, calls } = recording(side.provider);
      const view = new DstView(provider, "backup");
      // The folder's first lookup is a stat; its second lists it.
      expect(seen(await view.lookup("backup/sub/seed.txt")), side.name).toEqual(seen(await side.provider.stat("backup/sub/seed.txt")));
      const report = await view.lookup("backup/sub/report.txt");
      expect(seen(report), side.name).toEqual(seen(await side.provider.stat("backup/sub/report.txt")));
      expect(calls.stats, side.name).toEqual(["backup/sub/seed.txt", "backup/sub/report.txt"]);
      expect(count(calls.lists, "backup/sub"), side.name).toBe(1);
      expect(await view.lookup("backup/sub/other.txt"), side.name).toBeNull();
      expect(await view.lookup("backup/sub/Docs/a.txt"), side.name).toBeNull();
      expect(calls, side.name).toMatchObject({ list: 2, stat: 2 });
      if (side.name === "onedrive" || side.name === "dropbox") {
        expect(report, side.name).toMatchObject({ path: "backup/sub/report.txt", size: 6, isDir: false });
      }
    }
  });

  it("(5) S3 (caseSensitiveNames true), a listed folder holding Report.txt: report.txt is null with no request", async () => {
    const fake = privateS3("view-sub-fold-s3");
    await fake.put("backup/sub/Report.txt", 6);
    await fake.put("backup/sub/seed.txt", 2);
    const { provider, calls } = recording(fake.provider);
    const view = new DstView(provider, "backup");
    await view.lookup("backup/sub/seed.txt");
    expect(await view.lookup("backup/sub/report.txt")).toBeNull();
    expect(await fake.provider.stat("backup/sub/report.txt")).toBeNull();
    expect(seen(await view.lookup("backup/sub/Report.txt"))).toEqual(seen(await fake.provider.stat("backup/sub/Report.txt")));
    expect(calls).toMatchObject({ list: 2, stat: 1 });
  });

  it("(15) pCloud (caseSensitiveNames true, names as they are): a listed folder holding Report.txt: report.txt is null with no request; a file and a folder of one name are doubtful and ask stat, below that name too", async () => {
    // The rebase onto the merged main (plan 2026-12-18, Task 4, test 15): pCloud lists a file and a
    // folder of one name as two `unsupported` "duplicate" entries (src/providers/pcloud.ts `list`),
    // and its `stat` answers the file there. Neither is taken from the listing.
    const pc = privatePcloud();
    expect(pc.provider.capabilities.caseSensitiveNames).toBe(true);
    await pc.seed("backup/sub/Report.txt", new Uint8Array(6));
    await pc.seed("backup/sub/seed.txt", new Uint8Array(2));
    await pc.seed("backup/sub/dup/in.bin", new Uint8Array(3)); // the folder dup, made beside…
    await pc.seed("backup/sub/dup", new Uint8Array(5)); // …the file dup
    const listed = await pc.provider.list("backup/sub");
    expect((listed.unsupported ?? []).filter((u) => u.path === "backup/sub/dup" && u.reason === "duplicate")).toHaveLength(2);
    const { provider, calls } = recording(pc.provider);
    const view = new DstView(provider, "backup");
    // The folder's first lookup is a stat; its second lists it.
    expect(seen(await view.lookup("backup/sub/seed.txt"))).toEqual(seen(await pc.provider.stat("backup/sub/seed.txt")));
    expect(await view.lookup("backup/sub/report.txt")).toBeNull();
    expect(await pc.provider.stat("backup/sub/report.txt")).toBeNull();
    expect(seen(await view.lookup("backup/sub/Report.txt"))).toEqual(seen(await pc.provider.stat("backup/sub/Report.txt")));
    expect(calls).toMatchObject({ list: 2, stat: 1 });
    expect(calls.lists).toEqual(["backup", "backup/sub"]);
    // The doubtful name: stat, which answers the file.
    const dup = await view.lookup("backup/sub/dup");
    expect(dup).toMatchObject({ path: "backup/sub/dup", size: 5, isDir: false });
    expect(seen(dup)).toEqual(seen(await pc.provider.stat("backup/sub/dup")));
    // Below it: stat as well (the walk never goes through a doubtful name), equal to dst.stat's.
    expect(seen(await view.lookup("backup/sub/dup/in.bin"))).toEqual(seen(await pc.provider.stat("backup/sub/dup/in.bin")));
    expect(calls.stats).toEqual(["backup/sub/seed.txt", "backup/sub/dup", "backup/sub/dup/in.bin"]);
    expect(await view.lookup("backup/sub/other.txt")).toBeNull();
    expect(await view.lookup("backup/sub/Docs/a.txt")).toBeNull();
    expect(calls).toMatchObject({ list: 2, stat: 3 });
  });

  it("(14) Dropbox: names stored in NFC; a listed Report.txt makes report.txt and the NFD spelling of a listed name ask stat, other.txt null with no request", async () => {
    const dbx = privateDropbox();
    expect(dbx.provider.capabilities.caseSensitiveNames).toBe(false);
    const nfd = "Café.txt".normalize("NFD");
    const nfc = "Café.txt".normalize("NFC");
    expect(nfd).not.toBe(nfc);
    await dbx.seed("backup/sub/Report.txt", new Uint8Array(6));
    await dbx.seed(`backup/sub/${nfd}`, new Uint8Array(4)); // stored as NFC
    await dbx.seed("backup/sub/seed.txt", new Uint8Array(2));
    const { provider, calls } = recording(dbx.provider);
    const view = new DstView(provider, "backup");
    await view.lookup("backup/sub/seed.txt");
    for (const p of ["backup/sub/report.txt", `backup/sub/${nfd}`]) {
      expect(seen(await view.lookup(p)), p).toEqual(seen(await dbx.provider.stat(p)));
    }
    expect(calls.stats).toEqual(["backup/sub/seed.txt", "backup/sub/report.txt", `backup/sub/${nfd}`]);
    // The spelling Dropbox lists is answered from the listing.
    expect(seen(await view.lookup(`backup/sub/${nfc}`))).toEqual(seen(await dbx.provider.stat(`backup/sub/${nfc}`)));
    expect(await view.lookup("backup/sub/other.txt")).toBeNull();
    expect(calls).toMatchObject({ list: 2, stat: 3 });
  });

  it("(14) Google Drive: a name listed twice is doubtful and asks stat (which refuses it, as today); a Google document's exported name (sizeMayDiffer) asks stat; other names in another case are null with no request", async () => {
    const gd = privateGdrive();
    expect(gd.provider.capabilities.caseSensitiveNames).toBe(true);
    await gd.put("backup/docs/seed.bin", 2);
    await gd.put("backup/docs/same.bin", 4);
    await gd.put("backup/docs/same.bin", 5);
    await gd.mutate({ parent: "/backup/docs", name: "Report", mimeType: GOOGLE_DOC, bytes: btoa("x".repeat(7)), exportBytes: btoa("y".repeat(30)) });
    const { provider, calls } = recording(gd.provider);
    const view = new DstView(provider, "backup");
    expect(seen(await view.lookup("backup/docs/seed.bin"))).toEqual(seen(await gd.provider.stat("backup/docs/seed.bin")));
    const today = await gd.provider.stat("backup/docs/same.bin").then(
      () => null,
      (e: unknown) => e,
    );
    expect(today).toBeInstanceOf(Fatal);
    await expect(view.lookup("backup/docs/same.bin")).rejects.toMatchObject({ code: (today as Fatal).code });
    const doc = await view.lookup("backup/docs/Report.docx");
    expect(doc).toMatchObject({ sizeMayDiffer: true });
    expect(seen(doc)).toEqual(seen(await gd.provider.stat("backup/docs/Report.docx")));
    expect(calls.stats).toEqual(["backup/docs/seed.bin", "backup/docs/same.bin", "backup/docs/Report.docx"]);
    for (const p of ["backup/docs/report.docx", "backup/docs/SEED.bin", "backup/docs/other.bin"]) {
      expect(await view.lookup(p), p).toBeNull();
      expect(await gd.provider.stat(p), p).toBeNull();
    }
    expect(calls).toMatchObject({ list: 2, stat: 3 });
  });

  it("(6) the encoded-names wrapper over OneDrive (encodeNames on): entries listed under their standard paths are found by the standard path", async () => {
    const od = privateOnedrive();
    await od.put("backup/sub/plain.txt", 3);
    await od.put("backup/sub/a：b.txt", 4); // the native form of "a:b.txt"
    await od.put("backup/sub/c：d.txt", 5);
    const wrapped = withEncodedNames(od.provider, NAME_CODECS.onedrive, ONEDRIVE_ENCODED_CAPABILITIES);
    const { provider, calls } = recording(wrapped);
    const view = new DstView(provider, "backup");
    for (const p of ["backup/sub/plain.txt", "backup/sub/a:b.txt", "backup/sub/c:d.txt"]) {
      const got = await view.lookup(p);
      expect(got, p).toMatchObject({ path: p, isDir: false });
      expect(seen(got), p).toEqual(seen(await wrapped.stat(p)));
    }
    expect(calls.stats).toEqual(["backup/sub/plain.txt"]);
    expect(calls.lists).toEqual(["backup", "backup/sub"]);
  });

  it("(7) maxPathBytes passed: earlier folders go back to no state and are listed again when asked, answers stay right; a folder that alone (with the root) does not fit is unlistable", async () => {
    const fake = privateWebdav("view-sub-bytes");
    for (const d of ["a", "b"]) for (let i = 0; i < 3; i++) await fake.put(`backup/${d}/x${i}.bin`, 10 + i);
    for (let i = 0; i < 10; i++) await fake.put(`backup/c/x${i}.bin`, 20 + i);
    // Bytes each listing keeps: per entry the fixed share and the UTF-8 of its path, key and
    // validator (the names here are lower-case ASCII: the key is the name). The cap holds the root
    // and one of a/, b/ (3 entries each), never both; c/ (10 entries) not even beside the root.
    const utf8 = (s: string) => new TextEncoder().encode(s).length;
    const keptBy = async (dir: string) =>
      (await fake.provider.list(dir)).entries.reduce(
        (n, e) => n + ENTRY_OVERHEAD_BYTES + utf8(e.path) + utf8(e.path.slice(dir.length + 1)) + (e.validator === null ? 0 : utf8(e.validator)),
        0,
      );
    const [root, a, b, c] = await Promise.all(["backup", "backup/a", "backup/b", "backup/c"].map(keptBy));
    const cap = root! + Math.max(a!, b!) + Math.floor(Math.min(a!, b!) / 2);
    expect(root! + a! + b!).toBeGreaterThan(cap);
    expect(root! + c!).toBeGreaterThan(cap);
    const { provider, calls } = recording(fake.provider);
    const view = new DstView(provider, "backup", { maxPathBytes: cap });
    const order = [
      "backup/a/x0.bin", // stat
      "backup/a/x1.bin", // lists a/
      "backup/a/x2.bin",
      "backup/b/x0.bin", // stat
      "backup/b/x1.bin", // lists b/: a/ goes back to no state
      "backup/a/x2.bin", // lists a/ again: b/ goes back
      "backup/b/x2.bin", // lists b/ again
      "backup/c/x0.bin", // stat
      "backup/c/x1.bin", // lists c/: too large with the root, unlistable; stat
      "backup/c/x2.bin", // stat
    ];
    for (const p of order) {
      const got = await view.lookup(p);
      expect(got, p).not.toBeNull();
      expect(seen(got), p).toEqual(seen(await fake.provider.stat(p)));
    }
    expect(calls.lists).toEqual(["backup", "backup/a", "backup/b", "backup/a", "backup/b", "backup/c"]);
    expect(calls.stats).toEqual(["backup/a/x0.bin", "backup/b/x0.bin", "backup/c/x0.bin", "backup/c/x1.bin", "backup/c/x2.bin"]);
  });

  it("(8) four lookups at once in each of three unlisted folders: per folder at most 1 stat and 1 listing, never more than one listing in flight, the twelve answers equal dst.stat's", async () => {
    const fake = privateWebdav("view-sub-once");
    const paths: string[] = [];
    for (const d of ["x", "y", "z"]) {
      for (let i = 0; i < 4; i++) {
        await fake.put(`backup/${d}/f${i}.bin`, 5 + i);
        paths.push(`backup/${d}/f${i}.bin`);
      }
    }
    const { provider, calls } = recording(fake.provider);
    const view = new DstView(provider, "backup");
    const answers = await Promise.all(paths.map((p) => view.lookup(p)));
    for (const [i, p] of paths.entries()) expect(seen(answers[i] ?? null), p).toEqual(seen(await fake.provider.stat(p)));
    expect(calls.maxInFlight).toBe(1);
    for (const d of ["x", "y", "z"]) {
      expect(count(calls.lists, `backup/${d}`), d).toBeLessThanOrEqual(1);
      expect(calls.stats.filter((s) => s.startsWith(`backup/${d}/`)).length, d).toBeLessThanOrEqual(1);
    }
  });

  it("(13) S3, a prefix x/ beside the files of a listed folder: a lookup of …/x asks stat and answers null, as dst.stat does", async () => {
    const fake = privateS3("view-sub-prefix");
    await fake.put("backup/sub/a.bin", 3);
    await fake.put("backup/sub/x/inner.bin", 4);
    const { provider, calls } = recording(fake.provider);
    const view = new DstView(provider, "backup");
    expect(seen(await view.lookup("backup/sub/a.bin"))).toEqual(seen(await fake.provider.stat("backup/sub/a.bin")));
    expect(await view.lookup("backup/sub/x")).toBeNull();
    expect(await fake.provider.stat("backup/sub/x")).toBeNull();
    expect(calls.lists).toEqual(["backup", "backup/sub"]);
    expect(calls.stats).toEqual(["backup/sub/a.bin", "backup/sub/x"]);
    // The file below the prefix: through the listed folder x/ (its first lookup a stat), as today.
    expect(seen(await view.lookup("backup/sub/x/inner.bin"))).toEqual(seen(await fake.provider.stat("backup/sub/x/inner.bin")));
  });

  it("a deeper path under a name listed as a file asks stat (what a server answers under a file differs)", async () => {
    const dst = scripted(async (dir) =>
      dir === "backup" ? { entries: [file("backup/sub", 0, { isDir: true })] } : { entries: [file(`${dir}/f.bin`, 3), file(`${dir}/g.bin`, 4)] },
    );
    const { provider, calls } = recording(dst);
    const view = new DstView(provider, "backup");
    await view.lookup("backup/sub/g.bin"); // stat
    expect(await view.lookup("backup/sub/g.bin")).toEqual(file("backup/sub/g.bin", 4)); // lists sub/
    expect(await view.lookup("backup/sub/f.bin/x.bin")).toEqual(file("backup/sub/f.bin/x.bin", 42));
    expect(calls.stats).toEqual(["backup/sub/g.bin", "backup/sub/f.bin/x.bin"]);
  });

  it("an empty segment in the path is never walked: stat", async () => {
    const dst = scripted(async () => ({ entries: [] }));
    const { provider, calls } = recording(dst);
    const view = new DstView(provider, "backup");
    expect(await view.lookup("backup/a//b.bin")).toEqual(file("backup/a//b.bin", 42));
    expect(calls.stats).toEqual(["backup/a//b.bin"]);
  });

  it("(Task 4 bound) beside the root's listing, the view's requests never pass one a lookup by more than PLAN_LIST_PAGES (and the lookups in flight): folders of two lookups each that page past the budget are asked with stat", async () => {
    // Without the bound each such folder would cost a stat, PLAN_LIST_PAGES pages and a stat: 3.5
    // requests a file, where the plan's subrequest estimate (COST.plan) counts one stat a file and
    // one listing a step.
    const dst = scripted(async (dir, cursor) => {
      if (dir === "backup") return { entries: Array.from({ length: 10 }, (_, i) => file(`backup/d${i}`, 0, { isDir: true })) };
      const n = Number(cursor ?? "0");
      return { entries: [file(`${dir}/p${n}.bin`)], cursor: String(n + 1) };
    });
    const { provider, calls } = recording(dst);
    const view = new DstView(provider, "backup");
    let lookups = 0;
    for (let i = 0; i < 10; i++) {
      for (const f of ["a.bin", "b.bin"]) {
        expect(await view.lookup(`backup/d${i}/${f}`)).toEqual(file(`backup/d${i}/${f}`, 42));
        lookups++;
      }
    }
    // d0: a stat, its listing (PLAN_LIST_PAGES pages, unlistable) and a stat; every later folder
    // two stats, as today: the listing of d0 spent what the lookups had saved.
    expect(calls.lists).toEqual(["backup", ...Array.from({ length: PLAN_LIST_PAGES }, () => "backup/d0")]);
    expect(calls.stat).toBe(lookups);
    // A stat a lookup, the root's page and d0's pages.
    expect(view.requests).toBe(lookups + 1 + PLAN_LIST_PAGES);
  });

  it("(Task 4 bound) a root listing of PLAN_LIST_PAGES pages does not hold back the folders below it", async () => {
    // The root lists over 5 pages (complete on the fifth); then two folders of 8 files each.
    const dst = scripted(async (dir, cursor) => {
      if (dir === "backup") {
        const n = Number(cursor ?? "0");
        const entries = n === 0 ? [file("backup/a", 0, { isDir: true }), file("backup/b", 0, { isDir: true })] : [file(`backup/r${n}.bin`)];
        return n < PLAN_LIST_PAGES - 1 ? { entries, cursor: String(n + 1) } : { entries };
      }
      return { entries: Array.from({ length: 8 }, (_, i) => file(`${dir}/f${i}.bin`, 3)) };
    });
    const { provider, calls } = recording(dst);
    const view = new DstView(provider, "backup");
    let lookups = 0;
    for (const d of ["a", "b"]) {
      for (let i = 0; i < 8; i++) {
        await view.lookup(`backup/${d}/f${i}.bin`);
        lookups++;
        expect(view.requests, `${d}/f${i}`).toBeLessThanOrEqual(lookups + 2 * PLAN_LIST_PAGES);
      }
    }
    // Each folder: its first file's stat, then one listing.
    expect(calls.lists.filter((d) => d === "backup")).toHaveLength(PLAN_LIST_PAGES);
    expect(calls.lists.filter((d) => d !== "backup")).toEqual(["backup/a", "backup/b"]);
    expect(calls.stats).toEqual(["backup/a/f0.bin", "backup/b/f0.bin"]);
  });

  it("(Task 4 bound, (8) with paging folders) four lookups at a time, as the plan runs them: requests stay within a stat a lookup, the root's page, PLAN_LIST_PAGES and the four in flight", async () => {
    const dst = scripted(async (dir, cursor) => {
      if (dir === "backup") return { entries: Array.from({ length: 10 }, (_, i) => file(`backup/d${i}`, 0, { isDir: true })) };
      const n = Number(cursor ?? "0");
      return { entries: [file(`${dir}/p${n}.bin`)], cursor: String(n + 1) };
    });
    const { provider, calls } = recording(dst);
    const view = new DstView(provider, "backup");
    const paths = Array.from({ length: 10 }, (_, i) => [`backup/d${i}/a.bin`, `backup/d${i}/b.bin`]).flat();
    let next = 0;
    const worker = async () => {
      while (next < paths.length) {
        const p = paths[next++]!;
        expect(await view.lookup(p), p).toEqual(file(p, 42));
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
    expect(calls.maxInFlight).toBe(1);
    expect(calls.stat).toBe(paths.length); // every folder pages past the budget: each lookup ends in a stat
    expect(view.requests).toBeLessThanOrEqual(paths.length + 1 + PLAN_LIST_PAGES + 4);
  });
});
