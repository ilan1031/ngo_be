// API gate and CSRF defence: report findings SEC-02, 26 and SEC-28.
import { afterEach, describe, expect, it } from 'vitest';
import { signSession } from '../../src/lib/auth/session.js';
import { allowedOriginsFromEnv } from '../../src/middleware/api-gate.js';
import { FRONTEND_ORIGIN, send } from '../helpers.js';

const cookieFor = (mcp: boolean) => signSession({ sub: 'usr-1', email: 'a@ngo-demo.org', name: 'A', role: 'Super Admin', mcp, sv: 1 });

describe('default-deny gate', () => {
  it('answers unauthenticated API calls with 401, even on unknown paths', async () => {
    expect((await send('/api/v1/scope')).status).toBe(401);
    expect((await send('/api/v1/not-a-route')).status).toBe(401);
  });

  it('rejects a forged cookie', async () => {
    expect((await send('/api/v1/scope', { cookie: 'eyJyb2xlIjoiU3VwZXIgQWRtaW4ifQ.c2ln' })).status).toBe(401);
  });

  it('holds a pending password change to the password-change APIs', async () => {
    const cookie = await cookieFor(true);
    expect((await send('/api/v1/scope', { cookie })).status).toBe(403);
    expect((await send('/api/v1/auth/me', { cookie })).status).toBe(200);
  });

  it('keeps the health check public and returns JSON for unknown non-API paths', async () => {
    expect((await send('/health')).body).toEqual({ status: 'ok' });
    const missing = await send('/nope');
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: 'Not found.' });
  });

  it('marks responses as uncacheable and sets its own security headers', async () => {
    const { headers } = await send('/api/v1/scope');
    expect(headers['cache-control']).toBe('no-store');
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['x-frame-options']).toBe('DENY');
    expect(headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(headers['x-powered-by']).toBeUndefined();
  });
});

describe('cross-origin API writes (SEC-26, SEC-28)', () => {
  const post = (origin?: string) =>
    send('/api/v1/auth/login', { body: {}, headers: origin === undefined ? {} : { origin } });

  it('rejects other origins, opaque "null" origins and malformed origins with 403', async () => {
    for (const origin of ['https://evil.example', 'null', '::bad', 'http://localhost:3000.evil.example']) {
      expect((await post(origin)).status).toBe(403);
    }
  });

  it('does not trust a spoofed forwarded host', async () => {
    const res = await send('/api/v1/auth/login', { body: {}, headers: { origin: 'https://evil.example', 'x-forwarded-host': 'evil.example' } });
    expect(res.status).toBe(403);
  });

  it('allows the frontend origin and requests without an Origin header', async () => {
    expect((await post(FRONTEND_ORIGIN)).status).toBe(401); // reached the login route
    expect((await post()).status).toBe(401);
  });

  it('does not apply the origin check to reads', async () => {
    const res = await send('/api/v1/scope', { headers: { origin: 'https://evil.example' } });
    expect(res.status).toBe(401);
  });
});

describe('ALLOWED_ORIGINS', () => {
  const nodeEnv = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = nodeEnv;
    delete process.env.ALLOWED_ORIGINS;
  });

  it('is required in production', () => {
    process.env.NODE_ENV = 'production';
    expect(() => allowedOriginsFromEnv()).toThrow(/ALLOWED_ORIGINS/);
  });

  it('accepts a comma-separated list and rejects invalid entries', () => {
    process.env.ALLOWED_ORIGINS = 'https://app.example.org/, https://staging.example.org';
    expect([...allowedOriginsFromEnv()]).toEqual(['https://app.example.org', 'https://staging.example.org']);
    process.env.ALLOWED_ORIGINS = 'not a url';
    expect(() => allowedOriginsFromEnv()).toThrow(/invalid origin/);
  });
});
