// Signed session tokens (HMAC-SHA256 via Web Crypto). Format: base64url(payload).base64url(sig)
// The frontend's lib/auth/session.ts verifies these tokens to guard its pages, so the format,
// cookie name and AUTH_SECRET must match on both sides.
import type { Role } from '../../types.js';
import { isRole } from './policy.js';

export const SESSION_COOKIE = 'ngo_session';
export const SESSION_TTL_SECONDS = 8 * 60 * 60;

export interface SessionPayload {
  sub: string; // user id
  email: string;
  name: string;
  role: Role;
  mcp: boolean; // must change password before using the app
  sv: number; // session version; bumped server-side to revoke existing sessions
  /** Pages, actions and tabs allowed, for the frontend's page guards. Absent for the Super Admin. */
  perms?: string[];
  iat: number;
  exp: number;
}

// Development-only fallback so `npm run dev` works without configuration.
// Production refuses to start without a real AUTH_SECRET.
const DEV_ONLY_SECRET = 'dev-only-insecure-secret-change-me-0123456789abcdef';
let warned = false;

export function getSecret(): string {
  const secret = process.env.AUTH_SECRET;
  if (secret && secret.length >= 32) return secret;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('AUTH_SECRET must be set to a random string of at least 32 characters.');
  }
  if (!warned) {
    warned = true;
    console.warn('[auth] AUTH_SECRET not set; using an insecure development secret.');
  }
  return DEV_ONLY_SECRET;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value: string): Uint8Array {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

let keyPromise: Promise<CryptoKey> | null = null;
function getKey(): Promise<CryptoKey> {
  if (!keyPromise) {
    keyPromise = crypto.subtle.importKey(
      'raw',
      encoder.encode(getSecret()),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign', 'verify']
    );
  }
  return keyPromise;
}

export async function signSession(
  data: Omit<SessionPayload, 'iat' | 'exp'>,
  ttlSeconds = SESSION_TTL_SECONDS
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: SessionPayload = { ...data, iat: now, exp: now + ttlSeconds };
  const body = toBase64Url(encoder.encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', await getKey(), encoder.encode(body)));
  return `${body}.${toBase64Url(sig)}`;
}

export async function verifySession(token: string | undefined | null): Promise<SessionPayload | null> {
  if (!token || token.length > 4096) return null;
  const [body, sig, extra] = token.split('.');
  if (!body || !sig || extra !== undefined) return null;
  try {
    const valid = await crypto.subtle.verify('HMAC', await getKey(), fromBase64Url(sig) as BufferSource, encoder.encode(body));
    if (!valid) return null;
    const payload = JSON.parse(decoder.decode(fromBase64Url(body))) as SessionPayload;
    if (typeof payload.sub !== 'string' || !isRole(payload.role) || typeof payload.exp !== 'number') return null;
    if (payload.exp <= Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

// Express takes maxAge in milliseconds.
export const sessionCookieOptions = {
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: process.env.NODE_ENV === 'production',
  path: '/',
  maxAge: SESSION_TTL_SECONDS * 1000,
};
