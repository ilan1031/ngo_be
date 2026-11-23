// QR tickets and door check-in.
import { beforeAll, describe, expect, it } from 'vitest';
import { login, provisionUser, SEED, send } from '../helpers.js';

let admin: string;
let officer: string;
let volunteer: string;

const EVENT = { id: 'ev-ticket-test', title: 'Medical Camp Day', date: '2026-12-05', location: 'District 4' };
const issue = (cookie: string, holders: object[], event: object = EVENT) => send('/api/v1/tickets', { cookie, body: { event, holders } });
const checkIn = (cookie: string, body: object) => send('/api/v1/tickets/check-in', { cookie, body: { eventId: EVENT.id, ...body } });

beforeAll(async () => {
  admin = await login(SEED.superAdmin);
  officer = (await provisionUser(admin, 'ticket.officer@ngo-demo.org', 'Field Officer')).cookie;
  volunteer = (await provisionUser(admin, 'ticket.vol@ngo-demo.org', 'Volunteer')).cookie;
});

describe('issuing tickets', () => {
  it('issues one ticket per attendee with a long QR code and a short typed code', async () => {
    const res = await issue(admin, [
      { name: 'Asha Patel', email: 'asha@example.org', submissionId: 'sub-1' },
      { name: 'Ravi Kumar' },
    ]);
    expect(res.status).toBe(201);
    expect(res.body.created).toBe(2);
    const [t] = res.body.tickets;
    expect(t.code).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(t.shortCode).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(t).toMatchObject({ eventId: EVENT.id, eventTitle: EVENT.title, status: 'valid', holderName: 'Asha Patel' });
  });

  it('gives an attendee who already has a ticket the same ticket, not a second one', async () => {
    const res = await issue(admin, [{ name: 'Asha P.', email: 'ASHA@example.org' }]);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ created: 0, existing: 1 });
    expect(res.body.tickets[0].holderName).toBe('Asha Patel');
  });

  it('validates the event and attendees', async () => {
    expect((await issue(admin, [{ name: 'X' }], { id: 'ev-1', title: 'T', date: 'soon' })).status).toBe(400);
    expect((await issue(admin, [])).status).toBe(400);
    expect((await issue(admin, [{ name: '' }])).status).toBe(400);
    expect((await issue(admin, [{ name: 'X', email: 'not-an-email' }])).status).toBe(400);
  });

  it('is for event editors only', async () => {
    expect((await issue(volunteer, [{ name: 'X' }])).status).toBe(403);
    expect((await send('/api/v1/tickets', { body: { event: EVENT, holders: [{ name: 'X' }] } })).status).toBe(401);
    expect((await issue(officer, [{ name: 'Officer Guest' }])).status).toBe(201);
  });
});

