// Event hub: setup, registration with capacity and waitlist, payments, program, attendee app
// (polls, Q&A, networking, quiz, certificates), donations, messages, analytics and webhooks.
import { beforeAll, describe, expect, it } from 'vitest';
import { FRONTEND_ORIGIN, login, provisionUser, SEED, send } from '../helpers.js';
import { runReminders } from '../../src/lib/events/hub.js';

let admin: string;
let volunteer: string;
const EV = 'ev-hub-test';
const hub = (path: string, init: Parameters<typeof send>[1] = {}) => send(`/api/v1/event-hub/${EV}${path}`, { cookie: admin, ...init });
const pub = (path: string, body?: object, ip = '203.0.113.9') => send(`/api/public${path}`, { body, headers: { 'x-forwarded-for': ip } });

const SETUP = {
  title: 'Medical Camp Training',
  date: '2026-12-10',
  time: '09:00 AM',
  location: 'District 4',
  description: 'Hands-on training.',
  published: true,
  capacity: 2,
  currency: 'USD',
  ticketTypes: [
    { id: 'free', name: 'Volunteer', price: 0, quantity: 0 },
    { id: 'vip', name: 'Supporter', price: 25, quantity: 0 },
  ],
  donationsEnabled: true,
  donationGoal: 1000,
  certificate: { enabled: true, requireQuiz: true, signer: 'Dr. Ada' },
  reminderHours: [24],
};

let codeA = '';
let regA = '';

beforeAll(async () => {
  admin = await login(SEED.superAdmin);
  volunteer = (await provisionUser(admin, 'hub.vol@abielan.in', 'Volunteer')).cookie;
});

describe('setup and the public page', () => {
  it('hides an event until it is saved and published', async () => {
    expect((await pub(`/events/${EV}`)).status).toBe(404);
    expect((await hub('', { method: 'put', body: { ...SETUP, published: false } })).status).toBe(200);
    expect((await pub(`/events/${EV}`)).status).toBe(404);
  });

  it('publishes ticket types with live availability', async () => {
    const res = await hub('', { method: 'put', body: SETUP });
    expect(res.status).toBe(200);
    const page = await pub(`/events/${EV}`);
    expect(page.status).toBe(200);
    expect(page.body.event).toMatchObject({ title: SETUP.title, spotsLeft: 2, donationsEnabled: true });
    expect(page.body.event.ticketTypes.map((t: { id: string }) => t.id)).toEqual(['free', 'vip']);
  });

  it('is for event editors only', async () => {
    expect((await send(`/api/v1/event-hub/${EV}`, { cookie: volunteer })).status).toBe(403);
    expect((await send(`/api/v1/event-hub/${EV}`)).status).toBe(401);
  });

  it('validates the setup', async () => {
    expect((await hub('', { method: 'put', body: { ...SETUP, date: 'soon' } })).status).toBe(400);
    expect((await hub('', { method: 'put', body: { ...SETUP, ticketTypes: [{ name: '', price: 1 }] } })).status).toBe(400);
  });
});

