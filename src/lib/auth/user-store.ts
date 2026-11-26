// Server-side credential store (node runtime only). Holds login identities only;
// the rest of the demo workspace data lives in the browser (see the frontend's context/app-context.tsx).
//
// Persisted as JSON in AUTH_DATA_DIR (default ./data, git-ignored). The file is re-read on
// every call so a store edited outside this process is never served stale.
import { promises as fs } from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import type { Role } from '../../types.js';
import { generateTempPassword, hashPassword } from './password.js';
import { getSupabaseAdmin, isSupabaseAdminConfigured } from '../supabase.js';
import { superAdminEmail } from '../tenancy.js';
import { replaceFile } from '../records.js';

export interface AuthUserRecord {
  id: string;
  email: string;
  name: string;
  role: Role;
  status: 'Active' | 'Inactive';
  passwordHash: string;
  mustChangePassword: boolean;
  tempPasswordExpiresAt: string | null;
  sessionVersion: number;
  organizationId?: string;
  branchId?: string;
  departmentId?: string;
  unitId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  status: 'Active' | 'Inactive';
  mustChangePassword: boolean;
  organizationId?: string;
  branchId?: string;
  departmentId?: string;
  unitId?: string;
}

export function toPublicUser(u: AuthUserRecord): PublicUser {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    role: u.role,
    status: u.status,
    mustChangePassword: u.mustChangePassword,
    organizationId: u.organizationId,
    branchId: u.branchId,
    departmentId: u.departmentId,
    unitId: u.unitId,
  };
}

const DATA_DIR = process.env.AUTH_DATA_DIR || path.join(process.cwd(), 'data');
const STORE_FILE = path.join(DATA_DIR, 'auth-users.json');
const SEED_NOTE_FILE = path.join(DATA_DIR, 'seed-credentials.txt');

// Demo accounts matching the seed profiles in the frontend's context/app-context.tsx.
// org-1 is the NGO workspace, org-2 the event management company.
export interface SeedAccount {
  id: string;
  email: string;
  name: string;
  role: Role;
  status: 'Active' | 'Inactive';
  mustChangePassword?: boolean;
  organizationId?: string;
  branchId?: string;
  departmentId?: string;
  unitId?: string;
}

const NGO = { organizationId: 'org-1', branchId: 'br-1', departmentId: 'dept-1', unitId: 'unit-1' };
const EVENTS = { organizationId: 'org-2', branchId: 'br-evt', departmentId: 'dept-evt' };

export const SEED_ACCOUNTS: SeedAccount[] = [
  { id: 'usr-1', email: 'superadmin@abielan.in', name: 'Abielan Tech (Super Admin)', role: 'Super Admin', status: 'Active', ...NGO },
  { id: 'usr-2', email: 'marcus.vance@abielan.in', name: 'Marcus Vance', role: 'Branch Admin', status: 'Active', ...NGO },
  { id: 'usr-3', email: 'elena.rostova@abielan.in', name: 'Elena Rostova', role: 'Dept Admin', status: 'Active', ...NGO },
  { id: 'usr-4', email: 'david.kalu@abielan.in', name: 'David Kalu', role: 'Dept Unit Head', status: 'Active', ...NGO },
  { id: 'usr-5', email: 'amina.mansoor@abielan.in', name: 'Amina Al-Mansoor', role: 'Auditor', status: 'Inactive', ...NGO },
  { id: 'usr-6', email: 'trainee@abielan.in', name: 'New Volunteer Trainee', role: 'Volunteer', status: 'Active', mustChangePassword: true, ...NGO },
  // Test users for the NGO workspace
  { id: 'usr-ngo-admin', email: 'ngo.admin@abielan.in', name: 'NGO Test Admin', role: 'Org Admin', status: 'Active', ...NGO },
  { id: 'usr-ngo-officer', email: 'ngo.officer@abielan.in', name: 'NGO Test Officer', role: 'Field Officer', status: 'Active', ...NGO },
  { id: 'usr-ngo-volunteer', email: 'ngo.volunteer@abielan.in', name: 'NGO Test Volunteer', role: 'Volunteer', status: 'Active', ...NGO },
  // Test users for the event management company
  { id: 'usr-evt-admin', email: 'events.admin@abielan.in', name: 'Events Test Admin', role: 'Org Admin', status: 'Active', ...EVENTS },
  { id: 'usr-evt-manager', email: 'events.manager@abielan.in', name: 'Events Test Manager', role: 'Branch Admin', status: 'Active', ...EVENTS },
  { id: 'usr-evt-staff', email: 'events.staff@abielan.in', name: 'Events Test Staff', role: 'Field Officer', status: 'Active', ...EVENTS },
];

