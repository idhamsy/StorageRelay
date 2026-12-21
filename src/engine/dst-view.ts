/**
 * What a plan step knows about the destination without asking file by file (plan 2026-11-23
 * "transfer speed", R12 and R13, Tasks 4 and 8).
 *
 * `lookup(dstPath)` answers what `dst.stat(dstPath)` would answer today, and asks `stat` itself
 * whenever a listing cannot settle it. A folder is *absent* (its listing's first page answered
 * NotFound), *listed* (its listing finished within PLAN_LIST_PAGES pages and PLAN_LIST_ENTRIES
 * entries and fits in `maxPathBytes`), *unlistable* (anything else, for the view's life), or has
 * no state yet. The job's destination folder (`root`) is listed on the first lookup; any other
 * folder is asked with `stat` on the first lookup of a path directly in it, and listed on the
 * second. `parent` is the folder of `dstPath`; the folders from the root down to `parent` are
 * walked in order:
 *
 * 1. A folder on the way (the root, or any folder down to `parent`) is absent → null: nothing of
 *    this job can be below it.
 * 2. A folder on the way is listed, and the next segment of `dstPath` is not listed under any
 *    spelling the server could take for it → null. When it is listed as a folder (once, not
 *    doubtful, no other spelling with its key), the walk goes on below it; when it is listed as a
 *    file, is doubtful, or fold-doubtful → `dst.stat(dstPath)` (what a server answers under a file
 *    differs; only `stat` knows).
 * 3. A folder between the root and `parent` that has no state, or is unlistable, settles nothing:
 *    the walk goes on. `parent` with no state: the first lookup that names it asks
 *    `dst.stat(dstPath)`; a later one lists it (lookups that overlap share that listing). Then
 *    rules 1, 4 or 5.
 * 4. `parent` listed: the listed entry (under the path asked) when the name is listed once, as a
 *    file whose size is settled, and no other listed name has its key; `dst.stat(dstPath)` when it
 *    is listed as a folder, doubtful or fold-doubtful; else null. A folder answered from a listing
 *    is never trusted for the file's own name: on S3 a common prefix `x/` is no object `x`, and
 *    HEAD answers null where the listing shows a folder.
 * 5. `parent` unlistable → `dst.stat(dstPath)` (today's plan).
 * A path with an empty segment is never walked: `dst.stat`.
 *
 * Doubtful names: reported in `unsupported` (a link, a name the server would not describe, a
 * OneNote notebook…), listed more than once (a Drive duplicate, an S3 object `x` beside the prefix
 * `x/`), or an entry whose size is settled only when read (`sizeMayDiffer`). A listing that holds
 * a name the app cannot address (`unaddressable`), or an entry or name outside the folder, makes
 * the whole folder unlistable: no lookup can tell which name it stands for.
 *
 * Fold-doubtful: the name is not listed, but another spelling with the same key is. The key of a
 * name (taken on the name the destination stores, `names.native`, when it has a name set) is its
 * NFC form on a destination whose `caseSensitiveNames` is true, and on any other (WebDAV, SFTP,
 * OneDrive, Dropbox) the NFC form folded through upper and then lower case, twice (a superset of
 * `clashKey`: `ſ`/`s`, `ı`/`i`, `ς`/`σ` meet too, and `ẞ`/`ß`/`ss`). Such a server may answer for either spelling (OneDrive
 * resolves any case; a WebDAV or SFTP server on a folding file system; WebDAV's own `stat`
 * compares NFC forms), so only `stat` knows what today's plan would see. "Nothing is there" is
 * concluded only from a folder that answered NotFound or from a complete listing with no key match.
 *
 * Errors of a listing: NotFound on the first page → absent (on a later page: unlistable). A
 * retryable provider error or a connect failure no retry can fix (`isConnectFatal`) is thrown: the
 * step fails and is retried, nothing was decided from it, and the folder has no state (a later
 * lookup lists again). Any other provider error (Fatal, AuthExpired… among them WebDAV's and
 * SFTP's "response is too large" past MAX_LISTING_BYTES) → unlistable for the view's life. An
 * error that is not a ProviderError is a bug and is thrown.
 *
 * Memory (plan "Memory"): one listing in flight at a time, of any folder (a lookup that needs a
 * listing waits for the one in flight; lookups of one folder share its request); at most
 * `maxPathBytes` (default PLAN_VIEW_PATH_BYTES) bytes kept, counting for every listed name a fixed
 * share (ENTRY_OVERHEAD_BYTES: its Entry object and its places in the view's maps and sets) plus
 * the UTF-8 bytes of its path, its key and its validator. So at most about 105,000 names are kept
 * (16 MiB / 160), and the heap they hold is about the cap, up to about twice it (32 MiB) for names
 * outside Latin-1, which V8 keeps in UTF-16. Without the fixed share, a step that lists up to
 * ~250 folders of short names could keep ~350,000 entries, 70 to 100 MiB (Task 4 review, I1).
 * When keeping a new listing would pass it, every listed folder but the root goes back
 * to "no state" first (a later lookup in one lists it again); a listing that does not fit even
 * beside the root alone is dropped whole and its folder is unlistable.
 * A destination that lists at most two folders at once (`scanConcurrency` <= 2: pCloud, whose
 * listing is one answer of up to 8 MiB, parsed whole before the PLAN_LIST_ENTRIES check can drop
 * it) gives back every listed folder below the root before it lists another one below the root, so
 * only the root's listing is kept beside that parse. Measured 2026-12-18
 * (test/measure/pcloud-listing-memory.test.ts, SR_VIEW=full; Task 4 review F1): a view full to the
 * cap held about 24 MiB over the baseline, and an 8 MiB pCloud listing of names outside Latin-1
 * parsed beside it did not fit the 64 MiB budget of pCloud's listings. With this rule the same case
 * fit (limit 77 MiB: b 12.4 + 64): largest heap 50.1 MiB with ASCII names, 55.8 MiB with names
 * outside Latin-1. Not measured: a root listing near the cap beside an 8 MiB parse (the case's
 * root holds 64 fill folders and `big`; a root is at most PLAN_LIST_ENTRIES names). The cost is a
 * folder listed again when a later lookup comes back to it (within the request bound below), at
 * most once more (twice in all): a folder given back twice is unlistable from then on (its lookups ask `stat`, as today),
 * so files and subfolders of one folder taken in path order do not list it every few items
 * (review M1).
 *
 * Requests (the plan's subrequest estimate, COST.plan in src/workflows/transfer-run.ts, counts one
 * `stat` a file and the root's listing of at most PLAN_LIST_PAGES pages a step): a folder below
 * the root is listed only while the list pages made below the root are no more than the lookups
 * that made no `stat` so far (lookups started, less the stats made). Otherwise its lookups ask
 * `stat`, as today, and a later lookup in it tries again. So, beside the root's listing, the
 * view's list pages and stats together never pass one a lookup by more than PLAN_LIST_PAGES, plus
 * one for each lookup in flight when a listing starts (the plan runs a few at once), however the
 * folders page: a destination whose folders each hold one or two of the run's files and list over
 * several pages costs about a stat a file, as today, never 3.5. The root's own pages are left out
 * of the rule, so a root that lists over several pages (a thousand folders and more) does not
 * hold back the folders below it.
 *
 * `requests` counts the list pages and stats the view made; the caller adds its own requests with
 * `note` (destination header reads, and the plan's source read of a stray, src/engine/plan.ts
 * `startsLikeEcs1`), so a step's pacing counts every request it made per file. One view per
 * Workflow step attempt; nothing writes to the destination while it lives. Nothing here logs or
 * keeps a name outside its maps.
 */
