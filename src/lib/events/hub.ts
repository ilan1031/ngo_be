// Event hub: everything an organizer sells, runs and follows up for one event, kept on the server
// so attendees, door staff and organizers on different devices all see the same data.
//
// Events themselves are still browser data, so the organizer publishes a snapshot of the event
// (title, date, place) into its setup; the public page and emails read that snapshot.
import { randomBytes, randomInt } from 'crypto';
import { newId } from '../http.js';
import { get, list, mutate, now, type BaseRecord } from '../records.js';
import { sendMail } from '../mailer.js';
import { DEFAULT_ORG, orgOf } from '../tenancy.js';
import { emitWebhook } from '../webhooks.js';
import { recordOf } from '../workspace.js';
import { findByCode, issueTickets, listTickets, setTicketStatus, type TicketRecord } from '../tickets/ticket-store.js';

export class HubError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

const token = () => randomBytes(18).toString('base64url');
const frontend = () => (process.env.PUBLIC_APP_URL || (process.env.ALLOWED_ORIGINS || 'http://localhost:3000').split(',')[0]).replace(/\/+$/, '');

// ── types ─────────────────────────────────────────────────────────────────
export interface TicketType {
  id: string;
  name: string;
  /** In whole currency units; 0 = free. */
  price: number;
  /** 0 = no limit for this type. */
  quantity: number;
  description?: string;
}

export interface EventSetup extends BaseRecord {
  eventId: string;
  /** Owning organization; set when the event is first saved. */
  organizationId?: string;
  title: string;
  date: string;
  time?: string;
  location?: string;
  description?: string;
  category?: string;
  mode?: 'Online' | 'Offline' | 'Hybrid';
  venueAddress?: string;
  meetingLink?: string;
  /** Optional compressed cover data URL returned by the public event API. */
  imageUrl?: string;
  published: boolean;
  /** 0 = no overall limit. */
  capacity: number;
  currency: string;
  ticketTypes: TicketType[];
  donationsEnabled: boolean;
  donationGoal?: number;
  networkingEnabled: boolean;
  certificate: { enabled: boolean; requireQuiz: boolean; signer?: string };
  /** Hours before the start when reminders go out, e.g. [24, 2]. */
  reminderHours: number[];
  updatedBy: string;
}

export type RegistrationStatus = 'confirmed' | 'waitlisted' | 'cancelled';
export type PaymentStatus = 'free' | 'unpaid' | 'paid' | 'refunded';

export interface Registration extends BaseRecord {
  eventId: string;
  ticketTypeId: string;
  ticketTypeName: string;
  price: number;
  name: string;
  email: string;
  phone?: string;
  status: RegistrationStatus;
  payment: PaymentStatus;
  ticketId?: string;
  ticketCode?: string;
  networking: { optIn: boolean; headline?: string };
  source: 'public' | 'staff';
}

export interface Session extends BaseRecord { eventId: string; title: string; start: string; end?: string; room?: string; speakerIds: string[]; description?: string }
export interface Speaker extends BaseRecord { eventId: string; name: string; title?: string; bio?: string; photoUrl?: string }
export interface Sponsor extends BaseRecord { eventId: string; name: string; tier: string; url?: string; logoUrl?: string; booth?: string }
export interface Poll extends BaseRecord { eventId: string; question: string; options: { id: string; text: string }[]; votes: Record<string, string>; status: 'draft' | 'open' | 'closed' }
export interface Question extends BaseRecord { eventId: string; text: string; askedBy: string; registrationId: string; upvotes: string[]; status: 'visible' | 'hidden' | 'answered' }
export interface Donation extends BaseRecord { eventId: string; amount: number; currency: string; name: string; email: string; message?: string; status: 'pledged' | 'received'; receiptNo: string; receiptToken: string }
export interface Quiz extends BaseRecord { eventId: string; passMark: number; questions: { id: string; text: string; options: string[]; answer: number }[] }
export interface QuizAttempt extends BaseRecord { eventId: string; registrationId: string; score: number; total: number; passed: boolean }
export interface Certificate extends BaseRecord { eventId: string; registrationId: string; name: string; eventTitle: string; eventDate: string; signer?: string; token: string }
export interface Campaign extends BaseRecord { eventId: string; subject: string; segment: Segment; recipients: number; sentBy: string }
interface ReminderMark extends BaseRecord { eventId: string; hours: number; recipients: number }

export type Segment = 'all' | 'confirmed' | 'waitlisted' | 'checked_in' | 'not_checked_in' | 'unpaid';

