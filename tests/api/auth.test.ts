// Login, session and password flows: report findings SEC-01, 09, 11, 26, 27 and BUG-05.
import { describe, expect, it } from 'vitest';
import { login, SEED, SEED_PASSWORD, send, sessionFrom } from '../helpers.js';

const attempt = (email: string, password: string, ip = '203.0.113.1') =>
  send('/api/v1/auth/login', { body: { email, password }, headers: { 'x-forwarded-for': ip } });
const me = (cookie?: string) => send('/api/v1/auth/me', { cookie });

describe('POST /api/v1/auth/login', () => {
  it('rejects a wrong password and an unknown email with the same generic message (SEC-01)', async () => {
    const wrong = await attempt(SEED.deptAdmin, 'wrong-password');
    const unknown = await attempt('nobody@attacker.test', 'wrong');
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual(unknown.body);
    expect(sessionFrom(wrong)).toBeUndefined();
  });

  it('rejects an empty password', async () => {
    expect((await attempt(SEED.deptAdmin, '')).status).toBe(401);
  });

  it('signs in with the right password and sets an HttpOnly session cookie for 8 hours', async () => {
    const res = await attempt(SEED.superAdmin, SEED_PASSWORD, '203.0.113.2');
    expect(res.status).toBe(200);
    const cookie = (res.headers['set-cookie'] as unknown as string[])[0];
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Max-Age=28800/);
    expect(res.body.user).toMatchObject({ email: SEED.superAdmin, role: 'Super Admin' });
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|scrypt/);
  });

  it('only reveals that an account is deactivated after the right password', async () => {
    expect((await attempt(SEED.auditorInactive, 'wrong', '203.0.113.3')).status).toBe(401);
    const res = await attempt(SEED.auditorInactive, SEED_PASSWORD, '203.0.113.3');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ACCOUNT_DISABLED');
    expect(sessionFrom(res)).toBeUndefined();
  });

  it('locks an account after 5 failures even when the client IP header changes each time (SEC-26/27)', async () => {
    const statuses: number[] = [];
    for (let i = 1; i <= 6; i++) statuses.push((await attempt(SEED.unitHead, 'guess', `10.0.0.${i}`)).status);
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
    // Still locked with the correct password from yet another "IP".
    expect((await attempt(SEED.unitHead, SEED_PASSWORD, '10.0.0.99')).status).toBe(429);
  });
});

describe('session lifecycle', () => {
  it('requires a session for /me', async () => {
    expect((await me()).status).toBe(401);
    expect((await me('forged.token')).status).toBe(401);
  });

  it('revokes the session server-side on sign-out, so a copied cookie stops working (SEC-11)', async () => {
    const cookie = await login(SEED.branchAdmin);
    expect((await me(cookie)).status).toBe(200);
    expect((await send('/api/v1/auth/logout', { method: 'post', cookie })).status).toBe(200);
    expect((await me(cookie)).status).toBe(401);
  });
});

describe('POST /api/v1/auth/change-password', () => {
  it('requires a session (SEC-09)', async () => {
    const res = await send('/api/v1/auth/change-password', { body: { userId: 'usr-1', currentPassword: 'x', newPassword: 'Newpass123' } });
    expect(res.status).toBe(401);
  });

  it('forces a pending password change before other APIs can be used', async () => {
    const cookie = await login(SEED.volunteerMustChange);
    expect((await me(cookie)).body.mustChangePassword).toBe(true);
    expect((await send('/api/v1/scope', { cookie })).status).toBe(403);
  });

  it('checks the current password and the policy, then rotates credentials and sessions (BUG-05)', async () => {
    const cookie = await login(SEED.deptAdmin);
    const change = (body: object) => send('/api/v1/auth/change-password', { cookie, body });

    expect((await change({ currentPassword: 'wrong', newPassword: 'Newpass123' })).status).toBe(400);
    expect((await change({ currentPassword: SEED_PASSWORD, newPassword: 'short' })).status).toBe(400);

    const ok = await change({ currentPassword: SEED_PASSWORD, newPassword: 'Newpass123' });
    expect(ok.status).toBe(200);
    const fresh = sessionFrom(ok)!;

    // Old session revoked, new one works; old password rejected, new password accepted.
    expect((await me(cookie)).status).toBe(401);
    expect((await me(fresh)).status).toBe(200);
    expect((await attempt(SEED.deptAdmin, SEED_PASSWORD, '203.0.113.9')).status).toBe(401);
    expect((await attempt(SEED.deptAdmin, 'Newpass123', '203.0.113.9')).status).toBe(200);
  });
});
