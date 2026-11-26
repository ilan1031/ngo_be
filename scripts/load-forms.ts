// Load test for public forms: many people sending responses at the same time.
//   npm run load:forms                          starts a throwaway API and tests it
//   npm run load:forms -- --total 5000 --concurrency 200
// It always uses a temporary file store, never the database in .env.
import { randomUUID } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import path from 'path';

const arg = (name: string, fallback: number) => {
  const i = process.argv.indexOf(`--${name}`);
  const value = i >= 0 ? Number(process.argv[i + 1]) : NaN;
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
};
const total = arg('total', 1000);
const concurrency = arg('concurrency', 100);

const dataDir = mkdtempSync(path.join(tmpdir(), 'ngo-load-'));
Object.assign(process.env, {
  AUTH_DATA_DIR: dataDir,
  SEED_DEMO_PASSWORD: `Load-${randomUUID()}`,
  AUTH_SECRET: randomUUID() + randomUUID(),
  SUPABASE_URL: '',
  SUPABASE_SERVICE_ROLE_KEY: '',
  SUPER_ADMIN_EMAIL: '',
  ALLOWED_ORIGINS: '',
  FORM_SUBMIT_LIMIT_PER_MINUTE: String(total * 2),
});

async function main() {
  const { createApp } = await import('../src/app.js');
  const { applyChanges, snapshot } = await import('../src/lib/workspace.js');
  const { readAccounts } = await import('../src/lib/auth/user-store.js');
  const { ALL_PERMISSIONS } = await import('../src/lib/auth/permissions.js');

  const owner = { user: (await readAccounts()).find((u) => u.role === 'Super Admin')!, permissions: new Set(ALL_PERMISSIONS) };
  await applyChanges(owner, [
    { op: 'put', collection: 'organizations', item: { id: 'org-1', name: 'Load test' } },
    {
      op: 'put',
      collection: 'forms',
      item: {
        id: 'load',
        organizationId: 'org-1',
        title: 'Load test',
        status: 'Active',
        visibility: 'Public',
        qrOnSubmit: true,
        submissionsCount: 0,
        pages: [{ pageIndex: 1, title: 'You' }],
        fields: [
          { id: 'name', label: 'Name', type: 'text', required: true, pageIndex: 1 },
          { id: 'email', label: 'Email', type: 'email', required: true, pageIndex: 1 },
        ],
        conditionalRules: [],
      },
    },
  ]);

  const server = createApp().listen({ port: 0, backlog: 2048 });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/public/forms/load`;

  const times: number[] = [];
  const failures = new Map<string, number>();
  let next = 0;
  const worker = async () => {
    while (next < total) {
      const n = next++;
      const started = performance.now();
      try {
        // Each visitor loads the form, then sends it.
        const from = { 'x-forwarded-for': `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}` };
        const view = await fetch(base, { headers: from });
        if (!view.ok) throw new Error(`view ${view.status}`);
        await view.arrayBuffer();
        const res = await fetch(`${base}/submissions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...from },
          body: JSON.stringify({ requestId: randomUUID(), answers: { name: `Visitor ${n}`, email: `visitor${n}@example.org` } }),
        });
        await res.arrayBuffer();
        if (res.status !== 201) throw new Error(`send ${res.status}`);
        times.push(performance.now() - started);
      } catch (err) {
        const cause = (err as { cause?: { code?: string } }).cause?.code;
        const key = cause ? `${(err as Error).message} (${cause})` : (err as Error).message;
        failures.set(key, (failures.get(key) ?? 0) + 1);
      }
    }
  };

  const started = performance.now();
  await Promise.all(Array.from({ length: concurrency }, worker));
  const seconds = (performance.now() - started) / 1000;

  const stored = (await snapshot(owner)).collections.submissions;
  const unique = new Set(stored.map((s) => s.id)).size;
  times.sort((a, b) => a - b);
  const at = (p: number) => Math.round(times[Math.min(times.length - 1, Math.floor(times.length * p))] ?? 0);

  console.log(`${total} visitors, ${concurrency} at a time`);
  console.log(`  succeeded   ${times.length}`);
  console.log(`  failed      ${total - times.length}${failures.size ? ` ${JSON.stringify(Object.fromEntries(failures))}` : ''}`);
  console.log(`  stored      ${stored.length} (${unique} unique)`);
  console.log(`  throughput  ${Math.round(times.length / seconds)} responses/second over ${seconds.toFixed(1)}s`);
  console.log(`  time per visitor: median ${at(0.5)}ms, 95th percentile ${at(0.95)}ms, slowest ${at(1)}ms`);

  server.close();
  if (times.length !== total || unique !== total) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch {}
  });
