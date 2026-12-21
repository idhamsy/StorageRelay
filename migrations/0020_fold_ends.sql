-- 0020: F2 (the pre-release security scan of 2026-12-19). On a WebDAV or SFTP destination, whose
--   server may run on Windows and drop the dots and spaces at the end of a name ("x." and "x" are
--   one file there), the clash key drops them from each segment too (src/engine/paths.ts
--   clashKeyEnds). The keys stored on index_entries of jobs to such a destination are made the
--   same:
-- 1. A key with a segment that ends in "." or " ": each segment's dots and spaces at its end
--    dropped (rtrim). The stored key is already NFC and lower case, and dropping ASCII at its end
--    keeps it so: the result is the key the Worker computes for the same path.
-- 2. An entry with no key (written before 0019) on such a job whose names can clash (every job
--    but Encrypt with encrypted names): 'PENDING' (src/db/index-entries.ts FOLD_PENDING), never a
--    key (a key holds no upper-case ASCII letter). The Worker's plan replaces it with the entry's
--    key, from its destination path, before it looks for a file this one would overwrite.
-- No table is rebuilt and no table of the app is dropped (only the side table below). Migrate
-- before deploying, with no active run: a run of the Worker before this change writes keys the
-- old way.
-- The new keys are worked out once into a side table (one pass of the recursive CTE), then
-- written through each entry's primary key; the side table is dropped at the end (and first, so a
-- run of this file by hand after one that stopped half-way still succeeds).
DROP TABLE IF EXISTS fold_ends_0020;
CREATE TABLE fold_ends_0020 (job_id TEXT NOT NULL, path TEXT NOT NULL, fold TEXT NOT NULL, PRIMARY KEY (job_id, path));

WITH RECURSIVE parts(job_id, path, rest, out) AS (
  SELECT e.job_id, e.path, e.fold || '/', ''
    FROM index_entries e
   WHERE e.fold IS NOT NULL
     AND (e.fold GLOB '*.' OR e.fold GLOB '* ' OR instr(e.fold, './') > 0 OR instr(e.fold, ' /') > 0)
     AND e.job_id IN (SELECT j.id FROM jobs j JOIN remotes r ON r.id = j.dst_remote_id
                       WHERE r.type IN ('webdav', 'sftp'))
  UNION ALL
  SELECT job_id, path, substr(rest, instr(rest, '/') + 1),
         out || '/' || rtrim(substr(rest, 1, instr(rest, '/') - 1), '. ')
    FROM parts
   WHERE rest <> ''
)
INSERT INTO fold_ends_0020 (job_id, path, fold)
SELECT job_id, path, substr(out, 2) FROM parts WHERE rest = '';

UPDATE index_entries
   SET fold = f.fold
  FROM fold_ends_0020 f
 WHERE index_entries.job_id = f.job_id AND index_entries.path = f.path;

DROP TABLE fold_ends_0020;

UPDATE index_entries
   SET fold = 'PENDING'
 WHERE fold IS NULL
   AND job_id IN (SELECT j.id FROM jobs j JOIN remotes r ON r.id = j.dst_remote_id
                   WHERE r.type IN ('webdav', 'sftp') AND NOT (j.transform = 'encrypt' AND j.encrypt_names = 1));
