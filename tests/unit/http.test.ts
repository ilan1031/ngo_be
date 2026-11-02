import { describe, expect, it } from 'vitest';
import { isEmail } from '../../src/lib/http.js';
import { rateLimit, resetRateLimit } from '../../src/lib/rate-limit.js';
import { login, SEED, send } from '../helpers.js';

describe('JSON bodies', () => {
  const post = async (body: unknown, path = '/api/events/calendar') => send(path, { cookie: await login(SEED.superAdmin), body });

  it('returns a generic 400 for malformed JSON, without the parser message', async () => {
    const res = await post('{"a":');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Malformed JSON body.' });
  });

  it('rejects arrays and bare values', async () => {
    expect((await post('[1]')).body).toEqual({ error: 'Expected a JSON object.' });
    expect((await post('123')).body).toEqual({ error: 'Expected a JSON object.' });
  });

  it('rejects an empty body', async () => {
    const cookie = await login(SEED.superAdmin);
    expect((await send('/api/events/calendar', { method: 'post', cookie })).status).toBe(400);
  });

  it('rejects oversized bodies using the limit of the route', async () => {
    const res = await post({ dateFrom: 'x'.repeat(3000) }, '/api/submissions/query');
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ error: 'Request body too large.' });
  });
});

describe('isEmail', () => {
  it('validates shape and length', () => {
    expect(isEmail('a@b.org')).toBe(true);
    expect(isEmail('not-an-email')).toBe(false);
    expect(isEmail(`${'a'.repeat(250)}@b.org`)).toBe(false);
  });
});

describe('rateLimit', () => {
  it('allows up to the limit, then blocks until reset', () => {
    const key = 'unit-test-key';
    for (let i = 0; i < 3; i++) expect(rateLimit(key, 3, 60_000).allowed).toBe(true);
    const blocked = rateLimit(key, 3, 60_000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    resetRateLimit(key);
    expect(rateLimit(key, 3, 60_000).allowed).toBe(true);
  });
});
