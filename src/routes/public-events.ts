// Public event API: the event page, registration, donations and the attendee app.
// No account needed. The attendee app is keyed by the ticket's bearer code, like the ticket link.
// Every write is rate-limited per IP; contact details of other attendees are never returned.
import { Router, type NextFunction, type Request, type Response } from 'express';
import { clientIp, isEmail, optionalString } from '../lib/http.js';
import { rateLimit } from '../lib/rate-limit.js';
import { get } from '../lib/records.js';
import { toPublicTicket } from '../lib/tickets/ticket-store.js';
import {
  askQuestion,
  attendeeByCode,
  calendarInvite,
  certificateBlocker,
  certificateByToken,
  donate,
  HubError,
  issueCertificate,
  listKind,
  listRegistrations,
  pollResults,
  publicAvailability,
  publicQuestion,
  publicRegistration,
  receipt,
  register,
  requireSetup,
  submitQuiz,
  toggleUpvote,
  upsertKind,
  vote,
  type Certificate,
  type Poll,
  type Question,
  type Quiz,
  type QuizAttempt,
  type Registration,
  type Session,
  type Speaker,
  type Sponsor,
} from '../lib/events/hub.js';
import { jsonBody } from '../middleware/json-body.js';

const ID = /^[A-Za-z0-9_-]{1,100}$/;
const CODE = /^[A-Za-z0-9_-]{16,64}$/;

function limit(name: string, max: number, windowMs: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const r = rateLimit(`${name}:${clientIp(req)}`, max, windowMs);
    if (!r.allowed) {
      res.set('Retry-After', String(r.retryAfterSeconds)).status(429).json({ error: 'Too many requests. Please wait a moment.' });
      return;
    }
    next();
  };
}

function handle(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch((err) => {
      if (err instanceof HubError) res.status(err.status).json({ error: err.message });
      else next(err);
    });
  };
}

function eventIdOf(req: Request): string {
  const id = String(req.params.eventId);
  if (!ID.test(id)) throw new HubError('Event not found.', 404);
  return id;
}

async function attendee(req: Request) {
  const code = String(req.params.code);
  if (!CODE.test(code)) throw new HubError('Ticket not found.', 404);
  const { registration, ticket } = await attendeeByCode(code);
  if (!registration || registration.status === 'cancelled') throw new HubError('This ticket is not active.', 410);
  return { registration, ticket };
}

const reads = limit('pub-read', 240, 60_000);

export const publicEventsRouter = Router();

// ── event page ────────────────────────────────────────────────────────────
async function programOf(eventId: string) {
  const [sessions, speakers, sponsors] = await Promise.all([
    listKind<Session>('sessions', eventId),
    listKind<Speaker>('speakers', eventId),
    listKind<Sponsor>('sponsors', eventId),
  ]);
  return {
    sessions: sessions.sort((a, b) => a.start.localeCompare(b.start)).map(({ id, title, start, end, room, speakerIds, description }) => ({ id, title, start, end, room, speakerIds, description })),
    speakers: speakers.map(({ id, name, title, bio, photoUrl }) => ({ id, name, title, bio, photoUrl })),
    sponsors: sponsors.map(({ id, name, tier, url, logoUrl, booth }) => ({ id, name, tier, url, logoUrl, booth })),
  };
}

publicEventsRouter.get('/events/:eventId', reads, handle(async (req, res) => {
  const setup = await requireSetup(eventIdOf(req), { published: true });
  const avail = await publicAvailability(setup);
  res.json({
    event: {
      id: setup.eventId,
      title: setup.title,
      date: setup.date,
      time: setup.time,
      location: setup.location,
      description: setup.description,
      category: setup.category,
      mode: setup.mode,
      venueAddress: setup.venueAddress,
      meetingLink: setup.meetingLink,
      imageUrl: setup.imageUrl,
      currency: setup.currency,
      donationsEnabled: setup.donationsEnabled,
      donationGoal: setup.donationGoal ?? null,
      certificate: setup.certificate.enabled,
      ...avail,
    },
    ...(await programOf(setup.eventId)),
  });
}));

publicEventsRouter.get('/events/:eventId/calendar.ics', reads, handle(async (req, res) => {
  const setup = await requireSetup(eventIdOf(req), { published: true });
  res.set('Content-Type', 'text/calendar; charset=utf-8').set('Content-Disposition', `attachment; filename="event.ics"`).send(calendarInvite(setup));
}));

publicEventsRouter.post('/events/:eventId/register', limit('pub-register', 10, 10 * 60_000), jsonBody(8 * 1024), handle(async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const name = optionalString(b.name, 120);
  if (!name) throw new HubError('Enter your name.', 400);
  if (!isEmail(b.email)) throw new HubError('Enter a valid email.', 400);
  const { registration, existing } = await register(
    eventIdOf(req),
    { ticketTypeId: String(b.ticketTypeId ?? ''), name, email: String(b.email), phone: optionalString(b.phone, 40), networkingOptIn: b.networkingOptIn === true, headline: optionalString(b.headline, 80) },
    'public',
    'Online registration'
  );
  // An existing registration's ticket link is only ever sent by email, never to whoever typed the address.
  if (existing) {
    res.status(200).json({ existing: true, status: registration.status });
    return;
  }
  res.status(201).json({ existing: false, registration: publicRegistration(registration) });
}));

