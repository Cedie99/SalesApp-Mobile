import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType, SQLInputValue } from 'node:sqlite';
import type { SQLiteDatabase } from 'expo-sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SUPABASE_PAGE_SIZE, fetchAllPages } from '../fetch-all-pages';
import {
  FULL_PULL_INTERVAL_MS,
  LOOK_BACK_MS,
  findRemovableClients,
  listSyncedClientIds,
  pullIncremental,
  requestRefetch,
  type ChangedSince,
  type PullSource,
  type RemoteRow,
} from './incremental-pull';

// createRequire: Vite doesn't resolve `node:sqlite` as a builtin import.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: typeof DatabaseSyncType };

const AGENT = 'agent-1';
const T0 = Date.parse('2026-12-09T00:00:00Z');
const IMPORT_STAMP = '2026-12-08T10:00:00.123456+00:00';

let raw: DatabaseSyncType;
let db: SQLiteDatabase;
let server: RemoteRow[];
let downloaded: number;
let source: PullSource;

const pad = (n: number) => String(n).padStart(5, '0');
const row = (n: number, updated_at = IMPORT_STAMP, name = `Client ${n}`): RemoteRow => ({ id: `c${pad(n)}`, updated_at, name });
const matches = (r: RemoteRow, since: ChangedSince | null) => {
  if (!since) return true;
  const [a, b] = [Date.parse(r.updated_at as string), Date.parse(since.at)];
  return since.inclusive ? a >= b : a > b;
};

const apply = async (r: RemoteRow) => {
  await db.runAsync(
    `INSERT INTO clients (id, company_name, agent_id, sync_status) VALUES (?, ?, ?, 'synced')
     ON CONFLICT(id) DO UPDATE SET company_name = excluded.company_name WHERE clients.sync_status = 'synced'`,
    [r.id, r.name as string, AGENT]
  );
};
const pull = (now: number, applyRow = apply) => {
  downloaded = 0;
  return pullIncremental(db, AGENT, 'clients', source, applyRow, now);
};
const localCount = () => (raw.prepare('SELECT COUNT(*) AS n FROM clients').get() as { n: number }).n;
const localName = (id: string) =>
  (raw.prepare('SELECT company_name AS name FROM clients WHERE id = ?').get(id) as { name: string } | undefined)?.name;

