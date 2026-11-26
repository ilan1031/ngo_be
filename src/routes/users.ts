import { Router, type Request, type Response } from 'express';
import { generateTempPassword, hashPassword, TEMP_PASSWORD_TTL_MS } from '../lib/auth/password.js';
import { createUser, deleteUserRecord, findUserById, readAccounts, toPublicUser, updateUserRecord, type AuthUserRecord } from '../lib/auth/user-store.js';
import { canAccessOrg, isSuperAdmin, orgOf, superAdminEmail, withEffectiveRole } from '../lib/tenancy.js';
import { canAssignRole, canManageUser, isRole } from '../lib/auth/policy.js';
import { isEmail, optionalString } from '../lib/http.js';
import { bumpRevision } from '../lib/workspace.js';
import { requireAuth } from '../middleware/auth.js';
import { jsonBody } from '../middleware/json-body.js';

export const usersRouter = Router();

const ONE_SUPER_ADMIN = 'There is only one Super Admin account.';
/** With SUPER_ADMIN_EMAIL set, only that address may hold the Super Admin role. */
const mayBeSuperAdmin = (email: string) => !superAdminEmail() || email.trim().toLowerCase() === superAdminEmail();

/** The target account, or undefined when it does not exist or belongs to another organization. */
async function visibleUser(actor: AuthUserRecord, id: string) {
  const target = await findUserById(id);
  return target && (target.id === actor.id || canAccessOrg(actor, orgOf(target))) ? target : undefined;
}

// The accounts a manager can see: their own organization's. The Super Admin sees every one.
usersRouter.get('/', requireAuth({ permission: 'people.view' }), async (req: Request, res: Response) => {
  const actor = req.user!;
  const wanted = typeof req.query.org === 'string' ? req.query.org : '';
  const users = (await readAccounts())
    .filter((u) => canAccessOrg(actor, orgOf(u)) && (!wanted || orgOf(u) === wanted))
    .map((u) => ({ ...toPublicUser(withEffectiveRole(u)), organizationId: orgOf(u) }));
  res.json({ users });
});

// Provision a login for a new user. Returns the temporary password exactly once.
usersRouter.post('/', requireAuth({ permission: 'people.create' }), jsonBody(8192), async (req: Request, res: Response) => {
  const actor = req.user!;
  const { email, name, role } = req.body;

  if (!isEmail(email)) {
    res.status(400).json({ error: 'A valid email address is required.' });
    return;
  }
  const cleanName = optionalString(name, 100);
  if (!cleanName) {
    res.status(400).json({ error: 'Name is required (max 100 characters).' });
    return;
  }
  if (!isRole(role)) {
    res.status(400).json({ error: 'Invalid role.' });
    return;
  }
  if (!canAssignRole(actor.role, role)) {
    res.status(403).json({ error: `A ${actor.role} cannot create ${role} accounts.` });
    return;
  }
  if (role === 'Super Admin' && !mayBeSuperAdmin(email)) {
    res.status(403).json({ error: ONE_SUPER_ADMIN });
    return;
  }
  const requestedOrg = optionalString(req.body.organizationId, 100);
  if (requestedOrg && !canAccessOrg(actor, requestedOrg)) {
    res.status(403).json({ error: 'You can only add people to your own organization.' });
    return;
  }

  const tempPassword = generateTempPassword();
  const expiresAt = new Date(Date.now() + TEMP_PASSWORD_TTL_MS).toISOString();
  const record = await createUser({
    email: email.trim(),
    name: cleanName,
    role,
    passwordHash: await hashPassword(tempPassword),
    tempPasswordExpiresAt: expiresAt,
    organizationId: requestedOrg ?? orgOf(actor),
    branchId: optionalString(req.body.branchId, 100),
    departmentId: optionalString(req.body.departmentId, 100),
    unitId: optionalString(req.body.unitId, 100),
  });

  await bumpRevision();
  res.status(201).json({ user: toPublicUser(record), tempPassword, expiresAt });
});

