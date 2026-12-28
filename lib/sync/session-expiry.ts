import type { SQLiteDatabase } from 'expo-sqlite';
import { supabase } from '../supabase';
import { resetLocalSyncStatusForRetry } from './entity-registry';
import { isSessionExpiredError } from './outbox-status';

// An expired access token is a session problem, not a record problem — see
// isSessionExpiredError() in outbox-status.ts for the incident behind this.
//
// checkConnectivity() already gates each sync pass on having a session, but
// the token can still be rejected mid-pass: it expires partway through a long
// pass, or the phone's clock runs behind the server's, so supabase-js believes
// a token is fresh that the server has already expired. Both happen in the
// field, so the push lanes refresh and retry instead of dead-lettering.

let inFlightRefresh: Promise<boolean> | null = null;

/**
 * Forces a token refresh. Concurrent callers share one request — a pass that
 * hits an expired token on twenty rows refreshes once, not twenty times.
 * Never throws; resolves false when the refresh itself failed (offline, or
 * the refresh token is no longer valid and the user must sign in again).
 */
export function refreshSessionOnce(): Promise<boolean> {
  if (!inFlightRefresh) {
    inFlightRefresh = supabase.auth
      .refreshSession()
      .then(({ data, error }) => !error && !!data.session)
      .catch(() => false)
      .finally(() => {
        inFlightRefresh = null;
      });
  }
  return inFlightRefresh;
}

/**
 * Re-queues every row a previous build dead-lettered only because its token
 * had expired. Those builds classified "JWT expired" as permanent, so such
 * rows sit in 'failed' and nothing retries them on its own — the agent would
 * have to find Sync Center → "Retry lahat". Run once per app session from
 * runSyncOnce()'s recovery block; from this build on, new expiries never
 * reach 'failed' in the first place. Returns how many rows were re-queued.
 */
export async function requeueSessionExpiredFailures(db: SQLiteDatabase): Promise<number> {
  let requeued = 0;

  const outboxRows = await db.getAllAsync<{ id: string; record_id: string; table_name: string; last_error: string | null }>(
    "SELECT id, record_id, table_name, last_error FROM outbox WHERE status = 'failed' AND last_error IS NOT NULL"
  );
  for (const row of outboxRows) {
    if (!isSessionExpiredError({ message: row.last_error ?? '' })) continue;
    await db.runAsync(
      "UPDATE outbox SET status = 'pending', retry_count = 0, next_attempt_at = NULL, last_error = NULL WHERE id = ? AND status = 'failed'",
      [row.id]
    );
    // Flip the local mirror back to 'pending' too: a client left at 'failed'
    // keeps every one of its meetings blocked (isBlockedByDependency).
    await resetLocalSyncStatusForRetry(db, row.table_name, row.record_id);
    requeued++;
  }

  const uploadRows = await db.getAllAsync<{ id: string; last_error: string | null }>(
    "SELECT id, last_error FROM pending_uploads WHERE status = 'failed' AND last_error IS NOT NULL"
  );
  for (const row of uploadRows) {
    if (!isSessionExpiredError({ message: row.last_error ?? '' })) continue;
    await db.runAsync(
      "UPDATE pending_uploads SET status = 'pending', retry_count = 0, next_attempt_at = NULL, last_error = NULL WHERE id = ? AND status = 'failed'",
      [row.id]
    );
    requeued++;
  }

  return requeued;
}
