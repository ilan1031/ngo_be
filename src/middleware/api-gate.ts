// Runs before every /api route: rejects cross-origin writes, and denies by default so a route
// that forgets requireAuth is still not public. Routes re-check the account in requireAuth.
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { SESSION_COOKIE, verifySession } from '../lib/auth/session.js';

// APIs that do their own authentication (credentials or bearer token).
const PUBLIC_API_PATHS = ['/api/v1/auth/login', '/api/v1/auth/logout', '/api/cron/offload', '/api/cron/reminders'];
// Read-only endpoints for people without an account, such as an attendee opening their ticket.
const PUBLIC_READ_PREFIX = '/api/public/';
// Public writes: registering, donating and the attendee app (each route rate-limits and validates).
const PUBLIC_WRITE_PREFIXES = ['/api/public/events/', '/api/public/attendee/', '/api/public/forms/', '/api/public/signup'];
// APIs still reachable while a password change is pending.
const PASSWORD_CHANGE_APIS = ['/api/v1/auth/me', '/api/v1/auth/change-password', '/api/v1/auth/logout'];

// Origin of an Origin header, or null for opaque ("null") or malformed values, which are rejected.
function parseOrigin(origin: string): string | null {
  try {
    return new URL(origin).origin;
  } catch {
    return null;
  }
}

/**
 * Browser origins allowed to write. An explicit list, not the Host header: requests arrive through
 * the frontend's proxy, so Host names this server and X-Forwarded-Host is client-controlled.
 */
export function allowedOriginsFromEnv(): Set<string> {
  const configured = (process.env.ALLOWED_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean);
  if (configured.length === 0 && process.env.NODE_ENV === 'production') {
    throw new Error('ALLOWED_ORIGINS must list the frontend origin(s).');
  }
  const origins = configured.length > 0 ? configured : ['http://localhost:3000'];
  return new Set(origins.map((o) => {
    const parsed = parseOrigin(o);
    if (!parsed) throw new Error(`ALLOWED_ORIGINS contains an invalid origin: ${o}`);
    return parsed;
  }));
}

export function apiGate(allowedOrigins: Set<string>): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    const pathname = req.originalUrl.split('?')[0];

    // CSRF defence in depth (cookies are SameSite=Lax): reject cross-origin state-changing API calls.
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const origin = req.get('origin');
      if (origin && !allowedOrigins.has(parseOrigin(origin) ?? '')) {
        res.status(403).json({ error: 'Cross-origin request rejected.' });
        return;
      }
    }

    const publicRead = pathname.startsWith(PUBLIC_READ_PREFIX) && ['GET', 'HEAD'].includes(req.method);
    const publicWrite = req.method === 'POST' && PUBLIC_WRITE_PREFIXES.some((p) => pathname.startsWith(p));
    if (PUBLIC_API_PATHS.includes(pathname) || publicRead || publicWrite) {
      next();
      return;
    }

    const session = await verifySession(req.cookies?.[SESSION_COOKIE]);
    if (!session) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (session.mcp && !PASSWORD_CHANGE_APIS.includes(pathname)) {
      res.status(403).json({ error: 'Password change required.' });
      return;
    }
    next();
  };
}
