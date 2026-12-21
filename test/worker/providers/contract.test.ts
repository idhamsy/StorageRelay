// Exercises providerContract against a trivial in-memory Provider, so the contract itself is
// proven runnable before the S3 (Task 6) and WebDAV (Task 7) adapters depend on it. The memory
// provider has `close` (a no-op that only counts) and refuses a multipart upload begun without
// the upload hint, so the contract's close case and its hints run here too. Run a second time
// with `align` set, it takes parts as a resumable session does (Plan 3C): it keeps only whole
// `align`-byte units of what it is given and answers the rest as `carry`, so the contract's
// multipart cases prove they hand every carry on (a dropped one loses bytes). Last, it runs once
// more against S3, once more against Google Drive and once more against OneDrive with
// `encodeNames` on (the runs with the option off are in s3.test.ts, gdrive.test.ts and
// onedrive.test.ts): every name the contract uses must behave exactly as with the option off.
// OneDrive with the option on refuses no odd name (`que?ry.txt` and `less<than.txt` included):
// they are stored under substitutes. And once against Dropbox, every case, the multipart ones
// included (its plan's Task 6). And once against pCloud (its plan's Tasks 5 and 6), every case,
// the multipart ones included.
import { createFakeDropbox } from "../../fakes/fake-dropbox.js";
import { createFakeGdrive } from "../../fakes/fake-gdrive.js";
import { createFakeGraph } from "../../fakes/fake-graph.js";
import { createFakePcloud, PCLOUD_FAKE_USERID } from "../../fakes/fake-pcloud.js";
import { createFakeS3 } from "../../fakes/fake-s3.js";
import { staticTokens } from "../../../src/oauth/tokens.js";
import { createDropboxProvider } from "../../../src/providers/dropbox.js";
import { withEncodedNames } from "../../../src/providers/encoded-names.js";
import { createGdriveProvider } from "../../../src/providers/gdrive.js";
import { NAME_CODECS } from "../../../src/providers/name-codec.js";
import { createOnedriveProvider } from "../../../src/providers/onedrive.js";
import { createPcloudProvider } from "../../../src/providers/pcloud.js";
import { ONEDRIVE_ENCODED_CAPABILITIES } from "../../../src/providers/registry.js";
import { createS3Provider } from "../../../src/providers/s3.js";
import {
  NotFound,
  type Capabilities,
  type Entry,
  type PartReceipt,
  type PartResult,
  type Provider,
  type UploadHint,
  type UploadSession,
} from "../../../src/providers/types.js";
import { collect, providerContract } from "./contract.js";

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

class MemoryProvider implements Provider {
  readonly capabilities: Capabilities;
  private nextId = 1;
  /** Times `close` was called. */
  closes = 0;
  /**
   * `align` > 0: uploadPart keeps only whole `align`-byte units of the carry it is given plus its
   * body, and answers the rest as `carry` (at most align − 1 bytes); finishUpload appends the
   * carry it is given. 0: no carry, as S3.
   */
  constructor(
    private readonly files: Map<string, { bytes: Uint8Array; mtime: number }>,
    private readonly dirs: Set<string>,
    private readonly uploads: Map<string, Map<number, Uint8Array>>,
    private readonly pageSize: number,
    private readonly align = 0,
  ) {
    this.capabilities = {
      rangeRead: true,
      multipartUpload: true,
      fixedPartSize: true,
      minPartSize: 4096,
      maxParts: 10_000,
      maxSingleUpload: 1 << 30,
      maxRequestBody: Number.MAX_SAFE_INTEGER,
      maxNameBytes: 255,
      maxPathBytes: 4096,
      atomicMove: true,
      backslashInNames: true,
      caseSensitiveNames: true,
      uploadCarryBytes: align > 0 ? align - 1 : 0,
      secretSession: false,
      restrictedNames: false,
      scanConcurrency: 1,
      smallReads: 1,
      smallWrites: 1,
    };
  }

  async testConnection() {
    return { ok: true } as const;
  }
  async checkAccess(): Promise<void> {
    // Memory holds no credentials: always accepted.
  }

