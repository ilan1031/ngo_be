// Organization separation. Every account and every server record belongs to one organization;
// only the Super Admin sees across them.
import type { AuthUserRecord } from './auth/user-store.js';

/** Records and accounts saved before organizations existed belong to the first one. */
export const DEFAULT_ORG = 'org-1';

export const orgOf = (record: { organizationId?: string }) => record.organizationId || DEFAULT_ORG;

export const isSuperAdmin = (user: Pick<AuthUserRecord, 'role'>) => user.role === 'Super Admin';

/** True when the user may see or change something owned by that organization. */
export function canAccessOrg(user: Pick<AuthUserRecord, 'role' | 'organizationId'>, organizationId?: string): boolean {
  return isSuperAdmin(user) || orgOf(user) === (organizationId || DEFAULT_ORG);
}

/** When set, this address is the one and only Super Admin account. */
export const superAdminEmail = () => (process.env.SUPER_ADMIN_EMAIL || '').trim().toLowerCase() || null;

/** The account as the API treats it: with SUPER_ADMIN_EMAIL set, nobody else is ever Super Admin. */
export function withEffectiveRole<T extends Pick<AuthUserRecord, 'role' | 'email'>>(user: T): T {
  const only = superAdminEmail();
  return only && user.role === 'Super Admin' && user.email.toLowerCase() !== only ? { ...user, role: 'Org Admin' } : user;
}