// ── setup ─────────────────────────────────────────────────────────────────
export const DEFAULT_TICKET: TicketType = { id: 'general', name: 'General', price: 0, quantity: 0 };

export function getSetup(eventId: string) {
  return get<EventSetup>('event_setup', eventId);
}

export async function requireSetup(eventId: string, opts: { published?: boolean } = {}): Promise<EventSetup> {
  const setup = await getSetup(eventId);
  if (!setup || (opts.published && !setup.published)) throw new HubError('Event not found.', 404);
  return setup;
}

/** Which organization owns an event: from its setup, else its tickets; undefined if nobody has used it. */
export async function eventOwner(eventId: string): Promise<string | undefined> {
  const setup = await getSetup(eventId);
  if (setup) return orgOf(setup);
  const [ticket] = await listTickets(eventId);
  return ticket ? orgOf(ticket) : undefined;
}

export type SetupInput = Omit<EventSetup, 'id' | 'createdAt' | 'updatedAt' | 'updatedBy'>;

export function saveSetup(input: SetupInput, by: string): Promise<EventSetup> {
  return mutate<EventSetup, EventSetup>('event_setup', (all) => {
    const at = now();
    const i = all.findIndex((s) => s.id === input.eventId);
    if (i >= 0 && orgOf(all[i]) !== (input.organizationId || DEFAULT_ORG)) throw new HubError('Event not found.', 404);
    const next: EventSetup = { ...(i >= 0 ? all[i] : { createdAt: at }), ...input, id: input.eventId, updatedAt: at, updatedBy: by } as EventSetup;
    if (!next.ticketTypes.length) next.ticketTypes = [DEFAULT_TICKET];
    if (i >= 0) all[i] = next;
    else all.push(next);
    return next;
  });
}

// ── registrations, capacity and waitlist ─────────────────────────────────
const live = (r: Registration) => r.status === 'confirmed';

function availability(setup: EventSetup, regs: Registration[]) {
  const confirmed = regs.filter((r) => r.eventId === setup.eventId && live(r));
  const byType = new Map<string, number>();
  for (const r of confirmed) byType.set(r.ticketTypeId, (byType.get(r.ticketTypeId) ?? 0) + 1);
  const eventLeft = setup.capacity > 0 ? Math.max(0, setup.capacity - confirmed.length) : Infinity;
  return {
    confirmed: confirmed.length,
    eventLeft,
    typeLeft: (t: TicketType) => Math.min(eventLeft, t.quantity > 0 ? Math.max(0, t.quantity - (byType.get(t.id) ?? 0)) : Infinity),
  };
}

export async function publicAvailability(setup: EventSetup) {
  const regs = await list<Registration>('registrations', (r) => r.eventId === setup.eventId);
  const a = availability(setup, regs);
  return {
    spotsLeft: Number.isFinite(a.eventLeft) ? a.eventLeft : null,
    ticketTypes: setup.ticketTypes.map((t) => {
      const left = a.typeLeft(t);
      return { id: t.id, name: t.name, price: t.price, description: t.description, left: Number.isFinite(left) ? left : null, soldOut: left <= 0 };
    }),
  };
}

function icsFor(setup: EventSetup): string {
  const [y, m, d] = setup.date.split('-');
  const stamp = now().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const esc = (s = '') => s.replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\n/g, '\\n');
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Amai//Events//EN', 'METHOD:PUBLISH', 'BEGIN:VEVENT',
    `UID:${setup.eventId}@ngo-ops`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${y}${m}${d}`,
    `SUMMARY:${esc(setup.title)}`, `LOCATION:${esc(setup.location)}`, `DESCRIPTION:${esc(setup.description)}`,
    `URL:${frontend()}/e/${setup.eventId}`, 'END:VEVENT', 'END:VCALENDAR', '',
  ].join('\r\n');
}
export const calendarInvite = icsFor;

async function issueFor(setup: EventSetup, reg: Registration, by: string): Promise<TicketRecord> {
  const { tickets } = await issueTickets({
    event: { id: setup.eventId, title: setup.title, date: setup.date, location: setup.location },
    holders: [{ name: reg.name, email: reg.email }],
    issuedBy: by,
    organizationId: orgOf(setup),
  });
  return tickets[0];
}

function confirmationText(setup: EventSetup, reg: Registration): string {
  const lines = [
    `Hi ${reg.name},`,
    '',
    `You're registered for ${setup.title} on ${setup.date}${setup.time ? ` at ${setup.time}` : ''}${setup.location ? `, ${setup.location}` : ''}.`,
    `Ticket: ${reg.ticketTypeName}${reg.price > 0 ? ` (${setup.currency} ${reg.price}, ${reg.payment === 'paid' ? 'paid' : 'pay at the venue'})` : ''}`,
  ];
  if (reg.ticketCode) lines.push('', `Your ticket (show it at the door): ${frontend()}/t/${reg.ticketCode}`, `Event app: ${frontend()}/e/${setup.eventId}/me?code=${reg.ticketCode}`);
  lines.push('', 'A calendar invite is attached.');
  return lines.join('\n');
}