  async list(dir: string, cursor?: string) {
    const prefix = dir === "" ? "" : `${dir}/`;
    const names = new Map<string, Entry>();
    for (const [path, f] of this.files) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash < 0) names.set(path, { path, size: f.bytes.length, mtime: f.mtime, isDir: false, validator: null });
      else {
        const d = prefix + rest.slice(0, slash);
        names.set(d, { path: d, size: 0, mtime: null, isDir: true, validator: null });
      }
    }
    for (const d of this.dirs) {
      if (d.startsWith(prefix) && !d.slice(prefix.length).includes("/") && d !== dir) {
        names.set(d, { path: d, size: 0, mtime: null, isDir: true, validator: null });
      }
    }
    const all = [...names.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
    const start = cursor === undefined ? 0 : Number(cursor);
    const entries = all.slice(start, start + this.pageSize);
    const next = start + this.pageSize;
    return next < all.length ? { entries, cursor: String(next) } : { entries };
  }

  async stat(path: string): Promise<Entry | null> {
    const f = this.files.get(path);
    if (f) return { path, size: f.bytes.length, mtime: f.mtime, isDir: false, validator: null };
    if (this.dirs.has(path)) return { path, size: 0, mtime: null, isDir: true, validator: null };
    return null;
  }

  async read(path: string, range?: { start: number; end: number }) {
    const f = this.files.get(path);
    if (!f) throw new NotFound("memory read failed: not found");
    const bytes = range ? f.bytes.slice(range.start, range.end) : f.bytes.slice();
    return new Response(bytes).body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() });
  }

  async write(path: string, body: ReadableStream<Uint8Array>, size: number) {
    const bytes = await collect(body);
    if (bytes.length !== size) throw new Error("size mismatch");
    this.files.set(path, { bytes, mtime: Date.now() });
  }

  async beginUpload(path: string, hint?: UploadHint): Promise<UploadSession> {
    // As an adapter that writes at offsets would: it cannot begin without knowing the part size.
    if (hint === undefined || !(hint.partSize > 0) || !(hint.totalSize >= 0)) throw new Error("memory beginUpload: no upload hint");
    const uploadId = `u${this.nextId++}-${path}`;
    this.uploads.set(uploadId, new Map());
    return { kind: "memory", path, uploadId };
  }

  async uploadPart(
    s: UploadSession,
    partNumber: number,
    body: ReadableStream<Uint8Array>,
    size: number,
    carry?: Uint8Array,
  ): Promise<PartResult> {
    const parts = this.uploads.get(String(s.uploadId));
    if (!parts) throw new NotFound("memory uploadPart failed: no such upload");
    const bytes = await collect(body);
    if (bytes.length !== size) throw new Error("size mismatch");
    if (this.align === 0) {
      if (carry !== undefined && carry.length > 0) throw new Error("memory uploadPart: a carry it never gave");
      parts.set(partNumber, bytes);
      return { partNumber, etag: `p${partNumber}-${bytes.length}` };
    }
    const all = concat(carry ?? new Uint8Array(0), bytes);
    const keep = all.length % this.align;
    parts.set(partNumber, all.slice(0, all.length - keep));
    const receipt = { partNumber, etag: `p${partNumber}-${all.length - keep}` };
    return keep === 0 ? receipt : { ...receipt, carry: all.slice(all.length - keep) };
  }

  async finishUpload(s: UploadSession, receipts: PartReceipt[], carry?: Uint8Array) {
    const parts = this.uploads.get(String(s.uploadId));
    if (!parts) throw new NotFound("memory finishUpload failed: no such upload");
    if (this.align === 0 && carry !== undefined && carry.length > 0) throw new Error("memory finishUpload: a carry it never gave");
    const chunks = [...receipts.map((r) => parts.get(r.partNumber)!), carry ?? new Uint8Array(0)];
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(total);
    let o = 0;
    for (const c of chunks) {
      out.set(c, o);
      o += c.length;
    }
    this.files.set(s.path, { bytes: out, mtime: Date.now() });
    this.uploads.delete(String(s.uploadId));
  }

  async abortUpload(s: UploadSession) {
    this.uploads.delete(String(s.uploadId));
  }

  async mkdirs(dir: string) {
    const parts = dir.split("/");
    for (let i = 1; i <= parts.length; i++) this.dirs.add(parts.slice(0, i).join("/"));
  }

  async move(from: string, to: string) {
    const f = this.files.get(from);
    if (!f) throw new NotFound("memory move failed: not found");
    this.files.set(to, f);
    this.files.delete(from);
  }

  async copy(from: string, to: string) {
    const f = this.files.get(from);
    if (!f) throw new NotFound("memory copy failed: not found");
    this.files.set(to, { bytes: f.bytes.slice(), mtime: Date.now() });
  }

  async delete(path: string) {
    this.files.delete(path);
  }

  async close() {
    this.closes++;
  }
}

