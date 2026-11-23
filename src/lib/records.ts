// Generic record store for the event features (registrations, program, polls, donations, ...).
//
// Each collection is a list of JSON records with an `id`, most scoped to an event. Stored as one
// JSON file per collection in AUTH_DATA_DIR, or in public.app_records when the Supabase
// service-role key is configured (see supabase/schema.sql).
//
// mutate() serialises read-modify-write per collection inside this process, so checks such as
// "is the event full?" and the insert that follows cannot interleave. In Supabase mode that
// guarantee only holds within one server instance.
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

const dataDir = () => process.env.AUTH_DATA_DIR || path.join(process.cwd(), 'data');
const fileFor = (collection: string) => path.join(dataDir(), 'records', `${collection}.json`);

function check(collection: string) {
  if (!COLLECTION.test(collection)) throw new Error(`Bad collection name: ${collection}`);
}

async function readAll<T>(collection: string): Promise<T[]> {
  if (isSupabaseAdminConfigured()) {
    const db = getSupabaseAdmin();
    if (!db) throw new Error('Record store unavailable.');
    const { data, error } = await db.from(TABLE).select('data').eq('collection', collection);
    if (error) throw new Error(`Record store unavailable: ${error.message}`);
    return (data ?? []).map((r) => r.data as T);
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
  await fs.rename(tmp, file);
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
  return (await list<T>(collection, (r) => r.id === id))[0];
}

export const now = () => new Date().toISOString();
