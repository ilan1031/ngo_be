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
import { orgOf } from './tenancy.js';

export const WEBHOOK_EVENTS = [
  'registration.created',
  'registration.updated',
  'checkin.completed',
  'donation.created',
  'certificate.issued',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/** "webhook" posts signed JSON, "slack" posts a message, "whatsapp" is only a saved link. */
export type IntegrationKind = 'webhook' | 'slack' | 'whatsapp';

export interface WebhookEndpoint extends BaseRecord {
  /** Unset means "webhook". */
  kind?: IntegrationKind;
  /** Owning organization, or "*" for a Super Admin hook that receives every organization's events. */
  organizationId?: string;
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

const WHATSAPP_HOSTS = new Set(['chat.whatsapp.com', 'wa.me', 'api.whatsapp.com', 'whatsapp.com', 'www.whatsapp.com']);

/** Slack and WhatsApp links must be theirs, so a lookalike cannot be saved. */
export function connectionUrlProblem(kind: 'slack' | 'whatsapp', raw: string): string | null {
  let url: URL | null = null;
  try {
    url = new URL(raw);
  } catch {}
  const safe = !!url && url.protocol === 'https:' && !url.username && !url.password && !url.port;
  if (kind === 'slack') {
    return safe && url!.hostname === 'hooks.slack.com' && url!.pathname.startsWith('/services/')
      ? null
      : 'Paste the Slack webhook link. It starts with https://hooks.slack.com/services/';
  }
  return safe && WHATSAPP_HOSTS.has(url!.hostname) && url!.pathname.length > 1
    ? null
    : 'Paste a WhatsApp link, such as https://chat.whatsapp.com/… or https://wa.me/…';
}

const TITLES: Record<WebhookEvent, string> = {
  'registration.created': 'New registration',
  'registration.updated': 'Registration changed',
  'checkin.completed': 'Checked in',
  'donation.created': 'New donation pledge',
  'certificate.issued': 'Certificate issued',
};

/** The line posted to Slack. Slack reads <, > and & as markup, so they are escaped. */
export function slackText(event: WebhookEvent, data: unknown): string {
  const d = (data ?? {}) as Record<string, unknown>;
  if (d.test) return ':white_check_mark: Slack is connected.';
  const details = [d.holderName ?? d.name, d.eventTitle, d.amount === undefined ? undefined : `${d.currency ?? ''} ${d.amount}`.trim()]
    .filter((v) => typeof v === 'string' && v)
    .map((v) => String(v).slice(0, 200).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));
  return [`*${TITLES[event]}*`, ...details].join(' · ');
}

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
  const slack = endpoint.kind === 'slack';
  const body = slack ? JSON.stringify({ text: slackText(event, data) }) : JSON.stringify({ id: newId('evt'), type: event, createdAt: now(), data });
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
        headers: slack ? { 'content-type': 'application/json' } : { 'content-type': 'application/json', 'x-ngo-event': event, 'x-ngo-signature': `sha256=${signature}` },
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
export function emitWebhook(event: WebhookEvent, data: unknown, organizationId: string): void {
  void (async () => {
    // An endpoint only ever receives its own organization's events.
    const endpoints = await list<WebhookEndpoint>('webhooks', (w) => w.active && w.kind !== 'whatsapp' && w.events.includes(event) && (w.organizationId === '*' || orgOf(w) === organizationId));
    await Promise.all(endpoints.map((e) => deliver(e, event, data)));
  })().catch(() => undefined);
}

/** Sends one test event and waits for the result, for the "Send test" button. */
export function testWebhook(endpoint: WebhookEndpoint) {
  return deliver(endpoint, endpoint.events[0] ?? 'registration.created', { test: true });
}
