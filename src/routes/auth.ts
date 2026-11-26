import { Router, type Request, type Response } from 'express';
import { findUserByEmail, findUserById, toPublicUser, updateUserRecord, type AuthUserRecord } from '../lib/auth/user-store.js';
import { permissionsFor } from '../lib/access.js';
import { withEffectiveRole } from '../lib/tenancy.js';
import { getDummyHash, hashPassword, verifyPassword } from '../lib/auth/password.js';
import { passwordPolicyErrors } from '../lib/auth/policy.js';
import { SESSION_COOKIE, verifySession } from '../lib/auth/session.js';
import { clientIp, isEmail } from '../lib/http.js';
import { rateLimit, resetRateLimit } from '../lib/rate-limit.js';
import { clearSessionCookie, requireAuth, setSessionCookie } from '../middleware/auth.js';
import { jsonBody } from '../middleware/json-body.js';

const INVALID = { error: 'Invalid email or password.' };

/** The signed-in person as the browser needs them: effective role and permissions included. */
async function signedIn(account: AuthUserRecord) {
  const user = withEffectiveRole(account);
  return { ...toPublicUser(user), permissions: await permissionsFor(user) };
}

export const authRouter = Router();

authRouter.post('/login', jsonBody(4096), async (req: Request, res: Response) => {
  const { email, password } = req.body as { email?: unknown; password?: unknown };

  if (!isEmail(email) || typeof password !== 'string' || !password || password.length > 256) {
    res.status(401).json(INVALID);
    return;
  }

  // The account limit is keyed on the email alone: X-Forwarded-For is client-controlled unless a
  // trusted proxy overwrites it, so an IP-scoped account key could be reset by rotating that header.
  const ip = clientIp(req);
  const accountKey = `login:${email.toLowerCase()}`;
  const ipLimit = rateLimit(`login-ip:${ip}`, 50, 15 * 60 * 1000);
  const accountLimit = rateLimit(accountKey, 5, 15 * 60 * 1000);
  if (!ipLimit.allowed || !accountLimit.allowed) {
    const retry = Math.max(ipLimit.retryAfterSeconds, accountLimit.retryAfterSeconds);
    res.set('Retry-After', String(retry)).status(429).json({ error: 'Too many sign-in attempts. Please wait and try again.' });
    return;
  }

  const user = await findUserByEmail(email);
  // Always run a hash comparison so response timing does not reveal whether the email exists.
  const valid = await verifyPassword(password, user?.passwordHash ?? (await getDummyHash()));
  if (!user || !valid) {
    res.status(401).json(INVALID);
    return;
  }

  // Account state is only revealed after the correct password has been supplied.
  if (user.status !== 'Active') {
    res.status(403).json({ error: 'This account has been deactivated. Contact your administrator.', code: 'ACCOUNT_DISABLED' });
    return;
  }
  if (user.mustChangePassword && user.tempPasswordExpiresAt && Date.now() > Date.parse(user.tempPasswordExpiresAt)) {
    res.status(401).json({ error: 'Your temporary password has expired (10-hour limit). Ask your administrator to issue a new one.', code: 'TEMP_EXPIRED' });
    return;
  }

  resetRateLimit(accountKey);
  await setSessionCookie(res, user);
  res.json({ user: await signedIn(user), mustChangePassword: user.mustChangePassword });
});

authRouter.post('/logout', async (req: Request, res: Response) => {
  const session = await verifySession(req.cookies?.[SESSION_COOKIE]);
  // Revoke server-side so a copied token stops working too, not just this browser's cookie.
  if (session && (await findUserById(session.sub))?.sessionVersion === session.sv) {
    await updateUserRecord(session.sub, {}, { revokeSessions: true });
  }
  clearSessionCookie(res);
  res.json({ success: true });
});

// Returns the signed-in user and re-issues the cookie so role/name changes reach the frontend's page guards.
authRouter.get('/me', requireAuth({ allowPasswordChangePending: true }), async (req: Request, res: Response) => {
  const user = req.user!;
  await setSessionCookie(res, user);
  res.json({ user: await signedIn(user), mustChangePassword: user.mustChangePassword });
});

authRouter.post(
  '/change-password',
  requireAuth({ allowPasswordChangePending: true }),
  (req: Request, res: Response, next) => {
    const limit = rateLimit(`change-password:${req.user!.id}`, 5, 15 * 60 * 1000);
    if (!limit.allowed) {
      res.status(429).json({ error: 'Too many attempts. Please wait and try again.' });
      return;
    }
    next();
  },
  jsonBody(4096),
  async (req: Request, res: Response) => {
    const user = req.user!;
    const { currentPassword, newPassword } = req.body as { currentPassword?: unknown; newPassword?: unknown };

    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
      res.status(400).json({ error: 'Current and new password are required.' });
      return;
    }
    if (!(await verifyPassword(currentPassword, user.passwordHash))) {
      res.status(400).json({ error: 'Current password is incorrect.' });
      return;
    }
    const policyErrors = passwordPolicyErrors(newPassword);
    if (policyErrors.length) {
      res.status(400).json({ error: `New password must contain ${policyErrors.join(', ')}.` });
      return;
    }
    if (newPassword === currentPassword) {
      res.status(400).json({ error: 'New password must be different from the current password.' });
      return;
    }

    // Revoke every other session, then issue a fresh one for this browser.
    const updated = await updateUserRecord(
      user.id,
      { passwordHash: await hashPassword(newPassword), mustChangePassword: false, tempPasswordExpiresAt: null },
      { revokeSessions: true }
    );
    await setSessionCookie(res, updated);
    res.json({ success: true, user: await signedIn(updated) });
  }
);
