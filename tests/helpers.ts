import request from 'supertest';
import { createApp } from '../src/app.js';
import { SESSION_COOKIE } from '../src/lib/auth/session.js';

export const SEED_PASSWORD = 'SeedPassw0rd';
export const FRONTEND_ORIGIN = 'http://localhost:3000';

const app = createApp();

type Init = { method?: 'get' | 'post' | 'put' | 'patch' | 'delete'; body?: unknown; cookie?: string; headers?: Record<string, string> };

/** Sends a request through the whole app: gate, routes and error handling. A string body is sent raw. */
export function send(path: string, init: Init = {}) {
  const method = init.method ?? (init.body !== undefined ? 'post' : 'get');
  let req = request(app)[method](path);
  for (const [name, value] of Object.entries(init.headers ?? {})) req = req.set(name, value);
  if (init.cookie) req = req.set('Cookie', `${SESSION_COOKIE}=${init.cookie}`);
  if (init.body === undefined) return req;
  return typeof init.body === 'string' ? req.set('Content-Type', 'application/json').send(init.body) : req.send(init.body as object);
}

/** Session cookie value set by a response, or undefined. */
export function sessionFrom(res: { headers: Record<string, unknown> }): string | undefined {
  const cookies = (res.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
  const match = cookies.join(';').match(new RegExp(`${SESSION_COOKIE}=([^;]*)`));
  return match?.[1] || undefined;
}

// Seeded accounts (see src/lib/auth/user-store.ts). All share SEED_PASSWORD in tests.
export const SEED = {
  superAdmin: 'superadmin@ngo-demo.org',
  branchAdmin: 'marcus.vance@ngo-global.org',
  deptAdmin: 'elena.rostova@ngo-global.org',
  unitHead: 'david.kalu@ngo-global.org',
  auditorInactive: 'amina.mansoor@ngo-global.org',
  volunteerMustChange: 'trainee@ngo-global.org',
};

let loginCount = 0;

/** Signs in through the real login route and returns the session cookie value. */
export async function login(email: string, password = SEED_PASSWORD): Promise<string> {
  // A distinct client IP per call keeps helper logins clear of the per-IP limit.
  const res = await send('/api/v1/auth/login', { body: { email, password }, headers: { 'x-forwarded-for': `198.51.100.${++loginCount % 250}` } });
  const cookie = sessionFrom(res);
  if (res.status !== 200 || !cookie) throw new Error(`login ${email} failed: ${res.status}`);
  return cookie;
}

/** Creates a user as `creatorCookie`, completes the forced password change, returns their cookie and id. */
export async function provisionUser(
  creatorCookie: string,
  email: string,
  role: string,
  password = 'Provisioned1',
  hierarchy: { organizationId?: string; branchId?: string; departmentId?: string; unitId?: string } = {}
) {
  const created = await send('/api/v1/users', { cookie: creatorCookie, body: { email, name: role, role, ...hierarchy } });
  if (created.status !== 201) throw new Error(`create ${role} failed: ${created.status}`);
  const { user, tempPassword } = created.body;
  const tempCookie = await login(email, tempPassword);
  const changed = await send('/api/v1/auth/change-password', { cookie: tempCookie, body: { currentPassword: tempPassword, newPassword: password } });
  const cookie = sessionFrom(changed);
  if (changed.status !== 200 || !cookie) throw new Error(`password change for ${role} failed: ${changed.status}`);
  return { cookie, id: user.id as string };
}
