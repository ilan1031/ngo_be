// One organization's people, events, tickets and webhooks are invisible to another organization.
// The Super Admin sees and manages all of them.
import { beforeAll, describe, expect, it } from 'vitest';
import { login, SEED, send } from '../helpers.js';

let root: string; // Super Admin
let ngo: string; // Org Admin of org-1
let events: string; // Org Admin of org-2

const NGO_EVENT = 'ev-tenant-ngo';
const CORP_EVENT = 'ev-tenant-corp';
const setup = (title: string) => ({ title, date: '2026-12-20', published: true, capacity: 0, currency: 'USD', ticketTypes: [{ id: 'g', name: 'General', price: 0, quantity: 0 }], reminderHours: [24] });
const list = async (cookie: string) => (await send('/api/v1/users', { cookie })).body.users as { id: string; email: string; organizationId: string; role: string }[];

let ngoTicket = { id: '', code: '', shortCode: '' };

beforeAll(async () => {
  root = await login(SEED.superAdmin);
  ngo = await login('ngo.admin@abielan.in');
  events = await login('events.admin@abielan.in');
  expect((await send(`/api/v1/event-hub/${NGO_EVENT}`, { method: 'put', cookie: ngo, body: setup('NGO camp') })).status).toBe(200);
  expect((await send(`/api/v1/event-hub/${CORP_EVENT}`, { method: 'put', cookie: events, body: setup('Corporate gala') })).status).toBe(200);
  const issued = await send('/api/v1/tickets', { cookie: ngo, body: { event: { id: NGO_EVENT, title: 'NGO camp', date: '2026-12-20' }, holders: [{ name: 'Private Guest', email: 'guest@example.org' }] } });
  ngoTicket = issued.body.tickets[0];
});

describe('people', () => {
  it('lists only the own organization, and everyone for the Super Admin', async () => {
    expect(new Set((await list(ngo)).map((u) => u.organizationId))).toEqual(new Set(['org-1']));
    expect(new Set((await list(events)).map((u) => u.organizationId))).toEqual(new Set(['org-2']));
    expect(new Set((await list(root)).map((u) => u.organizationId))).toEqual(new Set(['org-1', 'org-2']));
  });

  it('hides another organization’s accounts from changes', async () => {
    const target = (await list(root)).find((u) => u.email === 'events.staff@abielan.in')!;
    expect((await send(`/api/v1/users/${target.id}`, { method: 'patch', cookie: ngo, body: { status: 'Inactive' } })).status).toBe(404);
    expect((await send(`/api/v1/users/${target.id}`, { method: 'delete', cookie: ngo })).status).toBe(404);
    expect((await send(`/api/v1/users/${target.id}/temp-password`, { method: 'post', cookie: ngo })).status).toBe(404);
  });

  it('creates people only inside the own organization', async () => {
    expect((await send('/api/v1/users', { cookie: ngo, body: { email: 'sneak@abielan.in', name: 'S', role: 'Volunteer', organizationId: 'org-2' } })).status).toBe(403);
    const made = await send('/api/v1/users', { cookie: events, body: { email: 'new.crew@abielan.in', name: 'Crew', role: 'Volunteer' } });
    expect(made.status).toBe(201);
    expect(made.body.user.organizationId).toBe('org-2');
  });

  it('lets only the Super Admin move people between organizations', async () => {
    const target = (await list(events)).find((u) => u.email === 'new.crew@abielan.in')!;
    expect((await send(`/api/v1/users/${target.id}`, { method: 'patch', cookie: events, body: { organizationId: 'org-1' } })).status).toBe(403);
    expect((await send(`/api/v1/users/${target.id}`, { method: 'patch', cookie: root, body: { organizationId: 'org-1' } })).body.user.organizationId).toBe('org-1');
  });
});

describe('events and tickets', () => {
  it('treats another organization’s event hub as not found', async () => {
    for (const path of ['', '/registrations', '/messages', '/analytics', '/donations', '/program/sessions', '/quiz']) {
      expect((await send(`/api/v1/event-hub/${NGO_EVENT}${path}`, { cookie: events })).status).toBe(404);
    }
    expect((await send(`/api/v1/event-hub/${NGO_EVENT}`, { method: 'put', cookie: events, body: setup('Takeover') })).status).toBe(404);
    expect((await send(`/api/v1/event-hub/${NGO_EVENT}/program/speakers`, { cookie: events, body: { name: 'X' } })).status).toBe(404);
  });

  it('refuses to add anything to an event nobody has saved', async () => {
    expect((await send('/api/v1/event-hub/ev-unclaimed/program/speakers', { cookie: events, body: { name: 'X' } })).status).toBe(409);
  });

  it('keeps tickets and check-in inside the organization', async () => {
    expect((await send(`/api/v1/tickets?eventId=${NGO_EVENT}`, { cookie: events })).status).toBe(404);
    const mine = await send('/api/v1/tickets/events', { cookie: events });
    expect(mine.body.events.map((e: { eventId: string }) => e.eventId)).not.toContain(NGO_EVENT);
    expect((await send('/api/v1/tickets', { cookie: events, body: { event: { id: NGO_EVENT, title: 'x', date: '2026-12-20' }, holders: [{ name: 'X' }] } })).status).toBe(404);
    // Scanning the NGO ticket at the other company's door reveals nothing about its holder.
    const scan = await send('/api/v1/tickets/check-in', { cookie: events, body: { eventId: CORP_EVENT, code: ngoTicket.code } });
    expect(scan.status).toBe(404);
    expect(JSON.stringify(scan.body)).not.toContain('Private Guest');
    expect((await send('/api/v1/tickets/check-in', { cookie: events, body: { eventId: NGO_EVENT, code: ngoTicket.code } })).status).toBe(404);
    expect((await send(`/api/v1/tickets/${ngoTicket.id}`, { method: 'patch', cookie: events, body: { status: 'cancelled' } })).status).toBe(404);
  });

  it('lets the Super Admin monitor every organization', async () => {
    expect((await send(`/api/v1/event-hub/${NGO_EVENT}/analytics`, { cookie: root })).status).toBe(200);
    expect((await send(`/api/v1/event-hub/${CORP_EVENT}/analytics`, { cookie: root })).status).toBe(200);
    expect((await send(`/api/v1/tickets?eventId=${NGO_EVENT}`, { cookie: root })).body.tickets).toHaveLength(1);
  });

  it('keeps the older shared data to the first organization', async () => {
    expect((await send('/api/events/calendar', { cookie: events })).status).toBe(403);
    expect((await send('/api/events/calendar', { cookie: ngo })).status).toBe(200);
  });
});

describe('webhooks', () => {
  it('shows and changes only the own organization’s endpoints', async () => {
    const made = await send('/api/v1/webhooks', { cookie: events, body: { url: 'http://localhost:9/corp', events: ['registration.created'] } });
    expect(made.status).toBe(201);
    const id = made.body.webhook.id;
    expect((await send('/api/v1/webhooks', { cookie: ngo })).body.webhooks.map((w: { id: string }) => w.id)).not.toContain(id);
    expect((await send(`/api/v1/webhooks/${id}`, { method: 'delete', cookie: ngo })).status).toBe(404);
    expect((await send('/api/v1/webhooks', { cookie: root })).body.webhooks.map((w: { id: string }) => w.id)).toContain(id);
  });
});