describe('check-in at the door', () => {
  it('checks a ticket in once; a second scan says when and by whom', async () => {
    const { tickets } = (await issue(admin, [{ name: 'Door Test', email: 'door@example.org' }])).body;
    const first = await checkIn(officer, { code: tickets[0].code });
    expect(first.status).toBe(200);
    expect(first.body.result).toBe('checked_in');
    expect(first.body.ticket.checkedInBy).toBe('Field Officer');

    const second = await checkIn(admin, { code: tickets[0].code });
    expect(second.status).toBe(409);
    expect(second.body.result).toBe('already_checked_in');
    expect(second.body.ticket.checkedInAt).toBe(first.body.ticket.checkedInAt);
  });

  it('lets only one of two simultaneous scans win', async () => {
    const { tickets } = (await issue(admin, [{ name: 'Race Test', email: 'race@example.org' }])).body;
    const results = await Promise.all([checkIn(officer, { code: tickets[0].code }), checkIn(admin, { code: tickets[0].code })]);
    expect(results.map((r) => r.body.result).sort()).toEqual(['already_checked_in', 'checked_in']);
  });

  it('accepts the short code however staff type it', async () => {
    const { tickets } = (await issue(admin, [{ name: 'Typed Test', email: 'typed@example.org' }])).body;
    const typed = ` ${tickets[0].shortCode.replace('-', '').toLowerCase()} `;
    expect((await checkIn(officer, { shortCode: typed })).body.result).toBe('checked_in');
  });

  it('refuses tickets for another event, cancelled tickets and unknown codes', async () => {
    const other = (await issue(admin, [{ name: 'Other Event' }], { id: 'ev-other', title: 'Other', date: '2026-12-06' })).body.tickets[0];
    const wrong = await checkIn(officer, { code: other.code });
    expect(wrong.status).toBe(409);
    expect(wrong.body.result).toBe('wrong_event');

    const { tickets } = (await issue(admin, [{ name: 'Cancel Test', email: 'cancel@example.org' }])).body;
    expect((await send(`/api/v1/tickets/${tickets[0].id}`, { method: 'patch', cookie: admin, body: { status: 'cancelled' } })).status).toBe(200);
    const cancelled = await checkIn(officer, { code: tickets[0].code });
    expect(cancelled.status).toBe(410);

    expect((await checkIn(officer, { code: 'x'.repeat(24) })).status).toBe(404);
    expect((await checkIn(officer, { code: "'; DROP TABLE--" })).status).toBe(400);
  });

  it('can undo a check-in by setting the ticket valid again', async () => {
    const { tickets } = (await issue(admin, [{ name: 'Undo Test', email: 'undo@example.org' }])).body;
    await checkIn(officer, { code: tickets[0].code });
    const undone = await send(`/api/v1/tickets/${tickets[0].id}`, { method: 'patch', cookie: officer, body: { status: 'valid' } });
    expect(undone.body.ticket.status).toBe('valid');
    expect(undone.body.ticket.checkedInAt).toBeUndefined();
    expect((await checkIn(officer, { code: tickets[0].code })).body.result).toBe('checked_in');
  });

  it('is for event editors only', async () => {
    const { tickets } = (await issue(admin, [{ name: 'Role Test', email: 'role@example.org' }])).body;
    expect((await checkIn(volunteer, { code: tickets[0].code })).status).toBe(403);
  });
});

describe('lists for the door team', () => {
  it('lists an event’s tickets with counts and links for editors, but not for other roles', async () => {
    const res = await send(`/api/v1/tickets?eventId=${EVENT.id}`, { cookie: officer });
    expect(res.status).toBe(200);
    expect(res.body.counts.checkedIn).toBeGreaterThan(0);
    expect(res.body.tickets.every((t: { code?: string }) => typeof t.code === 'string')).toBe(true);
    expect((await send(`/api/v1/tickets?eventId=${EVENT.id}`, { cookie: volunteer })).status).toBe(403);
  });

  it('does not echo the link code back from a door scan', async () => {
    const { tickets } = (await issue(admin, [{ name: 'Echo Test', email: 'echo@example.org' }])).body;
    const scan = await checkIn(officer, { code: tickets[0].code });
    expect(scan.body.ticket.code).toBeUndefined();
  });

  it('lists ticketed events so a fresh device can pick one', async () => {
    const res = await send('/api/v1/tickets/events', { cookie: officer });
    expect(res.body.events.map((e: { eventId: string }) => e.eventId)).toEqual(expect.arrayContaining([EVENT.id, 'ev-other']));
  });
});

describe('the attendee’s ticket link', () => {
  it('is public and shows only what the attendee needs', async () => {
    const { tickets } = (await issue(admin, [{ name: 'Public Test', email: 'public@example.org', submissionId: 'sub-9' }])).body;
    const res = await send(`/api/public/tickets/${tickets[0].code}`);
    expect(res.status).toBe(200);
    expect(res.body.ticket).toEqual({
      holderName: 'Public Test',
      eventTitle: EVENT.title,
      eventDate: EVENT.date,
      eventLocation: EVENT.location,
      shortCode: tickets[0].shortCode,
      status: 'valid',
    });
  });

  it('returns 404 for unknown or malformed codes, and the public path is read-only', async () => {
    expect((await send('/api/public/tickets/doesnotexistdoesnotexist')).status).toBe(404);
    expect((await send('/api/public/tickets/bad')).status).toBe(404);
    expect((await send('/api/public/tickets/x', { body: {} })).status).toBe(401);
  });
});
