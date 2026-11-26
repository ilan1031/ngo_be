// Shared workspace: organization separation, permissions, edit conflicts, public forms under
// concurrent use, signup, health and the single Super Admin.
import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { login, provisionUser, SEED, send } from '../helpers.js';

let root: string;
let orgAdmin: { cookie: string; id: string };
let officer: { cookie: string; id: string };
let volunteer: { cookie: string; id: string };
let otherAdmin: { cookie: string; id: string };

const put = (cookie: string, collection: string, item: object, base?: string) =>
  send('/api/v1/workspace/changes', { cookie, body: { changes: [{ op: 'put', collection, item, base }] } });
const snapshot = async (cookie: string) => (await send('/api/v1/workspace', { cookie })).body;
const ids = (list: { id: string }[]) => list.map((x) => x.id).sort();

const form = {
  id: 'form-open',
  title: 'Open day',
  description: 'Join us',
  category: 'General Intake',
  status: 'Active',
  visibility: 'Public',
  pages: [{ pageIndex: 1, title: 'You' }],
  fields: [
    { id: 'name', label: 'Full name', type: 'text', required: true, pageIndex: 1 },
    { id: 'email', label: 'Email', type: 'email', required: true, pageIndex: 1 },
    { id: 'size', label: 'Size', type: 'radio', required: false, options: ['S', 'L'], pageIndex: 1 },
    { id: 'note', label: 'Note', type: 'textarea', required: false, pageIndex: 1 },
  ],
  conditionalRules: [{ id: 'r1', sourceFieldId: 'size', condition: 'equals', value: 'L', action: 'require', targetFieldId: 'note' }],
  submissionsCount: 7,
  qrOnSubmit: true,
  allowedRoles: ['Super Admin'],
};
const answers = (n: number) => ({ name: `Person ${n}`, email: `person${n}@example.org` });
const submit = (id: string, body: object, ip = '203.0.113.9') => send(`/api/public/forms/${id}/submissions`, { body, headers: { 'x-forwarded-for': ip } });

beforeAll(async () => {
  process.env.FORM_SUBMIT_LIMIT_PER_MINUTE = '1000';
  root = await login(SEED.superAdmin);
  const imported = await send('/api/v1/workspace/import', {
    cookie: root,
    body: {
      changes: [
        { op: 'put', collection: 'organizations', item: { id: 'org-1', name: 'First' } },
        { op: 'put', collection: 'organizations', item: { id: 'org-2', name: 'Second' } },
        { op: 'put', collection: 'projects', item: { id: 'p-1', title: 'One', organizationId: 'org-1', formIds: [] } },
        { op: 'put', collection: 'projects', item: { id: 'p-2', title: 'Two', organizationId: 'org-2', formIds: [] } },
        { op: 'put', collection: 'events', item: { id: 'ev-1', title: 'Gala', date: '2027-01-02', organizationId: 'org-1' } },
        { op: 'put', collection: 'forms', item: { ...form, organizationId: 'org-1' } },
      ],
    },
  });
  expect(imported.status).toBe(201);
  expect(imported.body.rejected).toEqual([]);
  orgAdmin = await provisionUser(root, 'ws.admin@abielan.in', 'Org Admin', 'Provisioned1', { organizationId: 'org-1' });
  officer = await provisionUser(root, 'ws.officer@abielan.in', 'Field Officer', 'Provisioned1', { organizationId: 'org-1' });
  volunteer = await provisionUser(root, 'ws.volunteer@abielan.in', 'Volunteer', 'Provisioned1', { organizationId: 'org-1' });
  otherAdmin = await provisionUser(root, 'ws.other@abielan.in', 'Org Admin', 'Provisioned1', { organizationId: 'org-2' });
});

afterAll(() => {
  delete process.env.FORM_SUBMIT_LIMIT_PER_MINUTE;
});

