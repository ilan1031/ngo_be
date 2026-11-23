// Outgoing webhooks: POSTs a signed JSON event to each subscribed endpoint.
//
// Signature: header X-NGO-Signature: sha256=<hex HMAC-SHA256 of the raw body with the endpoint secret>.
// Endpoints must be https and must not resolve to a private or loopback address (no requests into
// the server's own network). Plain http://localhost is allowed outside production for testing.
import { createHmac, randomBytes } from 'crypto';
import { lookup } from 'dns/promises';
import { isIP } from 'net';
import { newId } from './http.js';
import { list, mutate, now, type BaseRecord } from './records.js';

export const WEBHOOK_EVENTS = [
  'registration.created',
  'registration.updated',
  'checkin.completed',
  'donation.created',
  'certificate.issued',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export interface WebhookEndpoint extends BaseRecord {
  url: string;
  events: WebhookEvent[];
  secret: string;
  active: boolean;
  createdBy: string;
}

export interface WebhookDelivery extends BaseRecord {
  endpointId: string;
  event: WebhookEvent;
  status: number | null;
  ok: boolean;
  error?: string;
  durationMs: number;
}

export const newWebhookSecret = () => `whsec_${randomBytes(24).toString('base64url')}`;

function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80')) return true;
    const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return mapped ? isPrivateAddress(mapped[1]) : false;
  }
  const [a, b] = ip.split('.').map(Number);
  return (
    a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224
  );
}

/** Returns an error message when the URL may not receive webhooks, or null when it may. */
export async function webhookUrlProblem(raw: string): Promise<string | null> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'Enter a full URL, like https://example.org/hooks.';
  }
  const devLocal = process.env.NODE_ENV !== 'production' && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (devLocal) return null;
  if (url.protocol !== 'https:') return 'Webhook URLs must use https.';
  if (url.username || url.password) return 'Remove the username and password from the URL.';
  try {
    const addrs = isIP(url.hostname) ? [{ address: url.hostname }] : await lookup(url.hostname, { all: true });
    if (addrs.some((a) => isPrivateAddress(a.address))) return 'That address is on a private network.';
  } catch {
    return 'That host could not be found.';
  }
  return null;
}

async function deliver(endpoint: WebhookEndpoint, event: WebhookEvent, data: unknown): Promise<WebhookDelivery> {
  const body = JSON.stringify({ id: newId('evt'), type: event, createdAt: now(), data });
  const signature = createHmac('sha256', endpoint.secret).update(body).digest('hex');
  const started = Date.now();
  let status: number | null = null;
  let error: string | undefined;
  // Re-check at send time: DNS can change after the endpoint was saved.
  const problem = await webhookUrlProblem(endpoint.url);
  if (problem) error = problem;
  else {
    try {
      const res = await fetch(endpoint.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ngo-event': event, 'x-ngo-signature': `sha256=${signature}` },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      });
      status = res.status;
    } catch (err) {
      error = (err as Error).name === 'TimeoutError' ? 'Timed out after 5 seconds.' : (err as Error).message.slice(0, 200);
    }
  }
  const at = now();
  const delivery: WebhookDelivery = {
    id: newId('whd'),
    endpointId: endpoint.id,
    event,
    status,
    ok: status !== null && status >= 200 && status < 300,
    error,
    durationMs: Date.now() - started,
    createdAt: at,
    updatedAt: at,
  };
  await mutate<WebhookDelivery, void>('webhook_deliveries', (all) => {
    all.push(delivery);
    if (all.length > 2000) all.splice(0, all.length - 2000);
  });
  return delivery;
}

/** Fire-and-forget: never delays or fails the request that caused the event. */
export function emitWebhook(event: WebhookEvent, data: unknown): void {
  void (async () => {
    const endpoints = await list<WebhookEndpoint>('webhooks', (w) => w.active && w.events.includes(event));
    await Promise.all(endpoints.map((e) => deliver(e, event, data)));
  })().catch(() => undefined);
}

/** Sends one test event and waits for the result, for the "Send test" button. */
export function testWebhook(endpoint: WebhookEndpoint) {
  return deliver(endpoint, endpoint.events[0] ?? 'registration.created', { test: true });
}
