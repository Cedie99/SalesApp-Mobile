import { supabase } from './supabase';
import { withTimeout } from './with-timeout';
import { normalizeCompanyName } from './company-name';
import { getDb } from './db';
import { ENTITY_REGISTRY, type EntityTableName } from './sync/entity-registry';
import { syncAgendaPolicyAndCycles } from './sync/policy-sync-down';
import { syncCutoffQuotaSnapshots } from './sync/cutoff-sync-down';
import { syncPaymentLedgerDown } from './sync/payment-ledger-sync-down';
import { pruneCollectionVisitsNotInPull } from './sync/collection-visit-scope';
import { SUPABASE_PAGE_SIZE, fetchAllPages } from './fetch-all-pages';
import { removeLostOrDeletedClient } from './sync/entity-appliers';
import {
  findRemovableClients,
  isMirrorDue,
  listSyncedClientIds,
  markMirrorRefreshed,
  pullIncremental,
  type ChangedSince,
  type IncrementalTable,
  type PullResult,
  type PullSource,
  type RemoteRow,
} from './sync/incremental-pull';
import type { SQLiteDatabase } from 'expo-sqlite';
import type { UserRole } from '../types';

// T-002/T-005/T-014: the pull half of the sync engine — split out of
// sync-engine.ts to stay under the 300-line file limit. Only called from
// `runSync()` there. Dispatches per-entity via the registry
// (lib/sync/entity-registry.ts) instead of a hardcoded branch per table —
// the actual upsert SQL lives in lib/sync/entity-appliers.ts, unchanged.

const SYNC_TIMEOUT_MS = 15000;

// The company directory is every client in the company, only used for the
// offline duplicate check (the online check asks the server directly).
const COMPANY_DIRECTORY_REFRESH_MS = 20 * 60 * 1000;
const DIRECTORY_BATCH_SIZE = 200;

// Registry configs carry `remoteTable` as a plain string (so future entities
// are a config addition, not a type-union edit) — `.from()` needs a literal
// key from Database['public']['Tables'], so this single-level cast is the
// dispatch boundary, same pattern as lib/mappers.ts/lib/remote-client-mapping.ts.
type RemoteTableName =
  | 'clients'
  | 'meetings'
  | 'tag_along_requests'
  | 'client_edit_requests'
  | 'collection_visits'
  | 'purchase_orders'
  | 'remittances'
  | 'cod_remittances'
  | 'client_meeting_holders';

// Remote column is `assigned_agent_id` on `clients` — confirmed via
// PostgREST introspection (2026-07-15); `meetings.agent_id` is correct
// as-is, this mismatch is specific to `clients`. `tag_along_requests` always
// supplies its own `applyScope` (ADR-030's OR-scoped pull), so this entry is
// unused in practice — kept only so the Record stays exhaustive.
const AGENT_SCOPED_COLUMN: Record<EntityTableName, string> = {
  clients: 'assigned_agent_id',
  meetings: 'agent_id',
  tag_along_requests: 'requester_id',
  // Always supplies its own `applyScope` (entity-registry.ts: requester-only
  // pull, ADR-052), so this entry is unused in practice — present only to
  // keep the Record exhaustive, same as tag_along_requests above.
  client_edit_requests: 'requested_by',
  // B-127: always supplies its own `applyScope` (requester-only pull), so
  // this entry is unused in practice — present to keep the Record exhaustive.
  po_confirmation_requests: 'requester_id',
  // collection_visits/purchase_orders always supply their own `applyScope`
  // (whole-day pull, RLS-scoped by role), so these are unused — present only
  // to keep the Record exhaustive, same as tag_along_requests.
  collection_visits: 'collector_id',
  purchase_orders: 'driver_id',
  // remittances/cod_remittances supply their own `applyScope` (own-rows pull by
  // collector_id/driver_id), so these are unused — present to keep the Record
  // exhaustive, same as the entries above.
  remittances: 'collector_id',
  cod_remittances: 'driver_id',
  // ADR-067: always supplies its own `applyScope` (identity pull, RLS-scoped
  // to own + co-held rows) so this entry is unused in practice -- present
  // only to keep the Record exhaustive, same as the entries above.
  client_meeting_holders: 'manager_id',
};

