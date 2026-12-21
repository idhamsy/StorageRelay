import { describe, expect, it } from "vitest";
import { S3_PRESETS, SFTP_PRESETS, WEBDAV_PRESETS } from "../../shared/presets.js";
import { PUBLIC_DOCS, read, section } from "./markdown.js";

/**
 * Every preset in the "Add a remote" form has its guide section and its README link, the guides
 * record why the providers that were looked at and left out are not offered, and "What has been
 * tested" (docs/tested.md) says what has run on a real account. Read from disk (see
 * repo-files.ts): a Vite glob in the `web` project can load files as empty strings.
 */
const providers = read("docs/providers.md");
const readme = read("README.md");
const tested = read("docs/tested.md");
const sftpDoc = read("docs/providers/sftp.md");
const webdavDoc = read("docs/providers/webdav.md");

const keys = [...Object.keys(S3_PRESETS), ...Object.keys(WEBDAV_PRESETS), ...Object.keys(SFTP_PRESETS)];

describe("preset guides", () => {
  it("every preset has a section in docs/providers.md and a link in the README", () => {
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      expect(providers, key).toContain(`<a id="${key}"></a>`);
      expect(providers, key).toContain(`(#${key})`);
      expect(readme, key).toContain(`docs/providers.md#${key}`);
    }
    expect(providers).toContain('<a id="sftp"></a>'); // the generic SFTP server
  });

  it("pCloud keeps its anchors", () => {
    // pCloud's one section in the storage guide keeps the anchors pcloud_us and pcloud_eu as well,
    // so that links to those anchors land, and points to the pCloud storage type.
    for (const id of ["pcloud", "pcloud_us", "pcloud_eu"]) expect(providers, id).toContain(`<a id="${id}"></a>`);
    expect(readme).toContain("docs/providers.md#pcloud)");
    expect(readme).not.toContain("docs/providers.md#pcloud_");
    // The email's subject and its heading, as pCloud sends them; no claim that pCloud resets passwords.
    for (const doc of [providers, webdavDoc]) {
      expect(doc).toContain("New login attempt. Is this");
      expect(doc).toContain("Confirm Account Access");
      expect(doc).not.toMatch(/password reset|reset the account password/);
    }
    // Behaviour with two-factor off was never measured: the docs must not advise it.
    for (const doc of [providers, webdavDoc]) expect(doc).not.toContain("only with two-factor authentication off");
  });

  it("pCloud is described in the owner's words: use the pCloud storage type, not WebDAV, and why (owner decisions 2026-12-03 and 2026-12-18)", () => {
    const WHY =
      "pCloud's WebDAV access needs your account password, and with two-factor login each new sign-in waits for an email confirmation, so scheduled backups over WebDAV cannot work.";
    const plain = (text: string) => text.replaceAll("**", "").replace(/\s+/g, " ");
    const changelog = read("CHANGELOG.md");
    expect(plain(providers)).toContain(`Use the pCloud storage type ([its guide](providers/pcloud.md)), not WebDAV. ${WHY}`);
    expect(plain(webdavDoc)).toContain(`Use the pCloud storage type ([its guide](pcloud.md)), not WebDAV. ${WHY}`);
    expect(plain(changelog)).toContain(
      "pCloud is not offered over WebDAV. Its WebDAV access needs your account password, and with two-factor login each new sign-in waits for an email confirmation, so scheduled backups over WebDAV cannot work. Use the pCloud storage type ([docs/providers/pcloud.md](docs/providers/pcloud.md)).",
    );
    expect(plain(readme)).toContain("why [pCloud](docs/providers.md#pcloud) has no WebDAV preset");
    expect(providers).toContain("\n## pCloud\n");
    expect(webdavDoc).toContain("\n### pCloud\n");
    expect(plain(providers)).toContain("[Dropbox](#dropbox) · [pCloud](#pcloud)");
    for (const doc of [providers, webdavDoc, changelog, readme]) expect(plain(doc)).not.toContain("pCloud is not supported yet");
    // The owner chose these over the wordings that also said "not offered", promised a pCloud type
    // on its own API, or accepted a custom server at pCloud's address at your own risk. The
    // CHANGELOG's known limit, "pCloud is not offered over WebDAV", is the owner's own sentence of
    // 2026-12-18 and the one exception to the first phrase.
    const OWNER_LIMIT = "pCloud is not offered over WebDAV.";
    for (const path of PUBLIC_DOCS) {
      const doc = plain(read(path)).replaceAll(OWNER_LIMIT, "");
      for (const gone of [
        "pCloud is not offered",
        "pCloud (not offered)",
        "Not offered over WebDAV",
        "(docs/providers.md#pcloud) is not offered",
        "pCloud's own API",
        "at your own risk, with a warning",
        "own risk, and the form shows a warning",
      ]) {
        expect(doc, `${path}: ${gone}`).not.toContain(gone);
      }
    }
  });

  it("docs/providers.md records why each provider that was looked at is not offered", () => {
    expect(providers).toContain("## Not offered as a preset");
    const section = providers.slice(providers.indexOf("## Not offered as a preset"));
    for (const name of ["Akamai", "Scaleway", "Storj", "Google Cloud Storage", "ownCloud Infinite Scale", "Synology", "Seafile"]) {
      expect(section, name).toContain(name);
    }
    expect(section).toContain("1,000");
  });

  it("the guides hold no host-key fingerprint", () => {
    const fingerprint = /SHA256:[A-Za-z0-9+/]{43}/;
    // Positive controls: the pattern catches a fingerprint, and the guide does talk about them.
    expect(`SHA256:${"Ab0+/".repeat(8)}xyz`).toMatch(fingerprint);
    expect(providers).toContain("fingerprint");
    expect(providers).not.toMatch(fingerprint);
    expect(sftpDoc).not.toMatch(fingerprint);
  });

  it("every storage type is Beta in the status table of docs/tested.md", () => {
    // Only the status table: other tables (files at once per type) share its first column.
    const table = section(tested, "## Status by storage type");
    expect(table).not.toBe("");
    const rows = [...table.matchAll(/^\| (S3-compatible|WebDAV|SFTP|Google Drive|OneDrive|Dropbox|pCloud) \| (\w+) \|/gm)];
    expect(rows.map((r) => r[1])).toEqual(["S3-compatible", "WebDAV", "SFTP", "Google Drive", "OneDrive", "Dropbox", "pCloud"]);
    expect(rows.map((r) => r[2])).toEqual(["Beta", "Beta", "Beta", "Beta", "Beta", "Beta", "Beta"]);
    // Every row of the table is one of these: no type is left out of the pattern above.
    expect([...table.matchAll(/^\| (?!Storage type \|)(?!---)[^|]+ \|/gm)]).toHaveLength(7);
  });

  it("the README says it is beta at the top; docs/tested.md lists what has not been tested on a real account", () => {
    expect(readme.split("\n").slice(0, 8).join("\n")).toMatch(/\*\*Beta\.\*\*/);
    expect(readme).toContain("](docs/tested.md)");
    for (const text of [
      "Cloudflare R2", "Koofr", "about 6,100 files", "full verify", "hosted test server",
      "Not tested on a real account", "Google Drive and OneDrive", "OpenSSH", "Amazon S3", "Backblaze B2",
      "Mirror deletions on real providers other than Dropbox", "offline tool", "Deploy to Cloudflare button", "Scale limits",
    ]) {
      expect(tested, text).toContain(text);
    }
  });

  it("docs/providers/sftp.md says which key exchange a default OpenSSH has in common with the app", () => {
    expect(sftpDoc).toContain("https://man.openbsd.org/sshd_config");
    expect(sftpDoc).toMatch(/diffie-hellman-group14-sha256[^.]*default/s);
  });
});
