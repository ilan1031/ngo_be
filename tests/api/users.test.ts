// User provisioning and management: report findings SEC-03, 13 and BUG-04.
import { beforeAll, describe, expect, it } from 'vitest';
import { login, provisionUser, SEED, send } from '../helpers.js';

let superAdmin: string;
let branchAdmin: string;

beforeAll(async () => {
  superAdmin = await login(SEED.superAdmin);
  branchAdmin = await login(SEED.branchAdmin);
});

const create = (cookie: string, body: object) => send('/api/v1/users', { cookie, body });
const patch = (cookie: string, id: string, body: object) => send(`/api/v1/users/${id}`, { method: 'patch', cookie, body });
const me = (cookie: string) => send('/api/v1/auth/me', { cookie });

describe('POST /api/v1/users', () => {
  it('returns a strong temporary password once, and marks the user for a forced change (SEC-13)', async () => {
    const res = await create(superAdmin, { email: 'new.officer@ngo-demo.org', name: 'New Officer', role: 'Field Officer' });
    expect(res.status).toBe(201);
    expect(res.body.tempPassword).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(res.body.user.mustChangePassword).toBe(true);
    expect(JSON.stringify(res.body.user)).not.toContain(res.body.tempPassword);
  });

  it('gives each user a unique id, even when created back to back (BUG-04)', async () => {
    const results = await Promise.all(
      [1, 2, 3].map((i) => create(superAdmin, { email: `bulk${i}@ngo-demo.org`, name: `Bulk ${i}`, role: 'Volunteer' }))
    );
    expect(new Set(results.map((r) => r.body.user.id)).size).toBe(3);
  });

  it('rejects duplicate emails regardless of case', async () => {
    const res = await create(superAdmin, { email: 'NEW.OFFICER@ngo-demo.org', name: 'Dup', role: 'Volunteer' });
    expect(res.status).toBe(409);
  });

  it('does not let a manager create an account at or above their own rank', async () => {
    expect((await create(branchAdmin, { email: 'x1@ngo-demo.org', name: 'X', role: 'Org Admin' })).status).toBe(403);
    expect((await create(branchAdmin, { email: 'x2@ngo-demo.org', name: 'X', role: 'Branch Admin' })).status).toBe(403);
    expect((await create(branchAdmin, { email: 'x3@ngo-demo.org', name: 'X', role: 'Dept Admin' })).status).toBe(201);
  });

  it('forbids non-managers and rejects unknown roles', async () => {
    const officer = await provisionUser(superAdmin, 'officer.a@ngo-demo.org', 'Field Officer');
    expect((await create(officer.cookie, { email: 'x4@ngo-demo.org', name: 'X', role: 'Volunteer' })).status).toBe(403);
    expect((await create(superAdmin, { email: 'x5@ngo-demo.org', name: 'X', role: 'SUPER_ADMIN' })).status).toBe(400);
  });
});

describe('PATCH /api/v1/users/:id', () => {
  it('lets users rename themselves but not change their own role or status (SEC-03)', async () => {
    const vol = await provisionUser(superAdmin, 'vol.self@ngo-demo.org', 'Volunteer');
    expect((await patch(vol.cookie, vol.id, { name: 'Renamed' })).status).toBe(200);
    expect((await patch(vol.cookie, vol.id, { role: 'Super Admin' })).status).toBe(403);
    expect((await patch(vol.cookie, vol.id, { status: 'Active', name: 'x' })).status).toBe(403);
  });

  it('does not let a user edit a peer or a superior', async () => {
    expect((await patch(branchAdmin, 'usr-1', { name: 'Pwned' })).status).toBe(403);
  });

  it('revokes the target’s sessions when their role changes', async () => {
    const vol = await provisionUser(superAdmin, 'vol.promote@ngo-demo.org', 'Volunteer');
    expect((await patch(branchAdmin, vol.id, { role: 'Field Officer' })).status).toBe(200);
    expect((await me(vol.cookie)).status).toBe(401);
  });

  it('cuts off a deactivated user immediately', async () => {
    const vol = await provisionUser(superAdmin, 'vol.deactivate@ngo-demo.org', 'Volunteer');
    expect((await patch(superAdmin, vol.id, { status: 'Inactive' })).status).toBe(200);
    expect((await me(vol.cookie)).status).toBe(401);
  });

  it('returns 404 for an unknown user', async () => {
    expect((await patch(superAdmin, 'usr-missing', { name: 'x' })).status).toBe(404);
  });

  it('answers a malformed user id with 400, not 500', async () => {
    expect((await patch(superAdmin, '%zz', { name: 'x' })).status).toBe(400);
  });
});

describe('temp passwords and deletion', () => {
  it('issues a new temp password only to users the actor outranks', async () => {
    const vol = await provisionUser(superAdmin, 'vol.reset@ngo-demo.org', 'Volunteer');
    const reset = (cookie: string, id: string) => send(`/api/v1/users/${id}/temp-password`, { method: 'post', cookie });

    expect((await reset(branchAdmin, 'usr-1')).status).toBe(403);
    expect((await reset(branchAdmin, 'usr-2')).status).toBe(403); // self
    expect((await reset(branchAdmin, vol.id)).status).toBe(200);
    expect((await me(vol.cookie)).status).toBe(401);
  });

  it('does not let a user delete themselves or a superior', async () => {
    const del = (cookie: string, id: string) => send(`/api/v1/users/${id}`, { method: 'delete', cookie });
    expect((await del(superAdmin, 'usr-1')).status).toBe(403);
    expect((await del(branchAdmin, 'usr-1')).status).toBe(403);

    const vol = await provisionUser(superAdmin, 'vol.delete@ngo-demo.org', 'Volunteer');
    expect((await del(branchAdmin, vol.id)).status).toBe(200);
    expect((await del(branchAdmin, vol.id)).status).toBe(404);
  });
});