describe('shared workspace', () => {
  it('imports only once, and only for the Super Admin', async () => {
    const body = { changes: [{ op: 'put', collection: 'tasks', item: { id: 't-x' } }] };
    expect((await send('/api/v1/workspace/import', { cookie: orgAdmin.cookie, body })).status).toBe(403);
    expect((await send('/api/v1/workspace/import', { cookie: root, body })).status).toBe(409);
  });

  it('shows each organization only its own records', async () => {
    expect(ids((await snapshot(orgAdmin.cookie)).collections.projects)).toEqual(['p-1']);
    expect(ids((await snapshot(otherAdmin.cookie)).collections.projects)).toEqual(['p-2']);
    expect(ids((await snapshot(root)).collections.projects)).toEqual(['p-1', 'p-2']);
    expect((await snapshot(otherAdmin.cookie)).directory.map((u: { email: string }) => u.email)).not.toContain('ws.admin@abielan.in');
  });

  it("shares one person's new record with the rest of their organization", async () => {
    const before = (await send('/api/v1/workspace/revision', { cookie: officer.cookie })).body.revision;
    const made = await put(orgAdmin.cookie, 'projects', { id: 'p-new', title: 'New' });
    expect(made.body.rejected).toEqual([]);
    expect(made.body.revision).not.toBe(before);
    expect(ids((await snapshot(officer.cookie)).collections.projects)).toContain('p-new');
    expect(ids((await snapshot(otherAdmin.cookie)).collections.projects)).not.toContain('p-new');
  });

  it("cannot touch or create another organization's records", async () => {
    const steal = await put(orgAdmin.cookie, 'projects', { id: 'p-2', title: 'Mine now' });
    expect(steal.body.rejected[0].code).toBe('forbidden');
    const plant = await put(orgAdmin.cookie, 'projects', { id: 'p-plant', organizationId: 'org-2' });
    expect(plant.body.rejected[0].code).toBe('forbidden');
    const remove = await send('/api/v1/workspace/changes', { cookie: orgAdmin.cookie, body: { changes: [{ op: 'delete', collection: 'projects', id: 'p-2' }] } });
    expect(remove.body.rejected[0].code).toBe('forbidden');
  });

  it('needs the permission for each kind of change', async () => {
    expect((await put(volunteer.cookie, 'projects', { id: 'p-v', title: 'No' })).body.rejected[0].code).toBe('forbidden');
    expect((await put(volunteer.cookie, 'tasks', { id: 't-v', title: 'My task' })).body.rejected).toEqual([]);
    expect((await put(officer.cookie, 'organizationLimits', { orgId: 'org-1', maxUsers: 999 })).body.rejected[0].code).toBe('forbidden');
    expect((await put(orgAdmin.cookie, 'organizations', { id: 'org-3', name: 'Extra' })).body.rejected[0].code).toBe('forbidden');
  });

  it('refuses a change made from an out-of-date copy', async () => {
    const first = await put(orgAdmin.cookie, 'projects', { id: 'p-race', title: 'v1' });
    const base = first.body.applied[0].version;
    expect((await put(officer.cookie, 'projects', { id: 'p-race', title: 'officer' }, base)).body.rejected).toEqual([]);
    const late = await put(orgAdmin.cookie, 'projects', { id: 'p-race', title: 'admin' }, base);
    expect(late.body.rejected[0].code).toBe('conflict');
    const stored = (await snapshot(root)).collections.projects.find((p: { id: string }) => p.id === 'p-race');
    expect(stored.title).toBe('officer');
  });

  it('never stores passwords', async () => {
    await put(root, 'signupRequests', { id: 'req-x', fullName: 'X', password: 'Secret123', temporaryPassword: 'Secret123' });
    expect(JSON.stringify((await snapshot(root)).collections.signupRequests)).not.toContain('Secret123');
  });

  it('keeps responses from people without the responses permission', async () => {
    expect((await snapshot(volunteer.cookie)).collections.submissions).toEqual([]);
  });
});

