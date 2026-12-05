// The NAAC report for an event that only exists on the calendar (no registration setup).
import { beforeAll, describe, expect, it } from 'vitest';
import { insert, now } from '../../src/lib/records.js';
import { checkIn, issueTickets, setTicketStatus } from '../../src/lib/tickets/ticket-store.js';
import { COLLECTIONS } from '../../src/lib/workspace.js';
import { login, provisionUser, SEED, send } from '../helpers.js';

let admin: string;
let outsider: string;
const naac = (id: string, cookie: string, body?: object) => send(`/api/v1/event-hub/${id}/naac`, { cookie, method: body ? 'put' : 'get', body });

beforeAll(async () => {
  admin = await login(SEED.superAdmin);
  outsider = (await provisionUser(admin, 'naac.other@abielan.in', 'Org Admin', 'Provisioned1', { organizationId: 'org-other' })).cookie;
  const at = now();
  await insert(COLLECTIONS.events, {
    id: 'ev-calendar-only',
    organizationId: 'org-1',
    version: 'v1',
    data: { id: 'ev-calendar-only', title: 'Health Camp Day', date: '2026-12-05', startTime: '09:00 AM', venue: 'Kibera' },
    createdAt: at,
    updatedAt: at,
  });
});

describe('NAAC report without registration setup', () => {
  it('takes the event from the calendar and saves the details', async () => {
    const before = await naac('ev-calendar-only', admin);
    expect(before.status).toBe(200);
    expect(before.body.event).toMatchObject({ title: 'Health Camp Day', date: '2026-12-05', time: '09:00 AM', location: 'Kibera' });
    expect(before.body.totals).toEqual({ registered: 0, attended: 0, certificates: 0 });

    expect((await naac('ev-calendar-only', admin, { criterion: 3, department: 'CSE' })).status).toBe(200);
    expect((await naac('ev-calendar-only', admin)).body.report).toMatchObject({ criterion: 3, department: 'CSE' });
  });

  it('counts form and organizer tickets, with their check-ins, but not cancelled ones', async () => {
    const { tickets } = await issueTickets({
      organizationId: 'org-1',
      event: { id: 'ev-calendar-only', title: 'Health Camp Day', date: '2026-12-05' },
      holders: [{ name: 'Bala', submissionId: 'sub-1' }, { name: 'Anu' }, { name: 'Cancelled Person' }],
      issuedBy: 'Online form',
    });
    await checkIn({ code: tickets[0].code }, 'ev-calendar-only', 'Door');
    await setTicketStatus(tickets[2].id, 'cancelled');

    const res = await naac('ev-calendar-only', admin);
    expect(res.body.totals).toEqual({ registered: 2, attended: 1, certificates: 0 });
    expect(res.body.participants).toMatchObject([
      { name: 'Anu', category: 'Ticket', attended: false },
      { name: 'Bala', category: 'Online form', attended: true },
    ]);
  });

  it('hides it from another organization', async () => {
    expect((await naac('ev-calendar-only', outsider)).status).toBe(404);
    expect((await naac('ev-calendar-only', outsider, { criterion: 1 })).status).toBe(404);
    expect((await send('/api/v1/event-hub/ev-calendar-only/NAAC/', { cookie: outsider })).status).toBe(404);
  });

  it('is still not found for an unknown event', async () => {
    expect((await naac('ev-nowhere', admin)).status).toBe(404);
    expect((await naac('ev-nowhere', admin, { criterion: 1 })).status).toBe(409);
  });
});
