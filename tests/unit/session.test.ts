import { describe, expect, it } from 'vitest';
import { signSession, verifySession } from '../../src/lib/auth/session.js';

const base = { sub: 'usr-1', email: 'a@b.org', name: 'A', role: 'Volunteer' as const, mcp: false, sv: 1 };

function tamper(token: string, edit: (payload: Record<string, unknown>) => void) {
  const [body, sig] = token.split('.');
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
  edit(payload);
  return `${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${sig}`;
}

describe('session tokens', () => {
  it('round-trips a signed session', async () => {
    expect(await verifySession(await signSession(base))).toMatchObject(base);
  });

  it('rejects a token whose role was changed after signing', async () => {
    const forged = tamper(await signSession(base), (p) => (p.role = 'Super Admin'));
    expect(await verifySession(forged)).toBeNull();
  });

  it('rejects expired tokens', async () => {
    expect(await verifySession(await signSession(base, -1))).toBeNull();
  });

  it('rejects malformed input without throwing', async () => {
    for (const bad of [undefined, null, '', 'abc', 'a.b.c', '!!!.???', 'x'.repeat(5000)]) {
      expect(await verifySession(bad)).toBeNull();
    }
  });
});