import { NotFound, ProviderError, isConnectFatal, type Entry, type ListPage, type Provider } from "../providers/types.js";

/** Pages and entries one folder's listing may take before the view stops listing it. */
export const PLAN_LIST_PAGES = 5;
export const PLAN_LIST_ENTRIES = 10_000;
/** Bytes a view keeps at most: each listed name's fixed share and the UTF-8 of its path, key and validator (see the header, "Memory"). */
export const PLAN_VIEW_PATH_BYTES = 16 * 1024 * 1024;
/**
 * The fixed share counted per listed name: an Entry object of six fields (~80 bytes in V8), its
 * name's slice and its Map slot (~40), its key's Set slot (~30), with some margin.
 */
export const ENTRY_OVERHEAD_BYTES = 160;

interface Listed {
  readonly state: "listed";
  /** Listed name (one segment below the folder) → its entry. */
  readonly entries: ReadonlyMap<string, Entry>;
  /** Names reported unsupported, listed more than once, or whose size is settled only when read. */
  readonly doubtful: ReadonlySet<string>;
  /** The key (see the header) of every listed name, entries and unsupported ones alike. */
  readonly keys: ReadonlySet<string>;
  /** Keys listed under more than one name: no name of theirs is taken from the listing. */
  readonly shared: ReadonlySet<string>;
}
type FolderState = { readonly state: "absent" } | { readonly state: "unlistable" } | Listed;
/** What a listing answers: a state, or "not listed now" (the request bound; the folder keeps no state). */
type ListAnswer = FolderState | { readonly state: "deferred" };

