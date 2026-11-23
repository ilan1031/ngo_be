import { Router, type NextFunction, type Request, type Response } from 'express';
import { EVENT_EDITOR_ROLES } from '../lib/auth/policy.js';
import { clientIp, isEmail, optionalString } from '../lib/http.js';
import { rateLimit } from '../lib/rate-limit.js';
import {
  checkIn,
  findByCode,
  issueTickets,
  listTicketedEvents,
  listTickets,
  normalizeShortCode,
  setTicketStatus,
  SHORT_CODE_PATTERN,
  toPublicTicket,
  TicketError,
  type TicketRecord,
} from '../lib/tickets/ticket-store.js';
import { requireAuth } from '../middleware/auth.js';
import { jsonBody } from '../middleware/json-body.js';
import { emitWebhook } from '../lib/webhooks.js';

// Issuing and door check-in are for event editors: managers and field officers.
const TICKET_ROLES = EVENT_EDITOR_ROLES;
const MAX_HOLDERS = 500;
const ID = /^[A-Za-z0-9_-]{1,100}$/;
const CODE = /^[A-Za-z0-9_-]{16,64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}/;

function limit(key: (req: Request) => string, max: number, windowMs: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const r = rateLimit(key(req), max, windowMs);
    if (!r.allowed) {
      res.set('Retry-After', String(r.retryAfterSeconds)).status(429).json({ error: 'Too many requests. Please wait a moment.' });
      return;
    }
    next();
  };
}

/** Staff view of a ticket: everything except the bearer code, which only the ticket link needs. */
function staffTicket(t: TicketRecord) {
  const { code: _code, ...rest } = t;
  return rest;
}

function sendTicketError(err: unknown, res: Response, next: NextFunction) {
  if (err instanceof TicketError) res.status(err.status).json({ error: err.message });
  else next(err);
}

export const ticketsRouter = Router();

ticketsRouter.get('/events', requireAuth({ roles: TICKET_ROLES }), async (_req: Request, res: Response) => {
  res.json({ events: await listTicketedEvents() });
});

ticketsRouter.get('/', requireAuth({ roles: TICKET_ROLES }), async (req: Request, res: Response) => {
  const eventId = typeof req.query.eventId === 'string' ? req.query.eventId : '';
  if (!ID.test(eventId)) {
    res.status(400).json({ error: 'eventId is required.' });
    return;
  }
  const tickets = await listTickets(eventId);
  res.json({
    // Includes each ticket's code: the editors who see this list are the ones who send attendees their links.
    tickets: [...tickets].sort((a, b) => a.holderName.localeCompare(b.holderName)),
    counts: {
      total: tickets.filter((t) => t.status !== 'cancelled').length,
      checkedIn: tickets.filter((t) => t.status === 'checked_in').length,
      cancelled: tickets.filter((t) => t.status === 'cancelled').length,
    },
  });
});

