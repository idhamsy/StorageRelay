import { MAX_EMAIL_LENGTH, normalizeEmail } from "../auth/allowed-emails.js";

const INSERT = "INSERT INTO audit (at, actor, action, target)";

/**
 * Appends one row to the audit log. `actor` is the Access email (or a system actor such as
 * "scheduler"); `target` is an id, never a secret or, with encrypted names, a plaintext path.
 */
export async function audit(db: D1Database, actor: string, action: string, target?: string): Promise<void> {
  await auditStmt(db, actor, action, target).run();
}

/**
 * The audit insert as a statement, to run in one `db.batch([write, auditStmt(…)])` with the
 * write it records: a batch is one transaction, so either both rows land or neither does.
 * With `ifChanged`, the row is written only if the statement just before it in the batch
 * changed a row (SQLite `changes()`), so an UPDATE or DELETE that matched nothing is not audited.
 */
export function auditStmt(
  db: D1Database,
  actor: string,
  action: string,
  target?: string,
  opts: { ifChanged?: boolean } = {},
): D1PreparedStatement {
  const sql = opts.ifChanged ? `${INSERT} SELECT ?, ?, ?, ? WHERE changes() > 0` : `${INSERT} VALUES (?, ?, ?, ?)`;
  return db.prepare(sql).bind(Date.now(), actor, action, target ?? null);
}

/** A signed-in person whose address is not the one in ALLOWED_EMAILS was refused (src/auth/access.ts). */
export const ACCESS_REFUSED = "access.refused";

/**
 * Records that `email` (the verified Access token's, not the address in ALLOWED_EMAILS) was
 * refused, at most once per email per hour, so a refused person cannot flood the audit table.
 * The actor is the email as `normalizeEmail` gives it (ASCII space trimmed, ASCII A-Z
 * lowercased) cut to MAX_EMAIL_LENGTH; the target is null. One statement, so two concurrent
 * refusals cannot both insert.
 */
export async function auditRefusedAccess(db: D1Database, email: string, now: number = Date.now()): Promise<void> {
  const actor = normalizeEmail(email).slice(0, MAX_EMAIL_LENGTH);
  await db
    .prepare(
      "INSERT INTO audit (at, actor, action, target) SELECT ?1, ?2, ?3, NULL " +
        "WHERE NOT EXISTS (SELECT 1 FROM audit WHERE action = ?3 AND actor = ?2 AND at > ?1 - 3600000)",
    )
    .bind(now, actor, ACCESS_REFUSED)
    .run();
}
