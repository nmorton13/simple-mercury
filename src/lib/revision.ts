// All budget mutations use this compare-and-swap in the same transaction as
// their writes. A failed CHECK aborts the entire D1 batch, never just one leg.
export async function readRevision(db: D1Database): Promise<number> {
  const row = await db
    .prepare("SELECT revision FROM budget_revision WHERE singleton = 1")
    .first<{ revision: number }>();
  if (!row) throw new Error("Missing budget revision");
  return row.revision;
}

export function commit(db: D1Database, revision: number, statements: D1PreparedStatement[]) {
  return db.batch([
    db
      .prepare(
        `UPDATE budget_revision SET revision = CASE WHEN revision = ? THEN revision + 1 ELSE -1 END WHERE singleton = 1`,
      )
      .bind(revision),
    ...statements,
  ]);
}

export function isConflict(err: unknown) {
  return err instanceof Error && err.message.includes("budget_conflict");
}
