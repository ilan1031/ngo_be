// Authorization for API routes. Unlike the gate in api-gate.ts, this re-checks the credential
// store so deactivations, role changes and logouts take effect immediately.
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Role } from '../types.js';
import { SESSION_COOKIE, sessionCookieOptions, signSession, verifySession } from '../lib/auth/session.js';
import { findUserById, type AuthUserRecord } from '../lib/auth/user-store.js';
import { hasRole } from '../lib/auth/policy.js';
import { canAccessOrg, DEFAULT_ORG, withEffectiveRole } from '../lib/tenancy.js';
import { permissionsFor } from '../lib/access.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set by requireAuth. */
      user?: AuthUserRecord;
      /** Set by requireAuth: what this account may open and do. */
      permissions?: ReadonlySet<string>;
    }
  }
}

export function requireAuth(opts: { roles?: readonly Role[]; permission?: string; allowPasswordChangePending?: boolean } = {}): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    const session = await verifySession(req.cookies?.[SESSION_COOKIE]);
    const stored = session ? await findUserById(session.sub) : undefined;
    const user = stored && withEffectiveRole(stored);

    if (!session || !user || user.sessionVersion !== session.sv || user.status !== 'Active') {
      if (session) clearSessionCookie(res);
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (user.mustChangePassword && !opts.allowPasswordChangePending) {
      res.status(403).json({ error: 'Password change required.' });
      return;
    }
    if (opts.roles && !hasRole(user.role, opts.roles)) {
      res.status(403).json({ error: 'You do not have permission to perform this action.' });
      return;
    }
    req.user = user;
    req.permissions = new Set(await permissionsFor(user));
    if (opts.permission && !req.permissions.has(opts.permission)) {
      res.status(403).json({ error: 'You do not have permission to perform this action.' });
      return;
    }
    next();
  };
}

/** Passes when the signed-in account holds any of these. Use after requireAuth. */
export const requirePermission =
  (...anyOf: string[]): RequestHandler =>
  (req, res, next) => {
    if (!anyOf.some((key) => req.permissions?.has(key))) {
      res.status(403).json({ error: 'You do not have permission to perform this action.' });
      return;
    }
    next();
  };

/** For data that predates organizations (it belongs to the first one). Use after requireAuth. */
export const defaultOrgOnly: RequestHandler = (req, res, next) => {
  if (!canAccessOrg(req.user!, DEFAULT_ORG)) {
    res.status(403).json({ error: 'This data belongs to another organization.' });
    return;
  }
  next();
};

export async function setSessionCookie(res: Response, account: AuthUserRecord) {
  const user = withEffectiveRole(account);
  const token = await signSession({
    sub: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    mcp: user.mustChangePassword,
    sv: user.sessionVersion,
    // The Super Admin has everything, so listing it would only bloat the cookie.
    perms: user.role === 'Super Admin' ? undefined : await permissionsFor(user),
  });
  res.cookie(SESSION_COOKIE, token, sessionCookieOptions);
}

export function clearSessionCookie(res: Response) {
  const { maxAge: _maxAge, ...options } = sessionCookieOptions;
  res.clearCookie(SESSION_COOKIE, options);
}