/** Returns the ids of the rows the server sent this pass. */
async function pullEntity(db: SQLiteDatabase, agentId: string, tableName: EntityTableName): Promise<string[]> {
  const config = ENTITY_REGISTRY[tableName];
  const now = new Date().toISOString();
  const baseQuery = supabase.from(config.remoteTable as RemoteTableName).select('*');
  // ADR-030: `applyScope`, when present, replaces the default single-column
  // `.eq()` scope below — e.g. tag_along_requests' OR-scoped "requester OR
  // invitee" pull (the first "things other people created that reference
  // me" query in this codebase). Falls back to the original `.eq()`
  // behavior for every entity that doesn't need it (clients/meetings).
  const scopedQuery = config.applyScope
    ? config.applyScope(baseQuery, agentId)
    : baseQuery.eq(AGENT_SCOPED_COLUMN[tableName], agentId);
  const { data, error } = await withTimeout(
    Promise.resolve(scopedQuery),
    SYNC_TIMEOUT_MS,
    `sync-down ${tableName}`
  );
  if (error) throw new Error(error.message);
  // One bad row must never abort the rest of the pull — same resilience
  // principle as lib/sync/push-batch.ts's push side. Without this, the
  // 2026-07-18 logged_at mapping bug turned a single malformed meeting row
  // into a permanently-failing sync-down for every remaining row, every pass.
  for (const row of data ?? []) {
    try {
      await config.applyRemoteRow(db, row as Record<string, unknown>, now, agentId);
    } catch (err) {
      console.error(`[sync-down] failed to apply ${tableName} row ${(row as { id?: string }).id}:`, err);
    }
  }
  return (data ?? []).map((row) => (row as { id?: string }).id).filter((id): id is string => !!id);
}

/** Supabase side of `pullIncremental()`: this agent's own rows in `table`. */
function ownRowsSource(table: IncrementalTable, agentId: string): PullSource {
  const ownerColumn = AGENT_SCOPED_COLUMN[table];
  const sinceOperator = (since: ChangedSince) => (since.inclusive ? 'gte' : 'gt');
  return {
    async fetchPage(since, afterId) {
      let query = supabase.from(table as RemoteTableName).select('*').eq(ownerColumn, agentId);
      if (since) query = query.filter('updated_at', sinceOperator(since), since.at);
      if (afterId) query = query.gt('id', afterId);
      const { data, error } = await withTimeout(
        Promise.resolve(query.order('id').limit(SUPABASE_PAGE_SIZE)),
        SYNC_TIMEOUT_MS,
        `sync-down ${table}`
      );
      if (error) throw new Error(error.message);
      return (data ?? []) as unknown as RemoteRow[];
    },
    async count(since) {
      let query = supabase
        .from(table as RemoteTableName)
        .select('*', { count: 'exact', head: true })
        .eq(ownerColumn, agentId);
      if (since) query = query.filter('updated_at', sinceOperator(since), since.at);
      const { count, error } = await withTimeout(Promise.resolve(query), SYNC_TIMEOUT_MS, `sync-down ${table} count`);
      if (error) throw new Error(error.message);
      return count ?? -1;
    },
    async fetchByIds(ids) {
      const { data, error } = await withTimeout(
        Promise.resolve(supabase.from(table as RemoteTableName).select('*').eq(ownerColumn, agentId).in('id', ids)),
        SYNC_TIMEOUT_MS,
        `sync-down ${table} refetch`
      );
      if (error) throw new Error(error.message);
      return (data ?? []) as unknown as RemoteRow[];
    },
  };
}

function pullOwnRows(db: SQLiteDatabase, agentId: string, table: IncrementalTable, now: string): Promise<PullResult> {
  return pullIncremental(db, agentId, table, ownRowsSource(table, agentId), (row) =>
    ENTITY_REGISTRY[table].applyRemoteRow(db, row, now, agentId)
  );
}

/** Own clients, plus removal of ones that stopped being this agent's (checked on the daily full pull). */
async function pullOwnClients(db: SQLiteDatabase, agentId: string, now: string): Promise<void> {
  const syncedBefore = await listSyncedClientIds(db, agentId);
  const result = await pullOwnRows(db, agentId, 'clients', now);
  for (const client of await findRemovableClients(db, syncedBefore, result)) {
    await removeLostOrDeletedClient(db, agentId, client.id, client.company_name);
  }
}