describe('registration, capacity and waitlist', () => {
  it('confirms a free registration, issues a QR ticket and records the confirmation email', async () => {
    const res = await pub(`/events/${EV}/register`, { ticketTypeId: 'free', name: 'Asha', email: 'asha@example.org', networkingOptIn: true, headline: 'Nurse' });
    expect(res.status).toBe(201);
    expect(res.body.registration).toMatchObject({ status: 'confirmed', payment: 'free' });
    expect(res.body.registration.ticketCode).toMatch(/^[A-Za-z0-9_-]{24}$/);
    codeA = res.body.registration.ticketCode;
    regA = res.body.registration.id;
    const msgs = await hub('/messages');
    expect(msgs.body.outbox[0]).toMatchObject({ to: 'asha@example.org', kind: 'confirmation', status: 'not_sent' });
    expect(msgs.body.mailConfigured).toBe(false);
  });

  it('does not reveal a ticket to someone re-entering a registered email', async () => {
    const res = await pub(`/events/${EV}/register`, { ticketTypeId: 'free', name: 'Imposter', email: 'ASHA@example.org' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ existing: true, status: 'confirmed' });
  });

  it('marks paid tickets unpaid until staff confirm payment', async () => {
    const res = await pub(`/events/${EV}/register`, { ticketTypeId: 'vip', name: 'Ben', email: 'ben@example.org' });
    expect(res.body.registration).toMatchObject({ status: 'confirmed', payment: 'unpaid', price: 25 });
  });

  it('puts people on the waitlist once the event is full', async () => {
    const res = await pub(`/events/${EV}/register`, { ticketTypeId: 'free', name: 'Cara', email: 'cara@example.org' });
    expect(res.body.registration).toMatchObject({ status: 'waitlisted' });
    expect(res.body.registration.ticketCode).toBeUndefined();
    expect((await pub(`/events/${EV}`)).body.event.spotsLeft).toBe(0);
  });

  it('moves a refund to cancelled and gives the seat to the waitlist', async () => {
    const regs = (await hub('/registrations')).body.registrations;
    const ben = regs.find((r: { email: string }) => r.email === 'ben@example.org');
    expect((await hub(`/registrations/${ben.id}`, { method: 'patch', body: { payment: 'paid' } })).body.registration.payment).toBe('paid');
    const refunded = await hub(`/registrations/${ben.id}`, { method: 'patch', body: { payment: 'refunded' } });
    expect(refunded.body.registration).toMatchObject({ payment: 'refunded', status: 'cancelled' });
    const after = (await hub('/registrations')).body.registrations;
    expect(after.find((r: { email: string }) => r.email === 'cara@example.org')).toMatchObject({ status: 'confirmed' });
    const kinds = (await hub('/messages')).body.outbox.map((m: { kind: string }) => m.kind);
    expect(kinds).toContain('promotion');
  });

  it('rejects bad input and cross-origin posts', async () => {
    expect((await pub(`/events/${EV}/register`, { ticketTypeId: 'nope', name: 'X', email: 'x@example.org' })).status).toBe(400);
    expect((await pub(`/events/${EV}/register`, { ticketTypeId: 'free', name: 'X', email: 'bad' })).status).toBe(400);
    const cross = await send(`/api/public/events/${EV}/register`, { body: { ticketTypeId: 'free', name: 'X', email: 'x@example.org' }, headers: { origin: 'https://evil.example' } });
    expect(cross.status).toBe(403);
    // Allowed origin passes the gate.
    const ok = await send(`/api/public/events/${EV}/register`, { body: { ticketTypeId: 'free', name: 'Dee', email: 'dee@example.org' }, headers: { origin: FRONTEND_ORIGIN, 'x-forwarded-for': '203.0.113.50' } });
    expect(ok.status).toBe(201);
  });
});

