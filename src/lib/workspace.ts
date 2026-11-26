// The shared workspace: projects, events, forms, tasks, chat, hierarchy and the rest, stored on
// the server so everyone in an organization works on the same data.
//
// Rules enforced here, whatever the browser sends:
//   - an account only reads and writes its own organization (the Super Admin: all of them);
//   - each kind of record needs the matching permission to create, change or delete;
//   - a change made from an out-of-date copy is refused, so one person cannot silently overwrite
//     another's newer edit.
import { randomUUID } from 'crypto';
import type { AuthUserRecord } from './auth/user-store.js';
import { readAccounts } from './auth/user-store.js';
import { canSeeChannel, isRestricted, memberIds, type ChannelData, type ProjectMembers } from './chat-access.js';
import { get, insert, list, mutate, now, type BaseRecord } from './records.js';
import { canAccessOrg, isSuperAdmin, orgOf, withEffectiveRole } from './tenancy.js';

export const COLLECTIONS = {
  organizations: 'ws_organizations',
  organizationLimits: 'ws_limits',
  branches: 'ws_branches',
  regions: 'ws_regions',
  departments: 'ws_departments',
  units: 'ws_units',
  institutions: 'ws_institutions',
  customRoles: 'ws_roles',
  projects: 'ws_projects',
  events: 'ws_events',
  forms: 'ws_forms',
  submissions: 'ws_submissions',
  channels: 'ws_channels',
  messages: 'ws_messages',
  tasks: 'ws_tasks',
  notifications: 'ws_notifications',
  volunteers: 'ws_volunteers',
  signupRequests: 'ws_signups',
  moduleDropdowns: 'ws_dropdowns',
  settings: 'ws_settings',
} as const;

export type Kind = keyof typeof COLLECTIONS;
/** Parents come before the records that point at them. */
export const KINDS = Object.keys(COLLECTIONS) as Kind[];
export const isKind = (value: unknown): value is Kind => typeof value === 'string' && value in COLLECTIONS;

export type Item = Record<string, unknown>;

export interface WorkspaceRecord extends BaseRecord {
  /** Owning organization, or "*" for platform-wide settings. */
  organizationId: string;
  /** Changes on every write; a browser sends back the one it edited. */
  version: string;
  /** Position in lists, set once when the record is created. */
  seq?: number;
  data: Item;
}

export interface Change {
  op: 'put' | 'delete';
  collection: Kind;
  id?: string;
  item?: Item;
  base?: string;
}

export interface ApplyResult {
  revision: string;
  applied: { collection: Kind; id: string; version: string | null }[];
  rejected: { collection: string; id: string; code: 'forbidden' | 'conflict' | 'invalid'; reason: string }[];
}

export interface Actor {
  user: AuthUserRecord;
  permissions: ReadonlySet<string>;
}

export const GLOBAL = '*';
const MAX_ITEM_BYTES = 400 * 1024;
const ITEM_ID = /^[^\s|]{1,150}$/;
const SECRET_KEYS = ['password', 'passwordHash', 'temporaryPassword', 'tempPassword'];
/** Platform-wide configuration that an organization may override with its own copy. */
const SHARED = new Set<Kind>(['moduleDropdowns', 'settings']);
const ORG_ID_KINDS = new Set<Kind>(['organizationLimits', 'branches', 'regions', 'departments', 'units', 'institutions', 'customRoles']);

type Op = 'create' | 'edit' | 'delete';
/** Any one of the listed permissions is enough. "owner" means the Super Admin only. */
type Rule = Record<Op, string[]> | 'owner' | 'anyone';

const crud = (module: string, ...also: string[]): Rule => ({
  create: [`${module}.create`, ...also],
  edit: [`${module}.edit`, ...also],
  delete: [`${module}.delete`, ...also],
});

/** Hierarchy records are managed from the Hierarchy page or from Admin control. */
const hierarchy: Rule = {
  create: ['hierarchy.create', 'admin.create'],
  edit: ['hierarchy.edit', 'admin.edit'],
  delete: ['hierarchy.delete', 'admin.delete'],
};

