import type { NextFunction, Request, Response } from 'express';
import { StoreError } from '../lib/auth/user-store.js';
import { isMissingTable } from '../lib/records.js';

export function notFound(_req: Request, res: Response) {
  res.status(404).json({ error: 'Not found.' });
}

/** Logs the real error server-side and returns a generic message to the client. */
// Express identifies error handlers by their four parameters, so `_next` has to stay.
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  if (err instanceof StoreError) {
    res.status(err.status).json({ error: err.message });
    return;
  }

  // Failures raised by body parsing and URL decoding carry a 4xx status. Never leak their messages.
  const { type, status } = err as { type?: unknown; status?: unknown };
  if (type === 'entity.too.large') {
    res.status(413).json({ error: 'Request body too large.' });
    return;
  }
  if (typeof type === 'string' && typeof status === 'number' && status < 500) {
    res.status(400).json({ error: 'Malformed JSON body.' });
    return;
  }
  if (typeof status === 'number' && status < 500) {
    res.status(400).json({ error: 'Bad request.' });
    return;
  }

  console.error(`[${req.method} ${req.originalUrl.split('?')[0]}]`, err);
  if (isMissingTable(err)) {
    res.status(503).json({ error: 'The database is not set up yet. Run supabase/migrations/0001_app_records.sql in Supabase.' });
    return;
  }
  // The database (Supabase) can't be reached: say so, instead of a bare 500.
  if (err instanceof Error && /store unavailable/i.test(err.message)) {
    res.status(503).json({ error: 'The data service is unavailable right now. Please try again shortly.' });
    return;
  }
  res.status(500).json({ error: 'Internal server error.' });
}
