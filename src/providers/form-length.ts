/**
 * The length a path takes in a form (`application/x-www-form-urlencoded`), as `URLSearchParams`
 * writes it: a "/" as `%2F` (3 bytes), a space as `+` (1 byte), ASCII letters, digits and `*-._`
 * as themselves, and every other byte of the path's UTF-8 as `%XX` (3 bytes). The encoding rule is
 * `URLSearchParams`'s own and is not written out anywhere else (the pCloud plan of 2026-11-29,
 * 10.1, R21): the engine's limit check (`checkLimits`, src/engine/paths.ts) and the pCloud
 * adapter's `PCLOUD_PATH_FORM_BYTES` (src/providers/pcloud.ts) both measure with this function.
 * Plain: no runtime API beyond `URLSearchParams`.
 */

/** The bytes of "/" + `nativePath` as a form's value: the form `path=/…` less the 5 characters of `path=`. */
export function pathFormBytes(nativePath: string): number {
  return new URLSearchParams({ path: `/${nativePath}` }).toString().length - "path=".length;
}
