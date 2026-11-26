import cookieParser from 'cookie-parser';
import express from 'express';
import { allowedOriginsFromEnv, apiGate } from './middleware/api-gate.js';
import { errorHandler, notFound } from './middleware/errors.js';
import { defaultOrgOnly, requireAuth } from './middleware/auth.js';
import { authRouter } from './routes/auth.js';
import { cronRouter } from './routes/cron.js';
import { eventsRouter } from './routes/events.js';
import { geminiRouter } from './routes/gemini.js';
import { orgRouter } from './routes/org.js';
import { submissionsRouter } from './routes/submissions.js';
import { publicTicketsRouter, ticketsRouter } from './routes/tickets.js';
import { eventHubRouter } from './routes/event-hub.js';
import { publicEventsRouter } from './routes/public-events.js';
import { webhooksRouter } from './routes/webhooks.js';
import { usersRouter } from './routes/users.js';
import { accessRouter } from './routes/access.js';
import { workspaceRouter } from './routes/workspace.js';
import { publicFormsRouter } from './routes/public-forms.js';
import { healthReport } from './lib/health.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');

  app.use((_req, res, next) => {
    // Responses are per-user, so they must never land in a shared or browser cache.
    res.set('Cache-Control', 'no-store');
    // The frontend's security headers do not reach proxied responses. This server only sends JSON.
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'DENY');
    res.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    next();
  });

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // The API and its database, for uptime monitors. /health only says the process is up.
  app.get('/api/health', (_req, res, next) => {
    healthReport()
      .then((report) => res.status(report.status === 'ok' ? 200 : 503).json(report))
      .catch(next);
  });

  app.use(cookieParser());
  app.use('/api', apiGate(allowedOriginsFromEnv()));

  app.use('/api/v1/auth', authRouter);
  app.use('/api/v1/users', usersRouter);
  app.use('/api/v1/access', accessRouter);
  app.use('/api/v1/workspace', workspaceRouter);
  app.use('/api/v1', orgRouter);
  app.use('/api/events', requireAuth(), defaultOrgOnly, eventsRouter);
  app.use('/api/gemini', geminiRouter);
  app.use('/api/submissions', requireAuth(), defaultOrgOnly, submissionsRouter);
  app.use('/api/cron', cronRouter);
  app.use('/api/v1/tickets', ticketsRouter);
  app.use('/api/public', publicTicketsRouter);
  app.use('/api/public', publicFormsRouter);
  app.use('/api/public', publicEventsRouter);
  app.use('/api/v1/event-hub', eventHubRouter);
  app.use('/api/v1/webhooks', webhooksRouter);

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
