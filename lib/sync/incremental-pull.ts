import { SUPABASE_PAGE_SIZE } from '../fetch-all-pages';
import type { SQLiteDatabase } from 'expo-sqlite';

// Complete, changes-only pull for the two tables that grow without bound
// (`clients`, `meetings`). The first pass downloads everything, page by page;
// later passes ask only for rows whose server `updated_at` moved. A full pass
// still runs daily, because a client reassigned to someone else becomes
// invisible under RLS and so can never show up as a "change".
//
// No native or Supabase imports, so this runs under Vitest. The network side
// is injected as a `PullSource` (see lib/sync-down.ts).

export type IncrementalTable = 'clients' | 'meetings';
export type RemoteRow = Record<string, unknown> & { id: string };

/** Absent = everything. */
export interface ChangedSince {
  at: string;
  /** true: `>=`, false: `>`. */
  inclusive: boolean;
}

export interface PullSource {
  /** One page, ordered by `id`, starting after `afterId`. */
  fetchPage: (since: ChangedSince | null, afterId: string | null) => Promise<RemoteRow[]>;
  count: (since: ChangedSince | null) => Promise<number>;
  fetchByIds: (ids: string[]) => Promise<RemoteRow[]>;
}

export interface PullState {
  /** Newest server `updated_at` seen. Never the phone's clock, which can be wrong. */
  cursor: string;
  /** Phone time at which `cursor` last moved; only used to measure elapsed time. */
  cursorSetAt: number;
  /** The look-back window has been re-checked since `cursor` last moved. */
  settled: boolean;
  lastFullAt: number;
}

export interface PullResult {
  full: boolean;
  /** False when the result couldn't be verified; state is then left alone and the next pass retries. */
  complete: boolean;
  ids: Set<string>;
}

export const FULL_PULL_INTERVAL_MS = 24 * 60 * 60 * 1000;
/**
 * `updated_at` is stamped when a transaction starts but becomes visible when it
 * commits, so a row can appear slightly "in the past". Passes look back this
 * far until that long has gone by, then stop: otherwise a bulk import, which
 * shares one timestamp, would be downloaded again on every pass.
 */
export const LOOK_BACK_MS = 5 * 60 * 1000;
/** Saves go in batches so other writers on the shared connection get a turn. */
const APPLY_BATCH_SIZE = 200;
/** Keeps an `id=in.(...)` URL well under proxy length limits. */
const ID_CHUNK_SIZE = 100;

/** Elapsed-time check that treats a phone clock moved backwards as "due". */
export function isDue(lastAt: number, intervalMs: number, now: number): boolean {
  const elapsed = now - lastAt;
  return elapsed < 0 || elapsed >= intervalMs;
}

/** What to ask the server for; null means a full pull. */
export function planPull(state: PullState | null, now: number): ChangedSince | null {
  if (!state || isDue(state.lastFullAt, FULL_PULL_INTERVAL_MS, now)) return null;
  if (state.settled) return { at: state.cursor, inclusive: false };
  return { at: new Date(Date.parse(state.cursor) - LOOK_BACK_MS).toISOString(), inclusive: true };
}

/**
 * State after a complete pass, or null when there is nothing to remember yet.
 * Comparing timestamps as strings is deliberate: PostgREST returns one fixed
 * UTC format with microseconds, which `Date` would truncate.
 */
export function nextPullState(
  previous: PullState | null,
  rows: readonly RemoteRow[],
  full: boolean,
  now: number
): PullState | null {
  let cursor = previous?.cursor ?? '';
  for (const row of rows) {
    if (typeof row.updated_at === 'string' && row.updated_at > cursor) cursor = row.updated_at;
  }
  if (!cursor) return null;
  const lastFullAt = full || !previous ? now : previous.lastFullAt;
  if (!previous || cursor !== previous.cursor) return { cursor, cursorSetAt: now, settled: false, lastFullAt };
  return {
    cursor,
    cursorSetAt: previous.cursorSetAt,
    settled: previous.settled || now - previous.cursorSetAt >= LOOK_BACK_MS,
    lastFullAt,
  };
}

/** Runs `apply` over `rows` in batched transactions and returns the ids that failed. */
async function applyInBatches(
  db: SQLiteDatabase,
  rows: readonly RemoteRow[],
  apply: (row: RemoteRow) => Promise<void>
): Promise<string[]> {
  const failed: string[] = [];
  for (let i = 0; i < rows.length; i += APPLY_BATCH_SIZE) {
    await db.withTransactionAsync(async () => {
      for (const row of rows.slice(i, i + APPLY_BATCH_SIZE)) {
        // Caught per row: one bad row must not lose the batch, nor roll back a
        // screen's own write that landed on this shared connection meanwhile.
        try {
          await apply(row);
        } catch (err) {
          console.error(`[sync-down] failed to apply row ${row.id}:`, err);
          failed.push(row.id);
        }
      }
    });
  }
  return failed;
}

/**
 * Asks the next pass to re-download one row even if the server copy hasn't
 * changed. Needed after a local-only guess that the server may not agree with.
 */
export async function requestRefetch(db: SQLiteDatabase, table: IncrementalTable, id: string): Promise<void> {
  await db.runAsync('INSERT OR IGNORE INTO sync_refetch (table_name, record_id) VALUES (?, ?)', [table, id]);
}

