// #general, channel membership, giving tasks to people, add/edit/delete permissions and the
// Slack and WhatsApp connections.
import { beforeAll, describe, expect, it } from 'vitest';
import { login, provisionUser, SEED, send } from '../helpers.js';
import { connectionUrlProblem, slackText } from '../../src/lib/webhooks.js';

let root: string;
let admin: { cookie: string; id: string };
let member: { cookie: string; id: string };
let outsider: { cookie: string; id: string };
let stranger: { cookie: string; id: string };

type Item = { id: string; [key: string]: unknown };
const put = (cookie: string, collection: string, item: object, base?: string) =>
  send('/api/v1/workspace/changes', { cookie, body: { changes: [{ op: 'put', collection, item, base }] } });
const remove = (cookie: string, collection: string, id: string, base?: string) =>
  send('/api/v1/workspace/changes', { cookie, body: { changes: [{ op: 'delete', collection, id, base }] } });
const snapshot = async (cookie: string) => (await send('/api/v1/workspace', { cookie })).body;
const find = async (cookie: string, collection: string, id: string) => {
  const s = await snapshot(cookie);
  return { item: (s.collections[collection] as Item[]).find((x) => x.id === id), version: s.versions[collection][id] as string };
};
const names = async (cookie: string) => (await snapshot(cookie)).collections.channels.map((c: Item) => c.name).sort();

beforeAll(async () => {
  root = await login(SEED.superAdmin);
  const imported = await send('/api/v1/workspace/import', {
    cookie: root,
    body: { changes: [
      { op: 'put', collection: 'organizations', item: { id: 'org-1', name: 'First' } },
      { op: 'put', collection: 'organizations', item: { id: 'org-2', name: 'Second' } },
    ] },
  });
  expect(imported.status).toBe(201);
  admin = await provisionUser(root, 'chat.admin@abielan.in', 'Org Admin', 'Provisioned1', { organizationId: 'org-1' });
  member = await provisionUser(root, 'chat.member@abielan.in', 'Volunteer', 'Provisioned1', { organizationId: 'org-1' });
  outsider = await provisionUser(root, 'chat.outsider@abielan.in', 'Volunteer', 'Provisioned1', { organizationId: 'org-1' });
  stranger = await provisionUser(root, 'chat.stranger@abielan.in', 'Org Admin', 'Provisioned1', { organizationId: 'org-2' });
});

describe('chat', () => {
  it('gives every organization one #general that cannot be removed or locked', async () => {
    expect(await names(member.cookie)).toEqual(['general']);
    expect(await names(stranger.cookie)).toEqual(['general']);
    expect(await names(root)).toEqual(['general', 'general']);
    const { item, version } = await find(admin.cookie, 'channels', 'c-general-org-1');
    expect((await remove(admin.cookie, 'channels', 'c-general-org-1', version)).body.rejected[0].code).toBe('forbidden');
    await put(admin.cookie, 'channels', { ...item, isPrivate: true }, version);
    expect((await find(member.cookie, 'channels', 'c-general-org-1')).item?.isPrivate).toBe(false);
  });

  it('keeps a private channel and its messages to its members', async () => {
    const made = await put(admin.cookie, 'channels', { id: 'c-secret', name: 'secret', isPrivate: true, allowedUserIds: [member.id] });
    expect(made.body.rejected).toEqual([]);
    await put(admin.cookie, 'messages', { id: 'm-1', channelId: 'c-secret', content: 'hello', senderName: 'x' });
    expect(await names(member.cookie)).toContain('secret');
    expect(await names(outsider.cookie)).not.toContain('secret');
    expect((await snapshot(outsider.cookie)).collections.messages).toEqual([]);
    const intrusion = await put(outsider.cookie, 'messages', { id: 'm-2', channelId: 'c-secret', content: 'let me in' });
    expect(intrusion.body.rejected[0].code).toBe('forbidden');
  });

  it('stamps the real sender and stops people editing others’ messages', async () => {
    await put(member.cookie, 'messages', { id: 'm-3', channelId: 'c-secret', content: 'mine', senderName: 'Somebody else', senderRole: 'Super Admin' });
    const mine = await find(member.cookie, 'messages', 'm-3');
    expect(mine.item).toMatchObject({ senderName: 'Volunteer', senderRole: 'Volunteer' });
    const theirs = await find(member.cookie, 'messages', 'm-1');
    expect((await put(member.cookie, 'messages', { ...theirs.item, content: 'changed' }, theirs.version)).body.rejected[0].code).toBe('forbidden');
  });

  it('lets a moderator add and remove members, and a member only leave', async () => {
    let channel = await find(member.cookie, 'channels', 'c-secret');
    const grab = await put(member.cookie, 'channels', { ...channel.item, allowedUserIds: [admin.id, member.id, outsider.id] }, channel.version);
    expect(grab.body.rejected[0].code).toBe('forbidden');
    channel = await find(admin.cookie, 'channels', 'c-secret');
    await put(admin.cookie, 'channels', { ...channel.item, allowedUserIds: [admin.id, member.id, outsider.id] }, channel.version);
    expect(await names(outsider.cookie)).toContain('secret');
    const leaving = await find(outsider.cookie, 'channels', 'c-secret');
    const left = await put(outsider.cookie, 'channels', { ...leaving.item, allowedUserIds: [admin.id, member.id] }, leaving.version);
    expect(left.body.rejected).toEqual([]);
    expect(await names(outsider.cookie)).not.toContain('secret');
  });
});

