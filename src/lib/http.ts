// Shared helpers for API route handlers.
import { randomUUID } from 'crypto';
import type { Request } from 'express';

export function clientIp(req: Request): string {
  return req.get('x-forwarded-for')?.split(',')[0].trim() || req.get('x-real-ip') || 'local';
}

export function isEmail(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

export function optionalString(value: unknown, max = 200): string | undefined {
  return typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : undefined;
}

/** Collision-free record ID (IDs from Date.now() collide when created in the same millisecond). */
export function newId(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}
