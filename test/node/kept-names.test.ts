import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "./repo-files.js";

/**
 * Identifiers that are part of stored data or key derivation keep the names they had before
 * the project was renamed: changing one makes existing backups undecryptable or stored
 * credentials unreadable (docs/FORMAT.md section 10). Each is pinned here in its source file.
 */
const read = (path: string): string => readFileSync(join(REPO_ROOT, path), "utf8");

const KEPT: [file: string, text: string][] = [
  ["packages/crypto/src/keys.ts", 'const HKDF_SALT = "edgecrypt-sync/v1";'],
  ["packages/crypto/src/keys.ts", 'const INFO_FILE_KEY_WRAP = "ecs/v1/file-key-wrap";'],
  ["packages/crypto/src/keys.ts", 'const INFO_NAME_ENC = "ecs/v1/name-enc";'],
  ["packages/crypto/src/keys.ts", 'const INFO_NAME_SIV = "ecs/v1/name-siv";'],
  ["packages/crypto/src/filekey.ts", 'export const FILE_KEY_AAD = utf8("ecs/v1/file-key");'],
  ["packages/crypto/src/names.ts", 'export const NAME_AAD = utf8("ecs/name/v1");'],
  ["packages/crypto/src/header.ts", 'export const MAGIC = utf8("ECS1");'],
  ["packages/crypto/scripts/gen-vectors.mjs", 'const GENERATED_BY = "@edgecrypt/crypto 0.1.0";'],
  ["src/secrets.ts", 'const APP_HKDF_SALT = "edgecrypt-sync/app/v1";'],
  ["src/secrets.ts", 'const INFO_CREDENTIALS = "ecs/app/v1/credentials";'],
  ["src/secrets.ts", 'const INFO_RUN_ITEM_SESSIONS = "ecs/app/v1/run-item-sessions";'],
  ["src/engine/streams.ts", 'export const TEMP_PREFIX = ".ecs-tmp-";'],
  ["src/engine/versions.ts", 'export const VERSIONS_DIR = ".ecs-versions";'],
  ["packages/cli/src/commands/restore.ts", 'export const VERSIONS_FOLDER = ".ecs-versions";'],
  ["packages/cli/src/key.ts", 'const ENV_VAR = "ECS_MASTER_KEY";'],
  ["src/engine/settings-file.ts", 'export const LEGACY_SETTINGS_FORMAT = "edgecrypt-sync-settings";'],
  ["web/src/settings-file.ts", 'const LEGACY_SETTINGS_FORMAT = "edgecrypt-sync-settings";'],
  ["web/src/browse.ts", 'name.normalize("NFKC").toLowerCase().replace(/[. ]+$/, "") === ".ecs-versions";'],
];

describe("identifiers kept from before the rename", () => {
  it("each is still in its source file, as written", () => {
    for (const [file, text] of KEPT) expect(read(file), `${file}: ${text}`).toContain(text);
  });

  it("FORMAT.md section 10 names every one of them and says why", () => {
    const format = read("docs/FORMAT.md");
    const start = format.indexOf("\n## 10. Names kept from before the rename\n");
    expect(start).toBeGreaterThan(0);
    const section = format.slice(start);
    expect(section).toContain("former name, edgecrypt-sync");
    // Each name with its backticks, as its table cell writes it: a bare name could match inside
    // another one ("ecs/v1/file-key" in "ecs/v1/file-key-wrap") or in prose ("Not part of ECS1").
    for (const name of [
      "`edgecrypt-sync/v1`",
      "`edgecrypt-sync/app/v1`",
      "`ecs/v1/file-key-wrap`",
      "`ecs/v1/name-enc`",
      "`ecs/v1/name-siv`",
      "`ecs/v1/file-key`",
      "`ecs/name/v1`",
      "`ecs/app/v1/credentials`",
      "`ecs/app/v1/run-item-sessions`",
      "`ECS1`",
      "`.ecs-tmp-…`",
      "`.ecs-versions`",
      "`@edgecrypt/crypto 0.1.0`",
      "`ECS_MASTER_KEY`",
      "`edgecrypt-sync-settings`",
    ]) {
      expect(section, name).toContain(name);
    }
  });

  it("the vector files still say which library first produced them", () => {
    for (const file of ["packages/crypto/vectors/ecs1-vectors.json", "packages/crypto/vectors/ecs1-negative-vectors.json"]) {
      expect(JSON.parse(read(file)).generated_by, file).toBe("@edgecrypt/crypto 0.1.0");
    }
  });

  it("the long-name vector file says which library generated it", () => {
    const file = "packages/crypto/vectors/ecs1-long-name-vectors.json";
    expect(JSON.parse(read(file)).generated_by, file).toBe("@storagerelay/crypto 0.1.0");
  });
});
