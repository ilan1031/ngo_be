// Stored permission choices: per organization role, and per person. A person's own choice beats
// their role's, which beats the built-in default. The Super Admin always has everything.
import type { Role } from '../types.js';
import type { AuthUserRecord } from './auth/user-store.js';
import { ALL_PERMISSIONS, cleanPermissions, ROLE_DEFAULTS } from './auth/permissions.js';
import { isMissingTable, list, mutate, now, type BaseRecord } from './records.js';
import { orgOf } from './tenancy.js';

export interface PolicyRecord extends BaseRecord {
  organizationId: string;
  /** Set for a role choice. */
  role?: Role;
  /** Set for a person's choice. */
  userId?: string;
  permissions: string[];
  updatedBy: string;
  /** Which permission catalogue the choice was made with; unset means the first one. */
  catalogue?: number;
}

const CATALOGUE = 2;

/**
 * A choice saved before every page had add, edit, delete and card switches keeps what it allowed
 * then, so nobody silently loses access.
 */
export function upgradePermissions(saved: readonly string[]): string[] {
  const has = new Set(saved);
  const add = (when: boolean, keys: string[]) => {
    if (when) for (const key of keys) has.add(key);
  };
  const actions = ['create', 'edit', 'delete'];
  // Everyone with the dashboard saw all its cards and managed tasks.
  add(has.has('dashboard.view'), [...actions.map((a) => `dashboard.${a}`), ...ALL_PERMISSIONS.filter((k) => k.startsWith('dashboard.card.'))]);
  for (const a of actions) add(has.has('calendar.view') && has.has(`events.${a}`), [`calendar.${a}`]);
  add(has.has('checkin.view'), actions.map((a) => `checkin.${a}`));
  add(has.has('approvals.edit'), ['approvals.create']);
  add(has.has('admin.edit'), ['admin.create', 'admin.delete']);
  for (const page of ['access', 'dropdowns', 'integrations']) add(has.has(`${page}.edit`), [`${page}.create`, `${page}.delete`]);
  return cleanPermissions([...has]);
}

const COLLECTION = 'access_policy';
const roleKey = (organizationId: string, role: Role) => `role:${organizationId}:${role}`;
const userKey = (userId: string) => `user:${userId}`;

export async function listPolicies(organizationId?: string): Promise<PolicyRecord[]> {
  try {
    const saved = await list<PolicyRecord>(COLLECTION, organizationId ? (r) => r.organizationId === organizationId : undefined);
    return saved.map((p) => (p.catalogue === CATALOGUE ? p : { ...p, permissions: upgradePermissions(p.permissions) }));
  } catch (err) {
    // A database without the table cannot hold any choices, so the defaults apply. Every other
    // failure is passed on: guessing could give back access that was taken away.
    if (isMissingTable(err)) return [];
    throw err;
  }
}

type Subject = Pick<AuthUserRecord, 'id' | 'role' | 'organizationId'>;

export function resolvePermissions(user: Subject, policies: PolicyRecord[]): string[] {
  if (user.role === 'Super Admin') return [...ALL_PERMISSIONS];
  const org = orgOf(user);
  const own = policies.find((p) => p.id === userKey(user.id));
  if (own && own.organizationId === org) return own.permissions;
  return policies.find((p) => p.id === roleKey(org, user.role))?.permissions ?? [...ROLE_DEFAULTS[user.role]];
}

export const permissionsFor = async (user: Subject) =>
  user.role === 'Super Admin' ? [...ALL_PERMISSIONS] : resolvePermissions(user, await listPolicies(orgOf(user)));

/** Saves a choice, or removes it (back to the default) when permissions is null. */
export function savePolicy(
  target: { organizationId: string; role?: Role; userId?: string },
  permissions: string[] | null,
  by: string
): Promise<void> {
  const id = target.userId ? userKey(target.userId) : roleKey(target.organizationId, target.role!);
  return mutate<PolicyRecord, void>(COLLECTION, (records) => {
    const index = records.findIndex((r) => r.id === id);
    if (permissions === null) {
      if (index >= 0) records.splice(index, 1);
      return;
    }
    const at = now();
    const next: PolicyRecord = { id, ...target, permissions, catalogue: CATALOGUE, updatedBy: by, createdAt: records[index]?.createdAt ?? at, updatedAt: at };
    if (index >= 0) records[index] = next;
    else records.push(next);
  });
}
