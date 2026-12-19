// Organizer API for an event's hub: setup, registrations, program, engagement, messages,
// donations, quiz, certificates and analytics. Event editors only.
import { Router, type NextFunction, type Request, type Response } from 'express';
import { isEmail, optionalString } from '../lib/http.js';
import { listOutbox, isMailConfigured } from '../lib/mailer.js';
import { get, mutate, now } from '../lib/records.js';
import {
  analytics,
  DEFAULT_TICKET,
  eventOwner,
  getSetup,
  HubError,
  issueAllCertificates,
  listKind,
  listRegistrations,
  naacReport,
  pollResults,
  promoteWaitlist,
  register,
  removeKind,
  requireSetup,
  saveNaacReport,
  saveSetup,
  sendCampaign,
  updateRegistration,
  upsertKind,
  type Certificate,
  type Donation,
  type Poll,
  type Question,
  type Quiz,
  type QuizAttempt,
  type Segment,
  type TicketType,
} from '../lib/events/hub.js';
import { requireAuth, requirePermission } from '../middleware/auth.js';
import { jsonBody } from '../middleware/json-body.js';
import { canAccessOrg, isSuperAdmin, orgOf } from '../lib/tenancy.js';
import { recordOf } from '../lib/workspace.js';

const ID = /^[A-Za-z0-9_-]{1,100}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK = /^\d{2}:\d{2}$/;
const URL_RE = /^https?:\/\/\S{3,500}$/;
const SEGMENTS: Segment[] = ['all', 'confirmed', 'waitlisted', 'checked_in', 'not_checked_in', 'unpaid'];
const TIERS = ['Platinum', 'Gold', 'Silver', 'Partner', 'Exhibitor'];

class Bad extends Error {}
const bad = (msg: string): never => {
  throw new Bad(msg);
};
const str = (v: unknown, max: number, label: string, required = true): string | undefined => {
  const s = optionalString(v, max);
  if (required && !s) bad(`${label} is required (up to ${max} characters).`);
  return s;
};
const num = (v: unknown, label: string, min = 0, max = 1_000_000): number => {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n < min || n > max) bad(`${label} must be a number from ${min} to ${max}.`);
  return Math.round(n * 100) / 100;
};
const url = (v: unknown, label: string): string | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || !URL_RE.test(v)) bad(`${label} must be a full http(s) link.`);
  return v as string;
};

function handle(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch((err) => {
      if (err instanceof Bad) res.status(400).json({ error: err.message });
      else if (err instanceof HubError) res.status(err.status).json({ error: err.message });
      else next(err);
    });
  };
}

const eventId = (req: Request) => {
  const id = String(req.params.eventId);
  if (!ID.test(id)) bad('Bad event id.');
  return id;
};

export const eventHubRouter = Router();
eventHubRouter.use(requireAuth());
// Reading an event hub needs the Events page; changing anything needs event editing.
eventHubRouter.use((req, res, next) => requirePermission(req.method === 'GET' ? 'events.view' : 'events.edit')(req, res, next));

// Organization separation for every route under an event: another organization's event is
// "not found", and nothing can be added to an event before an organization has claimed it.
eventHubRouter.use('/:eventId', (req: Request, res: Response, next: NextFunction) => {
  (async () => {
    let owner = await eventOwner(eventId(req));
    // The NAAC report also works before registration is set up; the calendar event says whose it is.
    if (!owner && /^\/naac\/?$/i.test(req.path)) owner = (await recordOf('events', eventId(req)))?.organizationId;
    if (owner && !canAccessOrg(req.user!, owner)) throw new HubError('Event not found.', 404);
    const claiming = req.method === 'PUT' && req.path === '/';
    if (!owner && req.method !== 'GET' && !claiming) throw new HubError('Save the event first.', 409);
    res.locals.owner = owner;
    next();
  })().catch((err) => {
    if (err instanceof Bad) res.status(400).json({ error: err.message });
    else if (err instanceof HubError) res.status(err.status).json({ error: err.message });
    else next(err);
  });
});

// ── setup ─────────────────────────────────────────────────────────────────
eventHubRouter.get('/:eventId', handle(async (req, res) => {
  const id = eventId(req);
  res.json({ setup: (await getSetup(id)) ?? null, mailConfigured: isMailConfigured() });
}));