const RULES: Record<Kind, Rule> = {
  organizations: { create: [], edit: ['organizations.edit', 'admin.edit'], delete: [] },
  organizationLimits: 'owner',
  branches: hierarchy,
  regions: hierarchy,
  departments: hierarchy,
  units: hierarchy,
  institutions: hierarchy,
  customRoles: hierarchy,
  projects: crud('projects'),
  events: { create: ['events.create', 'calendar.create'], edit: ['events.edit', 'calendar.edit'], delete: ['events.delete', 'calendar.delete'] },
  forms: crud('forms'),
  submissions: { create: ['forms.view'], edit: ['forms.responses'], delete: ['forms.delete'] },
  // Who belongs to a channel is checked separately, below.
  channels: { create: ['chat.create', 'projects.create'], edit: ['chat.view', 'projects.edit', 'projects.create'], delete: ['chat.delete', 'projects.delete'] },
  messages: { create: ['chat.create', 'projects.create', 'projects.edit'], edit: ['chat.view'], delete: ['chat.delete'] },
  // People can always change tasks they made, and the ones given to them (below).
  tasks: { create: ['dashboard.create', 'projects.create', 'projects.edit'], edit: ['dashboard.edit', 'projects.edit'], delete: ['dashboard.delete', 'projects.delete'] },
  notifications: 'anyone',
  volunteers: crud('people'),
  signupRequests: { create: ['approvals.create'], edit: ['approvals.edit', 'approvals.create'], delete: ['approvals.delete'] },
  moduleDropdowns: crud('dropdowns'),
  settings: 'owner',
};

/** Changing any of these decides who gets into a channel, or what it is. */
const CHANNEL_SETTINGS = ['name', 'description', 'isPrivate', 'requiredRole', 'allowedUserIds', 'projectId', 'isProjectCommunity'] as const;
const changed = (before: Item, after: Item, keys: readonly string[]) => keys.some((k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null));

/** The one change anyone may make to a channel they are in: taking themselves out. */
function isLeaving(userId: string, before: Item, after: Item) {
  if (changed(before, after, CHANNEL_SETTINGS.filter((k) => k !== 'allowedUserIds'))) return false;
  const was = memberIds(before);
  return was.includes(userId) && JSON.stringify(memberIds(after)) === JSON.stringify(was.filter((id) => id !== userId));
}

const generalId = (organizationId: string) => `c-general-${organizationId}`;

/** Every organization has an open #general channel. Returns the ones that had to be made. */
async function ensureGeneralChannels(organizationIds: string[], channels: WorkspaceRecord[]): Promise<WorkspaceRecord[]> {
  const has = new Set(channels.filter((r) => r.data.isDefault || (r.data.name === 'general' && !isRestricted(r.data as ChannelData))).map((r) => r.organizationId));
  const made: WorkspaceRecord[] = [];
  for (const organizationId of organizationIds.filter((id) => !has.has(id))) {
    const id = generalId(organizationId);
    const at = now();
    const data = { id, organizationId, name: 'general', isPrivate: false, isDefault: true, description: 'Everyone in the organization', unreadCount: 0, membersCount: 0 };
    const { created, record } = await insert<WorkspaceRecord>(COLLECTIONS.channels, { id, organizationId, version: randomUUID(), seq: 0, data, createdAt: at, updatedAt: at });
    if (created) made.push(record);
  }
  if (made.length) await bumpRevision();
  return made;
}

/** Kinds that hold personal data are only sent to people who may see it. */
const READ_NEEDS: Partial<Record<Kind, string>> = {
  submissions: 'forms.responses',
  volunteers: 'people.view',
  signupRequests: 'approvals.view',
};

let counter = 0;
/** Chat reads oldest first; imports keep their order; anything added later goes to the top. */
function position(kind: Kind, importing: boolean | undefined) {
  const at = Date.now() * 1000 + (counter = (counter + 1) % 1000);
  return kind === 'messages' || importing ? at : -at;
}

const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

export function itemId(kind: Kind, item: Item): string | undefined {
  if (kind === 'organizationLimits') return text(item.orgId);
  if (kind === 'moduleDropdowns') return text(item.moduleKey);
  return text(item.id);
}

export const recordsOf = (kind: Kind, filter?: (r: WorkspaceRecord) => boolean) => list<WorkspaceRecord>(COLLECTIONS[kind], filter);
export const recordOf = (kind: Kind, id: string) => get<WorkspaceRecord>(COLLECTIONS[kind], id);

// ── revision ──────────────────────────────────────────────────────────────
interface Meta extends BaseRecord {
  value: string;
}
let pendingBump: Promise<string> | null = null;

/** Marks the workspace as changed. Calls arriving together share one write. */
export function bumpRevision(): Promise<string> {
  if (pendingBump) return pendingBump;
  const next: Promise<string> = mutate<Meta, string>('ws_meta', (records) => {
    // Anything that changes after this point needs a further bump.
    pendingBump = null;
    const value = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const at = now();
    const existing = records.findIndex((r) => r.id === 'revision');
    const record: Meta = { id: 'revision', value, createdAt: at, updatedAt: at };
    if (existing >= 0) records[existing] = record;
    else records.push(record);
    return value;
  });
  pendingBump = next;
  next.catch(() => {
    pendingBump = null;
  });
  return next;
}

