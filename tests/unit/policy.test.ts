import { describe, expect, it } from 'vitest';
import { canAssignRole, canManageUser, isRole, passwordPolicyErrors } from '../../src/lib/auth/policy.js';

describe('canManageUser', () => {
  it('lets Super Admin manage everyone, including other Super Admins', () => {
    expect(canManageUser('Super Admin', 'Super Admin')).toBe(true);
    expect(canManageUser('Super Admin', 'Volunteer')).toBe(true);
  });

  it('only allows managers to act on strictly lower ranks', () => {
    expect(canManageUser('Branch Admin', 'Dept Admin')).toBe(true);
    expect(canManageUser('Branch Admin', 'Branch Admin')).toBe(false);
    expect(canManageUser('Branch Admin', 'Org Admin')).toBe(false);
  });

  it('never lets non-managers manage users, even of lower rank', () => {
    expect(canManageUser('Field Officer', 'Volunteer')).toBe(false);
    expect(canManageUser('Auditor', 'Volunteer')).toBe(false);
    expect(canManageUser('Volunteer', 'Volunteer')).toBe(false);
  });

  it('prevents granting a role equal to or above your own', () => {
    expect(canAssignRole('Dept Admin', 'Field Officer')).toBe(true);
    expect(canAssignRole('Dept Admin', 'Dept Admin')).toBe(false);
    expect(canAssignRole('Org Admin', 'Super Admin')).toBe(false);
  });
});

describe('isRole', () => {
  it('accepts known roles only', () => {
    expect(isRole('Auditor')).toBe(true);
    expect(isRole('SUPER_ADMIN')).toBe(false);
    expect(isRole(1)).toBe(false);
  });
});

describe('passwordPolicyErrors', () => {
  it('accepts a compliant password', () => {
    expect(passwordPolicyErrors('Abcdefg1')).toEqual([]);
  });

  it('lists every unmet rule', () => {
    expect(passwordPolicyErrors('abc')).toEqual(['at least 8 characters', 'an uppercase letter', 'a number']);
    expect(passwordPolicyErrors('A1' + 'a'.repeat(127))).toEqual(['at most 128 characters']);
  });
});
