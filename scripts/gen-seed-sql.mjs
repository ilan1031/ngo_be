// Usage: node scripts/gen-seed-sql.mjs  -> writes data/seed-auth-accounts.sql (git-ignored)
import { randomBytes, scryptSync } from 'crypto';
import { readFileSync, mkdirSync, writeFileSync } from 'fs';

const env = Object.fromEntries(
  readFileSync('.env', 'utf8').split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim().replace(/^"|"$/g, '')])
);
const password = process.argv[2] || env.SEED_DEMO_PASSWORD;
if (!password || password.length < 8) throw new Error('SEED_DEMO_PASSWORD (8+ chars) missing in .env');

const accounts = [
  ['usr-1', 'superadmin@ngo-demo.org', 'Abielan Tech (Super Admin)', 'Super Admin', 'Active', false],
  ['usr-2', 'marcus.vance@ngo-global.org', 'Marcus Vance', 'Branch Admin', 'Active', false],
  ['usr-3', 'elena.rostova@ngo-global.org', 'Elena Rostova', 'Dept Admin', 'Active', false],
  ['usr-4', 'david.kalu@ngo-global.org', 'David Kalu', 'Dept Unit Head', 'Active', false],
  ['usr-5', 'amina.mansoor@ngo-global.org', 'Amina Al-Mansoor', 'Auditor', 'Inactive', false],
  ['usr-6', 'trainee@ngo-global.org', 'New Volunteer Trainee', 'Volunteer', 'Active', true],
];
const now = new Date().toISOString();
const rows = accounts.map(([id, email, name, role, status, must]) => {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  const rec = {
    id, email, name, role, status,
    passwordHash: `scrypt$16384$8$1$${salt.toString('base64')}$${hash.toString('base64')}`,
    mustChangePassword: must, tempPasswordExpiresAt: null, sessionVersion: 1,
    organizationId: 'org-1', branchId: 'br-1', departmentId: 'dept-1', unitId: 'unit-1',
    createdAt: now, updatedAt: now,
  };
  return `  ('${id}', '${email}', '${JSON.stringify(rec).replace(/'/g, "''")}'::jsonb)`;
});
const sql = `-- Seed demo login accounts (all share the SEED_DEMO_PASSWORD from .env). Safe to re-run.
CREATE TABLE IF NOT EXISTS public.auth_accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  data JSONB NOT NULL
);
ALTER TABLE public.auth_accounts ENABLE ROW LEVEL SECURITY;

INSERT INTO public.auth_accounts (id, email, data) VALUES
${rows.join(',\n')}
ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, data = EXCLUDED.data;

NOTIFY pgrst, 'reload schema';
`;
mkdirSync('data', { recursive: true });
writeFileSync('data/seed-auth-accounts.sql', sql);
console.log('Wrote data/seed-auth-accounts.sql with', rows.length, 'accounts');
