// Access-control policy for API routes. Pure functions only.
// The frontend keeps its own copy in lib/auth/policy.ts for UI gating and page guards (which
// add the page route rules); role ranks and the password policy must stay in step with it.
import type { Role } from '../../types.js';

// Lower number = more authority.
export const ROLE_RANK: Record<Role, number> = {
  'Super Admin': 0,
  'Org Admin': 1,
  'Branch Admin': 2,
  'Dept Admin': 3,
  'Dept Unit Head': 4,
  'Field Officer': 5,
  Auditor: 5,
  Volunteer: 6,
};

export const ADMIN_ROLES: Role[] = ['Super Admin', 'Org Admin'];
export const MANAGER_ROLES: Role[] = ['Super Admin', 'Org Admin', 'Branch Admin', 'Dept Admin', 'Dept Unit Head'];
export const FORM_AUTHOR_ROLES: Role[] = [...MANAGER_ROLES, 'Field Officer'];
export const SUBMISSION_READ_ROLES: Role[] = [...FORM_AUTHOR_ROLES, 'Auditor'];
export const EVENT_EDITOR_ROLES: Role[] = FORM_AUTHOR_ROLES;

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && value in ROLE_RANK;
}

export function hasRole(role: Role | undefined | null, allowed: readonly Role[]): boolean {
  return !!role && allowed.includes(role);
}

/** An actor may manage (edit, deactivate, delete, reset) a user strictly below their own rank. */
export function canManageUser(actor: Role, target: Role): boolean {
  if (actor === 'Super Admin') return true;
  return MANAGER_ROLES.includes(actor) && ROLE_RANK[actor] < ROLE_RANK[target];
}

/** An actor may grant a role strictly below their own rank (Super Admin may grant any role). */
export function canAssignRole(actor: Role, role: Role): boolean {
  return canManageUser(actor, role);
}

export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;

export function passwordPolicyErrors(password: string): string[] {
  const errors: string[] = [];
  if (password.length < PASSWORD_MIN_LENGTH) errors.push(`at least ${PASSWORD_MIN_LENGTH} characters`);
  if (password.length > PASSWORD_MAX_LENGTH) errors.push(`at most ${PASSWORD_MAX_LENGTH} characters`);
  if (!/[A-Z]/.test(password)) errors.push('an uppercase letter');
  if (!/[0-9]/.test(password)) errors.push('a number');
  return errors;
}
