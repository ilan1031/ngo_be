import { Router, type Request, type Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { jsonBody } from '../middleware/json-body.js';
import { EVENT_EDITOR_ROLES, hasRole, MANAGER_ROLES } from '../lib/auth/policy.js';
import type { AuthUserRecord } from '../lib/auth/user-store.js';
import { newId, optionalString } from '../lib/http.js';

// NOTE: in-memory demo store; resets on restart and is per server instance.
// The dashboard UI currently reads events from client state, not this API.
let IN_MEMORY_EVENTS: Record<string, unknown>[] = [
  {
    id: 'ev-1',
    project_id: 'proj-1',
    title: 'Rural Emergency Health Field Deployment',
    description: 'Deployment of 25 medical volunteers and 2 mobile clinic units.',
    start_time: '2026-08-15T08:00:00Z',
    end_time: '2026-08-15T17:00:00Z',
    date: '2026-08-15',
    time: '08:00 AM',
    venue: 'District 4 Rural Health Center',
    location: 'District 4 Rural Health Center',
    category: 'Field Work',
    status: 'UPCOMING',
    lead_member_name: 'Abielan Tech (Super Admin)',
    created_at: '2026-08-01T10:00:00Z',
  },
  {
    id: 'ev-2',
    project_id: 'proj-4',
    title: 'Mid-Year Financial & Governance Audit Review',
    description: 'Comprehensive audit session with external compliance officers.',
    start_time: '2026-08-18T14:00:00Z',
    end_time: '2026-08-18T18:00:00Z',
    date: '2026-08-18',
    time: '02:00 PM',
    venue: 'Executive HQ Room A / Remote',
    location: 'Executive HQ Room A / Remote',
    category: 'Audit',
    status: 'UPCOMING',
    lead_member_name: 'Elena Rostova',
    created_at: '2026-08-01T10:00:00Z',
  },
  {
    id: 'ev-3',
    project_id: 'proj-1',
    title: 'Volunteers Safety & Trauma Care Training Workshop',
    description: 'Hands-on training for newly onboarded field doctors and nurses.',
    start_time: '2026-08-22T10:00:00Z',
    end_time: '2026-08-22T15:00:00Z',
    date: '2026-08-22',
    time: '10:00 AM',
    venue: 'NGO Training Center',
    location: 'NGO Training Center',
    category: 'Training',
    status: 'UPCOMING',
    lead_member_name: 'Marcus Vance',
    created_at: '2026-08-02T11:00:00Z',
  },
  {
    id: 'ev-4',
    project_id: 'proj-4',
    title: 'Quarterly NGO Board of Directors Meeting',
    description: 'Strategic budget allocation and 2027 vision planning.',
    start_time: '2026-08-28T16:00:00Z',
    end_time: '2026-08-28T19:00:00Z',
    date: '2026-08-28',
    time: '04:00 PM',
    venue: 'Conference Hall B',
    location: 'Conference Hall B',
    category: 'Board Meeting',
    status: 'UPCOMING',
    lead_member_name: 'Abielan Tech (Super Admin)',
    created_at: '2026-08-03T09:00:00Z',
  },
  {
    id: 'ev-5',
    project_id: 'proj-2',
    title: 'Turkana Crisis Water Filtration Kit Deployment',
    description: 'Emergency installation of 8 solar water filtration plants and ration kits.',
    start_time: '2026-08-26T07:30:00Z',
    end_time: '2026-08-26T16:30:00Z',
    date: '2026-08-26',
    time: '07:30 AM',
    venue: 'Turkana Sector 4 Base Camp',
    location: 'Turkana Sector 4 Base Camp',
    category: 'Field Work',
    status: 'UPCOMING',
    lead_member_name: 'Marcus Vance',
    created_at: '2026-08-04T08:00:00Z',
  },
  {
    id: 'ev-6',
    project_id: 'proj-3',
    title: 'Annual Youth Leadership Regional Summit',
    description: 'Full-day capacity building workshop for youth delegates and student fellows.',
    start_time: '2026-08-30T09:00:00Z',
    end_time: '2026-08-30T17:00:00Z',
    date: '2026-08-30',
    time: '09:00 AM',
    venue: 'Nairobi Regional Assembly Hall',
    location: 'Nairobi Regional Assembly Hall',
    category: 'Training',
    status: 'UPCOMING',
    lead_member_name: 'Abielan Tech (Super Admin)',
    created_at: '2026-08-05T14:00:00Z',
  },
];

const STATUSES = ['UPCOMING', 'ACTIVE', 'COMPLETED', 'CANCELLED'] as const;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** Whitelists and validates editable event fields (prevents mass assignment). */
function sanitizeEventFields(body: Record<string, unknown>, partial: boolean) {
  const out: Record<string, unknown> = {};
  const errors: string[] = [];

  const title = optionalString(body.title, 200);
  if (title) out.title = title;
  else if (!partial || body.title !== undefined) errors.push('title is required (max 200 chars)');

  const projectId = optionalString(body.project_id, 100);
  if (projectId) out.project_id = out.projectId = projectId;
  else if (!partial || body.project_id !== undefined) errors.push('project_id is required');

  if (typeof body.start_time === 'string' && ISO_DATE.test(body.start_time)) out.start_time = body.start_time;
  else if (!partial || body.start_time !== undefined) errors.push('start_time must be an ISO date/time');

  if (body.end_time !== undefined) {
    if (typeof body.end_time === 'string' && (body.end_time === '' || ISO_DATE.test(body.end_time))) out.end_time = body.end_time;
    else errors.push('end_time must be an ISO date/time');
  }
  if (body.description !== undefined) out.description = optionalString(body.description, 2000) || '';
  if (body.venue !== undefined) out.venue = out.location = optionalString(body.venue, 200) || 'Deployment Site';
  if (body.category !== undefined) out.category = optionalString(body.category, 50) || 'Field Work';
  if (body.status !== undefined) {
    if (STATUSES.includes(body.status as (typeof STATUSES)[number])) out.status = body.status;
    else errors.push(`status must be one of ${STATUSES.join(', ')}`);
  }
  if (typeof out.start_time === 'string') {
    const [date, time] = out.start_time.split(/[T ]/);
    out.date = date;
    out.time = time ? time.slice(0, 5) : '09:00';
  }
  return { fields: out, errors };
}

/** Managers may change any event; other editors only events they created. */
function canModifyEvent(user: AuthUserRecord, ev: Record<string, unknown>) {
  return hasRole(user.role, MANAGER_ROLES) || ev.created_by === user.id;
}

const FORBIDDEN = { success: false, error: 'You can only change events you created.' };

function queryParam(req: Request, name: string): string | null {
  const value = req.query[name];
  return typeof value === 'string' && value ? value : null;
}

export const eventsRouter = Router();

eventsRouter.get('/calendar', requireAuth(), (req: Request, res: Response) => {
  const projectId = queryParam(req, 'project_id');
  const startDate = queryParam(req, 'start_date');
  const endDate = queryParam(req, 'end_date');
  const category = queryParam(req, 'category');

  let filtered = [...IN_MEMORY_EVENTS];
  if (projectId) filtered = filtered.filter((ev) => ev.project_id === projectId || ev.projectId === projectId);
  if (category && category !== 'All') {
    filtered = filtered.filter((ev) => String(ev.category || '').toLowerCase() === category.toLowerCase());
  }
  const dayOf = (ev: Record<string, unknown>) => String(ev.date || String(ev.start_time || '').split('T')[0]);
  if (startDate) filtered = filtered.filter((ev) => dayOf(ev) >= startDate);
  if (endDate) filtered = filtered.filter((ev) => dayOf(ev) <= endDate);

  res.json({ success: true, data: filtered, count: filtered.length });
});

eventsRouter.post('/calendar', requireAuth({ roles: EVENT_EDITOR_ROLES }), jsonBody(), (req: Request, res: Response) => {
  const user = req.user!;
  const { fields, errors } = sanitizeEventFields(req.body, false);
  if (errors.length) {
    res.status(400).json({ success: false, error: errors.join('; ') });
    return;
  }

  const newEvent = {
    id: newId('ev'),
    description: '',
    venue: 'Deployment Site',
    location: 'Deployment Site',
    category: 'Field Work',
    status: 'UPCOMING',
    end_time: '',
    ...fields,
    lead_member_name: user.name,
    created_by: user.id,
    created_at: new Date().toISOString(),
  };
  IN_MEMORY_EVENTS.unshift(newEvent);

  res.status(201).json({ success: true, message: 'Event scheduled and registered under project successfully.', data: newEvent });
});

eventsRouter.patch('/calendar', requireAuth({ roles: EVENT_EDITOR_ROLES }), jsonBody(), (req: Request, res: Response) => {
  const id = req.body.id;
  if (typeof id !== 'string' || !id) {
    res.status(400).json({ success: false, error: 'Event ID is required for update.' });
    return;
  }
  const eventIndex = IN_MEMORY_EVENTS.findIndex((ev) => ev.id === id);
  if (eventIndex === -1) {
    res.status(404).json({ success: false, error: 'Event not found.' });
    return;
  }
  if (!canModifyEvent(req.user!, IN_MEMORY_EVENTS[eventIndex])) {
    res.status(403).json(FORBIDDEN);
    return;
  }

  const { fields, errors } = sanitizeEventFields(req.body, true);
  if (errors.length) {
    res.status(400).json({ success: false, error: errors.join('; ') });
    return;
  }

  IN_MEMORY_EVENTS[eventIndex] = { ...IN_MEMORY_EVENTS[eventIndex], ...fields, updated_at: new Date().toISOString() };
  res.json({ success: true, message: 'Event updated successfully.', data: IN_MEMORY_EVENTS[eventIndex] });
});

eventsRouter.delete('/calendar', requireAuth({ roles: EVENT_EDITOR_ROLES }), (req: Request, res: Response) => {
  const id = queryParam(req, 'id');
  if (!id) {
    res.status(400).json({ success: false, error: 'Event ID parameter is required.' });
    return;
  }

  const target = IN_MEMORY_EVENTS.find((ev) => ev.id === id);
  if (!target) {
    res.status(404).json({ success: false, error: 'Event not found.' });
    return;
  }
  if (!canModifyEvent(req.user!, target)) {
    res.status(403).json(FORBIDDEN);
    return;
  }

  IN_MEMORY_EVENTS = IN_MEMORY_EVENTS.filter((ev) => ev.id !== id);
  res.json({ success: true, message: 'Event deleted successfully from project calendar.' });
});