const files = new Map<string, { bytes: Uint8Array; mtime: number }>();
const dirs = new Set<string>();
const uploads = new Map<string, Map<number, Uint8Array>>();

providerContract("in-memory reference", () => new MemoryProvider(files, dirs, uploads, 100), {
  reset: async () => {
    files.clear();
    dirs.clear();
    uploads.clear();
  },
  multipart: true,
  copy: true,
  pendingUploads: async () => uploads.size,
});

providerContract("in-memory reference, resumable-session shape (carry)", () => new MemoryProvider(files, dirs, uploads, 100, 1000), {
  reset: async () => {
    files.clear();
    dirs.clear();
    uploads.clear();
  },
  multipart: true,
  copy: true,
  pendingUploads: async () => uploads.size,
  partSize: 64 * 1024,
});

const s3Fake = createFakeS3();
const S3_FAKE = "https://s3.fake.test";
providerContract(
  "s3 with encodeNames on (injected fetch)",
  () =>
    createS3Provider(
      {
        endpoint: S3_FAKE,
        region: "us-east-1",
        bucket: "b-names",
        accessKeyId: "AK",
        secretAccessKey: "SK",
        pathStyle: true,
        prefix: "root",
        fixedPartSize: true,
        encodeNames: true,
      },
      { fetch: ((i: RequestInfo | URL, init?: RequestInit) => s3Fake.handle(new Request(i, init))) as typeof fetch },
    ),
  {
    reset: async () => {
      const r = await s3Fake.handle(
        new Request(`${S3_FAKE}/__reset`, {
          method: "POST",
          body: JSON.stringify({ pathPrefix: "/b-names/" }),
          headers: { "content-type": "application/json" },
        }),
      );
      if (r.status !== 204) throw new Error("fake s3 reset failed");
    },
    multipart: true,
    copy: true,
    pendingUploads: async () => {
      const r = await s3Fake.handle(new Request(`${S3_FAKE}/__dump?prefix=${encodeURIComponent("/b-names/")}`));
      return (await r.json<{ uploads: unknown[] }>()).uploads.length;
    },
  },
);

const gdriveFake = createFakeGdrive();
const GDRIVE_FAKE = "https://www.googleapis.com";
providerContract(
  "gdrive with encodeNames on (injected fetch)",
  () =>
    createGdriveProvider(
      {
        clientId: "client-id",
        clientSecret: "client-secret",
        refreshToken: "refresh-token",
        account: "me@example.com",
        accountId: "00000000000000000001",
        encodeNames: true,
      },
      {
        fetch: ((i: RequestInfo | URL, init?: RequestInit) => gdriveFake.handle(new Request(i, init))) as typeof fetch,
        tokens: staticTokens("token-names"),
        retry: { sleep: async (_ms: number) => {} },
      },
    ),
  {
    reset: async () => gdriveFake.reset(),
    multipart: true,
    copy: true,
    partSize: 1024 * 1024,
    pendingUploads: async () => {
      const r = await gdriveFake.handle(new Request(`${GDRIVE_FAKE}/__dump`));
      return (await r.json<{ sessions: unknown[] }>()).sessions.length;
    },
  },
);