describe('tasks', () => {
  it('can be given to a colleague, who may finish it, but not to another organization', async () => {
    const given = await put(admin.cookie, 'tasks', { id: 't-1', title: 'Call venue', assigneeId: member.id, completed: false });
    expect(given.body.rejected).toEqual([]);
    const task = await find(member.cookie, 'tasks', 't-1');
    expect(task.item).toMatchObject({ assigneeName: 'Volunteer', createdById: admin.id });
    expect((await put(member.cookie, 'tasks', { ...task.item, completed: true }, task.version)).body.rejected).toEqual([]);
    const wrong = await put(admin.cookie, 'tasks', { id: 't-2', title: 'No', assigneeId: stranger.id });
    expect(wrong.body.rejected[0].code).toBe('invalid');
  });

  it('are deleted only by their maker or someone allowed to', async () => {
    await put(admin.cookie, 'tasks', { id: 't-3', title: 'Keep' });
    const theirs = await find(member.cookie, 'tasks', 't-3');
    expect((await remove(member.cookie, 'tasks', 't-3', theirs.version)).body.rejected[0].code).toBe('forbidden');
    await put(member.cookie, 'tasks', { id: 't-4', title: 'Own' });
    const own = await find(member.cookie, 'tasks', 't-4');
    expect((await remove(member.cookie, 'tasks', 't-4', own.version)).body.rejected).toEqual([]);
  });
});

describe('separate add, edit and delete permissions', () => {
  const setRole = (permissions: string[] | null) =>
    send('/api/v1/access/role', { method: 'put', cookie: root, body: { organizationId: 'org-1', role: 'Volunteer', permissions } });

  it('enforces each one on the server', async () => {
    await setRole(['calendar.view', 'calendar.create', 'checkin.view']);
    expect((await put(member.cookie, 'events', { id: 'ev-cal', title: 'Meet', date: '2027-01-01' })).body.rejected).toEqual([]);
    const event = await find(member.cookie, 'events', 'ev-cal');
    expect((await remove(member.cookie, 'events', 'ev-cal', event.version)).body.rejected[0].code).toBe('forbidden');
    const issue = await send('/api/v1/tickets', { cookie: member.cookie, body: { event: { id: 'ev-cal', title: 'Meet', date: '2027-01-01' }, holders: [{ name: 'A' }] } });
    expect(issue.status).toBe(403);
    await setRole(null);
  });

  it('never grants adding or removing organizations to anyone else', async () => {
    const saved = await setRole(['organizations.view', 'organizations.create', 'organizations.delete']);
    expect(saved.body.permissions).toEqual(['organizations.view']);
    await setRole(null);
  });
});

describe('Slack and WhatsApp', () => {
  it('accepts only their own links', () => {
    expect(connectionUrlProblem('slack', 'https://hooks.slack.com/services/T0/B0/abc')).toBeNull();
    expect(connectionUrlProblem('slack', 'https://hooks.slack.com.evil.example/services/x')).toBeTruthy();
    expect(connectionUrlProblem('whatsapp', 'https://chat.whatsapp.com/AbCdEf')).toBeNull();
    expect(connectionUrlProblem('whatsapp', 'https://example.org/chat')).toBeTruthy();
    expect(slackText('registration.created', { name: '<!channel>', eventTitle: 'Gala' })).toBe('*New registration* · &lt;!channel&gt; · Gala');
  });

  it('keeps one connection per organization and hides the Slack link', async () => {
    const connect = (url: string) => send('/api/v1/webhooks', { cookie: admin.cookie, body: { kind: 'slack', url, events: ['checkin.completed'] } });
    expect((await connect('https://hooks.slack.com/services/T0/B0/first-secret')).status).toBe(201);
    expect((await connect('https://hooks.slack.com/services/T0/B0/second-1234')).status).toBe(201);
    const whatsapp = await send('/api/v1/webhooks', { cookie: admin.cookie, body: { kind: 'whatsapp', url: 'https://wa.me/910000000000' } });
    expect(whatsapp.status).toBe(201);
    const list = (await send('/api/v1/webhooks', { cookie: admin.cookie })).body.webhooks;
    expect(list.map((w: Item) => w.kind).sort()).toEqual(['slack', 'whatsapp']);
    expect(JSON.stringify(list)).not.toContain('second-1234'.slice(0, 7));
    expect((await send('/api/v1/webhooks', { cookie: stranger.cookie })).body.webhooks).toEqual([]);
    expect((await send('/api/v1/webhooks', { cookie: member.cookie })).status).toBe(403);
  });
});