beforeEach(() => {
  raw = new DatabaseSync(':memory:');
  raw.exec(`
    CREATE TABLE clients (id TEXT PRIMARY KEY, company_name TEXT, agent_id TEXT, sync_status TEXT);
    CREATE TABLE meetings (id TEXT PRIMARY KEY, client_id TEXT, sync_status TEXT);
    CREATE TABLE meeting_drafts (id TEXT PRIMARY KEY, client_id TEXT);
    CREATE TABLE outbox (id TEXT PRIMARY KEY, payload TEXT, synced_at TEXT);
    CREATE TABLE sync_pull_state (agent_id TEXT, table_name TEXT, cursor TEXT, cursor_set_at INTEGER, settled INTEGER,
      last_full_at INTEGER, PRIMARY KEY (agent_id, table_name));
    CREATE TABLE sync_refetch (table_name TEXT, record_id TEXT, PRIMARY KEY (table_name, record_id));
  `);
  db = {
    runAsync: async (sql: string, params: SQLInputValue[] = []) => raw.prepare(sql).run(...params),
    getAllAsync: async (sql: string, params: SQLInputValue[] = []) => raw.prepare(sql).all(...params),
    getFirstAsync: async (sql: string, params: SQLInputValue[] = []) => raw.prepare(sql).get(...params) ?? null,
    withTransactionAsync: async (task: () => Promise<void>) => {
      raw.exec('BEGIN');
      try {
        await task();
        raw.exec('COMMIT');
      } catch (err) {
        raw.exec('ROLLBACK');
        throw err;
      }
    },
  } as unknown as SQLiteDatabase;
  server = [];
  source = {
    async fetchPage(since, afterId) {
      const page = server
        .filter((r) => matches(r, since) && (!afterId || r.id > afterId))
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .slice(0, SUPABASE_PAGE_SIZE);
      downloaded += page.length;
      return page;
    },
    count: async (since) => server.filter((r) => matches(r, since)).length,
    async fetchByIds(ids) {
      const found = server.filter((r) => ids.includes(r.id));
      downloaded += found.length;
      return found;
    },
  };
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('pullIncremental', () => {
  it('downloads every client past the 1,000-row cap', async () => {
    server = Array.from({ length: 2500 }, (_, i) => row(i));
    expect(await pull(T0)).toMatchObject({ full: true, complete: true });
    expect(localCount()).toBe(2500);
  });

  it('stops re-downloading a bulk import once the look-back window has passed', async () => {
    server = Array.from({ length: 2500 }, (_, i) => row(i));
    await pull(T0);
    await pull(T0 + LOOK_BACK_MS);
    expect(downloaded).toBe(2500);
    await pull(T0 + LOOK_BACK_MS + 60_000);
    expect(downloaded).toBe(0);
  });

  it('downloads only the changed row afterwards', async () => {
    server = Array.from({ length: 1500 }, (_, i) => row(i));
    await pull(T0);
    await pull(T0 + LOOK_BACK_MS);
    server[7] = row(7, '2026-12-09T01:00:00+00:00', 'Renamed');
    await pull(T0 + 2 * LOOK_BACK_MS);
    expect(downloaded).toBe(1);
    expect(localName('c00007')).toBe('Renamed');
  });

  it('picks up a row committed late with an older timestamp', async () => {
    server = [row(1)];
    await pull(T0);
    server.push(row(2, '2026-12-08T09:58:00+00:00'));
    await pull(T0 + 30_000);
    expect(localCount()).toBe(2);
  });

  it('does not treat a login blip between pages as the end of the list', async () => {
    server = Array.from({ length: 2500 }, (_, i) => row(i));
    const { fetchPage, count } = source;
    source.fetchPage = async (since, afterId) => (afterId ? [] : fetchPage(since, afterId));
    source.count = async () => 0;
    expect((await pull(T0)).complete).toBe(false);
    Object.assign(source, { fetchPage, count });
    expect(await pull(T0 + 60_000)).toMatchObject({ full: true, complete: true });
    expect(localCount()).toBe(2500);
  });

  it('keeps unsynced local edits, then applies the server copy once they sync', async () => {
    server = [row(1)];
    await pull(T0);
    await pull(T0 + LOOK_BACK_MS);
    raw.exec("UPDATE clients SET company_name = 'My edit', sync_status = 'pending'");
    server[0] = row(1, '2026-12-09T01:00:00+00:00', 'Server edit');
    await pull(T0 + 2 * LOOK_BACK_MS);
    await pull(T0 + 4 * LOOK_BACK_MS);
    expect(localName('c00001')).toBe('My edit');
    raw.exec("UPDATE clients SET sync_status = 'synced'");
    await pull(T0 + 6 * LOOK_BACK_MS);
    expect(localName('c00001')).toBe('Server edit');
  });

  it('saves the rest of a batch when one row fails, and retries that row', async () => {
    server = [row(1), row(2), row(3)];
    await pull(T0, async (r) => {
      if (r.id === 'c00002') throw new Error('bad row');
      await apply(r);
    });
    expect(localCount()).toBe(2);
    raw.exec('UPDATE sync_pull_state SET settled = 1');
    await pull(T0 + 60_000);
    expect(downloaded).toBe(1);
    expect(localCount()).toBe(3);
  });

  it('corrects a local guess the server never agreed with', async () => {
    server = [row(1)];
    await pull(T0);
    await pull(T0 + LOOK_BACK_MS);
    raw.exec("UPDATE clients SET company_name = 'guess'");
    await requestRefetch(db, 'clients', 'c00001');
    await pull(T0 + 2 * LOOK_BACK_MS);
    expect(localName('c00001')).toBe('Client 1');
    await pull(T0 + 3 * LOOK_BACK_MS);
    expect(downloaded).toBe(0);
  });

  it('runs a full pull daily, and when the phone clock moves backwards', async () => {
    server = [row(1)];
    await pull(T0);
    expect((await pull(T0 + 60_000)).full).toBe(false);
    expect((await pull(T0 + FULL_PULL_INTERVAL_MS)).full).toBe(true);
    expect((await pull(T0)).full).toBe(true);
  });
});

describe('findRemovableClients', () => {
  it('finds reassigned clients but keeps any with unsynced work or a draft', async () => {
    server = [1, 2, 3, 4, 5].map((n) => row(n));
    await pull(T0);
    server = [row(1)];
    raw.exec(`
      INSERT INTO meetings VALUES ('m', 'c00002', 'pending');
      INSERT INTO meeting_drafts VALUES ('d', 'c00003');
      INSERT INTO outbox VALUES ('o', '{"client_id":"c00004"}', NULL);
    `);
    const before = await listSyncedClientIds(db, AGENT);
    const result = await pull(T0 + FULL_PULL_INTERVAL_MS);
    expect((await findRemovableClients(db, before, result)).map((c) => c.id)).toEqual(['c00005']);
  });

  it('removes nothing after an empty or changes-only pull', async () => {
    server = [row(1), row(2)];
    await pull(T0);
    const before = await listSyncedClientIds(db, AGENT);
    expect(await findRemovableClients(db, before, await pull(T0 + 60_000))).toEqual([]);
    server = [];
    expect(await findRemovableClients(db, before, await pull(T0 + FULL_PULL_INTERVAL_MS))).toEqual([]);
  });
});

describe('fetchAllPages', () => {
  it('reads past one page and surfaces errors', async () => {
    const all = Array.from({ length: 2000 }, (_, i) => i);
    expect(await fetchAllPages(async (from, to) => ({ data: all.slice(from, to + 1), error: null }))).toEqual(all);
    await expect(fetchAllPages(async () => ({ data: null, error: { message: 'down' } }))).rejects.toMatchObject({ message: 'down' });
  });
});