describe('program and the attendee app', () => {
  it('shows sessions, speakers and sponsors on the public page', async () => {
    const sp = await hub('/program/speakers', { body: { name: 'Dr. Ada', title: 'Trauma lead' } });
    expect(sp.status).toBe(201);
    expect((await hub('/program/sessions', { body: { title: 'Triage basics', start: '09:30', end: '10:30', room: 'Hall A', speakerIds: [sp.body.item.id] } })).status).toBe(201);
    expect((await hub('/program/sponsors', { body: { name: 'Health Co', tier: 'Gold', url: 'https://health.example' } })).status).toBe(201);
    expect((await hub('/program/sponsors', { body: { name: 'Bad', tier: 'Diamond' } })).status).toBe(400);
    expect((await hub('/program/sessions', { body: { title: 'X', start: '9am' } })).status).toBe(400);
    const page = (await pub(`/events/${EV}`)).body;
    expect(page.sessions[0]).toMatchObject({ title: 'Triage basics', room: 'Hall A' });
    expect(page.speakers[0].name).toBe('Dr. Ada');
    expect(page.sponsors[0]).toMatchObject({ name: 'Health Co', tier: 'Gold' });
  });

  it('opens the attendee app with the ticket code, showing only opted-in people', async () => {
    const res = await pub(`/attendee/${codeA}`);
    expect(res.status).toBe(200);
    expect(res.body.me).toMatchObject({ name: 'Asha', status: 'confirmed' });
    expect(res.body.people.every((p: object) => !('email' in p))).toBe(true);
    expect((await pub('/attendee/not-a-real-code-1234567')).status).toBe(404);
  });

  it('runs live polls: one vote per attendee, changeable', async () => {
    const poll = await hub('/polls', { body: { question: 'Best session?', options: ['Triage', 'Logistics'] } });
    expect(poll.status).toBe(201);
    const id = poll.body.poll.id;
    expect((await pub(`/attendee/${codeA}/polls/${id}/vote`, { optionId: 'o1' })).status).toBe(409); // still a draft
    await hub(`/polls/${id}`, { method: 'patch', body: { status: 'open' } });
    await pub(`/attendee/${codeA}/polls/${id}/vote`, { optionId: 'o1' });
    const again = await pub(`/attendee/${codeA}/polls/${id}/vote`, { optionId: 'o2' });
    expect(again.body.poll.total).toBe(1);
    expect(again.body.poll.options.find((o: { id: string }) => o.id === 'o2').votes).toBe(1);
  });

  it('takes questions with upvotes; staff can hide them', async () => {
    const q = await pub(`/attendee/${codeA}/questions`, { text: 'Is there parking?' });
    expect(q.status).toBe(201);
    const up = await pub(`/attendee/${codeA}/questions/${q.body.question.id}/upvote`, {});
    expect(up.body.question).toMatchObject({ votes: 1, upvoted: true });
    await hub(`/questions/${q.body.question.id}`, { method: 'patch', body: { status: 'hidden' } });
    expect((await pub(`/attendee/${codeA}`)).body.questions).toHaveLength(0);
  });

  it('unlocks certificates only after check-in and a passed quiz', async () => {
    await hub('/quiz', { method: 'put', body: { passMark: 50, questions: [{ text: '2+2?', options: ['3', '4'], answer: 1 }] } });
    let app = (await pub(`/attendee/${codeA}`)).body;
    expect(app.certificate.blocker).toMatch(/check in/);
    const checked = await send('/api/v1/tickets/check-in', { cookie: admin, body: { eventId: EV, code: codeA } });
    expect(checked.status).toBe(200);
    app = (await pub(`/attendee/${codeA}`)).body;
    expect(app.certificate.blocker).toMatch(/quiz/);
    expect((await pub(`/attendee/${codeA}/quiz`, { answers: [0] })).body.result.passed).toBe(false);
    expect((await pub(`/attendee/${codeA}/quiz`, { answers: [1] })).body.result.passed).toBe(true);
    const cert = await pub(`/attendee/${codeA}/certificate`, {});
    expect(cert.status).toBe(200);
    const view = await pub(`/certificates/${cert.body.token}`);
    expect(view.body.certificate).toMatchObject({ name: 'Asha', eventTitle: SETUP.title, signer: 'Dr. Ada' });
  });
});