export const currentRevision = async () => (await get<Meta>('ws_meta', 'revision'))?.value ?? '0';

export const isEmptyWorkspace = async () => (await recordsOf('organizations')).length === 0;

// ── reading ───────────────────────────────────────────────────────────────
export async function snapshot(actor: Actor) {
  const { user, permissions } = actor;
  const everything = isSuperAdmin(user);
  const org = orgOf(user);
  const revision = await currentRevision();
  const collections = {} as Record<Kind, Item[]>;
  const versions = {} as Record<Kind, Record<string, string>>;
  const publicResponses = new Map<string, number>();

  const all = await Promise.all(KINDS.map((kind) => recordsOf(kind)));
  const organizationIds = all[KINDS.indexOf('organizations')].map((r) => r.id).filter((id) => everything || id === org);
  all[KINDS.indexOf('channels')].push(...(await ensureGeneralChannels(organizationIds, all[KINDS.indexOf('channels')])));

  // Private and project channels, and their messages, go only to people who belong in them.
  const projects = new Map(all[KINDS.indexOf('projects')].map((r) => [r.id, r.data as ProjectMembers]));
  const moderator = everything || permissions.has('chat.edit');
  const openChannels = new Set(
    all[KINDS.indexOf('channels')]
      .filter((r) => canSeeChannel(user, r.data as ChannelData, moderator, projects.get(String(r.data.projectId))))
      .map((r) => r.id)
  );
  for (const r of all[KINDS.indexOf('submissions')]) {
    if (r.data.source === 'public') publicResponses.set(String(r.data.formId), (publicResponses.get(String(r.data.formId)) ?? 0) + 1);
  }

  KINDS.forEach((kind, index) => {
    const need = READ_NEEDS[kind];
    let records = need && !permissions.has(need) ? [] : all[index];
    if (SHARED.has(kind)) {
      // The platform's copy, replaced by the organization's own where it has one.
      const chosen = new Map<string, WorkspaceRecord>();
      for (const r of records) if (r.organizationId === GLOBAL) chosen.set(r.id, r);
      if (!everything) for (const r of records) if (r.organizationId === org) chosen.set(r.id.slice(r.id.indexOf('|') + 1), r);
      records = [...chosen.values()];
    } else if (!everything) {
      records = records.filter((r) => r.organizationId === org);
    }
    if (kind === 'channels') records = records.filter((r) => openChannels.has(r.id));
    if (kind === 'messages') records = records.filter((r) => openChannels.has(String(r.data.channelId)));
    records = [...records].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    collections[kind] = records.map((r) => {
      if (kind !== 'forms') return r.data;
      const extra = publicResponses.get(r.id) ?? 0;
      return { ...r.data, submissionsCount: (Number(r.data.submissionsCount) || 0) + extra };
    });
    versions[kind] = Object.fromEntries(records.map((r) => [r.id.slice(r.id.indexOf('|') + 1), r.version]));
  });

  // Names and roles of colleagues, for member pickers and chat, without the People page.
  const directory = (await readAccounts())
    .map(withEffectiveRole)
    .filter((u) => canAccessOrg(user, orgOf(u)))
    .map((u) => ({ id: u.id, name: u.name, email: u.email, role: u.role, status: u.status, organizationId: orgOf(u) }));

  return { revision, empty: all[KINDS.indexOf('organizations')].length === 0, collections, versions, directory };
}

// ── writing ───────────────────────────────────────────────────────────────
function clean(item: Item): Item {
  const copy = { ...item };
  for (const key of SECRET_KEYS) delete copy[key];
  return copy;
}

const without = (item: Item, keys: string[]) => {
  const copy = { ...item };
  for (const key of keys) delete copy[key];
  return JSON.stringify(copy, Object.keys(copy).sort());
};

/** Adding or removing a form or event also rewrites the project's lists of them. */
function onlyLinksChanged(before: Item, after: Item) {
  return without(before, ['formIds', 'eventIds', 'eventId']) === without(after, ['formIds', 'eventIds', 'eventId']);
}

