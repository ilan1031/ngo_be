// Remaining API routes: report findings SEC-06, 07, 08, 14, 15, 18, 21, 22, 29.
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { login, provisionUser, SEED, send } from '../helpers.js';

let superAdmin: string;
let unitHead: string;
let officer: string;
let volunteer: string;

beforeAll(async () => {
  superAdmin = await login(SEED.superAdmin);
  unitHead = await login(SEED.unitHead);
  officer = (await provisionUser(superAdmin, 'officer.routes@abielan.in', 'Field Officer')).cookie;
  volunteer = (await provisionUser(superAdmin, 'vol.routes@abielan.in', 'Volunteer')).cookie;
});

describe('calendar API', () => {
  const PATH = '/api/events/calendar';
  const newEvent = { title: 'Clinic day', project_id: 'proj-1', start_time: '2026-10-01T09:00:00Z' };
  const patch = (cookie: string, body: object) => send(PATH, { method: 'patch', cookie, body });
  const del = (cookie: string, id: string) => send(`${PATH}?id=${encodeURIComponent(id)}`, { method: 'delete', cookie });

  it('requires a session for every method (SEC-06)', async () => {
    expect((await send(PATH)).status).toBe(401);
    expect((await send(PATH, { body: newEvent })).status).toBe(401);
    expect((await patch('', { id: 'ev-1', title: 'x' })).status).toBe(401);
    expect((await del('', 'ev-1')).status).toBe(401);
  });

  it('lets any signed-in user read but only editors write', async () => {
    expect((await send(PATH, { cookie: volunteer })).status).toBe(200);
    expect((await send(PATH, { cookie: volunteer, body: newEvent })).status).toBe(403);
  });

  it('filters by query parameters', async () => {
    const res = await send(`${PATH}?category=Audit`, { cookie: volunteer });
    expect(res.body.data.map((ev: { id: string }) => ev.id)).toEqual(['ev-2']);
  });

  it('ignores fields outside the whitelist (mass assignment) and rejects bad values', async () => {
    const res = await send(PATH, { cookie: officer, body: { ...newEvent, id: 'ev-1', created_by: 'usr-1', lead_member_name: '<img src=x>' } });
    expect(res.status).toBe(201);
    const { data } = res.body;
    expect(data.id).not.toBe('ev-1');
    expect(data.lead_member_name).toBe('Field Officer');
    expect(data.created_by).not.toBe('usr-1');

    expect((await patch(officer, { id: data.id, status: 'HACKED' })).status).toBe(400);
    expect((await patch(officer, { id: data.id, start_time: 'yesterday' })).status).toBe(400);
  });

  it('only lets the creator or a manager change an event (SEC-29)', async () => {
    const created = (await send(PATH, { cookie: officer, body: newEvent })).body;
    const otherOfficer = (await provisionUser(superAdmin, 'officer.other@abielan.in', 'Field Officer')).cookie;

    // Seeded events and events created by someone else are off limits to a Field Officer.
    expect((await patch(officer, { id: 'ev-2', title: 'hijack' })).status).toBe(403);
    expect((await del(officer, 'ev-2')).status).toBe(403);
    expect((await patch(otherOfficer, { id: created.data.id, title: 'hijack' })).status).toBe(403);
    expect((await del(otherOfficer, created.data.id)).status).toBe(403);

    // The creator and managers can.
    expect((await patch(officer, { id: created.data.id, title: 'Renamed' })).status).toBe(200);
    expect((await patch(unitHead, { id: 'ev-2', status: 'ACTIVE' })).status).toBe(200);
    expect((await del(officer, created.data.id)).status).toBe(200);
  });

  it('returns 404 for unknown events and a generic 400 for malformed JSON (SEC-18)', async () => {
    expect((await patch(unitHead, { id: 'missing', title: 'x' })).status).toBe(404);
    expect((await del(unitHead, 'missing')).status).toBe(404);
    const bad = await send(PATH, { cookie: officer, body: '{"title":' });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: 'Malformed JSON body.' });
  });
});

