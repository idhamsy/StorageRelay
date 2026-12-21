// Migration 0020 (F2): on jobs to a WebDAV or SFTP destination, a stored clash key with a segment
// that ends in "." or " " becomes the key the Worker computes now (src/engine/paths.ts
// clashKeyEnds: each segment's dots and spaces at its end dropped), and an entry with no key on
// such a job whose names can clash is marked FOLD_PENDING for the plan to fill in. Every other row
// and column is kept; nothing is added to or dropped from the schema.
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { FOLD_PENDING } from "../../src/db/index-entries.js";
import { clashKey, clashKeyEnds } from "../../src/engine/paths.js";

const db = env.MIGRATION_DB;

const applied = async () =>
  (await db.prepare("SELECT name FROM d1_migrations ORDER BY id").all<{ name: string }>()).results.map((r) => r.name);

const schema = async () =>
  (await db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all()).results;

interface Row {
  job_id: string;
  path: string;
  dst_path: string;
  fold: string | null;
}

const entries = async () =>
  (await db.prepare("SELECT job_id, path, dst_path, fold FROM index_entries ORDER BY job_id, path").all<Row>()).results;

/** The destination-relative path of an entry (every job here writes below "out"). */
const relOf = (r: Row) => r.dst_path.slice("out/".length);

