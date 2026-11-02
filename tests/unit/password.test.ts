import { describe, expect, it } from 'vitest';
import { generateTempPassword, hashPassword, verifyPassword } from '../../src/lib/auth/password.js';

describe('password hashing', () => {
  it('verifies the right password and rejects a wrong one', async () => {
    const hash = await hashPassword('Correct1horse');
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('Correct1horse', hash)).toBe(true);
    expect(await verifyPassword('correct1horse', hash)).toBe(false);
  });

  it('salts each hash', async () => {
    expect(await hashPassword('same')).not.toBe(await hashPassword('same'));
  });

  it('rejects hashes in an unknown format', async () => {
    expect(await verifyPassword('x', 'plaintext')).toBe(false);
    expect(await verifyPassword('x', 'md5$1$2$3$abc$def')).toBe(false);
  });
});

describe('generateTempPassword', () => {
  it('produces unique XXXX-XXXX-XXXX codes from the unambiguous alphabet', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const p = generateTempPassword();
      expect(p).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
      seen.add(p);
    }
    expect(seen.size).toBe(200);
  });
});
