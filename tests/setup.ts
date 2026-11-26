// Runs before each test file: point the credential store at a fresh temp directory and
// fix the seed password, so tests never touch ./data and can sign in as seeded accounts.
// .env is only loaded by src/index.ts, so a configured Supabase project is never reached from here.
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

process.env.AUTH_DATA_DIR = mkdtempSync(path.join(tmpdir(), 'ngo-auth-test-'));
process.env.SEED_DEMO_PASSWORD = 'SeedPassw0rd';
process.env.AUTH_SECRET = 'test-secret-that-is-at-least-32-characters-long';
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.ALLOWED_ORIGINS;
delete process.env.SUPER_ADMIN_EMAIL;