describe("migration 0020", () => {
  it("rewrites the keys of WebDAV and SFTP jobs as clashKeyEnds computes them, marks their missing keys PENDING, and changes nothing else", async () => {
    await applyD1Migrations(db, env.TEST_MIGRATIONS.filter((m) => m.name < "0020"));
    expect((await applied()).at(-1)).toBe("0019_seen_and_fold.sql");

    const now = 1_800_000_000_000;
    await db.batch([
      db
        .prepare(
          `INSERT INTO remotes (id, name, type, config_sealed, created_by, created_at, updated_at)
           VALUES ('m20-src', 'src', 's3', 'v1.sealed-1', 'seed', ?1, ?1),
                  ('m20-dav', 'dav', 'webdav', 'v1.sealed-2', 'seed', ?1, ?1),
                  ('m20-sftp', 'sftp', 'sftp', 'v1.sealed-3', 'seed', ?1, ?1),
                  ('m20-s3', 's3', 's3', 'v1.sealed-4', 'seed', ?1, ?1)`,
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind, encrypt_names,
             created_by, created_at, updated_at)
           VALUES ('m20-plain-dav', 'a', 'm20-src', 'in', 'm20-dav', 'out', 'plain', 'backup', 0, 'seed', ?1, ?1),
                  ('m20-decrypt-sftp', 'b', 'm20-src', 'in', 'm20-sftp', 'out', 'decrypt', 'backup', 1, 'seed', ?1, ?1),
                  ('m20-names-dav', 'c', 'm20-src', 'in', 'm20-dav', 'out', 'encrypt', 'backup', 1, 'seed', ?1, ?1),
                  ('m20-plainnames-dav', 'd', 'm20-src', 'in', 'm20-dav', 'out', 'encrypt', 'backup', 0, 'seed', ?1, ?1),
                  ('m20-plain-s3', 'e', 'm20-src', 'in', 'm20-s3', 'out', 'plain', 'backup', 0, 'seed', ?1, ?1)`,
        )
        .bind(now),
    ]);
    // Keys as the Worker before 0020 stored them (clashKey of the destination-relative path), or none.
    const seed: [string, string, boolean][] = [
      ["m20-plain-dav", "contract.pdf.", true],
      ["m20-plain-dav", "Dir. /F ", true],
      ["m20-plain-dav", "Caf\u00e9 ./X. .", true],
      ["m20-plain-dav", "a.b/c d", true],
      ["m20-plain-dav", "..", true],
      ["m20-plain-dav", "old.txt", false],
      ["m20-decrypt-sftp", "b. /c", true],
      ["m20-decrypt-sftp", "old", false],
      ["m20-names-dav", "ENCRYPTED", false],
      ["m20-plainnames-dav", "plain-name.txt", false],
      ["m20-plain-s3", "y.", true],
      ["m20-plain-s3", "old", false],
    ];
    await db.batch(
      seed.map(([job, rel, keyed]) =>
        db
          .prepare(
            `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id, key_id, fold)
             VALUES (?1, ?2, 1, NULL, NULL, ?3, 1, 'm20-run', NULL, ?4)`,
          )
          .bind(job, rel, `out/${rel}`, keyed ? clashKey(rel) : null),
      ),
    );
    // Review 7: a job of 5,000 entries, each key to rewrite: the keys are worked out in one pass
    // and written by primary key, never once per row, so this stays inside the test's time limit.
    await db.batch([
      db
        .prepare(
          `INSERT INTO jobs (id, name, src_remote_id, src_path, dst_remote_id, dst_path, transform, kind, encrypt_names,
             created_by, created_at, updated_at)
           VALUES ('m20-big', 'big', 'm20-src', 'in', 'm20-dav', 'out', 'plain', 'backup', 0, 'seed', ?1, ?1)`,
        )
        .bind(now),
    ]);
    const bigRels = Array.from({ length: 5_000 }, (_, i) => `Dir ${i % 50}. /Sub ${i}./file ${i}.`);
    const insertBig = db.prepare(
      `INSERT INTO index_entries (job_id, path, size, mtime, validator, dst_path, dst_size, last_run_id, key_id, fold)
       VALUES ('m20-big', ?1, 1, NULL, NULL, ?2, 1, 'm20-run', NULL, ?3)`,
    );
    for (let i = 0; i < bigRels.length; i += 500) {
      await db.batch(bigRels.slice(i, i + 500).map((rel) => insertBig.bind(rel, `out/${rel}`, clashKey(rel))));
    }
    const before = await entries();
    const schemaBefore = await schema();

    await applyD1Migrations(db, env.TEST_MIGRATIONS.filter((m) => m.name < "0021"));
    expect((await applied()).at(-1)).toBe("0020_fold_ends.sql");
    expect(await schema()).toEqual(schemaBefore);

    const after = await entries();
    const key = (job: string, path: string) => after.find((r) => r.job_id === job && r.path === path)?.fold;
    expect(after.filter((r) => r.job_id === "m20-big")).toHaveLength(5_000);
    // WebDAV and SFTP: every stored key is the Worker's key of today for the same path.
    for (const r of after.filter((r) => ["m20-plain-dav", "m20-decrypt-sftp", "m20-big"].includes(r.job_id) && r.fold !== FOLD_PENDING)) {
      expect(r.fold, r.path).toBe(clashKeyEnds(relOf(r)));
    }
    expect(key("m20-plain-dav", "contract.pdf.")).toBe("contract.pdf");
    expect(key("m20-plain-dav", "Dir. /F ")).toBe("dir/f");
    expect(key("m20-plain-dav", "Caf\u00e9 ./X. .")).toBe("caf\u00e9/x");
    expect(key("m20-plain-dav", "a.b/c d")).toBe("a.b/c d");
    expect(key("m20-plain-dav", "..")).toBe("");
    expect(key("m20-decrypt-sftp", "b. /c")).toBe("b/c");
    // No key, on a job whose names can clash there: PENDING. Encrypted names: none, as before.
    expect(key("m20-plain-dav", "old.txt")).toBe(FOLD_PENDING);
    expect(key("m20-decrypt-sftp", "old")).toBe(FOLD_PENDING);
    expect(key("m20-plainnames-dav", "plain-name.txt")).toBe(FOLD_PENDING);
    expect(key("m20-names-dav", "ENCRYPTED")).toBeNull();
    // Another destination type: untouched.
    expect(key("m20-plain-s3", "y.")).toBe("y.");
    expect(key("m20-plain-s3", "old")).toBeNull();
    // Nothing but `fold` changed, and no row came or went.
    expect(after.map(({ fold: _f, ...r }) => r)).toEqual(before.map(({ fold: _f, ...r }) => r));

    // Run again by hand (docs: after a rollback and forward again), once as is and once with a
    // side table left by a run that stopped half-way: both succeed, with the same keys.
    const queries = env.TEST_MIGRATIONS.find((m) => m.name === "0020_fold_ends.sql")!.queries;
    const rerun = async () => {
      for (const q of queries) await db.prepare(q).run();
    };
    await rerun();
    expect(await entries()).toEqual(after);
    await db.prepare("CREATE TABLE fold_ends_0020 (job_id TEXT, path TEXT, fold TEXT)").run();
    await db.prepare("INSERT INTO fold_ends_0020 VALUES ('m20-plain-dav', 'contract.pdf.', 'left over')").run();
    await rerun();
    expect(await entries()).toEqual(after);
    expect(await schema()).toEqual(schemaBefore);
  }, 20_000);
});