ticketsRouter.post('/', requireAuth({ roles: TICKET_ROLES }), jsonBody(200 * 1024), async (req: Request, res: Response) => {
  const { event, holders } = req.body as { event?: Record<string, unknown>; holders?: unknown };
  const eventId = event?.id;
  const title = optionalString(event?.title, 200);
  const date = typeof event?.date === 'string' && DATE.test(event.date) ? event.date.slice(0, 10) : undefined;
  if (typeof eventId !== 'string' || !ID.test(eventId) || !title || !date) {
    res.status(400).json({ error: 'event needs an id, a title and a YYYY-MM-DD date.' });
    return;
  }
  if (!Array.isArray(holders) || holders.length === 0 || holders.length > MAX_HOLDERS) {
    res.status(400).json({ error: `holders must list 1 to ${MAX_HOLDERS} attendees.` });
    return;
  }
  const clean: { name: string; email?: string; submissionId?: string }[] = [];
  for (const [i, h] of holders.entries()) {
    const name = optionalString((h as Record<string, unknown>)?.name, 120);
    const email = (h as Record<string, unknown>)?.email;
    const submissionId = (h as Record<string, unknown>)?.submissionId;
    if (!name) {
      res.status(400).json({ error: `Attendee ${i + 1} needs a name.` });
      return;
    }
    if (email !== undefined && email !== '' && !isEmail(email)) {
      res.status(400).json({ error: `Attendee ${i + 1} has an invalid email.` });
      return;
    }
    if (submissionId !== undefined && (typeof submissionId !== 'string' || !ID.test(submissionId))) {
      res.status(400).json({ error: `Attendee ${i + 1} has an invalid submission id.` });
      return;
    }
    clean.push({ name, email: email ? (email as string).trim() : undefined, submissionId: submissionId as string | undefined });
  }

  const { tickets, created } = await issueTickets({
    event: { id: eventId, title, date, location: optionalString(event?.location, 200) },
    holders: clean,
    issuedBy: req.user!.name,
  });
  // The code is returned here once, so the organizer can share each attendee's ticket link.
  res.status(created > 0 ? 201 : 200).json({ created, existing: tickets.length - created, tickets });
});

ticketsRouter.post(
  '/check-in',
  requireAuth({ roles: TICKET_ROLES }),
  limit((req) => `checkin:${req.user!.id}`, 120, 60 * 1000),
  jsonBody(2048),
  async (req: Request, res: Response) => {
    const { code, shortCode, eventId } = req.body as { code?: unknown; shortCode?: unknown; eventId?: unknown };
    if (typeof eventId !== 'string' || !ID.test(eventId)) {
      res.status(400).json({ error: 'eventId is required.' });
      return;
    }
    let lookup: { code?: string; shortCode?: string };
    if (typeof code === 'string' && CODE.test(code)) lookup = { code };
    else if (typeof shortCode === 'string' && SHORT_CODE_PATTERN.test(normalizeShortCode(shortCode))) lookup = { shortCode: normalizeShortCode(shortCode) };
    else {
      res.status(400).json({ error: 'Scan a ticket or type its 8-character code.' });
      return;
    }

    const outcome = await checkIn(lookup, eventId, req.user!.name);
    if (outcome.result === 'checked_in') emitWebhook('checkin.completed', { eventId, ticketId: outcome.ticket.id, holderName: outcome.ticket.holderName, checkedInAt: outcome.ticket.checkedInAt });
    const status = { checked_in: 200, already_checked_in: 409, wrong_event: 409, cancelled: 410, not_found: 404 }[outcome.result];
    res.status(status).json('ticket' in outcome ? { result: outcome.result, ticket: staffTicket(outcome.ticket) } : { result: outcome.result });
  }
);

ticketsRouter.patch('/:id', requireAuth({ roles: TICKET_ROLES }), jsonBody(1024), async (req: Request<{ id: string }>, res: Response, next: NextFunction) => {
  const status = (req.body as { status?: unknown }).status;
  if (!ID.test(req.params.id) || (status !== 'valid' && status !== 'cancelled')) {
    res.status(400).json({ error: "status must be 'valid' or 'cancelled'." });
    return;
  }
  try {
    res.json({ ticket: staffTicket(await setTicketStatus(req.params.id, status)) });
  } catch (err) {
    sendTicketError(err, res, next);
  }
});

/** The attendee's own ticket, opened from their link. Public, so it shows no email or ids. */
export const publicTicketsRouter = Router();

publicTicketsRouter.get(
  '/tickets/:code',
  limit((req) => `ticket-view:${clientIp(req)}`, 60, 60 * 1000),
  async (req: Request<{ code: string }>, res: Response) => {
    const t = CODE.test(req.params.code) ? await findByCode(req.params.code) : undefined;
    if (!t) {
      res.status(404).json({ error: 'Ticket not found.' });
      return;
    }
    res.json({ ticket: toPublicTicket(t) });
  }
);