export interface RegisterInput {
  ticketTypeId: string;
  name: string;
  email: string;
  phone?: string;
  networkingOptIn?: boolean;
  headline?: string;
}

/** Registers someone. Full events (or full ticket types) put them on the waitlist instead. */
export async function register(eventId: string, input: RegisterInput, source: Registration['source'], by: string) {
  const setup = await requireSetup(eventId, { published: source === 'public' });
  const type = setup.ticketTypes.find((t) => t.id === input.ticketTypeId);
  if (!type) throw new HubError('Pick a ticket type.', 400);

  const { reg, existing } = await mutate<Registration, { reg: Registration; existing: boolean }>('registrations', (all) => {
    const dup = all.find((r) => r.eventId === eventId && r.status !== 'cancelled' && r.email.toLowerCase() === input.email.toLowerCase());
    if (dup) return { reg: dup, existing: true };
    const a = availability(setup, all);
    const at = now();
    const r: Registration = {
      id: newId('reg'),
      eventId,
      ticketTypeId: type.id,
      ticketTypeName: type.name,
      price: type.price,
      name: input.name,
      email: input.email,
      phone: input.phone,
      status: a.typeLeft(type) > 0 ? 'confirmed' : 'waitlisted',
      payment: type.price > 0 ? 'unpaid' : 'free',
      networking: { optIn: !!input.networkingOptIn, headline: input.headline },
      source,
      createdAt: at,
      updatedAt: at,
    };
    all.push(r);
    return { reg: r, existing: false };
  });
  if (existing) return { registration: reg, existing: true };

  let final = reg;
  if (reg.status === 'confirmed') {
    const ticket = await issueFor(setup, reg, by);
    final = await patchRegistration(reg.id, { ticketId: ticket.id, ticketCode: ticket.code });
    await sendMail({ to: reg.email, subject: `You're in: ${setup.title}`, text: confirmationText(setup, final), kind: 'confirmation', eventId, ics: icsFor(setup) });
  } else {
    await sendMail({
      to: reg.email,
      subject: `Waitlist: ${setup.title}`,
      text: `Hi ${reg.name},\n\n${setup.title} is full, so you're on the waitlist. We'll email your ticket if a spot opens.`,
      kind: 'waitlist',
      eventId,
    });
  }
  emitWebhook('registration.created', publicRegistration(final), orgOf(setup));
  return { registration: final, existing: false };
}

async function patchRegistration(id: string, patch: Partial<Registration>): Promise<Registration> {
  return mutate<Registration, Registration>('registrations', (all) => {
    const i = all.findIndex((r) => r.id === id);
    if (i < 0) throw new HubError('Registration not found.', 404);
    all[i] = { ...all[i], ...patch, updatedAt: now() };
    return all[i];
  });
}

/** Gives freed seats to the waitlist, oldest first. Returns who was promoted. */
export async function promoteWaitlist(eventId: string, by: string): Promise<Registration[]> {
  const setup = await requireSetup(eventId);
  const promoted = await mutate<Registration, Registration[]>('registrations', (all) => {
    const out: Registration[] = [];
    const waiting = all.filter((r) => r.eventId === eventId && r.status === 'waitlisted').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const w of waiting) {
      const type = setup.ticketTypes.find((t) => t.id === w.ticketTypeId) ?? setup.ticketTypes[0];
      if (availability(setup, all).typeLeft(type) <= 0) continue;
      w.status = 'confirmed';
      w.updatedAt = now();
      out.push(w);
    }
    return out;
  });
  const result: Registration[] = [];
  for (const r of promoted) {
    const ticket = await issueFor(setup, r, by);
    const done = await patchRegistration(r.id, { ticketId: ticket.id, ticketCode: ticket.code });
    await sendMail({ to: r.email, subject: `A spot opened: ${setup.title}`, text: confirmationText(setup, done), kind: 'promotion', eventId, ics: icsFor(setup) });
    emitWebhook('registration.updated', publicRegistration(done), orgOf(setup));
    result.push(done);
  }
  return result;
}

