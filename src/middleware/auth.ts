// Authorization for API routes. Unlike the gate in api-gate.ts, this re-checks the credential
// store so deactivations, role changes and logouts take effect immediately.
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Role } from '../types.js';
import { SESSION_COOKIE, sessionCookieOptions, signSession, verifySession } from '../lib/auth/session.js';
import { findUserById, type AuthUserRecord } from '../lib/auth/user-store.js';
import { hasRole } from '../lib/auth/policy.js';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set by requireAuth. */
      user?: AuthUserRecord;
    }
  }
}

export function requireAuth(opts: { roles?: readonly Role[]; allowPasswordChangePending?: boolean } = {}): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    const session = await verifySession(req.cookies?.[SESSION_COOKIE]);
    const user = session ? await findUserById(session.sub) : undefined;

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
    next();
  };
}

export async function setSessionCookie(res: Response, user: AuthUserRecord) {
  const token = await signSession({
    sub: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    mcp: user.mustChangePassword,
    sv: user.sessionVersion,
  });
  res.cookie(SESSION_COOKIE, token, sessionCookieOptions);
}

export function clearSessionCookie(res: Response) {
  const { maxAge: _maxAge, ...options } = sessionCookieOptions;
  res.clearCookie(SESSION_COOKIE, options);
}