describe('permissions the Super Admin controls', () => {
  it('lets the Super Admin grant a role more, and takes effect at once', async () => {
    const given = await send('/api/v1/access/role', { method: 'put', cookie: root, body: { organizationId: 'org-1', role: 'Volunteer', permissions: ['projects.create'] } });
    expect(given.body.permissions).toEqual(['projects.view', 'projects.create']);
    expect((await put(volunteer.cookie, 'projects', { id: 'p-by-volunteer' })).body.rejected).toEqual([]);
    expect((await send('/api/v1/auth/me', { cookie: volunteer.cookie })).body.user.permissions).toContain('projects.create');
    await send('/api/v1/access/role', { method: 'put', cookie: root, body: { organizationId: 'org-1', role: 'Volunteer', permissions: null } });
    expect((await put(volunteer.cookie, 'projects', { id: 'p-again' })).body.rejected[0].code).toBe('forbidden');
  });

  it('gives one person extra access, such as check-in, and removes it again', async () => {
    expect((await send('/api/v1/tickets/events', { cookie: volunteer.cookie })).status).toBe(403);
    await send('/api/v1/access/user', { method: 'put', cookie: root, body: { userId: volunteer.id, permissions: ['checkin.view'] } });
    expect((await send('/api/v1/tickets/events', { cookie: volunteer.cookie })).status).toBe(200);
    await send('/api/v1/access/user', { method: 'put', cookie: root, body: { userId: volunteer.id, permissions: null } });
    expect((await send('/api/v1/tickets/events', { cookie: volunteer.cookie })).status).toBe(403);
  });

  it('stops an Org Admin granting what they do not hold, or reaching other organizations', async () => {
    const grant = await send('/api/v1/access/role', {
      method: 'put',
      cookie: orgAdmin.cookie,
      body: { role: 'Volunteer', permissions: ['organizations.view', 'design.view', 'projects.create'] },
    });
    expect(grant.body.permissions).toEqual(['projects.view', 'projects.create']);
    expect((await send('/api/v1/access?organizationId=org-2', { cookie: orgAdmin.cookie })).status).toBe(403);
    expect((await send('/api/v1/access/user', { method: 'put', cookie: otherAdmin.cookie, body: { userId: volunteer.id, permissions: [] } })).status).toBe(404);
    expect((await send('/api/v1/access/user', { method: 'put', cookie: orgAdmin.cookie, body: { userId: orgAdmin.id, permissions: [] } })).status).toBe(403);
    await send('/api/v1/access/role', { method: 'put', cookie: root, body: { organizationId: 'org-1', role: 'Volunteer', permissions: null } });
  });

  it('does not let anyone without the page change permissions', async () => {
    expect((await send('/api/v1/access/role', { method: 'put', cookie: officer.cookie, body: { role: 'Volunteer', permissions: [] } })).status).toBe(403);
  });

  it('treats a second Super Admin as an Org Admin when SUPER_ADMIN_EMAIL is set', async () => {
    const second = await provisionUser(root, 'ws.second@abielan.in', 'Super Admin', 'Provisioned1', { organizationId: 'org-2' });
    process.env.SUPER_ADMIN_EMAIL = SEED.superAdmin;
    try {
      expect((await send('/api/v1/auth/me', { cookie: second.cookie })).body.user.role).toBe('Org Admin');
      expect((await send('/api/v1/workspace/import', { cookie: second.cookie, body: { changes: [] } })).status).toBe(403);
      expect(ids((await snapshot(second.cookie)).collections.organizations)).toEqual(['org-2']);
    } finally {
      delete process.env.SUPER_ADMIN_EMAIL;
    }
  });
});

