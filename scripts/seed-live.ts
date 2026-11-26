// Sets up the configured stores (Supabase when the service-role key is set, otherwise local files):
//   npm run seed:live
//
// - one Super Admin, at SUPER_ADMIN_EMAIL: any other account holding that role becomes an Org Admin
// - two organizations, an NGO and an event management company, each with an Org Admin and users
//   under them, all on @abielan.in
// An existing Super Admin keeps their password; it is asked for (hidden) only when there is none.
// The test users get a new random password, saved with the user list in data/seed-credentials.txt.
// Nothing is deleted or overwritten, so it is safe to run again. It shows the plan and waits for
// "yes" before writing.
//
//   npm run seed:live -- --owner-only    only the Super Admin: no sample organizations or users
import 'dotenv/config';
import { promises as fs } from 'fs';
import path from 'path';
import { createInterface } from 'readline';
import { Writable } from 'stream';
import { generateTempPassword, hashPassword } from '../src/lib/auth/password.js';
import { ALL_PERMISSIONS } from '../src/lib/auth/permissions.js';
import { passwordPolicyErrors } from '../src/lib/auth/policy.js';
import { mutateAccounts, readAccounts, SEED_ACCOUNTS, type AuthUserRecord } from '../src/lib/auth/user-store.js';
import { isMissingTable } from '../src/lib/records.js';
import { isSupabaseAdminConfigured } from '../src/lib/supabase.js';
import { applyChanges, recordsOf, type Change, type Item, type Kind } from '../src/lib/workspace.js';

const OWNER_ONLY = process.argv.includes('--owner-only');
const TEST_ACCOUNTS = OWNER_ONLY ? [] : SEED_ACCOUNTS.filter((a) => /^usr-(ngo|evt)-/.test(a.id));

const CREATED = new Date().toISOString().slice(0, 10);
const LIMITS = { maxBranches: 5, maxDepartments: 10, maxUnits: 25, maxUsers: 50, maxVolunteers: 200, maxInstitutions: 15 };
const organization = (id: string, name: string, regNumber: string, country: string, adminId: string) => ({
  id, name, regNumber, country, domain: 'abielan.in', profileStatus: 1, adminId, createdAt: CREATED,
});

// The two organizations and the places their users belong to.
const WORKSPACE: [Kind, Item][] = OWNER_ONLY ? [] : [
  ['organizations', organization('org-1', 'Global Hope Humanitarian Org', 'NGO-GL-2024-991', 'Kenya', 'usr-ngo-admin')],
  ['organizations', organization('org-2', 'Abielan Events', 'EVT-IN-2026-001', 'India', 'usr-evt-admin')],
  ['organizationLimits', { orgId: 'org-1', ...LIMITS }],
  ['organizationLimits', { orgId: 'org-2', ...LIMITS }],
  ['branches', { id: 'br-1', orgId: 'org-1', name: 'Nairobi Central Command Branch', code: 'BR-NBO-01', location: 'Nairobi HQ', managerId: 'usr-ngo-admin', createdAt: CREATED }],
  ['branches', { id: 'br-evt', orgId: 'org-2', name: 'Events Head Office', code: 'BR-EVT-01', location: 'Chennai', managerId: 'usr-evt-manager', createdAt: CREATED }],
  ['departments', { id: 'dept-1', orgId: 'org-1', branchId: 'br-1', name: 'Health Outreach & Immunization', code: 'DEPT-HLT', headId: 'usr-ngo-officer', createdAt: CREATED }],
  ['departments', { id: 'dept-evt', orgId: 'org-2', branchId: 'br-evt', name: 'Event Operations', code: 'DEPT-EVT', headId: 'usr-evt-manager', createdAt: CREATED }],
  ['units', { id: 'unit-1', orgId: 'org-1', branchId: 'br-1', departmentId: 'dept-1', name: 'Mobile Vaccination Rapid Unit', unitHeadId: 'usr-ngo-officer', createdAt: CREATED }],
];
const idOf = (item: Item) => String(item.id ?? item.orgId);

let muted = false;
const output = new Writable({
  write(chunk, _enc, done) {
    if (!muted) process.stdout.write(chunk);
    done();
  },
});
const rl = createInterface({ input: process.stdin, output, terminal: !!process.stdin.isTTY });
const lines = rl[Symbol.asyncIterator]();

async function ask(question: string, hidden = false): Promise<string> {
  process.stdout.write(question);
  muted = hidden;
  const { value, done } = await lines.next();
  muted = false;
  if (hidden) process.stdout.write('\n');
  if (done) throw new Error('Input ended before all questions were answered.');
  return String(value).trim();
}

/** Records the database does not have yet. Fails before anything is written if its tables are missing. */
async function missingWorkspace(): Promise<[Kind, Item][]> {
  const have = new Map<Kind, Set<string>>();
  try {
    for (const kind of new Set(WORKSPACE.map(([k]) => k))) have.set(kind, new Set((await recordsOf(kind)).map((r) => r.id)));
  } catch (err) {
    if (!isMissingTable(err)) throw err;
    throw new Error('The database tables are missing. Run supabase/migrations/0001_app_records.sql in the Supabase SQL editor, then run this again. Nothing was changed.');
  }
  return WORKSPACE.filter(([kind, item]) => !have.get(kind)!.has(idOf(item)));
}