/** Staff changes: mark paid, refund, cancel, restore. Freed seats go to the waitlist. */
export async function updateRegistration(id: string, change: { status?: RegistrationStatus; payment?: PaymentStatus }, by: string) {
  const current = (await list<Registration>('registrations', (r) => r.id === id))[0];
  if (!current) throw new HubError('Registration not found.', 404);
  const patch: Partial<Registration> = {};
  if (change.payment) {
    if (current.price === 0 && change.payment !== 'free') throw new HubError('This is a free ticket.', 400);
    patch.payment = change.payment;
    // A refund ends the booking.
    if (change.payment === 'refunded') patch.status = 'cancelled';
  }
  if (change.status) patch.status = change.status;
  const next = await patchRegistration(id, patch);

  if (next.status === 'cancelled' && current.status !== 'cancelled') {
    if (next.ticketId) await setTicketStatus(next.ticketId, 'cancelled').catch(() => undefined);
    await promoteWaitlist(next.eventId, by);
  }
  if (next.status === 'confirmed' && current.status === 'cancelled' && next.ticketId) {
    await setTicketStatus(next.ticketId, 'valid').catch(() => undefined);
  }
  emitWebhook('registration.updated', publicRegistration(next), orgOf((await getSetup(next.eventId)) ?? {}));
  return next;
}

export function listRegistrations(eventId: string) {
  return list<Registration>('registrations', (r) => r.eventId === eventId);
}

/** What the attendee app may show about a registration (never other people's contact details). */
export function publicRegistration(r: Registration) {
  return { id: r.id, eventId: r.eventId, name: r.name, ticketTypeName: r.ticketTypeName, status: r.status, payment: r.payment, price: r.price, ticketCode: r.ticketCode };
}

/** The attendee behind a ticket link, for the attendee app. */
export async function attendeeByCode(code: string): Promise<{ registration?: Registration; ticket: TicketRecord }> {
  const ticket = await findByCode(code);
  if (!ticket) throw new HubError('Ticket not found.', 404);
  const registration = (await list<Registration>('registrations', (r) => r.ticketId === ticket.id))[0];
  return { registration, ticket };
}

// ── generic program items (sessions, speakers, sponsors) ─────────────────
export type ProgramKind = 'sessions' | 'speakers' | 'sponsors';

export async function listKind<T extends BaseRecord>(kind: string, eventId: string): Promise<T[]> {
  return list<T>(kind, (r) => r.eventId === eventId);
}

export function upsertKind<T extends BaseRecord>(kind: string, eventId: string, item: (Partial<T> | Record<string, unknown>) & { id?: string }): Promise<T> {
  return mutate<T, T>(kind, (all) => {
    const at = now();
    const i = item.id ? all.findIndex((r) => r.id === item.id && r.eventId === eventId) : -1;
    if (item.id && i < 0) throw new HubError('Not found.', 404);
    const next = { ...(i >= 0 ? all[i] : { id: newId(kind.slice(0, 3)), createdAt: at }), ...item, eventId, updatedAt: at } as T;
    if (i >= 0) all[i] = next;
    else all.push(next);
    return next;
  });
}

export function removeKind(kind: string, eventId: string, id: string): Promise<void> {
  return mutate<BaseRecord, void>(kind, (all) => {
    const i = all.findIndex((r) => r.id === id && r.eventId === eventId);
    if (i < 0) throw new HubError('Not found.', 404);
    all.splice(i, 1);
  });
}

// ── polls and Q&A ─────────────────────────────────────────────────────────
export function pollResults(p: Poll) {
  const counts: Record<string, number> = Object.fromEntries(p.options.map((o) => [o.id, 0]));
  for (const v of Object.values(p.votes)) if (v in counts) counts[v] += 1;
  return { id: p.id, question: p.question, status: p.status, total: Object.keys(p.votes).length, options: p.options.map((o) => ({ ...o, votes: counts[o.id] })) };
}

export function vote(eventId: string, pollId: string, registrationId: string, optionId: string) {
  return mutate<Poll, ReturnType<typeof pollResults>>('polls', (all) => {
    const p = all.find((x) => x.id === pollId && x.eventId === eventId);
    if (!p || p.status !== 'open') throw new HubError('This poll is not open.', 409);
    if (!p.options.some((o) => o.id === optionId)) throw new HubError('Pick one of the options.', 400);
    p.votes[registrationId] = optionId; // one vote per attendee; voting again changes it
    p.updatedAt = now();
    return pollResults(p);
  });
}