const graphFake = createFakeGraph({ driveId: "f00dfacade654321" });
const GRAPH_API = "https://graph.microsoft.com";
// As createProvider builds a OneDrive remote with `encodeNames` on (registry.ts).
providerContract(
  "onedrive with encodeNames on (injected fetch)",
  () =>
    withEncodedNames(
      createOnedriveProvider(
        {
          clientId: "client-id",
          clientSecret: "client-secret",
          refreshToken: "refresh-token",
          tenant: "consumers",
          driveId: "f00dfacade654321",
          driveType: "personal",
          account: "someone@example.com",
          encodeNames: true,
        },
        {
          fetch: ((i: RequestInfo | URL, init?: RequestInit) => graphFake.handle(new Request(i, init))) as typeof fetch,
          tokens: staticTokens("token-names"),
          retry: { sleep: async (_ms: number) => {} },
          sleep: async (_ms: number) => {},
        },
      ),
      NAME_CODECS.onedrive,
      ONEDRIVE_ENCODED_CAPABILITIES,
    ),
  {
    reset: async () => graphFake.reset(),
    multipart: true,
    copy: true,
    partSize: 1024 * 1024,
    pendingUploads: async () => {
      const r = await graphFake.handle(new Request(`${GRAPH_API}/__dump`));
      return ((await r.json()) as { sessions: { expired: boolean }[] }).sessions.filter((x) => !x.expired).length;
    },
  },
);

// Dropbox (its plan's Task 6), on a private fake whose account holds nothing at the start of each
// case (an App-folder app's first run). Dropbox has no call that drops an upload session
// (`abortKeepsSession`); `pendingUploads` counts the sessions begun and neither finished nor
// expired, so the round trips prove that a finish consumes its session.
const dropboxFake = createFakeDropbox({ account: { accountId: "dbid:AAContractAccount000000000000000000" } });
providerContract(
  "dropbox (injected fetch)",
  () =>
    createDropboxProvider(
      {
        clientId: "dbxappkey0000001",
        clientSecret: "client-secret",
        refreshToken: "refresh-token",
        accountId: "dbid:AAContractAccount000000000000000000",
        account: "someone@example.com",
      },
      {
        fetch: ((i: RequestInfo | URL, init?: RequestInit) => dropboxFake.handle(new Request(i, init))) as typeof fetch,
        tokens: staticTokens("token-dropbox"),
        retry: { sleep: async (_ms: number) => {} },
      },
    ),
  {
    reset: async () => dropboxFake.reset(),
    multipart: true,
    copy: true,
    partSize: 1024 * 1024,
    abortKeepsSession: true,
    pendingUploads: async () => dropboxFake.pendingSessions(),
  },
);

// pCloud (its plan's Tasks 5 and 6), on a private fake that holds nothing at the start of each case; a
// new provider per case, so no folder id is kept across the fake's reset. Every write goes under a
// temp name and is renamed onto its path (R11); `copy` is pCloud's `copyfile` (R16); a file in parts
// goes through one upload session, saved by `upload_save` (R14). `pendingUploads` is the fake's
// `pendingSessions()`: the sessions neither saved, deleted nor expired (a saved one stays at pCloud,
// G12, and is not counted), so the round trips prove the save and the abort prove `upload_delete`.
// The contract has no case that expects not_a_file or not_a_folder for a name of the other kind, so
// pCloud, where a file and a folder may share a name (R7), needs no option for it.
const pcloudFake = createFakePcloud();
providerContract(
  "pcloud (injected fetch)",
  () =>
    createPcloudProvider(
      {
        clientId: "pc-contract-client",
        clientSecret: "client-secret",
        accessToken: "token-pcloud",
        region: "us",
        userId: PCLOUD_FAKE_USERID.us,
        account: "someone@example.com",
      },
      {
        fetch: ((i: RequestInfo | URL, init?: RequestInit) => pcloudFake.handle(new Request(i, init))) as typeof fetch,
        tokens: staticTokens("token-pcloud"),
        retry: { sleep: async (_ms: number) => {} },
      },
    ),
  {
    reset: async () => pcloudFake.reset(),
    multipart: true,
    copy: true,
    partSize: 1024 * 1024,
    pendingUploads: async () => pcloudFake.pendingSessions(),
  },
);