async function seedRecords(): Promise<AuthUserRecord[]> {
  const envPassword = process.env.SEED_DEMO_PASSWORD;
  const password = envPassword && envPassword.length >= 8 ? envPassword : generateTempPassword();
  const now = new Date().toISOString();

  const records: AuthUserRecord[] = [];
  for (const acct of SEED_ACCOUNTS) {
    records.push({
      ...acct,
      // The real Super Admin address lives in .env (SUPER_ADMIN_EMAIL), not in the code.
      email: acct.id === 'usr-1' ? (superAdminEmail() ?? acct.email) : acct.email,
      passwordHash: await hashPassword(password),
      mustChangePassword: acct.mustChangePassword ?? false,
      tempPasswordExpiresAt: null,
      sessionVersion: 1,
      createdAt: now,
      updatedAt: now,
    });
  }

  if (!envPassword) {
    const note = [
      'Demo accounts created on first run. Every seeded account uses the password below.',
      'Change it after signing in, or set SEED_DEMO_PASSWORD before the first run.',
      '',
      `Password: ${password}`,
      '',
      ...records.map((a) => `${a.email.padEnd(32)} ${a.role}${a.status === 'Inactive' ? ' (deactivated)' : ''}${a.mustChangePassword ? ' (must change password)' : ''}`),
      '',
    ].join('\n');
    await fs.writeFile(SEED_NOTE_FILE, note, { mode: 0o600 });
    console.warn(`[auth] Seeded demo accounts. Credentials written to ${SEED_NOTE_FILE}`);
  }
  return records;
}

// Serverless hosts have a read-only, per-instance filesystem, so when the Supabase
// service-role key is configured accounts live in public.auth_accounts instead of a JSON file.
const TABLE = 'auth_accounts';

// A real database never gets demo accounts by itself: `npm run seed:live` creates the first one.
async function readRemote(): Promise<AuthUserRecord[]> {
  const db = getSupabaseAdmin()!;
  const { data, error } = await db.from(TABLE).select('data');
  if (error) throw new Error(`Account store unavailable: ${error.message}`);
  return (data ?? []).map((r) => r.data as AuthUserRecord);
}

/**
 * Writes only what this change touched, so an account that another server instance added or edited
 * in the meantime is neither deleted nor overwritten.
 */
async function writeRemote(records: AuthUserRecord[], before: ReadonlyMap<string, string>): Promise<void> {
  const db = getSupabaseAdmin()!;
  const changed = records.filter((r) => before.get(r.id) !== JSON.stringify(r));
  if (changed.length) {
    const { error } = await db
      .from(TABLE)
      .upsert(changed.map((r) => ({ id: r.id, email: r.email.toLowerCase(), data: r })), { onConflict: 'id' });
    if (error) throw new Error(`Account store write failed: ${error.message}`);
  }
  const kept = new Set(records.map((r) => r.id));
  const removed = [...before.keys()].filter((id) => !kept.has(id));
  if (removed.length) {
    const { error } = await db.from(TABLE).delete().in('id', removed);
    if (error) throw new Error(`Account store write failed: ${error.message}`);
  }
}

