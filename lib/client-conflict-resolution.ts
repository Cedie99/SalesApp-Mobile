import { getDb } from './db';
import { normalizeCompanyName } from './company-name';
import { assertCompanyNameAvailable } from './client-duplicate-check';
import { AUDIT_OUTBOX_TABLE_NAME } from './sync/audit-log';

// Resolves a NEW client the server rejected as a duplicate at sync (unique
// index on normalized company name + city — see push-batch.ts). Until now the
// row just sat in the outbox as 'conflict' with "Needs your choice" and no way
// to choose. The two choices, surfaced through ConflictNoticeScreen from the
// Sync Record screen:
//   - Rename: give the client a distinguishing name (e.g. the branch) and
//     re-queue it — dup-checked again first, same gate as createClient().
//   - Discard: delete this phone's copy and use the existing client instead.

export class ClientHasLinkedRecordsError extends Error {
  constructor(count: number) {
    super(
      `This client has ${count} other record${count === 1 ? '' : 's'} saved on this phone (e.g. a meeting) that would be lost. ` +
        'Rename it instead, or ask your admin to move those records to the existing client.'
    );
    this.name = 'ClientHasLinkedRecordsError';
  }
}

export class ConflictAlreadyResolvedError extends Error {
  constructor() {
    super('This conflict was already resolved.');
    this.name = 'ConflictAlreadyResolvedError';
  }
}

interface ConflictedInsert {
  outboxId: string;
  payload: Record<string, unknown>;
  city: string | null;
}

async function getConflictedInsert(clientId: string): Promise<ConflictedInsert> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ id: string; payload: string }>(
    `SELECT id, payload FROM outbox
     WHERE record_id = ? AND table_name = 'clients' AND operation = 'insert' AND status = 'conflict'
     LIMIT 1`,
    [clientId]
  );
  if (!row) throw new ConflictAlreadyResolvedError();
  const client = await db.getFirstAsync<{ city: string | null }>('SELECT city FROM clients WHERE id = ?', [clientId]);
  return { outboxId: row.id, payload: JSON.parse(row.payload) as Record<string, unknown>, city: client?.city ?? null };
}

/** Renames a rejected client and re-queues it. Throws the same duplicate errors as createClient() if the new name is taken too. */
export async function renameConflictedClient(clientId: string, newCompanyName: string): Promise<void> {
  const companyName = newCompanyName.trim();
  if (!companyName) throw new Error('Enter a company name.');
  const conflict = await getConflictedInsert(clientId);
  await assertCompanyNameAvailable(companyName, conflict.city, clientId);

  const db = await getDb();
  const now = new Date().toISOString();
  await db.withTransactionAsync(async () => {
    await db.runAsync(
      `UPDATE clients SET company_name = ?, normalized_name = ?, sync_status = 'pending', sync_error = NULL,
         updated_at = ?, local_updated_at = ? WHERE id = ?`,
      [companyName, normalizeCompanyName(companyName), now, now, clientId]
    );
    await db.runAsync(
      `UPDATE outbox SET payload = ?, status = 'pending', retry_count = 0, next_attempt_at = NULL,
         last_error = NULL, failure_class = NULL WHERE id = ?`,
      [JSON.stringify({ ...conflict.payload, company_name: companyName, updated_at: now }), conflict.outboxId]
    );
    // Later queued edits of this same client (e.g. Complete Info) carry the
    // old name in their payload and would put it back after the insert lands.
    const laterEdits = await db.getAllAsync<{ id: string; payload: string }>(
      `SELECT id, payload FROM outbox
       WHERE record_id = ? AND table_name = 'clients' AND id != ? AND status IN ('pending', 'failed', 'conflict')`,
      [clientId, conflict.outboxId]
    );
    for (const edit of laterEdits) {
      const parsed = JSON.parse(edit.payload) as Record<string, unknown>;
      if (!('company_name' in parsed)) continue;
      await db.runAsync('UPDATE outbox SET payload = ? WHERE id = ?', [
        JSON.stringify({ ...parsed, company_name: companyName }),
        edit.id,
      ]);
    }
  });
}

/** Deletes this phone's rejected copy of the client. Refuses if other unsynced records point at it, since they'd be orphaned. */
export async function discardConflictedClient(clientId: string): Promise<void> {
  await getConflictedInsert(clientId);
  const db = await getDb();
  const linked = await db.getFirstAsync<{ count: number }>(
    `SELECT COUNT(*) AS count FROM outbox
     WHERE table_name NOT IN ('clients', ?) AND status != 'synced' AND payload LIKE ?`,
    [AUDIT_OUTBOX_TABLE_NAME, `%"${clientId}"%`]
  );
  const linkedCount = linked?.count ?? 0;
  if (linkedCount > 0) throw new ClientHasLinkedRecordsError(linkedCount);

  await db.withTransactionAsync(async () => {
    await db.runAsync("DELETE FROM outbox WHERE record_id = ? AND table_name = 'clients'", [clientId]);
    await db.runAsync('DELETE FROM clients WHERE id = ?', [clientId]);
  });
}