async function refreshCompanyDirectory(db: SQLiteDatabase, agentId: string, now: string): Promise<void> {
  if (!(await isMirrorDue(db, agentId, 'company_directory', COMPANY_DIRECTORY_REFRESH_MS))) return;
  const companies = await fetchAllPages<{ id: string; company_name: string; city: string | null }>((from, to) =>
    withTimeout(
      Promise.resolve(supabase.rpc('get_company_directory').order('id').range(from, to)),
      SYNC_TIMEOUT_MS,
      'sync-down company names'
    )
  );
  for (let i = 0; i < companies.length; i += DIRECTORY_BATCH_SIZE) {
    await db.withTransactionAsync(async () => {
      for (const { id, company_name: companyName, city } of companies.slice(i, i + DIRECTORY_BATCH_SIZE)) {
        await db.runAsync(
          'INSERT OR REPLACE INTO company_names_snapshot (client_id, company_name, normalized_name, city, synced_at) VALUES (?, ?, ?, ?, ?)',
          [id, companyName, normalizeCompanyName(companyName), city, now]
        );
      }
    });
  }
  await markMirrorRefreshed(db, agentId, 'company_directory');
}

/**
 * Pulls the agent's own clients/meetings, plus a read-only company-name
 * snapshot for the offline duplicate-name check (ADR-003/T-005). The
 * snapshot is best-effort UX only — the server unique constraint (once
 * Migration 014 lands) is the final authority at sync time.
 *
 * ADR-030: `teamId` is optional and threaded through only where the caller
 * actually has it (currently `use-sync.ts` via the session store) — callers
 * that only have `agentId` (client-service.ts/meeting-service.ts's
 * best-effort immediate post-write sync) simply omit it, and the team-roster
 * pull below no-ops for that one pass; the next connectivity/drain-timer
 * sync (which does carry `teamId`) picks it up.
 */