const ABSENT: FolderState = Object.freeze({ state: "absent" });
const UNLISTABLE: FolderState = Object.freeze({ state: "unlistable" });
const DEFERRED: ListAnswer = Object.freeze({ state: "deferred" });

/** UTF-8 length of `s` without encoding it (a lone surrogate counts 3, as U+FFFD). */
function utf8Bytes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 3;
    } else n += 3;
  }
  return n;
}

/** A provider error after which a folder is unlistable (not NotFound: that is handled first). */
const unlistableError = (e: unknown): boolean => e instanceof ProviderError && !e.retryable && !isConnectFatal(e);

/** What a plan step knows about the destination without asking per file. One per Workflow step; nothing writes to the destination while it lives. */
export class DstView {
  private readonly dst: Pick<Provider, "list" | "stat" | "capabilities" | "names">;
  private readonly root: string;
  private readonly maxPathBytes: number;
  private readonly listNothing: boolean;
  private readonly folding: boolean;
  /** Keeps no listing below the root beside a new one below the root (see the header, "Memory"). */
  private readonly oneBelowRoot: boolean;
  private count = 0;
  /** Lookups started, `stat`s made, and list pages of folders below the root (the request bound, see the header). */
  private lookups = 0;
  private stats = 0;
  private pagesBelowRoot = 0;
  /** Path bytes kept: the root's listing, and each listed folder below the root's (which may go back to no state). */
  private rootBytes = 0;
  private readonly keptBelowRoot = new Map<string, number>();
  /** Folders below the root given back so far, and how often (only with `oneBelowRoot`; review M1). */
  private readonly givenBack = new Map<string, number>();
  /** Folder → its state (settled or being listed). A listing that threw, or was deferred, is removed. */
  private readonly folders = new Map<string, Promise<ListAnswer>>();
  /** Folders below the root whose first lookup asked `stat` (rule 3): the next one lists. */
  private readonly asked = new Set<string>();
  /** Settles when the listing in flight (if any) has ended: never two at once. */
  private tail: Promise<void> = Promise.resolve();

  /** `root`: the job's destination folder ("" for the remote's root). `opts` is for tests. */
  constructor(
    dst: Pick<Provider, "list" | "stat" | "capabilities" | "names">,
    root: string,
    opts: { maxPathBytes?: number; listNothing?: boolean } = {},
  ) {
    this.dst = dst;
    this.root = root;
    this.maxPathBytes = opts.maxPathBytes ?? PLAN_VIEW_PATH_BYTES;
    this.listNothing = opts.listNothing === true;
    this.folding = dst.capabilities.caseSensitiveNames !== true;
    this.oneBelowRoot = dst.capabilities.scanConcurrency <= 2;
  }

  /** Requests made to the destination so far (list pages and stats; the caller adds its own with `note`). */
  get requests(): number {
    return this.count;
  }

  note(n = 1): void {
    this.count += n;
  }