export function askQuestion(eventId: string, reg: Registration, text: string, anonymous: boolean) {
  return mutate<Question, Question>('questions', (all) => {
    const mine = all.filter((q) => q.registrationId === reg.id && q.eventId === eventId).length;
    if (mine >= 10) throw new HubError('You have asked the most questions allowed.', 429);
    const at = now();
    const q: Question = { id: newId('q'), eventId, text, askedBy: anonymous ? 'Anonymous' : reg.name, registrationId: reg.id, upvotes: [], status: 'visible', createdAt: at, updatedAt: at };
    all.push(q);
    return q;
  });
}

export function toggleUpvote(eventId: string, questionId: string, registrationId: string) {
  return mutate<Question, Question>('questions', (all) => {
    const q = all.find((x) => x.id === questionId && x.eventId === eventId && x.status !== 'hidden');
    if (!q) throw new HubError('Question not found.', 404);
    q.upvotes = q.upvotes.includes(registrationId) ? q.upvotes.filter((u) => u !== registrationId) : [...q.upvotes, registrationId];
    q.updatedAt = now();
    return q;
  });
}

export const publicQuestion = (q: Question, viewer?: string) => ({
  id: q.id,
  text: q.text,
  askedBy: q.askedBy,
  votes: q.upvotes.length,
  upvoted: !!viewer && q.upvotes.includes(viewer),
  answered: q.status === 'answered',
  createdAt: q.createdAt,
});

// ── donations ─────────────────────────────────────────────────────────────
export async function donate(eventId: string, input: { amount: number; name: string; email: string; message?: string }) {
  const setup = await requireSetup(eventId, { published: true });
  if (!setup.donationsEnabled) throw new HubError('This event is not taking donations.', 409);
  const at = now();
  const year = at.slice(0, 4);
  const d: Donation = {
    id: newId('don'),
    eventId,
    amount: input.amount,
    currency: setup.currency,
    name: input.name,
    email: input.email,
    message: input.message,
    status: 'pledged',
    receiptNo: `R-${year}-${String(randomInt(100000, 999999))}`,
    receiptToken: token(),
    createdAt: at,
    updatedAt: at,
  };
  await mutate<Donation, void>('donations', (all) => {
    all.push(d);
  });
  await sendMail({
    to: d.email,
    subject: `Thank you for supporting ${setup.title}`,
    text: `Hi ${d.name},\n\nThank you for your pledge of ${d.currency} ${d.amount} to ${setup.title}.\nReceipt ${d.receiptNo}: ${frontend()}/r/${d.receiptToken}\n\nThe receipt shows "received" once the organizer confirms your payment.`,
    kind: 'receipt',
    eventId,
  });
  emitWebhook('donation.created', { id: d.id, eventId, amount: d.amount, currency: d.currency, status: d.status, receiptNo: d.receiptNo }, orgOf(setup));
  return d;
}

export async function receipt(tok: string) {
  const d = (await list<Donation>('donations', (x) => x.receiptToken === tok))[0];
  if (!d) throw new HubError('Receipt not found.', 404);
  const setup = await getSetup(d.eventId);
  return { receiptNo: d.receiptNo, name: d.name, amount: d.amount, currency: d.currency, status: d.status, date: d.createdAt.slice(0, 10), eventTitle: setup?.title ?? 'Event', message: d.message };
}

// ── quiz and certificates ─────────────────────────────────────────────────
export async function submitQuiz(eventId: string, reg: Registration, answers: number[]) {
  const quiz = await get<Quiz>('quizzes', eventId);
  if (!quiz || !quiz.questions.length) throw new HubError('This event has no quiz.', 404);
  const score = quiz.questions.reduce((n, q, i) => n + (answers[i] === q.answer ? 1 : 0), 0);
  const total = quiz.questions.length;
  const passed = (score / total) * 100 >= quiz.passMark;
  const attempt = await mutate<QuizAttempt, QuizAttempt>('quiz_attempts', (all) => {
    const at = now();
    const prev = all.find((a) => a.eventId === eventId && a.registrationId === reg.id);
    // Keep the best attempt.
    if (prev && prev.score >= score) return prev;
    const next: QuizAttempt = { id: prev?.id ?? newId('qa'), eventId, registrationId: reg.id, score, total, passed, createdAt: prev?.createdAt ?? at, updatedAt: at };
    if (prev) Object.assign(prev, next);
    else all.push(next);
    return next;
  });
  return { score, total, passed, best: attempt };
}

