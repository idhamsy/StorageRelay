import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { read } from "./markdown.js";
import { REPO_ROOT } from "./repo-files.js";

/**
 * FORMAT.md §9.6 says what an open multipart upload leaves in clear in D1, type by type. A storage
 * type whose upload handle is not secret (`secretSession: false`) keeps its whole handle in clear
 * there, so every adapter that may upload in parts (`multipartUpload` not literally `false`) and
 * declares `secretSession: false` must be named in that bullet ("for <type> it adds …"). Read
 * from the source files as text: no adapter is imported (security audit 2, C L-1; the pCloud
 * plan's Task 11, item 26).
 */

/** The name FORMAT.md gives each adapter file's type. */
const TYPE_NAMES: Record<string, string> = {
  "s3.ts": "S3",
  "sftp.ts": "SFTP",
  "dropbox.ts": "Dropbox",
  "pcloud.ts": "pCloud",
  "webdav.ts": "WebDAV",
  "gdrive.ts": "Google Drive",
  "onedrive.ts": "OneDrive",
};

const PROVIDERS = join(REPO_ROOT, "src/providers");

/** The adapter files that declare `secretSession: false` and a `multipartUpload` other than `false`. */
function clearHandleAdapters(): string[] {
  return readdirSync(PROVIDERS)
    .filter((name) => name.endsWith(".ts"))
    .filter((name) => {
      const text = read(`src/providers/${name}`);
      const multipart = [...text.matchAll(/^\s*multipartUpload:\s*([^,\n]+),/gm)].map((m) => (m[1] ?? "").trim());
      return /^\s*secretSession:\s*false,/m.test(text) && multipart.some((value) => value !== "false");
    })
    .sort();
}

/** The §9.6 bullet about the app's file plan, white space folded. */
function fileplanBullet(): string {
  const format = read("docs/FORMAT.md");
  const start = format.indexOf("The app's file plan (section 4.1) is not part of the format");
  const end = format.indexOf("The column is cleared", start);
  expect(start, "the bullet's first words").toBeGreaterThan(0);
  expect(end, "the bullet's last sentence").toBeGreaterThan(start);
  return format.slice(start, end).replace(/\s+/g, " ");
}

describe("FORMAT.md §9.6 names every type whose upload handle is in clear", () => {
  it("each such adapter's type has its clause", () => {
    const adapters = clearHandleAdapters();
    // Positive control: S3, SFTP, Dropbox and pCloud declare it today; WebDAV has no parts and
    // Google Drive and OneDrive keep a secret upload URL.
    expect(adapters).toEqual(expect.arrayContaining(["dropbox.ts", "pcloud.ts", "s3.ts", "sftp.ts"]));
    expect(adapters).not.toContain("webdav.ts");
    expect(adapters).not.toContain("gdrive.ts");
    const bullet = fileplanBullet();
    for (const file of adapters) {
      const name = TYPE_NAMES[file];
      expect(name, `${file}: add its type's name to TYPE_NAMES`).toBeDefined();
      expect(bullet, file).toContain(`for ${name} it adds`);
    }
  });
});
