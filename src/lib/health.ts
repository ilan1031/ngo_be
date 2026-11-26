// Health of the API and its database. Pinging it also keeps hosted databases from pausing.
import { promises as fs } from 'fs';
import path from 'path';
import { getSupabaseAdmin, isSupabaseAdminConfigured } from './supabase.js';

const TIMEOUT_MS = 5000;
const CACHE_MS = 5000;
const TABLES = ['auth_accounts', 'app_records', 'event_tickets'] as const;

export interface HealthReport {
  status: 'ok' | 'degraded';
  time: string;
  uptimeSeconds: number;
  database: { mode: 'supabase' | 'file'; ok: boolean; latencyMs: number; tables?: Record<string, boolean> };
}

async function checkSupabase(): Promise<HealthReport['database']> {
  const started = Date.now();
  const db = getSupabaseAdmin();
  const results = await Promise.all(
    TABLES.map(async (table) => {
      try {
        if (!db) return false;
        // One id is enough to prove the table answers.
        const { error } = await db.from(table).select('id').limit(1).abortSignal(AbortSignal.timeout(TIMEOUT_MS));
        if (error) console.error(`[health] ${table}: ${error.message}`);
        return !error;
      } catch (err) {
        console.error(`[health] ${table}: ${(err as Error).message}`);
        return false;
      }
    })
  );
  const tables = Object.fromEntries(TABLES.map((t, i) => [t, results[i]]));
  return { mode: 'supabase', ok: results.every(Boolean), latencyMs: Date.now() - started, tables };
}

async function checkFiles(): Promise<HealthReport['database']> {
  const started = Date.now();
  const dir = process.env.AUTH_DATA_DIR || path.join(process.cwd(), 'data');
  try {
    await fs.mkdir(dir, { recursive: true });
    const probe = path.join(dir, `.health-${process.pid}`);
    await fs.writeFile(probe, 'ok');
    await fs.unlink(probe);
    return { mode: 'file', ok: true, latencyMs: Date.now() - started };
  } catch (err) {
    console.error(`[health] data folder: ${(err as Error).message}`);
    return { mode: 'file', ok: false, latencyMs: Date.now() - started };
  }
}

let cached: { at: number; report: Promise<HealthReport> } | null = null;

/** Cached for a few seconds, so frequent monitors cannot hammer the database. */
export function healthReport(): Promise<HealthReport> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.report;
  const report = (isSupabaseAdminConfigured() ? checkSupabase() : checkFiles()).then(
    (database): HealthReport => ({
      status: database.ok ? 'ok' : 'degraded',
      time: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      database,
    })
  );
  cached = { at: Date.now(), report };
  return report;
}

/**
 * While the server runs, touches the database every few minutes so it never goes idle.
 * KEEP_ALIVE_MINUTES sets the interval (0 turns it off); KEEP_ALIVE_URL is also requested, for
 * hosts that sleep without incoming traffic. A fully stopped server needs an outside monitor:
 * see .github/workflows/keep-alive.yml.
 */
export function startKeepAlive(): NodeJS.Timeout | null {
  const configured = process.env.KEEP_ALIVE_MINUTES;
  const minutes = configured === undefined || configured === '' ? 5 : Number(configured);
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  const tick = async () => {
    const report = await healthReport();
    if (report.status !== 'ok') console.error('[keep-alive] the database is not answering.');
    const url = process.env.KEEP_ALIVE_URL;
    if (url) await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS * 2) }).catch((err) => console.error(`[keep-alive] ${(err as Error).message}`));
  };
  const timer = setInterval(() => void tick().catch((err) => console.error('[keep-alive]', err)), minutes * 60_000);
  timer.unref();
  return timer;
}