describe('donations, messages and analytics', () => {
  it('records a pledge with a receipt that staff can mark received', async () => {
    const d = await pub(`/events/${EV}/donate`, { amount: 50, name: 'Fay', email: 'fay@example.org' });
    expect(d.status).toBe(201);
    expect(d.body.receiptNo).toMatch(/^R-\d{4}-\d{6}$/);
    expect((await pub(`/receipts/${d.body.receiptToken}`)).body.receipt).toMatchObject({ amount: 50, status: 'pledged' });
    const list = (await hub('/donations')).body.donations;
    await hub(`/donations/${list[0].id}`, { method: 'patch', body: { status: 'received' } });
    expect((await pub(`/receipts/${d.body.receiptToken}`)).body.receipt.status).toBe('received');
    expect((await pub(`/events/${EV}/donate`, { amount: 0, name: 'X', email: 'x@example.org' })).status).toBe(400);
  });

  it('sends a campaign to one group, with {name} filled in', async () => {
    const res = await hub('/campaigns', { body: { subject: 'Bring water', body: 'Hi {name}, bring water.', segment: 'checked_in' } });
    expect(res.status).toBe(201);
    expect(res.body.campaign.recipients).toBe(1);
    const mail = (await hub('/messages')).body.outbox.find((m: { kind: string }) => m.kind === 'campaign');
    expect(mail).toMatchObject({ to: 'asha@example.org', text: 'Hi Asha, bring water.' });
  });

  it('sends each reminder once when it falls due', async () => {
    const dueAt = new Date('2026-12-09T10:00:00');
    const first = await runReminders(dueAt);
    expect(first.messages).toBeGreaterThan(0);
    expect((await runReminders(dueAt)).messages).toBe(0);
  });

  it('reports registrations, check-ins, revenue and engagement', async () => {
    const a = (await hub('/analytics')).body.analytics;
    // Capacity 2: Asha and Cara (promoted) hold the seats; Dee is waiting.
    expect(a.registrations).toMatchObject({ confirmed: 2, waitlisted: 1, cancelled: 1 });
    expect(a.checkedIn).toBe(1);
    expect(a.revenue).toMatchObject({ paid: 0, refunded: 25 });
    expect(a.donations).toMatchObject({ count: 1, received: 50, goal: 1000 });
    expect(a.engagement).toMatchObject({ pollVotes: 1, questions: 1, quizPassed: 1, certificates: 1, networking: 1 });
  });
});

describe('webhooks', () => {
  it('rejects private-network and non-https URLs, accepts localhost in development', async () => {
    const post = (url: string) => send('/api/v1/webhooks', { cookie: admin, body: { url, events: ['registration.created'] } });
    expect((await post('http://example.org/hook')).status).toBe(400);
    expect((await post('https://10.0.0.5/hook')).status).toBe(400);
    expect((await post('https://127.0.0.1/hook')).status).toBe(400);
    const ok = await post('http://localhost:9/hook');
    expect(ok.status).toBe(201);
    expect(ok.body.secret).toMatch(/^whsec_/);
    const listed = await send('/api/v1/webhooks', { cookie: admin });
    expect(JSON.stringify(listed.body.webhooks)).not.toContain(ok.body.secret);
  });

  it('is for admins only', async () => {
    expect((await send('/api/v1/webhooks', { cookie: volunteer })).status).toBe(403);
  });
});

describe('NAAC event report', () => {
  const details = { criterion: 3, metric: '3.4.3', department: 'CSE', outcomes: 'Students built a prototype.' };

  it('saves the details and returns the participation evidence', async () => {
    expect((await hub('/naac', { method: 'put', body: details })).status).toBe(200);
    const res = await hub('/naac');
    expect(res.status).toBe(200);
    expect(res.body.report).toMatchObject(details);
    expect(res.body.totals.registered).toBe(res.body.participants.length);
    expect(res.body.totals.attended).toBe(res.body.participants.filter((p: { attended: boolean }) => p.attended).length);
    expect(JSON.stringify(res.body.participants)).not.toContain('@example.org');
  });

  it('validates input and stays closed to people without event access', async () => {
    expect((await hub('/naac', { method: 'put', body: { criterion: 9 } })).status).toBe(400);
    expect((await hub('/naac', { method: 'put', body: { criterion: 1, metric: 'x'.repeat(41) } })).status).toBe(400);
    expect((await send(`/api/v1/event-hub/${EV}/naac`, { cookie: volunteer })).status).toBe(403);
  });
});
