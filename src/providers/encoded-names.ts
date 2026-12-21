/**
 * A provider seen through a name codec (spec 2026-11-17 §5.2.3): the engine speaks standard
 * paths, the inner adapter native ones. Used for OneDrive with `encodeNames` on (registry.ts),
 * whose adapter needs no change: every path that goes in is translated segment by segment with
 * `codec.toNative`, every path that comes out with `codec.toStandard`.
 *
 * - In: the path arguments of list, stat, read, write, beginUpload, mkdirs, move, copy and
 *   delete, and the `path` of an UploadSession given to uploadPart, finishUpload and abortUpload.
 *   "" (the root) stays "". The options of write and move (PlaceOptions) pass through as they are.
 * - Out: `Entry.path` and `UnsupportedName.path` of `list`; `stat` answers the path it was asked
 *   for; the UploadSession `beginUpload` returns carries the standard path (the engine compares
 *   `session.path` with the item's destination path, src/engine/transfer-parts.ts), every other
 *   field as the inner adapter made it.
 * - `capabilities` are the inner adapter's with `caps` laid over them (OneDrive: its Windows-style
 *   name checks and the backslash refusal no longer apply, the codec substitutes those names);
 *   `names` measures limits on the native form (src/engine/paths.ts `checkLimits`).
 * - `testConnection` and `checkAccess` are forwarded; `close` only when the inner adapter has one
 *   (a provider with `close` built outside a scope is refused by src/providers/scope.ts in tests).
 * - `readWithEntry` only when the inner adapter has one: the path goes in native, and the entry
 *   (when there is one) answers the path asked for, as `stat` does; the body as it is.
 * - `refusesOverwrite` only when the inner adapter has one: `dir` goes in native, the answer as it is.
 * - `moveWithEntry` only when the inner adapter has one: both paths go in native, and the entry
 *   (when there is one) answers the engine's `to`.
 *
 * A plain object, no Proxy: every member is written out, so a method added to Provider later
 * fails the typecheck here instead of reaching the inner adapter untranslated. Errors pass
 * through unchanged (adapters never put a path in a message).
 *
 * Not frozen: the Workflow wraps every provider in a Proxy (`sided`, src/providers/side.ts) whose
 * `get` answers a new function for each method. A Proxy may not do that for a non-writable,
 * non-configurable property, so on a frozen object every method call through it threw a TypeError
 * and every run with such a OneDrive remote failed (found by the Task 11 whole-run test).
 */
import type { NameCodec } from "./name-codec.js";
import type { Capabilities, Entry, ListPage, Provider, ProviderNames, UnsupportedName, UploadSession } from "./types.js";

/** `inner` seen through `codec`: every path in is translated segment by segment to native, every path out to standard. */
export function withEncodedNames(inner: Provider, codec: NameCodec, caps: Partial<Capabilities>): Provider {
  const native = (path: string): string => (path === "" ? "" : path.split("/").map(codec.toNative).join("/"));
  const standard = (path: string): string => (path === "" ? "" : path.split("/").map(codec.toStandard).join("/"));
  const nativeSession = (s: UploadSession): UploadSession => ({ ...s, path: native(s.path) });

  const capabilities: Capabilities = Object.freeze({ ...inner.capabilities, ...caps });
  const names: ProviderNames = Object.freeze({ native: codec.toNative, display: codec.display });
  const close = inner.close;

  const wrapped: Provider = {
    capabilities,
    names,
    testConnection: () => inner.testConnection(),
    checkAccess: () => inner.checkAccess(),
    async list(dir, cursor) {
      const page = await inner.list(native(dir), cursor);
      const out: ListPage = { entries: page.entries.map((e): Entry => ({ ...e, path: standard(e.path) })) };
      if (page.unsupported !== undefined) {
        out.unsupported = page.unsupported.map((u): UnsupportedName => ({ ...u, path: standard(u.path) }));
      }
      if (page.cursor !== undefined) out.cursor = page.cursor;
      return out;
    },
    async stat(path): Promise<Entry | null> {
      const entry = await inner.stat(native(path));
      return entry === null ? null : { ...entry, path };
    },
    read: (path, range, opts) => inner.read(native(path), range, opts),
    write: (path, body, size, opts) => inner.write(native(path), body, size, opts),
    async beginUpload(path, hint): Promise<UploadSession> {
      const s = await inner.beginUpload(native(path), hint);
      return { ...s, path };
    },
    uploadPart: (s, partNumber, body, size, carry) => inner.uploadPart(nativeSession(s), partNumber, body, size, carry),
    finishUpload: (s, parts, carry) => inner.finishUpload(nativeSession(s), parts, carry),
    abortUpload: (s) => inner.abortUpload(nativeSession(s)),
    mkdirs: (dir) => inner.mkdirs(native(dir)),
    move: (from, to, opts) => inner.move(native(from), native(to), opts),
    copy: (from, to, known) => inner.copy(native(from), native(to), known),
    delete: (path) => inner.delete(native(path)),
  };
  if (close !== undefined) wrapped.close = () => close.call(inner);
  const readWithEntry = inner.readWithEntry;
  if (readWithEntry !== undefined) {
    wrapped.readWithEntry = async (path) => {
      const { entry, body } = await readWithEntry.call(inner, native(path));
      return { entry: entry === null ? null : { ...entry, path }, body };
    };
  }
  const refusesOverwrite = inner.refusesOverwrite;
  if (refusesOverwrite !== undefined) wrapped.refusesOverwrite = (dir) => refusesOverwrite.call(inner, native(dir));
  const moveWithEntry = inner.moveWithEntry;
  if (moveWithEntry !== undefined) {
    wrapped.moveWithEntry = async (from, to) => {
      const entry = await moveWithEntry.call(inner, native(from), native(to));
      return entry === null ? null : { ...entry, path: to };
    };
  }
  return wrapped;
}