describe('public forms', () => {
  it('serves an open public form without private details', async () => {
    const res = await send('/api/public/forms/form-open');
    expect(res.status).toBe(200);
    expect(res.body.organization.name).toBe('First');
    expect(res.body.form).not.toHaveProperty('allowedRoles');
    expect(res.body.form).not.toHaveProperty('submissionsCount');
  });

  it('checks answers on the server, including rules', async () => {
    const missing = await submit('form-open', { answers: { name: 'A', size: 'L' } });
    expect(missing.status).toBe(400);
    expect(Object.keys(missing.body.problems).sort()).toEqual(['email', 'note']);
    const bad = await submit('form-open', { answers: { ...answers(0), size: 'XXL' } });
    expect(bad.body.problems.size).toBeTruthy();
  });

  it('gives an entry ticket QR for a form linked to an event, and a receipt QR otherwise', async () => {
    const linked = await put(root, 'forms', { ...form, id: 'form-event', eventId: 'ev-1', organizationId: 'org-1' });
    expect(linked.body.rejected).toEqual([]);
    const ticket = await submit('form-event', { answers: answers(1), requestId: randomUUID() });
    expect(ticket.status).toBe(201);
    expect(ticket.body.qr.kind).toBe('ticket');
    const checkedIn = await send('/api/v1/tickets/check-in', { cookie: officer.cookie, body: { eventId: 'ev-1', code: ticket.body.qr.code } });
    expect(checkedIn.body.result).toBe('checked_in');
    const again = await submit('form-event', { answers: answers(1), requestId: randomUUID() });
    expect(again.body.qr).toBeUndefined();
    expect(again.body.alreadyTicketed).toBe(true);

    const plain = await submit('form-open', { answers: answers(2) });
    expect(plain.body.qr.kind).toBe('receipt');
    const receipt = await send(`/api/public/form-receipts/${plain.body.qr.code}`);
    expect(receipt.body.receipt.name).toBe('Person 2');
  });

  it('stores one response when the same send is retried', async () => {
    const requestId = randomUUID();
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => submit('form-open', { answers: answers(3), requestId })));
    expect([a.status, b.status, c.status].sort()).toEqual([200, 200, 201]);
    expect(new Set([a.body.reference, b.body.reference, c.body.reference]).size).toBe(1);
  });

  it('keeps every response when many people send at once', async () => {
    const before = (await snapshot(root)).collections.submissions.length;
    const sends = Array.from({ length: 150 }, (_, i) => submit('form-open', { answers: answers(100 + i), requestId: randomUUID() }, `198.51.100.${i % 200}`));
    const results = await Promise.all(sends);
    expect(results.filter((r) => r.status === 201)).toHaveLength(150);
    const after = await snapshot(root);
    expect(after.collections.submissions).toHaveLength(before + 150);
    const stored = after.collections.forms.find((f: { id: string }) => f.id === 'form-open');
    const responses = after.collections.submissions.filter((s: { formId: string }) => s.formId === 'form-open').length;
    expect(stored.submissionsCount).toBe(7 + responses);
  });

  it('ignores the response count a browser sends back', async () => {
    const snap = await snapshot(root);
    const current = snap.collections.forms.find((f: { id: string }) => f.id === 'form-open');
    await put(root, 'forms', { ...current, title: 'Renamed' }, snap.versions.forms['form-open']);
    const later = (await snapshot(root)).collections.forms.find((f: { id: string }) => f.id === 'form-open');
    expect(later.title).toBe('Renamed');
    expect(later.submissionsCount).toBe(current.submissionsCount);
  });

  it('hides closed forms, and private ones from outsiders', async () => {
    await put(root, 'forms', { ...form, id: 'form-private', visibility: 'Private', organizationId: 'org-1' });
    await put(root, 'forms', { ...form, id: 'form-closed', status: 'Closed', organizationId: 'org-1' });
    expect((await send('/api/public/forms/form-private')).status).toBe(404);
    expect((await send('/api/public/forms/form-private', { cookie: volunteer.cookie })).status).toBe(200);
    expect((await send('/api/public/forms/form-private', { cookie: otherAdmin.cookie })).status).toBe(404);
    expect((await submit('form-closed', { answers: answers(9) })).status).toBe(404);
  });
});

describe('signup and health', () => {
  it('queues a new organization for the Super Admin only', async () => {
    const res = await send('/api/public/signup', {
      body: { fullName: 'New Owner', email: 'owner@newco.org', requestedRole: 'Org Admin', organizationName: 'New Co', password: 'ShouldNotBeKept1' },
      headers: { 'x-forwarded-for': '203.0.113.50' },
    });
    expect(res.status).toBe(201);
    const mine = (await snapshot(root)).collections.signupRequests.find((s: { id: string }) => s.id === res.body.reference);
    expect(mine.organizationName).toBe('New Co');
    expect(mine).not.toHaveProperty('password');
    const status = await send(`/api/public/signup/${res.body.reference}`);
    expect(status.body.application.status).toBe('Pending');
    expect(status.body.application).not.toHaveProperty('email');
    expect((await snapshot(orgAdmin.cookie)).collections.signupRequests.map((s: { id: string }) => s.id)).not.toContain(res.body.reference);
  });

  it('never accepts a request for the Super Admin role', async () => {
    await put(root, 'settings', { id: 'signup', allowNewSignups: true, orgAdminOnlySignup: false });
    const res = await send('/api/public/signup', { body: { fullName: 'Sneaky', email: 'sneaky@x.org', requestedRole: 'Super Admin' }, headers: { 'x-forwarded-for': '203.0.113.51' } });
    expect(res.status).toBe(201);
    const made = (await snapshot(root)).collections.signupRequests.find((s: { id: string }) => s.id === res.body.reference);
    expect(made.requestedRole).toBe('Volunteer');
  });

  it('refuses sign-ups while they are switched off', async () => {
    const current = (await snapshot(root)).versions.settings.signup;
    await put(root, 'settings', { id: 'signup', allowNewSignups: false }, current);
    const res = await send('/api/public/signup', { body: { fullName: 'Late', email: 'late@x.org', requestedRole: 'Org Admin' }, headers: { 'x-forwarded-for': '203.0.113.52' } });
    expect(res.status).toBe(403);
  });

  it('reports the API and database health without signing in', async () => {
    const res = await send('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', database: { mode: 'file', ok: true } });
  });
});
