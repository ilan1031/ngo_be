// Who may open which page and do what. The Super Admin decides for everyone. Someone given the
// "Roles & permissions" page decides for lower ranks in their own organization, and can only
// hand out what they hold themselves.
import { Router, type Request, type Response } from 'express';
import { canAssignRole, canManageUser, isRole } from '../lib/auth/policy.js';
import { cleanPermissions, ROLE_DEFAULTS } from '../lib/auth/permissions.js';
import { findUserById, readAccounts } from '../lib/auth/user-store.js';
import { listPolicies, savePolicy } from '../lib/access.js';
import { optionalString } from '../lib/http.js';
import { canAccessOrg, isSuperAdmin, orgOf, withEffectiveRole } from '../lib/tenancy.js';
import { bumpRevision } from '../lib/workspace.js';
import { requireAuth } from '../middleware/auth.js';
import { jsonBody } from '../middleware/json-body.js';

export const accessRouter = Router();

accessRouter.get('/', requireAuth({ permission: 'access.view' }), async (req: Request, res: Response) => {
  const actor = req.user!;
  const organizationId = optionalString(req.query.organizationId, 100) ?? orgOf(actor);
  if (!canAccessOrg(actor, organizationId)) {
    res.status(403).json({ error: 'You can only manage your own organization.' });
    return;
  }
  const policies = await listPolicies(organizationId);
  const members = (await readAccounts()).map(withEffectiveRole).filter((u) => orgOf(u) === organizationId);
  res.json({
    organizationId,
    roles: Object.fromEntries(
      Object.entries(ROLE_DEFAULTS).map(([role, defaults]) => {
        const saved = policies.find((p) => p.role === role);
        return [role, { permissions: saved?.permissions ?? defaults, custom: !!saved }];
      })
    ),
    people: members.map((u) => {
      const saved = policies.find((p) => p.userId === u.id);
      return { id: u.id, name: u.name, email: u.email, role: u.role, permissions: saved?.permissions ?? null };
    }),
  });
});

/** What the actor is allowed to save: their own grants within the request, the rest left as it was. */
function limited(req: Request, requested: string[], current: readonly string[]) {
  if (isSuperAdmin(req.user!)) return requested;
  const own = req.permissions!;
  return cleanPermissions([...requested.filter((p) => own.has(p)), ...current.filter((p) => !own.has(p))]);
}

/** Setting a first custom choice, changing it and removing it are separate permissions. */
function mayChange(req: Request, res: Response, permissions: unknown, existing: boolean) {
  const needed = permissions === null ? 'access.delete' : existing ? 'access.edit' : 'access.create';
  if (req.permissions!.has(needed)) return true;
  res.status(403).json({ error: 'You do not have permission to do this.' });
  return false;
}

accessRouter.put('/role', requireAuth({ permission: 'access.view' }), jsonBody(16 * 1024), async (req: Request, res: Response) => {
  const actor = req.user!;
  const { role, permissions } = req.body as { role?: unknown; permissions?: unknown };
  const organizationId = optionalString(req.body.organizationId, 100) ?? orgOf(actor);
  if (!isRole(role) || role === 'Super Admin') {
    res.status(400).json({ error: 'Choose a role other than Super Admin, which always has everything.' });
    return;
  }
  if (permissions !== null && !Array.isArray(permissions)) {
    res.status(400).json({ error: 'permissions must be a list, or null for the default.' });
    return;
  }
  if (!canAccessOrg(actor, organizationId) || !canAssignRole(actor.role, role)) {
    res.status(403).json({ error: 'You cannot change what this role may do.' });
    return;
  }
  const saved = (await listPolicies(organizationId)).find((p) => p.role === role);
  if (!mayChange(req, res, permissions, !!saved)) return;
  const current = saved?.permissions ?? ROLE_DEFAULTS[role];
  // Going back to the default is itself a grant, so it is limited the same way.
  const next = permissions === null && isSuperAdmin(actor) ? null : limited(req, cleanPermissions(permissions ?? ROLE_DEFAULTS[role]), current);
  await savePolicy({ organizationId, role }, next, actor.name);
  await bumpRevision();
  res.json({ role, organizationId, permissions: next ?? ROLE_DEFAULTS[role], custom: next !== null });
});

accessRouter.put('/user', requireAuth({ permission: 'access.view' }), jsonBody(16 * 1024), async (req: Request, res: Response) => {
  const actor = req.user!;
  const { permissions } = req.body as { permissions?: unknown };
  const userId = optionalString(req.body.userId, 100);
  const stored = userId ? await findUserById(userId) : undefined;
  const target = stored && withEffectiveRole(stored);
  if (!target || !canAccessOrg(actor, orgOf(target))) {
    res.status(404).json({ error: 'User not found.' });
    return;
  }
  if (permissions !== null && !Array.isArray(permissions)) {
    res.status(400).json({ error: "permissions must be a list, or null to follow the role." });
    return;
  }
  if (target.id === actor.id || target.role === 'Super Admin' || !canManageUser(actor.role, target.role)) {
    res.status(403).json({ error: "You cannot change this person's access." });
    return;
  }
  const policies = await listPolicies(orgOf(target));
  if (!mayChange(req, res, permissions, policies.some((p) => p.userId === target.id))) return;
  const current =
    policies.find((p) => p.userId === target.id)?.permissions ?? policies.find((p) => p.role === target.role)?.permissions ?? ROLE_DEFAULTS[target.role];
  const next = permissions === null ? null : limited(req, cleanPermissions(permissions), current);
  if (permissions === null && !isSuperAdmin(actor) && current.some((p) => !req.permissions!.has(p))) {
    res.status(403).json({ error: 'Only the Super Admin can reset this person: they hold access you do not have.' });
    return;
  }
  await savePolicy({ organizationId: orgOf(target), userId: target.id }, next, actor.name);
  await bumpRevision();
  res.json({ userId: target.id, permissions: next });
});