export async function syncDown(agentId: string, teamId?: string | null, role?: UserRole | null): Promise<void> {
  const db = await getDb();
  const now = new Date().toISOString();

  await pullOwnClients(db, agentId, now);
  await pullOwnRows(db, agentId, 'meetings', now);
  // ADR-030: best-effort, like pullTeamRoster below — Migration 019 (the
  // table + its RLS policy) may not be applied yet on a given environment,
  // and an unguarded throw here (pullEntity's query failure is NOT caught by
  // its own per-row try/catch, only apply failures are) would abort every
  // later step in this function, including the company_names_snapshot
  // refresh that T-005's offline duplicate-check already depends on today.
  try {
    await pullEntity(db, agentId, 'tag_along_requests');
  } catch (err) {
    console.error('[sync-down] tag_along_requests pull failed:', err);
  }

  // B-119 (Migration 111): the manager's own-agent meetings pull above never
  // reaches a meeting they only attended as a tag-along invitee outside
  // their own team - `meetings`' default pull scope is `.eq('agent_id', ...)`.
  // Supplements with exactly the meeting/client rows the just-synced
  // tag_along_requests rows point at. Best-effort, like every pull above.
  await pullTagAlongMeetingContext(db, agentId, now);

  // ADR-067: pulls this device's current holder set FIRST (best-effort, like
  // tag_along_requests above -- Web migration 118 may not be applied yet in a
  // given environment), then widens the client/meeting pull to the WHOLE
  // history of every held client -- not just the one meeting a holder was
  // originally invited to (that narrower scope is `pullTagAlongMeetingContext`
  // above). This is what actually delivers ADR-067 decision 2/4's "full
  // client history visibility, independent of meeting attendance."
  try {
    await pullEntity(db, agentId, 'client_meeting_holders');
  } catch (err) {
    console.error('[sync-down] client_meeting_holders pull failed:', err);
  }
  await pullHeldClientHistory(db, agentId, now);

  // ADR-052 (Batch 6 Phase 5): best-effort, like tag_along_requests above —
  // the live `client_edit_requests` table may not exist yet in a given
  // environment (Migration File A not pushed as of 2026-08-01), and this
  // must never abort the rest of syncDown().
  try {
    await pullEntity(db, agentId, 'client_edit_requests');
  } catch (err) {
    console.error('[sync-down] client_edit_requests pull failed:', err);
  }

  // B-127: PO confirmations the requester owns — brings the Manager's/admin's
  // decision back to the device so a local 'pending' row becomes
  // approved/rejected without a manual refresh. Best-effort like the pulls
  // above; a failure here must never abort the rest of syncDown().
  try {
    await pullEntity(db, agentId, 'po_confirmation_requests');
  } catch (err) {
    console.error('[sync-down] po_confirmation_requests pull failed:', err);
  }

  // F-007 (web 043-046): pull the day's Collection & Delivery lists. Best-effort
  // and role-gated by RLS — a collector gets collection_visits and zero
  // purchase_orders (and vice versa); every other role gets zero of both, no
  // error. Guarded so an empty/failed pull never aborts the rest of syncDown.
  // Web 144: collection_visits is scoped to the collector's own stores, and
  // stores that stopped being theirs are pruned (collection-visit-scope.ts).
  // A failed pull throws before the prune, so nothing is deleted offline.
  try {
    const visitIds = await pullEntity(db, agentId, 'collection_visits');
    await pruneCollectionVisitsNotInPull(db, visitIds);
  } catch (err) {
    console.error('[sync-down] collection_visits pull failed:', err);
  }
  try {
    await pullEntity(db, agentId, 'purchase_orders');
  } catch (err) {
    console.error('[sync-down] purchase_orders pull failed:', err);
  }

  // F-007 remittances — a collector/driver reads back their OWN (RLS-scoped by
  // collector_id/driver_id via the registry's applyScope). Needed so the Remit
  // screens can exclude already-remitted visits/POs from "on hand". Best-effort
  // and role-gated: a collector gets zero cod_remittances and vice versa.
  try {
    await pullEntity(db, agentId, 'remittances');
  } catch (err) {
    console.error('[sync-down] remittances pull failed:', err);
  }
  try {
    await pullEntity(db, agentId, 'cod_remittances');
  } catch (err) {
    console.error('[sync-down] cod_remittances pull failed:', err);
  }

  // F-007 per-payment remittance coverage (web 086/087): pull the collector's/
  // driver's own payment ledger so "on hand" is computed per-payment (link IS
  // NULL) instead of per-visit/PO — the fix for partial-payment top-up
  // stranding (REMITTANCE_CONTRACT.md). Best-effort + role-gated by RLS; its
  // own internal per-table guards keep one side's failure from blocking the other.
  try {
    await syncPaymentLedgerDown(db, agentId);
  } catch (err) {
    console.error('[sync-down] payment ledger pull failed:', err);
  }

  // The directory RPC is intentionally restricted to Sales/RSR. Managers use
  // the participant names returned by their approval aggregate instead.
  if (role === 'sales_specialist' || role === 'rsr') {
    try {
      const { data, error } = await withTimeout(Promise.resolve(supabase.rpc('get_manager_directory')), SYNC_TIMEOUT_MS, 'sync-down manager directory');
      if (error) throw new Error(error.message);
      await db.withTransactionAsync(async () => {
        await db.runAsync('DELETE FROM manager_directory_snapshot');
        for (const row of data ?? []) {
          const value = row as { id: string; full_name: string; team_id: string | null; is_active?: boolean };
          if (value.is_active === false) continue;
          await db.runAsync('INSERT INTO manager_directory_snapshot (profile_id, full_name, team_id, is_active, synced_at) VALUES (?, ?, ?, 1, ?)', [value.id, value.full_name, value.team_id, now]);
        }
      });
    } catch (err) {
      console.error('[sync-down] manager directory pull failed:', err);
    }
  }

  // No owner info in the snapshot (privacy decision, T-005) — just enough to
  // detect a name+city collision offline. City is required here because a
  // same company name in another city is a valid separate client.
  //
  // Batch 2 (2026-07-26): switched from a direct `clients` table read to the
  // `get_company_directory()` RPC. The new RLS policies scope `clients`
  // SELECT to the agent's own rows (or a manager's team), so a raw
  // cross-agent select here would silently return only the caller's own
  // clients post-Migration-031 — degrading this from a real cross-agent
  // duplicate check to a no-op. The RPC is SECURITY DEFINER and
  // deliberately exposes only company-identity columns (id, company_name,
  // normalized_company_name, city), never full client rows, so this stays
  // strictly narrower than the old broad-read access it replaces. See
  // Migration-030-Report.md.
  //
  // Only for roles that can create clients. Post-write syncs don't pass a
  // role, so they skip it too; the app-wide `useSync()` always has one.
  if (role === 'sales_specialist' || role === 'rsr' || role === 'sales_manager') {
    await refreshCompanyDirectory(db, agentId, now);
  }

  await pullTeamRoster(db, agentId, teamId, now);

  // ADR-045 (Batch 3, SQLite v14): agenda-policy catalog/stage-rules/
  // policy-version mirrors + client_cycles snapshot. Best-effort like the
  // pulls above — see lib/sync/policy-sync-down.ts for the per-table error
  // handling (each of the four tables catches its own failure independently
  // so one bad pull never blocks another).
  await syncAgendaPolicyAndCycles(db, agentId);

  // Batch 7C (ADR-053): the `cutoff_quota_v1` staged-rollout gate applied
  // while Batch 7B's server-side schema/RPCs (migrations 057-065) were
  // unverified. That verification is complete (2026-08-04, physical device)
  // and the fix landed (Web PR #53 / migration 065) — the three cutoff/quota
  // pulls now always run, same as every other sync-down pull, no per-device
  // toggle required.
  await syncCutoffQuotaSnapshots(db, agentId);
}