// Update a user's name, email, role or status.
// Users may rename themselves; everything else requires outranking the target.
usersRouter.patch('/:id', requireAuth(), jsonBody(8192), async (req: Request<{ id: string }>, res: Response) => {
  const actor = req.user!;
  const { id } = req.params;

  const target = await visibleUser(actor, id);
  if (!target) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }

  const { name, email, role, status, organizationId } = req.body;

  const isSelf = target.id === actor.id;
  const privileged = email !== undefined || role !== undefined || status !== undefined || organizationId !== undefined;
  if (isSelf ? privileged : !req.permissions!.has('people.edit') || !canManageUser(actor.role, target.role)) {
    res.status(403).json({ error: 'You do not have permission to change this user.' });
    return;
  }

  const updates: Partial<AuthUserRecord> = {};
  if (name !== undefined) {
    const clean = optionalString(name, 100);
    if (!clean) {
      res.status(400).json({ error: 'Invalid name.' });
      return;
    }
    updates.name = clean;
  }
  if (email !== undefined) {
    if (!isEmail(email)) {
      res.status(400).json({ error: 'Invalid email.' });
      return;
    }
    updates.email = email.trim();
  }
  if (role !== undefined) {
    if (!isRole(role) || !canAssignRole(actor.role, role)) {
      res.status(403).json({ error: 'You cannot assign this role.' });
      return;
    }
    updates.role = role;
  }
  if (status !== undefined) {
    if (status !== 'Active' && status !== 'Inactive') {
      res.status(400).json({ error: 'Invalid status.' });
      return;
    }
    updates.status = status;
  }

  if (organizationId !== undefined) {
    const next = optionalString(organizationId, 100);
    if (!isSuperAdmin(actor) || !next) {
      res.status(403).json({ error: 'Only the Super Admin can move people between organizations.' });
      return;
    }
    updates.organizationId = next;
  }
  if ((updates.role ?? target.role) === 'Super Admin' && (updates.role || updates.email) && !mayBeSuperAdmin(updates.email ?? target.email)) {
    res.status(403).json({ error: ONE_SUPER_ADMIN });
    return;
  }

  // Role, status, organization and email changes invalidate existing sessions so they take effect at once.
  const updated = await updateUserRecord(id, updates, { revokeSessions: privileged });
  await bumpRevision();
  res.json({ user: toPublicUser(updated) });
});

usersRouter.delete('/:id', requireAuth(), async (req: Request<{ id: string }>, res: Response) => {
  const actor = req.user!;
  const { id } = req.params;

  const target = await visibleUser(actor, id);
  if (!target) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }
  if (target.id === actor.id || !req.permissions!.has('people.delete') || !canManageUser(actor.role, target.role)) {
    res.status(403).json({ error: 'You do not have permission to delete this user.' });
    return;
  }

  await deleteUserRecord(id);
  await bumpRevision();
  res.json({ success: true });
});

// Issue a new 10-hour temporary password. Existing sessions for the user are revoked.
usersRouter.post('/:id/temp-password', requireAuth(), async (req: Request<{ id: string }>, res: Response) => {
  const actor = req.user!;
  const { id } = req.params;

  const target = await visibleUser(actor, id);
  if (!target) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }
  if (target.id === actor.id || !req.permissions!.has('people.edit') || !canManageUser(actor.role, target.role)) {
    res.status(403).json({ error: 'You do not have permission to reset this user.' });
    return;
  }

  const tempPassword = generateTempPassword();
  const expiresAt = new Date(Date.now() + TEMP_PASSWORD_TTL_MS).toISOString();
  await updateUserRecord(
    id,
    { passwordHash: await hashPassword(tempPassword), mustChangePassword: true, tempPasswordExpiresAt: expiresAt },
    { revokeSessions: true }
  );
  res.json({ tempPassword, expiresAt });
});