  /** What `dst.stat(dstPath)` would answer (null: nothing is there). `dstPath` is `root` or below it. */
  async lookup(dstPath: string): Promise<Entry | null> {
    this.lookups++;
    const rel = this.relOf(dstPath);
    if (rel === null) return this.stat(dstPath);
    const segs = rel.split("/");
    if (segs.includes("")) return this.stat(dstPath);
    let dir = this.root;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]!;
      const last = i === segs.length - 1;
      const folder = i === 0 ? await this.settled(this.root) : last ? await this.parent(dir) : await this.known(dir);
      if (folder === null || folder.state === "unlistable") {
        if (last) return this.stat(dstPath); // rules 3 and 5
        dir = this.join(dir, seg); // settles nothing on the way (rule 3)
        continue;
      }
      if (folder.state === "absent") return null; // rule 1
      if (folder.doubtful.has(seg)) return this.stat(dstPath);
      const key = this.keyOf(seg);
      const listed = folder.entries.get(seg);
      if (listed === undefined) return folder.keys.has(key) ? this.stat(dstPath) : null; // fold-doubtful, or rule 2
      // Another spelling of it listed too, or a folder at the file's own name: only `stat`
      // answers as today (rule 4).
      if (folder.shared.has(key) || (last && listed.isDir)) return this.stat(dstPath);
      if (last) return { ...listed, path: dstPath };
      // A file on the way: what the server answers below it is for `stat` to say (rule 2).
      if (!listed.isDir) return this.stat(dstPath);
      dir = this.join(dir, seg);
    }
    // Not reached: the last segment always answers.
    return this.stat(dstPath);
  }

  /** `dstPath` relative to the root, or null when it is the root itself or not below it. */
  private relOf(dstPath: string): string | null {
    if (this.root === "") return dstPath === "" ? null : dstPath;
    const prefix = `${this.root}/`;
    return dstPath.startsWith(prefix) && dstPath.length > prefix.length ? dstPath.slice(prefix.length) : null;
  }

  private join(dir: string, seg: string): string {
    return dir === "" ? seg : `${dir}/${seg}`;
  }

  private stat(dstPath: string): Promise<Entry | null> {
    this.count++;
    this.stats++;
    return this.dst.stat(dstPath);
  }

  /** The key a server that may fold names compares `name` by (see the header). */
  private keyOf(name: string): string {
    const stored = this.dst.names === undefined ? name : this.dst.names.native(name);
    const nfc = stored.normalize("NFC");
    // Twice: one pass is not a fixpoint (`ẞ` → `ß`, whose own pass gives `ss`), so a name and its
    // folded form would get different keys (Task 4 review, M1).
    const f = (s: string) => s.toUpperCase().toLowerCase();
    return this.folding ? f(f(nfc)).normalize("NFC") : nfc;
  }

  /** The state of `dir`, listing it now if it has none (null: the listing was deferred). */
  private async settled(dir: string): Promise<FolderState | null> {
    const s = await this.folder(dir);
    return s.state === "deferred" ? null : s;
  }

  /** The state of a folder between the root and `parent`: only what is known (or being listed); never a new listing. */
  private async known(dir: string): Promise<FolderState | null> {
    const p = this.folders.get(dir);
    if (p === undefined) return null;
    const s = await p;
    return s.state === "deferred" ? null : s;
  }

  /** The state of `parent` (rule 3): none on the first lookup that names it (that one asks `stat`), else its listing. */
  private async parent(dir: string): Promise<FolderState | null> {
    if (!this.folders.has(dir) && !this.asked.has(dir)) {
      this.asked.add(dir);
      return null;
    }
    return this.settled(dir);
  }

  /** The state of `dir`, listing it once (shared by overlapping lookups). */
  private folder(dir: string): Promise<ListAnswer> {
    const known = this.folders.get(dir);
    if (known !== undefined) return known;
    const p = this.listOne(dir);
    this.folders.set(dir, p);
    // A listing that threw, or was deferred, leaves no state: a later lookup lists again.
    const forget = () => {
      if (this.folders.get(dir) === p) this.folders.delete(dir);
    };
    p.then((s) => {
      if (s.state === "deferred") forget();
    }, forget);
    return p;
  }

  /** Lists `dir` after any listing in flight has ended (a folder below the root only within the request bound). */
  private async listOne(dir: string): Promise<ListAnswer> {
    if (this.listNothing) return UNLISTABLE;
    const before = this.tail;
    let done!: () => void;
    this.tail = new Promise<void>((resolve) => (done = resolve));
    try {
      await before;
      // Decided here, with every earlier listing's pages counted (see the header, "Requests").
      if (dir !== this.root && this.pagesBelowRoot > this.lookups - this.stats) return DEFERRED;
      return await this.read(dir);
    } finally {
      done();
    }
  }

  private async read(dir: string): Promise<FolderState> {
    const isRoot = dir === this.root;
    const prefix = dir === "" ? "" : `${dir}/`;
    /** The name `path` holds one segment below `dir`, "" for an empty name, null when it is not one. */
    const nameOf = (path: string): string | null => {
      if (!path.startsWith(prefix)) return null;
      const name = path.slice(prefix.length);
      return name.includes("/") ? null : name;
    };
    const entries = new Map<string, Entry>();
    const doubtful = new Set<string>();
    const keys = new Set<string>();
    const shared = new Set<string>();
    let bytes = 0;
    let listed = 0;
    const seen = (name: string, path: string, validator: string | null) => {
      const key = this.keyOf(name);
      if (keys.has(key)) shared.add(key);
      else keys.add(key);
      bytes += ENTRY_OVERHEAD_BYTES + utf8Bytes(path) + utf8Bytes(key) + (validator === null ? 0 : utf8Bytes(validator));
    };
    // What this listing must fit beside: the root's listing (below the root), or nothing (the root).
    const beside = isRoot ? 0 : this.rootBytes;
    if (!isRoot && this.oneBelowRoot) {
      // A folder given back twice is not listed a third time: its lookups ask `stat` (review M1).
      if ((this.givenBack.get(dir) ?? 0) >= 2) return UNLISTABLE;
      // pCloud: nothing below the root is kept beside this listing's parse (see the header, "Memory").
      this.forgetBelowRoot();
    }
    let cursor: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= PLAN_LIST_PAGES) return UNLISTABLE; // a further page would pass the budget
      let got: ListPage;
      this.count++;
      if (!isRoot) this.pagesBelowRoot++;
      try {
        got = await this.dst.list(dir, cursor);
      } catch (e) {
        if (e instanceof NotFound) return page === 0 ? ABSENT : UNLISTABLE;
        if (unlistableError(e)) return UNLISTABLE;
        throw e; // retryable, a connect failure no retry fixes, or a bug
      }
      const unsupported = got.unsupported ?? [];
      listed += got.entries.length + unsupported.length;
      if (listed > PLAN_LIST_ENTRIES) return UNLISTABLE;
      for (const e of got.entries) {
        const name = nameOf(e.path);
        if (name === null || name === "") return UNLISTABLE; // not a child of `dir`: never guessed
        if (entries.has(name)) doubtful.add(name);
        else entries.set(name, e);
        if (e.sizeMayDiffer === true) doubtful.add(name);
        seen(name, e.path, e.validator);
      }
      for (const u of unsupported) {
        // Which name it stands for is unknown: no lookup in this folder can rule it out.
        if (u.reason === "unaddressable") return UNLISTABLE;
        const raw = u.path.endsWith("/") ? u.path.slice(0, -1) : u.path;
        if (raw === dir) continue; // an empty name (S3 "dir//", a key "dir/"): no lookup names it
        const name = nameOf(raw);
        if (name === null || name === "") return UNLISTABLE;
        doubtful.add(name);
        seen(name, u.path, null);
      }
      if (beside + bytes > this.maxPathBytes) return UNLISTABLE; // dropped whole
      if (got.cursor === undefined) break;
      cursor = got.cursor;
    }
    if (isRoot) this.rootBytes = bytes;
    else {
      if (this.kept() + bytes > this.maxPathBytes) this.forgetBelowRoot();
      this.keptBelowRoot.set(dir, bytes);
    }
    return { state: "listed", entries, doubtful, keys, shared };
  }

  /** Path bytes kept now. */
  private kept(): number {
    let n = this.rootBytes;
    for (const b of this.keptBelowRoot.values()) n += b;
    return n;
  }

  /** Every listed folder but the root goes back to no state (a later lookup in it lists it again). */
  private forgetBelowRoot(): void {
    for (const dir of this.keptBelowRoot.keys()) {
      this.folders.delete(dir);
      if (this.oneBelowRoot) this.givenBack.set(dir, (this.givenBack.get(dir) ?? 0) + 1);
    }
    this.keptBelowRoot.clear();
  }
}