async function readStore(): Promise<AuthUserRecord[]> {
  if (isSupabaseAdminConfigured()) return readRemote();
  try {
    return JSON.parse(await fs.readFile(STORE_FILE, 'utf8')) as AuthUserRecord[];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }

  // Demo accounts are a development convenience only.
  if (process.env.NODE_ENV === 'production') return [];

  await fs.mkdir(DATA_DIR, { recursive: true });
  const seeded = await seedRecords();
  try {
    // 'wx' fails if another request seeded concurrently; in that case use its file.
    await fs.writeFile(STORE_FILE, JSON.stringify(seeded, null, 2), { flag: 'wx', mode: 0o600 });
    return seeded;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    return JSON.parse(await fs.readFile(STORE_FILE, 'utf8')) as AuthUserRecord[];
  }
}

async function writeStore(records: AuthUserRecord[], before: ReadonlyMap<string, string>): Promise<void> {
  if (isSupabaseAdminConfigured()) return writeRemote(records, before);
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tmp = `${STORE_FILE}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(records, null, 2), { mode: 0o600 });
  await replaceFile(tmp, STORE_FILE);
}

// Serialise read-modify-write cycles within this process.
let writeQueue: Promise<unknown> = Promise.resolve();
function mutate<T>(fn: (records: AuthUserRecord[]) => Promise<T> | T): Promise<T> {
  const run = writeQueue.then(async () => {
    const records = await readStore();
    const before = new Map(records.map((r) => [r.id, JSON.stringify(r)]));
    const result = await fn(records);
    await writeStore(records, before);
    return result;
  });
  writeQueue = run.catch(() => undefined);
  return run;
}

/** For maintenance scripts: read-modify-write the whole account list. */
export const mutateAccounts = mutate;
export const readAccounts = () => readStore();

export async function findUserById(id: string): Promise<AuthUserRecord | undefined> {
  return (await readStore()).find((u) => u.id === id);
}

export async function findUserByEmail(email: string): Promise<AuthUserRecord | undefined> {
  const needle = email.trim().toLowerCase();
  return (await readStore()).find((u) => u.email.toLowerCase() === needle);
}

export class StoreError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export async function createUser(input: {
  email: string;
  name: string;
  role: Role;
  passwordHash: string;
  tempPasswordExpiresAt: string;
  organizationId?: string;
  branchId?: string;
  departmentId?: string;
  unitId?: string;
}): Promise<AuthUserRecord> {
  return mutate((records) => {
    if (records.some((u) => u.email.toLowerCase() === input.email.toLowerCase())) {
      throw new StoreError('A user with this email already exists.', 409);
    }
    const now = new Date().toISOString();
    const record: AuthUserRecord = {
      id: `usr-${randomUUID()}`,
      ...input,
      status: 'Active',
      mustChangePassword: true,
      sessionVersion: 1,
      createdAt: now,
      updatedAt: now,
    };
    records.push(record);
    return record;
  });
}

export async function updateUserRecord(
  id: string,
  updates: Partial<Omit<AuthUserRecord, 'id' | 'createdAt'>>,
  opts: { revokeSessions?: boolean } = {}
): Promise<AuthUserRecord> {
  return mutate((records) => {
    const record = records.find((u) => u.id === id);
    if (!record) throw new StoreError('User not found.', 404);
    if (updates.email && records.some((u) => u.id !== id && u.email.toLowerCase() === updates.email!.toLowerCase())) {
      throw new StoreError('A user with this email already exists.', 409);
    }
    Object.assign(record, updates, { updatedAt: new Date().toISOString() });
    if (opts.revokeSessions) record.sessionVersion += 1;
    return { ...record };
  });
}

export async function deleteUserRecord(id: string): Promise<void> {
  await mutate((records) => {
    const index = records.findIndex((u) => u.id === id);
    if (index === -1) throw new StoreError('User not found.', 404);
    records.splice(index, 1);
  });
}