describe('cron offload (SEC-07, SEC-22)', () => {
  const PATH = '/api/cron/offload';
  const original = process.env.CRON_SECRET_TOKEN;
  afterEach(() => {
    if (original === undefined) delete process.env.CRON_SECRET_TOKEN;
    else process.env.CRON_SECRET_TOKEN = original;
  });

  it('fails closed when no secret is configured', async () => {
    delete process.env.CRON_SECRET_TOKEN;
    expect((await send(PATH, { method: 'post' })).status).toBe(503);
    expect((await send(PATH)).status).toBe(503);
  });

  it('treats a short secret as not configured', async () => {
    process.env.CRON_SECRET_TOKEN = 'short';
    const res = await send(PATH, { method: 'post', headers: { authorization: 'Bearer short' } });
    expect(res.status).toBe(503);
  });

  it('rejects a missing or wrong bearer token, and hides config state from GET', async () => {
    process.env.CRON_SECRET_TOKEN = 'a'.repeat(40);
    expect((await send(PATH, { method: 'post' })).status).toBe(401);
    expect((await send(PATH, { method: 'post', headers: { authorization: `Bearer ${'b'.repeat(40)}` } })).status).toBe(401);
    const recon = await send(PATH);
    expect(recon.status).toBe(401);
    expect(JSON.stringify(recon.body)).not.toMatch(/configuration|ready/);
  });

  it('accepts the right token, with no body at all', async () => {
    process.env.CRON_SECRET_TOKEN = 'a'.repeat(40);
    const res = await send(PATH, { method: 'post', headers: { authorization: `Bearer ${'a'.repeat(40)}` } });
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('pending_configuration');
  });
});

describe('scope and limits', () => {
  it('derives the scope from the account and ignores spoofed headers (SEC-14)', async () => {
    const res = await send('/api/v1/scope', { cookie: unitHead, headers: { 'x-user-type': 'SUPER_ADMIN' } });
    expect(res.body.role).toBe('Dept Unit Head');
    expect(res.body.dbQueryFilter).toEqual({ org_id: 'org-1', branch_id: 'br-1', dept_id: 'dept-1', dept_unit_id: 'unit-1' });
  });

  it('never returns the unrestricted filter to a scoped role', async () => {
    // Accounts always belong to an organization now, so the filter is at least limited to it.
    const res = await send('/api/v1/scope', { cookie: volunteer, headers: { 'x-user-type': 'SUPER_ADMIN' } });
    expect(res.status).toBe(200);
    expect(res.body.dbQueryFilter).toEqual({ org_id: 'org-1' });
  });

  it('scopes field staff to whatever part of the hierarchy they belong to', async () => {
    const partial = await provisionUser(superAdmin, 'vol.partial@abielan.in', 'Volunteer', 'Provisioned1', { organizationId: 'org-2', branchId: 'br-9' });
    const res = await send('/api/v1/scope', { cookie: partial.cookie });
    expect(res.body.dbQueryFilter).toEqual({ org_id: 'org-2', branch_id: 'br-9' });
  });

  it('requires an admin for limits and keeps Org Admins to their own org (SEC-21)', async () => {
    expect((await send('/api/v1/limits')).status).toBe(401);
    expect((await send('/api/v1/limits', { cookie: unitHead })).status).toBe(403);
    const orgAdmin = (await provisionUser(superAdmin, 'org.admin@abielan.in', 'Org Admin')).cookie;
    expect((await send('/api/v1/limits?orgId=victim-org', { cookie: orgAdmin })).status).toBe(403);
    expect((await send('/api/v1/limits?orgId=victim-org', { cookie: superAdmin })).status).toBe(200);
  });
});

describe('service-backed routes', () => {
  it('Gemini form builder requires a form-author role (SEC-15)', async () => {
    const PATH = '/api/gemini/form-builder';
    expect((await send(PATH, { body: { prompt: 'x' } })).status).toBe(401);
    expect((await send(PATH, { cookie: volunteer, body: { prompt: 'x' } })).status).toBe(403);
  });

  it('submissions query requires a reader role and rejects injection in its inputs (SEC-08)', async () => {
    const query = (cookie: string | undefined, body: object) => send('/api/submissions/query', { cookie, body });
    expect((await query(undefined, {})).status).toBe(401);
    expect((await query(volunteer, {})).status).toBe(403);
    expect((await query(officer, { formId: "x' OR 1=1 --" })).status).toBe(400);
    expect((await query(officer, { dateFrom: "2020-01-01'; DROP TABLE x;--" })).status).toBe(400);
    expect((await query(officer, { dateFrom: '2026-02-01', dateTo: '2026-01-01' })).status).toBe(400);
  });
});