/** Why a registration cannot get a certificate yet, or null when it can. */
export async function certificateBlocker(setup: EventSetup, reg: Registration): Promise<string | null> {
  if (!setup.certificate.enabled) return 'This event does not give certificates.';
  if (reg.status !== 'confirmed') return 'Only confirmed attendees get certificates.';
  const ticket = reg.ticketId ? (await listTickets(setup.eventId)).find((t) => t.id === reg.ticketId) : undefined;
  if (ticket?.status !== 'checked_in') return 'Certificates unlock after you check in.';
  if (setup.certificate.requireQuiz) {
    const attempt = (await list<QuizAttempt>('quiz_attempts', (a) => a.registrationId === reg.id && a.eventId === setup.eventId))[0];
    if (!attempt?.passed) return 'Pass the quiz to unlock your certificate.';
  }
  return null;
}

export async function issueCertificate(setup: EventSetup, reg: Registration): Promise<Certificate> {
  const blocker = await certificateBlocker(setup, reg);
  if (blocker) throw new HubError(blocker, 409);
  const { cert, fresh } = await mutate<Certificate, { cert: Certificate; fresh: boolean }>('certificates', (all) => {
    const prev = all.find((c) => c.registrationId === reg.id && c.eventId === setup.eventId);
    if (prev) return { cert: prev, fresh: false };
    const at = now();
    const c: Certificate = { id: newId('cert'), eventId: setup.eventId, registrationId: reg.id, name: reg.name, eventTitle: setup.title, eventDate: setup.date, signer: setup.certificate.signer, token: token(), createdAt: at, updatedAt: at };
    all.push(c);
    return { cert: c, fresh: true };
  });
  if (fresh) {
    await sendMail({ to: reg.email, subject: `Your certificate: ${setup.title}`, text: `Hi ${reg.name},\n\nYour certificate of participation is ready: ${frontend()}/c/${cert.token}`, kind: 'certificate', eventId: setup.eventId });
    emitWebhook('certificate.issued', { eventId: setup.eventId, registrationId: reg.id, name: reg.name }, orgOf(setup));
  }
  return cert;
}

/** Staff action: certificates for everyone who qualifies. */
export async function issueAllCertificates(eventId: string) {
  const setup = await requireSetup(eventId);
  const regs = await listRegistrations(eventId);
  let issued = 0;
  let skipped = 0;
  for (const r of regs) {
    if (await certificateBlocker(setup, r)) skipped += 1;
    else {
      await issueCertificate(setup, r);
      issued += 1;
    }
  }
  return { issued, skipped };
}

export async function certificateByToken(tok: string) {
  const c = (await list<Certificate>('certificates', (x) => x.token === tok))[0];
  if (!c) throw new HubError('Certificate not found.', 404);
  return { name: c.name, eventTitle: c.eventTitle, eventDate: c.eventDate, signer: c.signer, issuedAt: c.createdAt.slice(0, 10), id: c.id.slice(-8).toUpperCase() };
}

// ── messages: campaigns and reminders ────────────────────────────────────
async function segmentRecipients(eventId: string, segment: Segment) {
  const regs = await listRegistrations(eventId);
  const tickets = new Map((await listTickets(eventId)).map((t) => [t.id, t]));
  const checked = (r: Registration) => !!r.ticketId && tickets.get(r.ticketId)?.status === 'checked_in';
  const pick: Record<Segment, (r: Registration) => boolean> = {
    all: (r) => r.status !== 'cancelled',
    confirmed: (r) => r.status === 'confirmed',
    waitlisted: (r) => r.status === 'waitlisted',
    checked_in: (r) => r.status === 'confirmed' && checked(r),
    not_checked_in: (r) => r.status === 'confirmed' && !checked(r),
    unpaid: (r) => r.status === 'confirmed' && r.payment === 'unpaid',
  };
  return regs.filter(pick[segment]);
}

export async function sendCampaign(eventId: string, input: { subject: string; body: string; segment: Segment }, by: string) {
  await requireSetup(eventId);
  const recipients = await segmentRecipients(eventId, input.segment);
  if (!recipients.length) throw new HubError('Nobody is in that group yet.', 409);
  const at = now();
  const campaign: Campaign = { id: newId('cmp'), eventId, subject: input.subject, segment: input.segment, recipients: recipients.length, sentBy: by, createdAt: at, updatedAt: at };
  for (const r of recipients) {
    await sendMail({ to: r.email, subject: input.subject, text: input.body.replaceAll('{name}', r.name), kind: 'campaign', eventId, campaignId: campaign.id });
  }
  await mutate<Campaign, void>('campaigns', (all) => {
    all.push(campaign);
  });
  return campaign;
}