eventHubRouter.put('/:eventId', jsonBody(1024 * 1024), handle(async (req, res) => {
  const id = eventId(req);
  const b = req.body as Record<string, unknown>;
  const date = String(b.date ?? '');
  if (!DATE.test(date)) bad('date must be YYYY-MM-DD.');
  const types = Array.isArray(b.ticketTypes) ? b.ticketTypes : [];
  if (types.length > 20) bad('Up to 20 ticket types.');
  const ticketTypes: TicketType[] = types.map((t: Record<string, unknown>, i: number) => ({
    id: typeof t.id === 'string' && ID.test(t.id) ? t.id : `tt-${i}-${Date.now().toString(36)}`,
    name: str(t.name, 60, 'Ticket name')!,
    price: num(t.price ?? 0, 'Price'),
    quantity: Math.floor(num(t.quantity ?? 0, 'Quantity', 0, 100_000)),
    description: str(t.description, 200, 'Description', false),
  }));
  const reminder = Array.isArray(b.reminderHours) ? b.reminderHours.map((h) => Math.floor(num(h, 'Reminder hours', 1, 24 * 30))) : [24];
  const cert = (b.certificate ?? {}) as Record<string, unknown>;
  const requested = typeof b.organizationId === 'string' && ID.test(b.organizationId) ? b.organizationId : undefined;
  const setup = await saveSetup(
    {
      eventId: id,
      organizationId: (res.locals.owner as string | undefined) ?? (isSuperAdmin(req.user!) && requested ? requested : orgOf(req.user!)),
      title: str(b.title, 200, 'Title')!,
      date,
      time: str(b.time, 20, 'Time', false),
      location: str(b.location, 200, 'Location', false),
      description: str(b.description, 4000, 'Description', false),
      category: str(b.category, 60, 'Category', false),
      mode: ['Online', 'Offline', 'Hybrid'].includes(String(b.mode)) ? String(b.mode) as 'Online' | 'Offline' | 'Hybrid' : undefined,
      venueAddress: str(b.venueAddress, 500, 'Venue address', false),
      meetingLink: url(b.meetingLink, 'Meeting link'),
      imageUrl: str(b.imageUrl, 700_000, 'Cover image', false),
      published: b.published === true,
      capacity: Math.floor(num(b.capacity ?? 0, 'Capacity', 0, 1_000_000)),
      currency: (str(b.currency, 3, 'Currency', false) ?? 'USD').toUpperCase(),
      ticketTypes: ticketTypes.length ? ticketTypes : [DEFAULT_TICKET],
      donationsEnabled: b.donationsEnabled === true,
      donationGoal: b.donationGoal ? num(b.donationGoal, 'Donation goal') : undefined,
      networkingEnabled: b.networkingEnabled !== false,
      certificate: { enabled: cert.enabled === true, requireQuiz: cert.requireQuiz === true, signer: str(cert.signer, 80, 'Signer', false) },
      reminderHours: [...new Set(reminder)].slice(0, 5),
    },
    req.user!.name
  );
  res.json({ setup });
}));

// ── registrations ─────────────────────────────────────────────────────────
eventHubRouter.get('/:eventId/registrations', handle(async (req, res) => {
  res.json({ registrations: await listRegistrations(eventId(req)) });
}));

eventHubRouter.post('/:eventId/registrations', jsonBody(), handle(async (req, res) => {
  const b = req.body as Record<string, unknown>;
  if (!isEmail(b.email)) bad('Enter a valid email.');
  const out = await register(eventId(req), { ticketTypeId: String(b.ticketTypeId ?? ''), name: str(b.name, 120, 'Name')!, email: String(b.email), phone: str(b.phone, 40, 'Phone', false) }, 'staff', req.user!.name);
  res.status(out.existing ? 200 : 201).json(out);
}));

eventHubRouter.patch('/:eventId/registrations/:id', jsonBody(), handle(async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const status = b.status as string | undefined;
  const payment = b.payment as string | undefined;
  if (status && !['confirmed', 'waitlisted', 'cancelled'].includes(status)) bad('Bad status.');
  if (payment && !['unpaid', 'paid', 'refunded'].includes(payment)) bad('Bad payment status.');
  if (!status && !payment) bad('Nothing to change.');
  const reg = (await listRegistrations(eventId(req))).find((r) => r.id === req.params.id);
  if (!reg) throw new HubError('Registration not found.', 404);
  res.json({ registration: await updateRegistration(reg.id, { status: status as never, payment: payment as never }, req.user!.name) });
}));

eventHubRouter.post('/:eventId/waitlist/promote', handle(async (req, res) => {
  res.json({ promoted: await promoteWaitlist(eventId(req), req.user!.name) });
}));

