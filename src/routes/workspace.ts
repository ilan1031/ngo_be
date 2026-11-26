import { Router, type Request, type Response } from 'express';
import { applyChanges, currentRevision, isEmptyWorkspace, isKind, snapshot, type Actor, type Change } from '../lib/workspace.js';
import { isSuperAdmin } from '../lib/tenancy.js';
import { rateLimit } from '../lib/rate-limit.js';
import { requireAuth } from '../middleware/auth.js';
import { jsonBody } from '../middleware/json-body.js';

const MAX_CHANGES = 2000;
const MAX_BODY = 6 * 1024 * 1024;

const actorOf = (req: Request): Actor => ({ user: req.user!, permissions: req.permissions! });

function readChanges(body: unknown): Change[] | null {
  const list = (body as { changes?: unknown }).changes;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_CHANGES) return null;
  for (const c of list as Partial<Change>[]) {
    if (!c || (c.op !== 'put' && c.op !== 'delete') || !isKind(c.collection)) return null;
    if (c.op === 'put' && (!c.item || typeof c.item !== 'object' || Array.isArray(c.item))) return null;
    if (c.op === 'delete' && typeof c.id !== 'string') return null;
    if (c.base !== undefined && typeof c.base !== 'string') return null;
  }
  return list as Change[];
}

export const workspaceRouter = Router();
workspaceRouter.use(requireAuth());

// Cheap check browsers repeat every few seconds to learn whether anything changed.
workspaceRouter.get('/revision', async (_req: Request, res: Response) => {
  res.json({ revision: await currentRevision() });
});

workspaceRouter.get('/', async (req: Request, res: Response) => {
  res.json(await snapshot(actorOf(req)));
});

workspaceRouter.post('/changes', jsonBody(MAX_BODY), async (req: Request, res: Response) => {
  const limit = rateLimit(`workspace:${req.user!.id}`, 600, 60 * 1000);
  if (!limit.allowed) {
    res.set('Retry-After', String(limit.retryAfterSeconds)).status(429).json({ error: 'Too many changes at once. Please wait a moment.' });
    return;
  }
  const changes = readChanges(req.body);
  if (!changes) {
    res.status(400).json({ error: `Send 1 to ${MAX_CHANGES} well-formed changes.` });
    return;
  }
  res.json(await applyChanges(actorOf(req), changes));
});

// First run only: the Super Admin's browser hands over the data it already holds.
workspaceRouter.post('/import', jsonBody(MAX_BODY), async (req: Request, res: Response) => {
  if (!isSuperAdmin(req.user!)) {
    res.status(403).json({ error: 'Only the Super Admin can set up the workspace.' });
    return;
  }
  if (!(await isEmptyWorkspace())) {
    res.status(409).json({ error: 'The workspace already has data.' });
    return;
  }
  const changes = readChanges(req.body);
  if (!changes || changes.some((c) => c.op !== 'put')) {
    res.status(400).json({ error: `Send 1 to ${MAX_CHANGES} records to add.` });
    return;
  }
  res.status(201).json(await applyChanges(actorOf(req), changes, { importing: true }));
});
