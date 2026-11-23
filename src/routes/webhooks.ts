// Admin API for outgoing webhooks (integrations). The signing secret is shown once, on create.
import { Router, type NextFunction, type Request, type Response } from 'express';
import { ADMIN_ROLES } from '../lib/auth/policy.js';
import { newId } from '../lib/http.js';
import { list, mutate, now } from '../lib/records.js';
import { newWebhookSecret, testWebhook, WEBHOOK_EVENTS, webhookUrlProblem, type WebhookDelivery, type WebhookEndpoint, type WebhookEvent } from '../lib/webhooks.js';
import { requireAuth } from '../middleware/auth.js';
import { jsonBody } from '../middleware/json-body.js';

const shown = ({ secret, ...w }: WebhookEndpoint) => ({ ...w, secretHint: `${secret.slice(0, 10)}…` });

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

export const webhooksRouter = Router();
webhooksRouter.use(requireAuth({ roles: ADMIN_ROLES }));

webhooksRouter.get('/', handle(async (_req, res) => {
  const [hooks, deliveries] = await Promise.all([list<WebhookEndpoint>('webhooks'), list<WebhookDelivery>('webhook_deliveries')]);
  res.json({ webhooks: hooks.map(shown), deliveries: deliveries.slice(-100).reverse(), events: WEBHOOK_EVENTS });
}));

webhooksRouter.post('/', jsonBody(4 * 1024), handle(async (req, res) => {
  const url = typeof req.body.url === 'string' ? req.body.url.trim() : '';
  const picked = events(req.body.events);
  if (!picked) {
    res.status(400).json({ error: 'Pick at least one event.' });
    return;
  }
  const problem = await webhookUrlProblem(url);
  if (problem) {
    res.status(400).json({ error: problem });
    return;
  }
  const existing = await list<WebhookEndpoint>('webhooks');
  if (existing.length >= 20) {
    res.status(400).json({ error: 'Up to 20 webhooks.' });
    return;
  }
  const at = now();
  const hook: WebhookEndpoint = { id: newId('wh'), url, events: picked, secret: newWebhookSecret(), active: true, createdBy: req.user!.name, createdAt: at, updatedAt: at };
  await mutate<WebhookEndpoint, void>('webhooks', (all) => {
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
    const w = all.find((x) => x.id === req.params.id);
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
    const i = all.findIndex((x) => x.id === req.params.id);
    if (i < 0) return false;
    all.splice(i, 1);
    return true;
  });
  res.status(removed ? 200 : 404).json(removed ? { ok: true } : { error: 'Webhook not found.' });
}));

webhooksRouter.post('/:id/test', handle(async (req, res) => {
  const hook = (await list<WebhookEndpoint>('webhooks', (w) => w.id === req.params.id))[0];
  if (!hook) {
    res.status(404).json({ error: 'Webhook not found.' });
    return;
  }
  res.json({ delivery: await testWebhook(hook) });
}));
