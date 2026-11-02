import { Router, type Request, type Response } from 'express';
import { ADMIN_ROLES } from '../lib/auth/policy.js';
import { requireAuth } from '../middleware/auth.js';

export const orgRouter = Router();

// Organization limits set by Super Admin. Values are placeholders until a database is wired in.
orgRouter.get('/limits', requireAuth({ roles: ADMIN_ROLES }), (req: Request, res: Response) => {
  const user = req.user!;
  const requested = typeof req.query.orgId === 'string' ? req.query.orgId : '';
  const ownOrg = user.organizationId || 'org-1';
  // Only Super Admin may read another organization's limits.
  if (requested && requested !== ownOrg && user.role !== 'Super Admin') {
    res.status(403).json({ error: 'You can only view your own organization.' });
    return;
  }
  const orgId = requested || ownOrg;

  const limits = {
    orgId,
    max_branches: 5,
    max_departments: 10,
    max_units: 25,
    max_users: 50,
    max_volunteers: 200,
    max_institutions: 15,
  };
  const usage = { branches: 2, departments: 2, units: 2, users: 6, volunteers: 8, institutions: 2 };

  res.json({
    limits,
    usage,
    available: {
      branches: limits.max_branches - usage.branches,
      departments: limits.max_departments - usage.departments,
      units: limits.max_units - usage.units,
      users: limits.max_users - usage.users,
      volunteers: limits.max_volunteers - usage.volunteers,
      institutions: limits.max_institutions - usage.institutions,
    },
  });
});

// Returns the row-level data filter for the signed-in user. Role and hierarchy IDs come
// from the server-side account, never from client-supplied headers.
orgRouter.get('/scope', requireAuth(), (req: Request, res: Response) => {
  const { role, organizationId, branchId, departmentId, unitId } = req.user!;

  const ids = { org_id: organizationId, branch_id: branchId, dept_id: departmentId, dept_unit_id: unitId };
  // Hierarchy keys each role is scoped by. Field staff, auditors and volunteers get the most
  // restrictive scope available, but must at least belong to an organisation.
  const REQUIRED: Record<string, (keyof typeof ids)[]> = {
    'Org Admin': ['org_id'],
    'Branch Admin': ['org_id', 'branch_id'],
    'Dept Admin': ['org_id', 'branch_id', 'dept_id'],
    'Dept Unit Head': ['org_id', 'branch_id', 'dept_id', 'dept_unit_id'],
  };

  const filter: Record<string, string> = {};
  if (role !== 'Super Admin') {
    const required = REQUIRED[role] ?? ['org_id'];
    const keys = REQUIRED[role] ?? (Object.keys(ids) as (keyof typeof ids)[]);
    // Fail closed: an empty filter means "everything", so never return one for a scoped role.
    if (required.some((k) => !ids[k])) {
      res.status(403).json({ error: 'Your account is not assigned to an organisation scope.' });
      return;
    }
    for (const k of keys) if (ids[k]) filter[k] = ids[k]!;
  }

  res.json({
    role,
    dbQueryFilter: filter,
    context: { orgId: organizationId, branchId, deptId: departmentId, deptUnitId: unitId },
  });
});