/**
 * B-119: supplements the ordinary meetings pull with exactly the
 * meeting/client rows a manager needs for a cross-team tag-along that
 * `getManagerAttendanceHistory()` (lib/manager-attendance-history-service.ts)
 * already reads locally, mirroring that function's own predicate
 * (meeting-context, this profile as invitee, not cancelled). Requires
 * Migration 111's `meetings` RLS policy - without it this pull simply
 * returns zero rows, same graceful degradation as every other best-effort
 * pull in this file.
 */
async function pullTagAlongMeetingContext(db: SQLiteDatabase, agentId: string, now: string): Promise<void> {
  try {
    const rows = await db.getAllAsync<{ related_meeting_id: string; related_client_id: string | null }>(
      `SELECT DISTINCT related_meeting_id, related_client_id FROM tag_along_requests
        WHERE invitee_id = ? AND context = 'meeting' AND status <> 'cancelled' AND related_meeting_id IS NOT NULL`,
      [agentId]
    );
    const meetingIds = [...new Set(rows.map((row) => row.related_meeting_id))];
    if (meetingIds.length === 0) return;

    const clientIds = [...new Set(rows.map((row) => row.related_client_id).filter((id): id is string => Boolean(id)))];
    if (clientIds.length > 0) {
      const { data, error } = await withTimeout(
        Promise.resolve(supabase.from('clients').select('*').in('id', clientIds)),
        SYNC_TIMEOUT_MS,
        'sync-down tag-along clients'
      );
      if (error) throw new Error(error.message);
      for (const row of data ?? []) {
        try {
          await ENTITY_REGISTRY.clients.applyRemoteRow(db, row as Record<string, unknown>, now, agentId);
        } catch (err) {
          console.error(`[sync-down] failed to apply tag-along client row ${(row as { id?: string }).id}:`, err);
        }
      }
    }

    const { data: meetingRows, error: meetingError } = await withTimeout(
      Promise.resolve(supabase.from('meetings').select('*').in('id', meetingIds)),
      SYNC_TIMEOUT_MS,
      'sync-down tag-along meetings'
    );
    if (meetingError) throw new Error(meetingError.message);
    for (const row of meetingRows ?? []) {
      try {
        await ENTITY_REGISTRY.meetings.applyRemoteRow(db, row as Record<string, unknown>, now, agentId);
      } catch (err) {
        console.error(`[sync-down] failed to apply tag-along meeting row ${(row as { id?: string }).id}:`, err);
      }
    }
  } catch (err) {
    console.error('[sync-down] tag-along meeting-context pull failed:', err);
  }
}

/**
 * ADR-067: pulls EVERY client/meeting row for a client this agent currently
 * holds (per the just-synced local `client_meeting_holders` mirror) --
 * deliberately unscoped by meeting/tag-along, unlike `pullTagAlongMeetingContext`
 * above, because a holder must see the client's WHOLE timeline, not just the
 * meeting they were originally invited to. Relies entirely on Web migration
 * 117's "Client record holders read held clients"/"...held client meetings"
 * RLS policies actually permitting the read; a client not yet covered by
 * that RLS (environment without 117 applied) simply returns zero rows, same
 * graceful degradation as every other best-effort pull in this file.
 */
