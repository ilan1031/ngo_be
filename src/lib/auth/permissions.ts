// Which pages, actions and tabs exist, and what each role gets unless the Super Admin (or an
// organization's admin) says otherwise. Pure data and functions only.
// The frontend keeps the same catalogue in lib/auth/permissions.ts; change both together.
import type { Role } from '../../types.js';

export interface PermissionModule {
  key: string;
  label: string;
  actions: readonly string[];
  /** Actions only the Super Admin has; they cannot be handed to anyone else. */
  ownerOnly?: readonly string[];
  /** Parts of the page that can be shown or hidden. */
  cards?: readonly { key: string; label: string }[];
  tabs?: readonly { key: string; label: string }[];
}

const CRUD = ['view', 'create', 'edit', 'delete'] as const;

export const MODULES: readonly PermissionModule[] = [
  // Add, edit and delete here are about tasks.
  {
    key: 'dashboard',
    label: 'Dashboard & tasks',
    actions: CRUD,
    cards: [
      { key: 'events', label: 'Next event' },
      { key: 'reminders', label: 'Reminders' },
      { key: 'people', label: 'People count' },
      { key: 'project_count', label: 'Project count' },
      { key: 'form_count', label: 'Form count' },
      { key: 'responses', label: 'Response count' },
      { key: 'projects', label: 'Project list' },
      { key: 'checklist', label: 'Checklist' },
    ],
  },
  { key: 'projects', label: 'Projects', actions: CRUD },
  { key: 'calendar', label: 'Calendar', actions: CRUD },
  {
    key: 'events',
    label: 'Events',
    actions: CRUD,
    tabs: [
      { key: 'overview', label: 'Overview' },
      { key: 'tickets', label: 'Tickets' },
      { key: 'program', label: 'Program' },
      { key: 'engage', label: 'Live' },
      { key: 'messages', label: 'Email' },
      { key: 'donations', label: 'Donations' },
      { key: 'certificates', label: 'Certificates' },
    ],
  },
  { key: 'forms', label: 'Forms', actions: [...CRUD, 'responses'] },
  // Add issues tickets, edit checks people in, delete cancels tickets.
  { key: 'checkin', label: 'Check-in', actions: CRUD },
  { key: 'chat', label: 'Chat', actions: CRUD },
  // Every organization is separate, so only the platform owner adds or removes them.
  { key: 'organizations', label: 'Organizations', actions: CRUD, ownerOnly: ['create', 'delete'] },
  // Add approves a request (and creates the account), edit rejects it.
  { key: 'approvals', label: 'Approvals', actions: CRUD },
  { key: 'people', label: 'People', actions: CRUD },
  {
    key: 'hierarchy',
    label: 'Hierarchy',
    actions: CRUD,
    tabs: [
      { key: 'tree', label: 'Tree' },
      { key: 'branches', label: 'Branches' },
      { key: 'departments', label: 'Departments' },
      { key: 'units', label: 'Units' },
      { key: 'institutions', label: 'Institutions' },
      { key: 'users', label: 'Personnel' },
      { key: 'scope', label: 'Access' },
    ],
  },
  {
    key: 'admin',
    label: 'Admin control',
    actions: CRUD,
    tabs: [
      { key: 'projects', label: 'Projects' },
      { key: 'quotas', label: 'Quotas' },
      { key: 'signup_settings', label: 'Signups' },
      { key: 'regions', label: 'Regions' },
      { key: 'institutions', label: 'Institutions' },
      { key: 'branches', label: 'Branches' },
      { key: 'departments', label: 'Departments' },
      { key: 'units', label: 'Units' },
      { key: 'roles', label: 'Roles' },
    ],
  },
  // Add sets a custom choice, edit changes it, delete returns it to the default.
  { key: 'access', label: 'Roles & permissions', actions: CRUD },
  { key: 'dropdowns', label: 'Dropdowns', actions: CRUD },
  { key: 'integrations', label: 'Integrations', actions: CRUD },
  { key: 'design', label: 'Design', actions: ['view'] },
];

export const keysOf = (module: PermissionModule): string[] => [
  ...module.actions.map((a) => `${module.key}.${a}`),
  ...(module.tabs ?? []).map((t) => `${module.key}.tab.${t.key}`),
  ...(module.cards ?? []).map((c) => `${module.key}.card.${c.key}`),
];

export const ALL_PERMISSIONS: readonly string[] = MODULES.flatMap(keysOf);
export const OWNER_ONLY: ReadonlySet<string> = new Set(MODULES.flatMap((m) => (m.ownerOnly ?? []).map((a) => `${m.key}.${a}`)));
const KNOWN = new Set(ALL_PERMISSIONS);

const full = (key: string) => keysOf(MODULES.find((m) => m.key === key)!);
const pick = (key: string, ...actions: string[]) => actions.map((a) => `${key}.${a}`);
const allTabs = (key: string) => full(key).filter((k) => k.includes('.tab.'));

/** Everyone starts with every dashboard card, and can add and update tasks. */
const TASKS = [...pick('dashboard', 'view', 'create', 'edit'), ...full('dashboard').filter((k) => k.includes('.card.'))];

const MANAGER = [
  ...full('dashboard'), ...full('calendar'), ...full('checkin'),
  ...full('projects'), ...full('events'), ...full('forms'),
  ...pick('chat', 'view', 'create', 'delete'),
  ...full('people'), ...full('hierarchy'),
];

// Organization admins get everything inside their organization except what only the platform
// owner decides: other organizations, quotas, public signup rules and the design reference.
const SUPER_ONLY_BY_DEFAULT = new Set(['organizations.view', 'organizations.edit', 'design.view', 'admin.tab.quotas', 'admin.tab.signup_settings']);

export const ROLE_DEFAULTS: Record<Role, readonly string[]> = {
  'Super Admin': ALL_PERMISSIONS,
  'Org Admin': ALL_PERMISSIONS.filter((k) => !SUPER_ONLY_BY_DEFAULT.has(k) && !OWNER_ONLY.has(k)),
  'Branch Admin': MANAGER,
  'Dept Admin': MANAGER,
  'Dept Unit Head': MANAGER,
  'Field Officer': [
    ...TASKS, ...full('calendar'), ...full('checkin'),
    ...pick('projects', 'view', 'create', 'edit'), ...full('events'), ...full('forms'),
    ...pick('chat', 'view', 'create'),
  ],
  Auditor: [...TASKS, 'calendar.view', 'projects.view', 'forms.view', 'forms.responses', ...pick('chat', 'view', 'create'), ...allTabs('events')],
  Volunteer: [...TASKS, 'calendar.view', 'projects.view', 'forms.view', ...pick('chat', 'view', 'create')],
};

/**
 * Drops unknown keys and adds the "view" a granted action or tab depends on, so nobody ends up
 * able to edit a page they cannot open.
 */
export function cleanPermissions(input: unknown): string[] {
  const wanted = new Set((Array.isArray(input) ? input : []).filter((k): k is string => typeof k === 'string' && KNOWN.has(k)));
  for (const key of [...wanted]) {
    const view = `${key.split('.')[0]}.view`;
    if (KNOWN.has(view)) wanted.add(view);
  }
  return ALL_PERMISSIONS.filter((k) => wanted.has(k) && !OWNER_ONLY.has(k));
}