async function main() {
  const target = isSupabaseAdminConfigured() ? 'the LIVE Supabase database' : 'the local file store';
  console.log(`Account setup for ${target}.\n`);
  const records = await missingWorkspace();

  const email = (process.env.SUPER_ADMIN_EMAIL || (await ask('Super Admin email: '))).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('That is not a valid email address.');

  const current = await readAccounts();
  if (current.some((u) => u.id !== 'usr-1' && u.email.toLowerCase() === email)) throw new Error('Another account already uses that email.');
  const owner = current.find((u) => u.id === 'usr-1');
  const ownerReady = owner?.role === 'Super Admin' && owner.status === 'Active' && owner.email.toLowerCase() === email;

  let password = '';
  if (!ownerReady) {
    password = await ask('Super Admin password (hidden): ', true);
    const problems = passwordPolicyErrors(password);
    if (problems.length) throw new Error(`The password needs ${problems.join(', ')}.`);
    if ((await ask('Type the password again: ', true)) !== password) throw new Error('The two passwords do not match.');
  }

  const demote = current.filter((u) => u.id !== 'usr-1' && u.role === 'Super Admin');
  const toAdd = TEST_ACCOUNTS.filter((a) => !current.some((u) => u.id === a.id || u.email.toLowerCase() === a.email));
  if (ownerReady && !demote.length && !toAdd.length && !records.length) {
    console.log('Everything is already set up. Nothing to change.');
    return;
  }

  console.log('\nPlan:');
  console.log(ownerReady ? `  Super Admin ${email}: no change` : `  Super Admin (usr-1) -> ${email}, new password, signed out everywhere`);
  for (const u of demote) console.log(`  demote  ${u.email}: Super Admin -> Org Admin, signed out`);
  for (const [kind, item] of records) if (kind === 'organizations') console.log(`  add     organization ${item.name}`);
  const others = records.filter(([kind]) => kind !== 'organizations').length;
  if (others) console.log(`  add     ${others} limits, branches, departments and units for them`);
  for (const a of toAdd) console.log(`  add     ${a.email} (${a.role}, ${a.organizationId === 'org-2' ? 'events company' : 'NGO'})`);
  console.log('  Nothing is deleted.\n');
  if ((await ask('Type yes to apply: ')).toLowerCase() !== 'yes') {
    console.log('Cancelled. Nothing was changed.');
    return;
  }

  const testPassword = `${generateTempPassword()}A1`;
  const superHash = password ? await hashPassword(password) : '';
  const testHash = await hashPassword(testPassword);
  const now = new Date().toISOString();

  // Only accounts this run really adds get this run's password.
  const added: typeof toAdd = [];
  await mutateAccounts((accounts) => {
    if (!ownerReady) {
      let admin = accounts.find((u) => u.id === 'usr-1');
      if (!admin) {
        admin = { ...(SEED_ACCOUNTS[0] as unknown as AuthUserRecord), sessionVersion: 0, createdAt: now };
        accounts.push(admin);
      }
      Object.assign(admin, {
        email,
        role: 'Super Admin',
        status: 'Active',
        passwordHash: superHash,
        mustChangePassword: false,
        tempPasswordExpiresAt: null,
        sessionVersion: (admin.sessionVersion || 0) + 1,
        updatedAt: now,
      });
    }
    for (const u of accounts) {
      if (u.id !== 'usr-1' && u.role === 'Super Admin') Object.assign(u, { role: 'Org Admin', sessionVersion: (u.sessionVersion || 0) + 1, updatedAt: now });
    }
    for (const a of toAdd) {
      // Another run may have added it while this one was waiting for "yes".
      if (accounts.some((u) => u.id === a.id || u.email.toLowerCase() === a.email)) continue;
      accounts.push({ ...a, passwordHash: testHash, mustChangePassword: false, tempPasswordExpiresAt: null, sessionVersion: 1, createdAt: now, updatedAt: now });
      added.push(a);
    }
  });

  if (added.length) {
    const dir = process.env.AUTH_DATA_DIR || path.join(process.cwd(), 'data');
    const file = path.join(dir, 'seed-credentials.txt');
    const orgName = (id?: string) => String(WORKSPACE.find(([kind, item]) => kind === 'organizations' && item.id === id)?.[1].name ?? id);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      file,
      [
        'Test users added by npm run seed:live. Change these passwords or delete the users when testing is over.',
        'The Super Admin is not listed: that password is unchanged or the one you typed.',
        '',
        ['Organization', 'Role', 'Email', 'Password'].join(' | '),
        ...added.map((a) => [orgName(a.organizationId), a.role, a.email, testPassword].join(' | ')),
        '',
      ].join('\n'),
      { mode: 0o600 }
    );
    console.log(`\nUser list with organization, role and password: ${file}`);
  }

  const stillMissing = await missingWorkspace();
  if (stillMissing.length) {
    const actor = { user: (await readAccounts()).find((u) => u.id === 'usr-1')!, permissions: new Set(ALL_PERMISSIONS) };
    const changes: Change[] = stillMissing.map(([collection, item]) => ({ op: 'put', collection, item }));
    const result = await applyChanges(actor, changes, { importing: true });
    if (result.rejected.length) throw new Error(`Some records were refused: ${result.rejected.map((r) => `${r.id} (${r.reason})`).join(', ')}`);
  }

  console.log('\nDone.');
}

main()
  .catch((err) => {
    console.error(`\nFailed: ${(err as Error).message}`);
    process.exitCode = 1;
  })
  .finally(() => rl.close());