publicEventsRouter.post('/events/:eventId/donate', limit('pub-donate', 10, 10 * 60_000), jsonBody(8 * 1024), handle(async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const amount = Number(b.amount);
  if (!Number.isFinite(amount) || amount < 1 || amount > 1_000_000) throw new HubError('Enter an amount from 1 to 1,000,000.', 400);
  const name = optionalString(b.name, 120);
  if (!name) throw new HubError('Enter your name.', 400);
  if (!isEmail(b.email)) throw new HubError('Enter a valid email.', 400);
  const d = await donate(eventIdOf(req), { amount: Math.round(amount * 100) / 100, name, email: String(b.email), message: optionalString(b.message, 300) });
  res.status(201).json({ receiptToken: d.receiptToken, receiptNo: d.receiptNo });
}));

publicEventsRouter.get('/receipts/:token', reads, handle(async (req, res) => {
  const tok = String(req.params.token);
  if (!CODE.test(tok)) throw new HubError('Receipt not found.', 404);
  res.json({ receipt: await receipt(tok) });
}));

publicEventsRouter.get('/certificates/:token', reads, handle(async (req, res) => {
  const tok = String(req.params.token);
  if (!CODE.test(tok)) throw new HubError('Certificate not found.', 404);
  res.json({ certificate: await certificateByToken(tok) });
}));

// ── attendee app ──────────────────────────────────────────────────────────
publicEventsRouter.get('/attendee/:code', reads, handle(async (req, res) => {
  const { registration, ticket } = await attendee(req);
  const setup = await requireSetup(registration.eventId);
  const eventId = setup.eventId;
  const [program, polls, questions, quiz, attempts, certs, regs] = await Promise.all([
    programOf(eventId),
    listKind<Poll>('polls', eventId),
    listKind<Question>('questions', eventId),
    get<Quiz>('quizzes', eventId),
    listKind<QuizAttempt>('quiz_attempts', eventId),
    listKind<Certificate>('certificates', eventId),
    setup.networkingEnabled ? listRegistrations(eventId) : Promise.resolve([] as Registration[]),
  ]);
  const myAttempt = attempts.find((a) => a.registrationId === registration.id);
  const myCert = certs.find((c) => c.registrationId === registration.id);
  res.json({
    event: { id: eventId, title: setup.title, date: setup.date, time: setup.time, location: setup.location, networkingEnabled: setup.networkingEnabled, certificate: setup.certificate.enabled },
    me: { ...publicRegistration(registration), networking: registration.networking },
    ticket: toPublicTicket(ticket),
    ...program,
    polls: polls.filter((p) => p.status !== 'draft').map((p) => ({ ...pollResults(p), myVote: p.votes[registration.id] ?? null })),
    questions: questions
      .filter((q) => q.status !== 'hidden')
      .map((q) => publicQuestion(q, registration.id))
      .sort((a, b) => b.votes - a.votes || b.createdAt.localeCompare(a.createdAt)),
    // Only people who opted in, and only their name and headline.
    people: regs
      .filter((r) => r.status === 'confirmed' && r.networking.optIn && r.id !== registration.id)
      .map((r) => ({ name: r.name, headline: r.networking.headline ?? '' })),
    quiz: quiz?.questions.length
      ? { passMark: quiz.passMark, questions: quiz.questions.map(({ id, text, options }) => ({ id, text, options })), attempt: myAttempt ? { score: myAttempt.score, total: myAttempt.total, passed: myAttempt.passed } : null }
      : null,
    certificate: myCert ? { token: myCert.token } : { blocker: await certificateBlocker(setup, registration) },
  });
}));

const writes = limit('pub-attendee', 60, 60_000);

publicEventsRouter.post('/attendee/:code/polls/:pollId/vote', writes, jsonBody(1024), handle(async (req, res) => {
  const { registration } = await attendee(req);
  res.json({ poll: await vote(registration.eventId, String(req.params.pollId), registration.id, String(req.body.optionId ?? '')) });
}));

publicEventsRouter.post('/attendee/:code/questions', writes, jsonBody(4 * 1024), handle(async (req, res) => {
  const { registration } = await attendee(req);
  const text = optionalString(req.body.text, 300);
  if (!text) throw new HubError('Type a question (up to 300 characters).', 400);
  const q = await askQuestion(registration.eventId, registration, text, req.body.anonymous === true);
  res.status(201).json({ question: publicQuestion(q, registration.id) });
}));

publicEventsRouter.post('/attendee/:code/questions/:id/upvote', writes, handle(async (req, res) => {
  const { registration } = await attendee(req);
  const q = await toggleUpvote(registration.eventId, String(req.params.id), registration.id);
  res.json({ question: publicQuestion(q, registration.id) });
}));

publicEventsRouter.post('/attendee/:code/networking', writes, jsonBody(1024), handle(async (req, res) => {
  const { registration } = await attendee(req);
  const next = await upsertKind<Registration>('registrations', registration.eventId, {
    id: registration.id,
    networking: { optIn: req.body.optIn === true, headline: optionalString(req.body.headline, 80) },
  });
  res.json({ networking: next.networking });
}));

publicEventsRouter.post('/attendee/:code/quiz', writes, jsonBody(4 * 1024), handle(async (req, res) => {
  const { registration } = await attendee(req);
  const answers = Array.isArray(req.body.answers) ? req.body.answers.map((a: unknown) => (Number.isInteger(a) ? (a as number) : -1)) : [];
  res.json({ result: await submitQuiz(registration.eventId, registration, answers) });
}));

publicEventsRouter.post('/attendee/:code/certificate', writes, handle(async (req, res) => {
  const { registration } = await attendee(req);
  const setup = await requireSetup(registration.eventId);
  const cert = await issueCertificate(setup, registration);
  res.json({ token: cert.token });
}));