export async function applyChanges(actor: Actor, changes: Change[], options: { importing?: boolean } = {}): Promise<ApplyResult> {
  const { user, permissions } = actor;
  const owner = isSuperAdmin(user);
  const actorOrg = orgOf(user);
  const applied: ApplyResult['applied'] = [];
  const rejected: ApplyResult['rejected'] = [];
  const countChange = new Map<string, number>();

  // Which organization each parent record belongs to, including ones created in this batch.
  const parents: Partial<Record<Kind, Map<string, string>>> = {};
  for (const kind of ['projects', 'events', 'forms', 'channels'] as const) {
    parents[kind] = new Map((await recordsOf(kind)).map((r) => [r.id, r.organizationId]));
  }
  // Needed to decide who may post in a channel, and who a task may be given to.
  const touches = (kind: Kind) => changes.some((c) => c.collection === kind);
  const channelData = new Map((touches('messages') ? await recordsOf('channels') : []).map((r) => [r.id, r.data]));
  const projectData = new Map((touches('messages') ? await recordsOf('projects') : []).map((r) => [r.id, r.data]));
  const accounts = new Map((touches('tasks') ? await readAccounts() : []).map((u) => [u.id, u]));
  const moderator = owner || permissions.has('chat.edit');
  const mayEnter = (channelId: unknown) => {
    const channel = channelData.get(String(channelId));
    return !channel || canSeeChannel(user, channel as ChannelData, moderator, projectData.get(String(channel.projectId)) as ProjectMembers);
  };

  const orgFrom = (kind: Kind, item: Item): string | undefined =>
    (kind === 'organizations' ? text(item.id) : undefined) ??
    text(ORG_ID_KINDS.has(kind) ? item.orgId : (item.organizationId ?? item.orgId)) ??
    parents.projects!.get(String(item.projectId)) ??
    parents.forms!.get(String(item.formId)) ??
    parents.channels!.get(String(item.channelId)) ??
    parents.events!.get(String(item.eventId));

  const allowed = (rule: Rule, op: Op) => owner || rule === 'anyone' || (rule !== 'owner' && rule[op].some((p) => permissions.has(p)));

  for (const kind of KINDS) {
    const batch = changes.filter((c) => c.collection === kind);
    if (!batch.length) continue;
    const rule = RULES[kind];

    await mutate<WorkspaceRecord, void>(COLLECTIONS[kind], (records) => {
      for (const change of batch) {
        const rawId = change.op === 'put' ? itemId(kind, change.item ?? {}) : change.id;
        const id = rawId ?? '';
        const refuse = (code: ApplyResult['rejected'][number]['code'], reason: string) => rejected.push({ collection: kind, id, code, reason });
        if (!ITEM_ID.test(id)) {
          refuse('invalid', 'Record has no usable id.');
          continue;
        }
        const scope = SHARED.has(kind) ? (owner ? GLOBAL : actorOrg) : null;
        const key = scope && scope !== GLOBAL ? `${scope}|${id}` : id;
        const index = records.findIndex((r) => r.id === key);
        const existing = records[index];

        if (existing && !SHARED.has(kind) && !canAccessOrg(user, existing.organizationId)) {
          refuse('forbidden', 'This record belongs to another organization.');
          continue;
        }

        if (change.op === 'delete') {
          if (!existing) {
            applied.push({ collection: kind, id, version: null });
            continue;
          }
          const own =
            (kind === 'messages' && existing.data.senderName === user.name) ||
            (kind === 'tasks' && existing.data.createdById === user.id);
          if (kind === 'channels' && existing.data.isDefault) {
            refuse('forbidden', 'The general channel cannot be deleted.');
            continue;
          }
          if (!own && !allowed(rule, 'delete')) {
            refuse('forbidden', 'You do not have permission to delete this.');
            continue;
          }
          if (change.base !== undefined && change.base !== existing.version) {
            refuse('conflict', 'Someone else changed this just now.');
            continue;
          }
          records.splice(index, 1);
          if (kind === 'submissions' && existing.data.source !== 'public') {
            countChange.set(String(existing.data.formId), (countChange.get(String(existing.data.formId)) ?? 0) - 1);
          }
          applied.push({ collection: kind, id, version: null });
          continue;
        }

        const item = clean(change.item ?? {});
        if (JSON.stringify(item).length > MAX_ITEM_BYTES) {
          refuse('invalid', 'This record is too large.');
          continue;
        }
        // An organization's first own copy of a shared setting starts from the platform's.
        const firstCopy = !existing && scope !== null && scope !== GLOBAL;
        if (!firstCopy && (existing ? change.base !== existing.version : change.base !== undefined)) {
          refuse('conflict', 'Someone else changed this just now.');
          continue;
        }

        let organizationId = scope ?? orgFrom(kind, item) ?? existing?.organizationId ?? actorOrg;
        if (!owner) {
          if (!existing && organizationId !== actorOrg) {
            refuse('forbidden', 'You can only add records to your own organization.');
            continue;
          }
          organizationId = existing?.organizationId ?? actorOrg;
        }

        if (existing && kind === 'forms') {
          // The response count is kept by the server.
          item.submissionsCount = existing.data.submissionsCount;
          if (without(existing.data, ['updatedAt']) === without({ ...item, organizationId: existing.data.organizationId }, ['updatedAt'])) {
            applied.push({ collection: kind, id, version: existing.version });
            continue;
          }
        }

        const linksOnly =
          kind === 'projects' && existing && onlyLinksChanged(existing.data, item) &&
          ['forms.create', 'forms.edit', 'forms.delete', 'events.create', 'events.edit', 'events.delete'].some((p) => permissions.has(p));
        // Tasks stay with whoever made them or was given them.
        const ownTask = kind === 'tasks' && !!existing && (existing.data.createdById === user.id || existing.data.assigneeId === user.id);

        if (kind === 'tasks' && !options.importing) {
          item.createdById = existing ? existing.data.createdById : user.id;
          if (item.assigneeId && item.assigneeId !== existing?.data.assigneeId) {
            const assignee = accounts.get(String(item.assigneeId));
            if (!assignee || assignee.status !== 'Active' || orgOf(assignee) !== organizationId) {
              refuse('invalid', 'Tasks can only be given to active people in the same organization.');
              continue;
            }
            item.assigneeName = assignee.name;
            item.assignedRole = assignee.role;
          }
        }

        if (kind === 'channels' && !options.importing) {
          if (existing) {
            item.createdById = existing.data.createdById;
            if (existing.data.isDefault) Object.assign(item, { isDefault: true, isPrivate: false, requiredRole: undefined, name: existing.data.name });
            else delete item.isDefault;
            const manages = moderator || existing.data.createdById === user.id || (!!existing.data.projectId && permissions.has('projects.edit'));
            if (!manages && changed(existing.data, item, CHANNEL_SETTINGS) && !isLeaving(user.id, existing.data, item)) {
              refuse('forbidden', 'Only the channel owner or a chat moderator can change this channel.');
              continue;
            }
          } else {
            delete item.isDefault;
            item.createdById = user.id;
            if (item.isPrivate) item.allowedUserIds = [...new Set([user.id, ...memberIds(item)])];
          }
        }

        if (kind === 'messages' && !options.importing) {
          if (!mayEnter(item.channelId)) {
            refuse('forbidden', 'You are not a member of this channel.');
            continue;
          }
          if (!existing) Object.assign(item, { senderName: user.name, senderRole: user.role });
          else if (!moderator && existing.data.senderName !== user.name && changed(existing.data, item, ['content', 'senderName', 'channelId', 'attachments'])) {
            refuse('forbidden', 'You can only change your own messages.');
            continue;
          }
        }

        if (!linksOnly && !ownTask && !allowed(rule, existing || firstCopy ? 'edit' : 'create')) {
          refuse('forbidden', `You do not have permission to ${existing ? 'change' : 'add'} this.`);
          continue;
        }

        if (kind === 'organizations') organizationId = id;
        else if (!SHARED.has(kind)) {
          if (ORG_ID_KINDS.has(kind)) item.orgId = organizationId;
          else item.organizationId = organizationId;
        }
        parents[kind]?.set(id, organizationId);

        const at = now();
        const record: WorkspaceRecord = {
          id: key,
          organizationId,
          eventId: text(item.eventId),
          version: randomUUID(),
          seq: existing?.seq ?? position(kind, options.importing),
          data: item,
          createdAt: existing?.createdAt ?? at,
          updatedAt: at,
        };
        if (existing) records[index] = record;
        else {
          records.push(record);
          if (kind === 'submissions' && !options.importing) {
            countChange.set(String(item.formId), (countChange.get(String(item.formId)) ?? 0) + 1);
          }
        }
        applied.push({ collection: kind, id, version: record.version });
        if (kind === 'channels') channelData.set(key, item);
      }
    });
  }

  if (countChange.size) {
    await mutate<WorkspaceRecord, void>(COLLECTIONS.forms, (records) => {
      records.forEach((r, i) => {
        const delta = countChange.get(r.id);
        if (!delta) return;
        const submissionsCount = Math.max(0, (Number(r.data.submissionsCount) || 0) + delta);
        records[i] = { ...r, data: { ...r.data, submissionsCount }, updatedAt: now() };
      });
    });
  }

  const revision = applied.length ? await bumpRevision() : await currentRevision();
  return { revision, applied, rejected };
}