export async function pullIncremental(
  db: SQLiteDatabase,
  agentId: string,
  table: IncrementalTable,
  source: PullSource,
  apply: (row: RemoteRow) => Promise<void>,
  now: number = Date.now()
): Promise<PullResult> {
  const saved = await db.getFirstAsync<{ cursor: string; cursor_set_at: number; settled: number; last_full_at: number }>(
    'SELECT cursor, cursor_set_at, settled, last_full_at FROM sync_pull_state WHERE agent_id = ? AND table_name = ?',
    [agentId, table]
  );
  const state = saved && {
    cursor: saved.cursor,
    cursorSetAt: saved.cursor_set_at,
    settled: saved.settled === 1,
    lastFullAt: saved.last_full_at,
  };
  const refetchIds = (
    await db.getAllAsync<{ record_id: string }>('SELECT record_id FROM sync_refetch WHERE table_name = ?', [table])
  ).map((row) => row.record_id);

  const since = planPull(state, now);
  const full = since === null;
  const rows: RemoteRow[] = [];
  let pages = 0;
  for (let afterId: string | null = null; ; ) {
    const page: RemoteRow[] = await source.fetchPage(since, afterId);
    pages += 1;
    for (const row of page) rows.push(row);
    if (page.length < SUPABASE_PAGE_SIZE) break;
    afterId = page[page.length - 1].id;
  }
  // An expired login can make RLS return an empty page with no error, which
  // looks exactly like "that was the last page". Confirm before trusting it,
  // and never treat an empty full pull as a real result.
  let complete = true;
  if (full && rows.length === 0) complete = false;
  else if (full || pages > 1) complete = (await source.count(since)) === rows.length;

  const ids = new Set(rows.map((row) => row.id));
  const extra: RemoteRow[] = [];
  const wanted = full ? [] : refetchIds.filter((id) => !ids.has(id));
  for (let i = 0; i < wanted.length; i += ID_CHUNK_SIZE) {
    for (const row of await source.fetchByIds(wanted.slice(i, i + ID_CHUNK_SIZE))) extra.push(row);
  }

  // Refetched rows are kept out of `rows`: they say nothing about the cursor.
  const applied = [...rows, ...extra];
  const failed = await applyInBatches(db, applied, apply);
  if (!complete) return { full, complete, ids };

  // The appliers skip a row that has unsynced local edits. Its server change
  // won't be offered again, so remember it alongside the outright failures.
  const appliedIds = new Set(applied.map((row) => row.id));
  const unsynced = await db.getAllAsync<{ id: string }>(`SELECT id FROM ${table} WHERE sync_status <> 'synced'`);
  const retryIds = new Set([...failed, ...unsynced.map((row) => row.id).filter((id) => appliedIds.has(id))]);

  const next = nextPullState(state, rows, full, now);
  await db.withTransactionAsync(async () => {
    for (const id of refetchIds) {
      // A row the server didn't return may just be a login blip, so only a
      // verified full pull is allowed to conclude that it's gone.
      if (appliedIds.has(id) || full) {
        await db.runAsync('DELETE FROM sync_refetch WHERE table_name = ? AND record_id = ?', [table, id]);
      }
    }
    for (const id of retryIds) await requestRefetch(db, table, id);
    if (next) {
      await db.runAsync(
        `INSERT OR REPLACE INTO sync_pull_state (agent_id, table_name, cursor, cursor_set_at, settled, last_full_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [agentId, table, next.cursor, next.cursorSetAt, next.settled ? 1 : 0, next.lastFullAt]
      );
    }
  });
  return { full, complete, ids };
}

/** This agent's synced clients. Read BEFORE a pull, so one created mid-pull is never mistaken for a removed one. */
export async function listSyncedClientIds(db: SQLiteDatabase, agentId: string): Promise<string[]> {
  const rows = await db.getAllAsync<{ id: string }>(
    "SELECT id FROM clients WHERE agent_id = ? AND sync_status = 'synced'",
    [agentId]
  );
  return rows.map((row) => row.id);
}

/**
 * After a verified full pull, the clients that are no longer this agent's
 * (reassigned or deleted on the server). Skips any client that still has
 * unsynced work or an open meeting draft on this phone.
 */
export async function findRemovableClients(
  db: SQLiteDatabase,
  syncedBefore: readonly string[],
  result: PullResult
): Promise<{ id: string; company_name: string }[]> {
  if (!result.full || !result.complete) return [];
  const removable: { id: string; company_name: string }[] = [];
  for (const id of syncedBefore) {
    if (result.ids.has(id)) continue;
    const row = await db.getFirstAsync<{ id: string; company_name: string }>(
      `SELECT id, company_name FROM clients
        WHERE id = ? AND sync_status = 'synced'
          AND NOT EXISTS (SELECT 1 FROM meetings WHERE client_id = clients.id AND sync_status <> 'synced')
          AND NOT EXISTS (SELECT 1 FROM meeting_drafts WHERE client_id = clients.id)
          AND NOT EXISTS (SELECT 1 FROM outbox WHERE synced_at IS NULL AND instr(payload, clients.id) > 0)`,
      [id]
    );
    if (row) removable.push(row);
  }
  return removable;
}

/** Throttle for whole-list mirrors (company names, client cycles) that don't need every pass. */
export async function isMirrorDue(db: SQLiteDatabase, agentId: string, name: string, intervalMs: number): Promise<boolean> {
  const row = await db.getFirstAsync<{ last_full_at: number }>(
    'SELECT last_full_at FROM sync_pull_state WHERE agent_id = ? AND table_name = ?',
    [agentId, name]
  );
  return !row || isDue(row.last_full_at, intervalMs, Date.now());
}

export async function markMirrorRefreshed(db: SQLiteDatabase, agentId: string, name: string): Promise<void> {
  await db.runAsync(
    `INSERT OR REPLACE INTO sync_pull_state (agent_id, table_name, cursor, cursor_set_at, settled, last_full_at)
     VALUES (?, ?, '', 0, 0, ?)`,
    [agentId, name, Date.now()]
  );
}