// ── program: sessions, speakers, sponsors ────────────────────────────────
const parsers = {
  sessions: (b: Record<string, unknown>) => {
    const start = String(b.start ?? '');
    const end = b.end ? String(b.end) : undefined;
    if (!CLOCK.test(start) || (end && !CLOCK.test(end))) bad('Times must be HH:MM.');
    return {
      title: str(b.title, 160, 'Title'),
      start,
      end,
      room: str(b.room, 80, 'Room', false),
      description: str(b.description, 1000, 'Description', false),
      speakerIds: Array.isArray(b.speakerIds) ? b.speakerIds.filter((s): s is string => typeof s === 'string' && ID.test(s)).slice(0, 10) : [],
    };
  },
  speakers: (b: Record<string, unknown>) => ({
    name: str(b.name, 120, 'Name'),
    title: str(b.title, 120, 'Title', false),
    bio: str(b.bio, 1000, 'Bio', false),
    photoUrl: url(b.photoUrl, 'Photo'),
  }),
  sponsors: (b: Record<string, unknown>) => {
    const tier = String(b.tier ?? 'Partner');
    if (!TIERS.includes(tier)) bad(`Tier must be one of ${TIERS.join(', ')}.`);
    return { name: str(b.name, 120, 'Name'), tier, url: url(b.url, 'Website'), logoUrl: url(b.logoUrl, 'Logo'), booth: str(b.booth, 40, 'Booth', false) };
  },
};
type Kind = keyof typeof parsers;
const kindOf = (req: Request): Kind => {
  const k = String(req.params.kind);
  if (!(k in parsers)) throw new HubError('Not found.', 404);
  return k as Kind;
};

eventHubRouter.get('/:eventId/program/:kind', handle(async (req, res) => {
  res.json({ items: await listKind(kindOf(req), eventId(req)) });
}));
eventHubRouter.post('/:eventId/program/:kind', jsonBody(), handle(async (req, res) => {
  const kind = kindOf(req);
  const id = eventId(req);
  const items = await listKind(kind, id);
  if (items.length >= 200) bad('Up to 200 items.');
  res.status(201).json({ item: await upsertKind(kind, id, parsers[kind](req.body)) });
}));
eventHubRouter.put('/:eventId/program/:kind/:id', jsonBody(), handle(async (req, res) => {
  const kind = kindOf(req);
  res.json({ item: await upsertKind(kind, eventId(req), { ...parsers[kind](req.body), id: String(req.params.id) }) });
}));
eventHubRouter.delete('/:eventId/program/:kind/:id', handle(async (req, res) => {
  await removeKind(kindOf(req), eventId(req), String(req.params.id));
  res.json({ ok: true });
}));

// ── polls and Q&A ─────────────────────────────────────────────────────────
eventHubRouter.get('/:eventId/polls', handle(async (req, res) => {
  res.json({ polls: (await listKind<Poll>('polls', eventId(req))).map(pollResults) });
}));
eventHubRouter.post('/:eventId/polls', jsonBody(), handle(async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const options = Array.isArray(b.options) ? b.options.map((o) => optionalString(o, 120)).filter((o): o is string => !!o) : [];
  if (options.length < 2 || options.length > 8) bad('Give 2 to 8 options.');
  const poll = await upsertKind<Poll>('polls', eventId(req), { question: str(b.question, 200, 'Question'), options: options.map((text, i) => ({ id: `o${i + 1}`, text })), votes: {}, status: 'draft' });
  res.status(201).json({ poll: pollResults(poll) });
}));
eventHubRouter.patch('/:eventId/polls/:id', jsonBody(), handle(async (req, res) => {
  const status = String(req.body.status ?? '');
  if (!['draft', 'open', 'closed'].includes(status)) bad('Bad status.');
  const poll = await upsertKind<Poll>('polls', eventId(req), { id: String(req.params.id), status: status as Poll['status'] });
  res.json({ poll: pollResults(poll) });
}));
eventHubRouter.delete('/:eventId/polls/:id', handle(async (req, res) => {
  await removeKind('polls', eventId(req), String(req.params.id));
  res.json({ ok: true });
}));

eventHubRouter.get('/:eventId/questions', handle(async (req, res) => {
  const qs = await listKind<Question>('questions', eventId(req));
  res.json({ questions: qs.map((q) => ({ id: q.id, text: q.text, askedBy: q.askedBy, votes: q.upvotes.length, status: q.status, createdAt: q.createdAt })) });
}));
eventHubRouter.patch('/:eventId/questions/:id', jsonBody(), handle(async (req, res) => {
  const status = String(req.body.status ?? '');
  if (!['visible', 'hidden', 'answered'].includes(status)) bad('Bad status.');
  const q = await upsertKind<Question>('questions', eventId(req), { id: String(req.params.id), status: status as Question['status'] });
  res.json({ question: { id: q.id, status: q.status } });
}));

