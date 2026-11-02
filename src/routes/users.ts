import { Router, type Request, type Response } from 'express';
import { generateTempPassword, hashPassword, TEMP_PASSWORD_TTL_MS } from '../lib/auth/password.js';
import { createUser, deleteUserRecord, findUserById, toPublicUser, updateUserRecord, type AuthUserRecord } from '../lib/auth/user-store.js';
import { canAssignRole, canManageUser, isRole, MANAGER_ROLES } from '../lib/auth/policy.js';
import { isEmail, optionalString } from '../lib/http.js';
import { requireAuth } from '../middleware/auth.js';
import { jsonBody } from '../middleware/json-body.js';

export const usersRouter = Router();

// Provision a login for a new user. Returns the temporary password exactly once.
usersRouter.post('/', requireAuth({ roles: MANAGER_ROLES }), jsonBody(8192), async (req: Request, res: Response) => {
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

  const tempPassword = generateTempPassword();
  const expiresAt = new Date(Date.now() + TEMP_PASSWORD_TTL_MS).toISOString();
  const record = await createUser({
    email: email.trim(),
    name: cleanName,
    role,
    passwordHash: await hashPassword(tempPassword),
    tempPasswordExpiresAt: expiresAt,
    organizationId: optionalString(req.body.organizationId, 100),
    branchId: optionalString(req.body.branchId, 100),
    departmentId: optionalString(req.body.departmentId, 100),
    unitId: optionalString(req.body.unitId, 100),
  });

  res.status(201).json({ user: toPublicUser(record), tempPassword, expiresAt });
});

// Update a user's name, email, role or status.
// Users may rename themselves; everything else requires outranking the target.
usersRouter.patch('/:id', requireAuth(), jsonBody(8192), async (req: Request<{ id: string }>, res: Response) => {
  const actor = req.user!;
  const { id } = req.params;

  const target = await findUserById(id);
  if (!target) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }

  const { name, email, role, status } = req.body;

  const isSelf = target.id === actor.id;
  const privileged = email !== undefined || role !== undefined || status !== undefined;
  if (isSelf ? privileged : !canManageUser(actor.role, target.role)) {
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

  // Role, status and email changes invalidate existing sessions so they take effect at once.
  const updated = await updateUserRecord(id, updates, { revokeSessions: privileged });
  res.json({ user: toPublicUser(updated) });
});

usersRouter.delete('/:id', requireAuth(), async (req: Request<{ id: string }>, res: Response) => {
  const actor = req.user!;
  const { id } = req.params;

  const target = await findUserById(id);
  if (!target) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }
  if (target.id === actor.id || !canManageUser(actor.role, target.role)) {
    res.status(403).json({ error: 'You do not have permission to delete this user.' });
    return;
  }

  await deleteUserRecord(id);
  res.json({ success: true });
});

// Issue a new 10-hour temporary password. Existing sessions for the user are revoked.
usersRouter.post('/:id/temp-password', requireAuth(), async (req: Request<{ id: string }>, res: Response) => {
  const actor = req.user!;
  const { id } = req.params;

  const target = await findUserById(id);
  if (!target) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }
  if (target.id === actor.id || !canManageUser(actor.role, target.role)) {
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