/** Sends any reminders now due. Safe to call repeatedly: each (event, hours) goes out once. */
export async function runReminders(at = new Date()) {
  const setups = await list<EventSetup>('event_setup', (s) => s.published && s.reminderHours.length > 0);
  const sent = new Set((await list<ReminderMark>('reminders')).map((m) => m.id));
  let messages = 0;
  for (const s of setups) {
    const start = new Date(`${s.date}T${toClock(s.time)}:00`);
    for (const h of s.reminderHours) {
      const key = `${s.eventId}:${h}`;
      const due = start.getTime() - h * 3_600_000;
      if (sent.has(key) || at.getTime() < due || at.getTime() >= start.getTime()) continue;
      const recipients = await segmentRecipients(s.eventId, 'confirmed');
      for (const r of recipients) {
        await sendMail({
          to: r.email,
          subject: `Reminder: ${s.title} ${h >= 24 ? `in ${Math.round(h / 24)} day${h >= 48 ? 's' : ''}` : `in ${h} hour${h === 1 ? '' : 's'}`}`,
          text: `Hi ${r.name},\n\n${s.title} starts ${s.date}${s.time ? ` at ${s.time}` : ''}${s.location ? `, ${s.location}` : ''}.${r.ticketCode ? `\nYour ticket: ${frontend()}/t/${r.ticketCode}` : ''}`,
          kind: 'reminder',
          eventId: s.eventId,
        });
        messages += 1;
      }
      const stamp = now();
      await mutate<ReminderMark, void>('reminders', (all) => {
        all.push({ id: key, eventId: s.eventId, hours: h, recipients: recipients.length, createdAt: stamp, updatedAt: stamp });
      });
    }
  }
  return { messages };
}

/** "08:00 AM" / "14:30" -> "08:00" / "14:30"; unknown -> "09:00". */
function toClock(t?: string): string {
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i.exec((t || '').trim());
  if (!m) return '09:00';
  let h = Number(m[1]);
  if (m[3]) h = (h % 12) + (m[3].toUpperCase() === 'PM' ? 12 : 0);
  return `${String(h).padStart(2, '0')}:${m[2]}`;
}

// ── analytics ─────────────────────────────────────────────────────────────
export async function analytics(eventId: string) {
  const setup = await requireSetup(eventId);
  const [regs, tickets, donations, polls, questions, attempts, certs, outbox] = await Promise.all([
    listRegistrations(eventId),
    listTickets(eventId),
    listKind<Donation>('donations', eventId),
    listKind<Poll>('polls', eventId),
    listKind<Question>('questions', eventId),
    listKind<QuizAttempt>('quiz_attempts', eventId),
    listKind<Certificate>('certificates', eventId),
    list<{ eventId?: string; status: string } & BaseRecord>('outbox', (m) => m.eventId === eventId),
  ]);
  const confirmed = regs.filter((r) => r.status === 'confirmed');
  const checkedIds = new Set(tickets.filter((t) => t.status === 'checked_in').map((t) => t.id));
  const byDay = new Map<string, number>();
  for (const r of regs) byDay.set(r.createdAt.slice(0, 10), (byDay.get(r.createdAt.slice(0, 10)) ?? 0) + 1);
  const days = [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b));
  let running = 0;
  return {
    currency: setup.currency,
    capacity: setup.capacity,
    registrations: { total: regs.length, confirmed: confirmed.length, waitlisted: regs.filter((r) => r.status === 'waitlisted').length, cancelled: regs.filter((r) => r.status === 'cancelled').length },
    checkedIn: confirmed.filter((r) => r.ticketId && checkedIds.has(r.ticketId)).length,
    revenue: {
      paid: confirmed.filter((r) => r.payment === 'paid').reduce((n, r) => n + r.price, 0),
      unpaid: confirmed.filter((r) => r.payment === 'unpaid').reduce((n, r) => n + r.price, 0),
      refunded: regs.filter((r) => r.payment === 'refunded').reduce((n, r) => n + r.price, 0),
    },
    byTicketType: setup.ticketTypes.map((t) => ({ name: t.name, count: confirmed.filter((r) => r.ticketTypeId === t.id).length })),
    timeline: days.map(([date, count]) => ({ date, count, total: (running += count) })),
    donations: { count: donations.length, pledged: donations.reduce((n, d) => n + d.amount, 0), received: donations.filter((d) => d.status === 'received').reduce((n, d) => n + d.amount, 0), goal: setup.donationGoal ?? null },
    engagement: {
      pollVotes: polls.reduce((n, p) => n + Object.keys(p.votes).length, 0),
      questions: questions.length,
      quizAttempts: attempts.length,
      quizPassed: attempts.filter((a) => a.passed).length,
      certificates: certs.length,
      networking: confirmed.filter((r) => r.networking.optIn).length,
    },
    email: { total: outbox.length, sent: outbox.filter((m) => m.status === 'sent').length, notSent: outbox.filter((m) => m.status === 'not_sent').length, failed: outbox.filter((m) => m.status === 'failed').length },
  };
}

