// Admin API for outgoing webhooks (integrations). The signing secret is shown once, on create.
import { Router, type NextFunction, type Request, type Response } from 'express';
import { newId } from '../lib/http.js';
import { list, mutate, now } from '../lib/records.js';
import { connectionUrlProblem, newWebhookSecret, testWebhook, WEBHOOK_EVENTS, webhookUrlProblem, type WebhookDelivery, type WebhookEndpoint, type WebhookEvent } from '../lib/webhooks.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { jsonBody } from '../middleware/json-body.js';
import { isSuperAdmin, orgOf } from '../lib/tenancy.js';
import type { AuthUserRecord } from '../lib/auth/user-store.js';

/** A Slack link is itself the password to the channel, so only its end is shown again. */
const shown = ({ secret, ...w }: WebhookEndpoint) => ({
  ...w,
  kind: w.kind ?? 'webhook',
  url: w.kind === 'slack' ? `https://hooks.slack.com/services/…${w.url.slice(-4)}` : w.url,
  secretHint: `${secret.slice(0, 10)}…`,
});

function handle(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
  };
}

function events(v: unknown): WebhookEvent[] | null {
  if (!Array.isArray(v) || !v.length) return null;
  const picked = v.filter((e): e is WebhookEvent => (WEBHOOK_EVENTS as readonly string[]).includes(e as string));
  return picked.length === v.length ? [...new Set(picked)] : null;
}

/** Org Admins manage their own organization's endpoints; the Super Admin manages all of them. */
const visible = (user: AuthUserRecord, w: WebhookEndpoint) => isSuperAdmin(user) || orgOf(w) === orgOf(user);

export const webhooksRouter = Router();
webhooksRouter.use(requireAuth());
/** Adding, changing (and testing) and deleting are separate permissions. */
const needs = (req: Request) =>
  req.method === 'GET' ? 'integrations.view' : req.method === 'DELETE' ? 'integrations.delete' : req.method === 'POST' && req.path === '/' ? 'integrations.create' : 'integrations.edit';
webhooksRouter.use((req, res, next) => requirePermission(needs(req))(req, res, next));

webhooksRouter.get('/', handle(async (req, res) => {
  const hooks = await list<WebhookEndpoint>('webhooks', (w) => visible(req.user!, w));
  const mine = new Set(hooks.map((h) => h.id));
  const deliveries = await list<WebhookDelivery>('webhook_deliveries', (d) => mine.has(d.endpointId));
  res.json({ webhooks: hooks.map(shown), deliveries: deliveries.slice(-100).reverse(), events: WEBHOOK_EVENTS });
}));

webhooksRouter.post('/', jsonBody(4 * 1024), handle(async (req, res) => {
  const url = typeof req.body.url === 'string' ? req.body.url.trim() : '';
  const kind = req.body.kind === 'slack' || req.body.kind === 'whatsapp' ? req.body.kind : 'webhook';
  // WhatsApp is only a link; nothing is sent to it.
  const picked = kind === 'whatsapp' ? [] : events(req.body.events);
  if (!picked) {
    res.status(400).json({ error: 'Pick at least one event.' });
    return;
  }
  const problem = kind === 'webhook' ? await webhookUrlProblem(url) : connectionUrlProblem(kind, url);
  if (problem) {
    res.status(400).json({ error: problem });
    return;
  }
  const existing = await list<WebhookEndpoint>('webhooks', (w) => visible(req.user!, w));
  if (existing.length >= 20) {
    res.status(400).json({ error: 'Up to 20 webhooks.' });
    return;
  }
  const at = now();
  const requested = typeof req.body.organizationId === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(req.body.organizationId) ? (req.body.organizationId as string) : undefined;
  // A Super Admin webhook may cover every organization; Slack and WhatsApp belong to one.
  const organizationId = isSuperAdmin(req.user!) ? (requested ?? (kind === 'webhook' ? '*' : orgOf(req.user!))) : orgOf(req.user!);
  const hook: WebhookEndpoint = { id: newId('wh'), kind, organizationId, url, events: picked, secret: newWebhookSecret(), active: true, createdBy: req.user!.name, createdAt: at, updatedAt: at };
  await mutate<WebhookEndpoint, void>('webhooks', (all) => {
    // One Slack and one WhatsApp per organization: connecting again replaces it.
    if (kind !== 'webhook') for (let i = all.length - 1; i >= 0; i--) if (all[i].kind === kind && all[i].organizationId === organizationId) all.splice(i, 1);
    all.push(hook);
  });
  // The only time the secret is returned.
  res.status(201).json({ webhook: shown(hook), secret: hook.secret });
}));

webhooksRouter.patch('/:id', jsonBody(4 * 1024), handle(async (req, res) => {
  const picked = req.body.events === undefined ? undefined : events(req.body.events);
  if (picked === null) {
    res.status(400).json({ error: 'Pick at least one event.' });
    return;
  }
  const hook = await mutate<WebhookEndpoint, WebhookEndpoint | undefined>('webhooks', (all) => {
    const w = all.find((x) => x.id === req.params.id && visible(req.user!, x));
    if (!w) return undefined;
    if (typeof req.body.active === 'boolean') w.active = req.body.active;
    if (picked) w.events = picked;
    w.updatedAt = now();
    return w;
  });
  if (!hook) {
    res.status(404).json({ error: 'Webhook not found.' });
    return;
  }
  res.json({ webhook: shown(hook) });
}));

webhooksRouter.delete('/:id', handle(async (req, res) => {
  const removed = await mutate<WebhookEndpoint, boolean>('webhooks', (all) => {
    const i = all.findIndex((x) => x.id === req.params.id && visible(req.user!, x));
    if (i < 0) return false;
    all.splice(i, 1);
    return true;
  });
  res.status(removed ? 200 : 404).json(removed ? { ok: true } : { error: 'Webhook not found.' });
}));

webhooksRouter.post('/:id/test', handle(async (req, res) => {
  const hook = (await list<WebhookEndpoint>('webhooks', (w) => w.id === req.params.id && visible(req.user!, w)))[0];
  if (!hook || hook.kind === 'whatsapp') {
    res.status(404).json({ error: 'Webhook not found.' });
    return;
  }
  res.json({ delivery: await testWebhook(hook) });
}));