// ── messages ──────────────────────────────────────────────────────────────
eventHubRouter.get('/:eventId/messages', handle(async (req, res) => {
  const id = eventId(req);
  const [outbox, campaigns] = await Promise.all([listOutbox(id), listKind('campaigns', id)]);
  res.json({ outbox: outbox.slice(-200).reverse(), campaigns: campaigns.reverse(), mailConfigured: isMailConfigured() });
}));
eventHubRouter.post('/:eventId/campaigns', jsonBody(), handle(async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const segment = String(b.segment ?? 'all') as Segment;
  if (!SEGMENTS.includes(segment)) bad('Pick who gets it.');
  const campaign = await sendCampaign(eventId(req), { subject: str(b.subject, 150, 'Subject')!, body: str(b.body, 5000, 'Message')!, segment }, req.user!.name);
  res.status(201).json({ campaign });
}));

// ── donations ─────────────────────────────────────────────────────────────
eventHubRouter.get('/:eventId/donations', handle(async (req, res) => {
  res.json({ donations: await listKind<Donation>('donations', eventId(req)) });
}));
eventHubRouter.patch('/:eventId/donations/:id', jsonBody(), handle(async (req, res) => {
  const status = String(req.body.status ?? '');
  if (!['pledged', 'received'].includes(status)) bad('Bad status.');
  res.json({ donation: await upsertKind<Donation>('donations', eventId(req), { id: String(req.params.id), status: status as Donation['status'] }) });
}));

// ── quiz and certificates ─────────────────────────────────────────────────
eventHubRouter.get('/:eventId/quiz', handle(async (req, res) => {
  const id = eventId(req);
  const [quiz, attempts, certificates] = await Promise.all([get<Quiz>('quizzes', id), listKind<QuizAttempt>('quiz_attempts', id), listKind<Certificate>('certificates', id)]);
  res.json({ quiz: quiz ?? { passMark: 70, questions: [] }, attempts, certificates });
}));
eventHubRouter.put('/:eventId/quiz', jsonBody(), handle(async (req, res) => {
  const id = eventId(req);
  const b = req.body as Record<string, unknown>;
  const qs = Array.isArray(b.questions) ? b.questions : [];
  if (qs.length > 30) bad('Up to 30 questions.');
  const questions = qs.map((q: Record<string, unknown>, i: number) => {
    const options = Array.isArray(q.options) ? q.options.map((o) => optionalString(o, 160)).filter((o): o is string => !!o) : [];
    if (options.length < 2 || options.length > 6) bad(`Question ${i + 1}: give 2 to 6 options.`);
    const answer = Math.floor(num(q.answer ?? 0, `Question ${i + 1} answer`, 0, options.length - 1));
    return { id: typeof q.id === 'string' && ID.test(q.id) ? q.id : `q${i + 1}`, text: str(q.text, 300, `Question ${i + 1}`)!, options, answer };
  });
  const passMark = Math.floor(num(b.passMark ?? 70, 'Pass mark', 1, 100));
  const quiz = await mutate<Quiz, Quiz>('quizzes', (all) => {
    const at = now();
    const i = all.findIndex((x) => x.id === id);
    const next: Quiz = { id, eventId: id, passMark, questions, createdAt: i >= 0 ? all[i].createdAt : at, updatedAt: at };
    if (i >= 0) all[i] = next;
    else all.push(next);
    return next;
  });
  res.json({ quiz });
}));
eventHubRouter.post('/:eventId/certificates/issue', handle(async (req, res) => {
  res.json(await issueAllCertificates(eventId(req)));
}));

// ── NAAC / IQAC report ───────────────────────────────────────────────────
eventHubRouter.get('/:eventId/naac', handle(async (req, res) => {
  res.json(await naacReport(eventId(req)));
}));

eventHubRouter.put('/:eventId/naac', jsonBody(), handle(async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const text = (key: string, max: number, label: string) => {
    const v = b[key];
    if (v !== undefined && v !== null && (typeof v !== 'string' || v.trim().length > max)) bad(`${label} can be up to ${max} characters.`);
    return str(v, max, label, false);
  };
  const report = await saveNaacReport(
    eventId(req),
    {
      criterion: Math.floor(num(b.criterion ?? 0, 'Criterion', 0, 7)),
      metric: text('metric', 40, 'Metric'),
      academicYear: text('academicYear', 20, 'Academic year'),
      department: text('department', 120, 'Department'),
      eventType: text('eventType', 80, 'Event type'),
      coordinator: text('coordinator', 120, 'Coordinator'),
      resourcePerson: text('resourcePerson', 300, 'Resource person'),
      objectives: text('objectives', 2000, 'Objectives'),
      outcomes: text('outcomes', 2000, 'Outcomes'),
      feedback: text('feedback', 2000, 'Feedback summary'),
    },
    req.user!.name
  );
  res.json({ report });
}));

// ── analytics ─────────────────────────────────────────────────────────────
eventHubRouter.get('/:eventId/analytics', handle(async (req, res) => {
  const id = eventId(req);
  await requireSetup(id);
  res.json({ analytics: await analytics(id) });
}));