async function pullHeldClientHistory(db: SQLiteDatabase, agentId: string, now: string): Promise<void> {
  try {
    const holderRows = await db.getAllAsync<{ client_id: string }>(
      `SELECT DISTINCT client_id FROM client_meeting_holders WHERE manager_id = ?`,
      [agentId]
    );
    const clientIds = [...new Set(holderRows.map((row) => row.client_id))];
    if (clientIds.length === 0) return;

    const { data: clientRows, error: clientError } = await withTimeout(
      Promise.resolve(supabase.from('clients').select('*').in('id', clientIds)),
      SYNC_TIMEOUT_MS,
      'sync-down held-client clients'
    );
    if (clientError) throw new Error(clientError.message);
    for (const row of clientRows ?? []) {
      try {
        await ENTITY_REGISTRY.clients.applyRemoteRow(db, row as Record<string, unknown>, now, agentId);
      } catch (err) {
        console.error(`[sync-down] failed to apply held-client client row ${(row as { id?: string }).id}:`, err);
      }
    }

    const { data: meetingRows, error: meetingError } = await withTimeout(
      Promise.resolve(supabase.from('meetings').select('*').in('client_id', clientIds)),
      SYNC_TIMEOUT_MS,
      'sync-down held-client meetings'
    );
    if (meetingError) throw new Error(meetingError.message);
    for (const row of meetingRows ?? []) {
      try {
        await ENTITY_REGISTRY.meetings.applyRemoteRow(db, row as Record<string, unknown>, now, agentId);
      } catch (err) {
        console.error(`[sync-down] failed to apply held-client meeting row ${(row as { id?: string }).id}:`, err);
      }
    }
  } catch (err) {
    console.error('[sync-down] held-client history pull failed:', err);
  }
}

/**
 * ADR-030: read-only mirror of the agent's team roster (managers + same-team
 * teammates) for Record Meeting's "Kasama sa visit" companion picker
 * (relocated there from Complete Info as of Pass 2.5). Modeled on the
 * `company_names_snapshot` pull above, but
 * deliberately NOT append/upsert-only — this does a full wipe-and-repopulate
 * inside a transaction, because staleness matters here in a way it doesn't
 * for company names: a teammate transferred off the team must disappear
 * from the picker, not linger as a stale row. Best-effort like the pull
 * above: if `teamId` is missing, or the query errors (e.g. Migration 019's
 * "Team members read teammate profiles" RLS policy isn't applied yet), this
 * must never fail or abort the rest of `syncDown()`.
 */
async function pullTeamRoster(
  db: SQLiteDatabase,
  profileId: string,
  teamId: string | null | undefined,
  now: string
): Promise<void> {
  try {
    if (!teamId) {
      try {
        await db.runAsync('DELETE FROM team_roster_snapshot');
      } catch (err) {
        console.error('[sync-down] failed to clear team roster without a team:', err);
      }
      return;
    }
    const { data, error } = await withTimeout(
      Promise.resolve(
        supabase
          .from('profiles')
            .select('id, full_name, role, team_id, is_active, avatar_url')
            .eq('team_id', teamId)
            .neq('id', profileId)
            .eq('is_active', true)
            .in('role', ['sales_manager', 'sales_specialist', 'rsr'])
      ),
      SYNC_TIMEOUT_MS,
      'sync-down team roster'
    );
    if (error) throw new Error(error.message);

    await db.withTransactionAsync(async () => {
      await db.runAsync('DELETE FROM team_roster_snapshot');
      for (const row of data ?? []) {
        const teammate = row as {
          id: string;
          full_name: string;
            role: string;
            team_id: string | null;
            is_active: boolean | null;
          avatar_url: string | null;
        };
        // team_id is guaranteed non-null by the `.eq('team_id', teamId)`
        // scope above, but the column itself is nullable remotely.
          if (!teammate.team_id || teammate.is_active !== true) continue;
          await db.runAsync(
            `INSERT INTO team_roster_snapshot (profile_id, full_name, role, team_id, is_active, avatar_url, synced_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [teammate.id, teammate.full_name, teammate.role, teammate.team_id, teammate.is_active ? 1 : 0, teammate.avatar_url, now]
          );
      }
    });
  } catch (err) {
    console.error('[sync-down] team roster pull failed:', err);
  }
}
