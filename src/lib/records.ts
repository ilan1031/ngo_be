// Generic record store for the event features (registrations, program, polls, donations, ...).
//
// Each collection is a list of JSON records with an `id`, most scoped to an event. Stored as one
// JSON file per collection in AUTH_DATA_DIR, or in public.app_records when the Supabase
// service-role key is configured (see supabase/schema.sql).
//
// mutate() serialises read-modify-write per collection inside this process, so checks such as
// "is the event full?" and the insert that follows cannot interleave. In Supabase mode that
// guarantee only holds within one server instance.
//
// insert() adds one record without reading the collection, for high-volume writes such as public
// form responses. In Supabase mode it is a single row insert, safe across server instances.
import { promises as fs } from 'fs';
import path from 'path';
import { getSupabaseAdmin, isSupabaseAdminConfigured } from './supabase.js';

export interface BaseRecord {
  id: string;
  eventId?: string;
  createdAt: string;
  updatedAt: string;
}

const TABLE = 'app_records';
const COLLECTION = /^[a-z_]{1,40}$/;
const PAGE = 1000;

const dataDir = () => process.env.AUTH_DATA_DIR || path.join(process.cwd(), 'data');
const fileFor = (collection: string) => path.join(dataDir(), 'records', `${collection}.json`);

function check(collection: string) {
  if (!COLLECTION.test(collection)) throw new Error(`Bad collection name: ${collection}`);
}

async function readAll<T>(collection: string): Promise<T[]> {
  if (isSupabaseAdminConfigured()) {
    const db = getSupabaseAdmin();
    if (!db) throw new Error('Record store unavailable.');
    // Supabase returns at most 1000 rows per request, so read in pages.
    const rows: T[] = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await db.from(TABLE).select('data').eq('collection', collection).order('id').range(from, from + PAGE - 1);
      if (error) throw new Error(`Record store unavailable: ${error.message}`);
      rows.push(...(data ?? []).map((r) => r.data as T));
      if ((data?.length ?? 0) < PAGE) return rows;
    }
  }
  try {
    return JSON.parse(await fs.readFile(fileFor(collection), 'utf8')) as T[];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

async function writeAll<T extends BaseRecord>(collection: string, before: T[], after: T[]): Promise<void> {
  if (isSupabaseAdminConfigured()) {
    const db = getSupabaseAdmin();
    if (!db) throw new Error('Record store unavailable.');
    const prev = new Map(before.map((r) => [r.id, JSON.stringify(r)]));
    const changed = after.filter((r) => prev.get(r.id) !== JSON.stringify(r));
    const kept = new Set(after.map((r) => r.id));
    const removed = before.filter((r) => !kept.has(r.id)).map((r) => r.id);
    if (changed.length) {
      const rows = changed.map((r) => ({ collection, id: r.id, event_id: r.eventId ?? null, data: r, updated_at: r.updatedAt }));
      const { error } = await db.from(TABLE).upsert(rows, { onConflict: 'collection,id' });
      if (error) throw new Error(`Record store unavailable: ${error.message}`);
    }
    if (removed.length) {
      const { error } = await db.from(TABLE).delete().eq('collection', collection).in('id', removed);
      if (error) throw new Error(`Record store unavailable: ${error.message}`);
    }
    return;
  }
  const file = fileFor(collection);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(after, null, 2), { mode: 0o600 });
  await replaceFile(tmp, file);
}

/** Windows refuses to rename over a file that is being read, so try again for a moment. */
export async function replaceFile(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 20 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw err;
      await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)));
    }
  }
}

const queues = new Map<string, Promise<unknown>>();

/** Runs fn over the collection's records (mutate the array in place) and saves the result atomically. */
export function mutate<T extends BaseRecord, R>(collection: string, fn: (records: T[]) => R | Promise<R>): Promise<R> {
  check(collection);
  const prev = queues.get(collection) ?? Promise.resolve();
  const run = prev.then(async () => {
    const records = await readAll<T>(collection);
    const before = records.map((r) => ({ ...r }));
    const result = await fn(records);
    await writeAll(collection, before, records);
    return result;
  });
  queues.set(collection, run.catch(() => undefined));
  return run;
}

export async function list<T extends BaseRecord>(collection: string, filter?: (r: T) => boolean): Promise<T[]> {
  check(collection);
  // Wait for queued writes so a read right after a write sees it.
  await queues.get(collection);
  const all = await readAll<T>(collection);
  return filter ? all.filter(filter) : all;
}

export async function get<T extends BaseRecord>(collection: string, id: string): Promise<T | undefined> {
  if (isSupabaseAdminConfigured()) {
    check(collection);
    await queues.get(collection);
    const db = getSupabaseAdmin();
    if (!db) throw new Error('Record store unavailable.');
    const { data, error } = await db.from(TABLE).select('data').eq('collection', collection).eq('id', id).maybeSingle();
    if (error) throw new Error(`Record store unavailable: ${error.message}`);
    return (data?.data as T | undefined) ?? undefined;
  }
  return (await list<T>(collection, (r) => r.id === id))[0];
}

interface Pending<T> {
  record: T;
  resolve: (result: { created: boolean; record: T }) => void;
  reject: (err: unknown) => void;
}
const batches = new Map<string, Pending<BaseRecord>[]>();

/** Records arriving while a save is under way are written together in the next one. */
function insertIntoFile<T extends BaseRecord>(collection: string, record: T): Promise<{ created: boolean; record: T }> {
  return new Promise((resolve, reject) => {
    let batch = batches.get(collection);
    if (!batch) {
      const current: Pending<BaseRecord>[] = [];
      batches.set(collection, (batch = current));
      const outcomes: (() => void)[] = [];
      mutate<BaseRecord, void>(collection, (records) => {
        batches.delete(collection);
        const byId = new Map(records.map((r) => [r.id, r]));
        for (const item of current) {
          const existing = byId.get(item.record.id);
          if (!existing) {
            records.push(item.record);
            byId.set(item.record.id, item.record);
          }
          outcomes.push(() => item.resolve({ created: !existing, record: existing ?? item.record }));
        }
      }).then(
        () => outcomes.forEach((done) => done()),
        (err) => {
          batches.delete(collection);
          current.forEach((item) => item.reject(err));
        }
      );
    }
    batch.push({ record, resolve: resolve as Pending<BaseRecord>['resolve'], reject });
  });
}

/** Adds a record unless one with the same id exists; either way returns the stored one. */
export async function insert<T extends BaseRecord>(collection: string, record: T): Promise<{ created: boolean; record: T }> {
  check(collection);
  if (!isSupabaseAdminConfigured()) return insertIntoFile(collection, record);
  const db = getSupabaseAdmin();
  if (!db) throw new Error('Record store unavailable.');
  const row = { collection, id: record.id, event_id: record.eventId ?? null, data: record, updated_at: record.updatedAt };
  const { data, error } = await db.from(TABLE).upsert(row, { onConflict: 'collection,id', ignoreDuplicates: true }).select('id');
  if (error) throw new Error(`Record store unavailable: ${error.message}`);
  if (data?.length) return { created: true, record };
  const existing = await get<T>(collection, record.id);
  return { created: false, record: existing ?? record };
}

export const isMissingTable = (err: unknown) => err instanceof Error && /could not find the table|relation .* does not exist/i.test(err.message);

export const now = () => new Date().toISOString();