// ── NAAC / IQAC event proof report ───────────────────────────────────────
export interface NaacReport extends BaseRecord {
  eventId: string;
  /** NAAC criterion 1-7; 0 = not chosen. */
  criterion: number;
  metric?: string;
  academicYear?: string;
  department?: string;
  eventType?: string;
  coordinator?: string;
  resourcePerson?: string;
  objectives?: string;
  outcomes?: string;
  feedback?: string;
  updatedBy: string;
}

export type NaacInput = Omit<NaacReport, 'id' | 'eventId' | 'createdAt' | 'updatedAt' | 'updatedBy'>;

export function saveNaacReport(eventId: string, input: NaacInput, by: string): Promise<NaacReport> {
  return mutate<NaacReport, NaacReport>('naac_reports', (all) => {
    const at = now();
    const i = all.findIndex((r) => r.id === eventId);
    const next: NaacReport = { ...input, id: eventId, eventId, createdAt: i >= 0 ? all[i].createdAt : at, updatedAt: at, updatedBy: by };
    if (i >= 0) all[i] = next;
    else all.push(next);
    return next;
  });
}

async function calendarEvent(eventId: string) {
  const record = await recordOf('events', eventId);
  if (!record) return undefined;
  const d = record.data;
  const field = (...values: unknown[]) => values.find((v): v is string => typeof v === 'string' && !!v);
  return {
    title: field(d.title) ?? 'Event',
    date: field(d.date)?.slice(0, 10) ?? '',
    time: field(d.startTime, d.time),
    location: field(d.venue, d.location),
    category: field(d.category),
    description: field(d.description),
  };
}

/** Saved details plus the participation evidence taken from registrations, tickets, check-ins and certificates. */
export async function naacReport(eventId: string) {
  // An event with no registration setup still gets a report, from its calendar record.
  const event = (await getSetup(eventId)) ?? (await calendarEvent(eventId));
  if (!event) throw new HubError('Event not found.', 404);
  const [report, regs, tickets, certs] = await Promise.all([
    get<NaacReport>('naac_reports', eventId),
    listRegistrations(eventId),
    listTickets(eventId),
    listKind<Certificate>('certificates', eventId),
  ]);
  const checkedAt = new Map(tickets.filter((t) => t.status === 'checked_in').map((t) => [t.id, t.checkedInAt]));
  const certified = new Set(certs.map((c) => c.registrationId));
  const registered = regs
    .filter((r) => r.status === 'confirmed')
    .map((r) => {
      const attended = !!r.ticketId && checkedAt.has(r.ticketId);
      return { name: r.name, category: r.ticketTypeName, attended, checkedInAt: attended ? checkedAt.get(r.ticketId!) : undefined, certificate: certified.has(r.id) };
    });
  // People ticketed by an online form or by the organizer have no registration; they took part too.
  // A ticket belonging to any registration, whatever its status, is already accounted for above.
  const fromRegistration = new Set(regs.map((r) => r.ticketId));
  const ticketed = tickets
    .filter((t) => t.status !== 'cancelled' && !fromRegistration.has(t.id))
    .map((t) => ({ name: t.holderName, category: t.submissionId ? 'Online form' : 'Ticket', attended: t.status === 'checked_in', checkedInAt: checkedAt.get(t.id), certificate: false }));
  const participants = [...registered, ...ticketed].sort((a, b) => a.name.localeCompare(b.name));
  return {
    event: { title: event.title, date: event.date, time: event.time, location: event.location, category: event.category, description: event.description },
    report: report ?? null,
    participants,
    totals: { registered: participants.length, attended: participants.filter((p) => p.attended).length, certificates: certs.length },
  };
}
