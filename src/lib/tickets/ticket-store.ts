// Event tickets and check-ins (node runtime only).
//
// Tickets live on the server because the people involved use different devices: the organizer
// issues them, the attendee opens theirs on a phone, and door staff scan on another phone.
// Events themselves are still browser data, so each ticket carries the event's title and date.
//
// Persisted as JSON in AUTH_DATA_DIR (default ./data, git-ignored), or in public.event_tickets
// when the Supabase service-role key is configured (see supabase/schema.sql).
import { promises as fs } from 'fs';
import path from 'path';
import { randomBytes, randomInt, randomUUID } from 'crypto';
import { getSupabaseAdmin, isSupabaseAdminConfigured } from '../supabase.js';
import { replaceFile } from '../records.js';

export type TicketStatus = 'valid' | 'checked_in' | 'cancelled';

export interface TicketRecord {
  id: string;
  /** Unguessable bearer code inside the QR and the attendee's ticket link. */
  code: string;
  /** Short code staff can type when a screen will not scan. Unique within its event. */
  shortCode: string;
  eventId: string;
  /** Owning organization; unset on tickets issued before organizations existed. */
  organizationId?: string;
  eventTitle: string;
  eventDate: string;
  eventLocation?: string;
  holderName: string;
  holderEmail?: string;
  submissionId?: string;
  status: TicketStatus;
  issuedAt: string;
  issuedBy: string;
  checkedInAt?: string;
  checkedInBy?: string;
  updatedAt: string;
}

/** What anyone holding the ticket link may see. No email, no internal ids. */
export interface PublicTicket {
  holderName: string;
  eventTitle: string;
  eventDate: string;
  eventLocation?: string;
  shortCode: string;
  status: TicketStatus;
  checkedInAt?: string;
}

export function toPublicTicket(t: TicketRecord): PublicTicket {
  return {
    holderName: t.holderName,
    eventTitle: t.eventTitle,
    eventDate: t.eventDate,
    eventLocation: t.eventLocation,
    shortCode: t.shortCode,
    status: t.status,
    checkedInAt: t.checkedInAt,
  };
}

const SHORT_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
export const SHORT_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{4}-?[A-HJ-NP-Z2-9]{4}$/;

function newCode(): string {
  return randomBytes(18).toString('base64url'); // 144 bits
}

function newShortCode(): string {
  const chars = Array.from({ length: 8 }, () => SHORT_ALPHABET[randomInt(SHORT_ALPHABET.length)]);
  return `${chars.slice(0, 4).join('')}-${chars.slice(4).join('')}`;
}

/** Accepts "ABCD-EFGH", "abcdefgh" or with spaces, as staff might type it. */
export function normalizeShortCode(input: string): string {
  const raw = input.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw;
}

export class TicketError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

// ── storage ───────────────────────────────────────────────────────────────
const TABLE = 'event_tickets';
const storeFile = () => path.join(process.env.AUTH_DATA_DIR || path.join(process.cwd(), 'data'), 'event-tickets.json');

async function readFile(): Promise<TicketRecord[]> {
  try {
    return JSON.parse(await fs.readFile(storeFile(), 'utf8')) as TicketRecord[];
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

async function writeFile(records: TicketRecord[]): Promise<void> {
  const file = storeFile();
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(records, null, 2), { mode: 0o600 });
  await replaceFile(tmp, file);
}

// Serialise read-modify-write cycles within this process, so two scans of one ticket cannot both win.
let queue: Promise<unknown> = Promise.resolve();
function mutateFile<T>(fn: (records: TicketRecord[]) => T): Promise<T> {
  const run = queue.then(async () => {
    const records = await readFile();
    const result = fn(records);
    await writeFile(records);
    return result;
  });
  queue = run.catch(() => undefined);
  return run;
}

const row = (t: TicketRecord) => ({
  id: t.id,
  code: t.code,
  short_code: t.shortCode,
  event_id: t.eventId,
  status: t.status,
  holder_email: t.holderEmail?.toLowerCase() ?? null,
  data: t,
});

function remote() {
  const db = getSupabaseAdmin();
  if (!db) throw new Error('Ticket store unavailable.');
  return db;
}

// ── queries ───────────────────────────────────────────────────────────────
export async function listTickets(eventId: string): Promise<TicketRecord[]> {
  if (isSupabaseAdminConfigured()) {
    const { data, error } = await remote().from(TABLE).select('data').eq('event_id', eventId);
    if (error) throw new Error(`Ticket store unavailable: ${error.message}`);
    return (data ?? []).map((r) => r.data as TicketRecord);
  }
  return (await readFile()).filter((t) => t.eventId === eventId);
}

export interface TicketedEvent {
  eventId: string;
  organizationId?: string;
  eventTitle: string;
  eventDate: string;
  total: number;
  checkedIn: number;
}

/** Events that have tickets, so a check-in device can pick an event it never had locally. */
export async function listTicketedEvents(): Promise<TicketedEvent[]> {
  let all: TicketRecord[];
  if (isSupabaseAdminConfigured()) {
    const { data, error } = await remote().from(TABLE).select('data');
    if (error) throw new Error(`Ticket store unavailable: ${error.message}`);
    all = (data ?? []).map((r) => r.data as TicketRecord);
  } else {
    all = await readFile();
  }
  const byEvent = new Map<string, TicketedEvent>();
  for (const t of all) {
    const e = byEvent.get(t.eventId) ?? { eventId: t.eventId, organizationId: t.organizationId, eventTitle: t.eventTitle, eventDate: t.eventDate, total: 0, checkedIn: 0 };
    if (t.status !== 'cancelled') e.total += 1;
    if (t.status === 'checked_in') e.checkedIn += 1;
    byEvent.set(t.eventId, e);
  }
  return [...byEvent.values()].sort((a, b) => a.eventDate.localeCompare(b.eventDate));
}

export async function findByCode(code: string): Promise<TicketRecord | undefined> {
  if (isSupabaseAdminConfigured()) {
    const { data, error } = await remote().from(TABLE).select('data').eq('code', code).maybeSingle();
    if (error) throw new Error(`Ticket store unavailable: ${error.message}`);
    return (data?.data as TicketRecord | undefined) ?? undefined;
  }
  return (await readFile()).find((t) => t.code === code);
}

async function findByShortCode(eventId: string, shortCode: string): Promise<TicketRecord | undefined> {
  if (isSupabaseAdminConfigured()) {
    const { data, error } = await remote().from(TABLE).select('data').eq('event_id', eventId).eq('short_code', shortCode).maybeSingle();
    if (error) throw new Error(`Ticket store unavailable: ${error.message}`);
    return (data?.data as TicketRecord | undefined) ?? undefined;
  }
  return (await readFile()).find((t) => t.eventId === eventId && t.shortCode === shortCode);
}

export async function findById(id: string): Promise<TicketRecord | undefined> {
  if (isSupabaseAdminConfigured()) {
    const { data, error } = await remote().from(TABLE).select('data').eq('id', id).maybeSingle();
    if (error) throw new Error(`Ticket store unavailable: ${error.message}`);
    return (data?.data as TicketRecord | undefined) ?? undefined;
  }
  return (await readFile()).find((t) => t.id === id);
}

// ── writes ────────────────────────────────────────────────────────────────
export interface IssueInput {
  event: { id: string; title: string; date: string; location?: string };
  holders: { name: string; email?: string; submissionId?: string }[];
  issuedBy: string;
  organizationId?: string;
}

/**
 * Issues one ticket per holder. A holder who already has a live ticket for the event (same email,
 * or same submission) gets that ticket back instead of a second one.
 */
export async function issueTickets(input: IssueInput): Promise<{ tickets: TicketRecord[]; created: number }> {
  const now = new Date().toISOString();
  const build = (h: IssueInput['holders'][number], takenShort: Set<string>): TicketRecord => {
    let shortCode = newShortCode();
    while (takenShort.has(shortCode)) shortCode = newShortCode();
    takenShort.add(shortCode);
    return {
      id: `tkt-${randomUUID()}`,
      code: newCode(),
      shortCode,
      eventId: input.event.id,
      organizationId: input.organizationId,
      eventTitle: input.event.title,
      eventDate: input.event.date,
      eventLocation: input.event.location,
      holderName: h.name,
      holderEmail: h.email,
      submissionId: h.submissionId,
      status: 'valid',
      issuedAt: now,
      issuedBy: input.issuedBy,
      updatedAt: now,
    };
  };
  const matches = (t: TicketRecord, h: IssueInput['holders'][number]) =>
    t.status !== 'cancelled' &&
    ((!!h.email && t.holderEmail?.toLowerCase() === h.email.toLowerCase()) || (!!h.submissionId && t.submissionId === h.submissionId));

  const place = (existing: TicketRecord[]) => {
    const takenShort = new Set(existing.map((t) => t.shortCode));
    const out: TicketRecord[] = [];
    const fresh: TicketRecord[] = [];
    for (const h of input.holders) {
      const already = [...existing, ...fresh].find((t) => matches(t, h));
      if (already) out.push(already);
      else {
        const t = build(h, takenShort);
        fresh.push(t);
        out.push(t);
      }
    }
    return { out, fresh };
  };

  if (isSupabaseAdminConfigured()) {
    const existing = await listTickets(input.event.id);
    const { out, fresh } = place(existing);
    if (fresh.length) {
      const { error } = await remote().from(TABLE).insert(fresh.map(row));
      if (error) throw new Error(`Ticket store write failed: ${error.message}`);
    }
    return { tickets: out, created: fresh.length };
  }
  return mutateFile((records) => {
    const { out, fresh } = place(records.filter((t) => t.eventId === input.event.id));
    records.push(...fresh);
    return { tickets: out, created: fresh.length };
  });
}

export type CheckInResult =
  | { result: 'checked_in'; ticket: TicketRecord }
  | { result: 'already_checked_in'; ticket: TicketRecord }
  | { result: 'cancelled'; ticket: TicketRecord }
  | { result: 'wrong_event'; ticket: TicketRecord }
  | { result: 'not_found' };

/** Checks a ticket in exactly once. The first scan wins; later scans report when and by whom. */
export async function checkIn(lookup: { code?: string; shortCode?: string }, eventId: string, by: string): Promise<CheckInResult> {
  const decide = (t: TicketRecord | undefined): CheckInResult | null => {
    if (!t) return { result: 'not_found' };
    if (t.eventId !== eventId) return { result: 'wrong_event', ticket: t };
    if (t.status === 'cancelled') return { result: 'cancelled', ticket: t };
    if (t.status === 'checked_in') return { result: 'already_checked_in', ticket: t };
    return null;
  };

  if (isSupabaseAdminConfigured()) {
    const t = lookup.code ? await findByCode(lookup.code) : await findByShortCode(eventId, lookup.shortCode!);
    const early = decide(t);
    if (early) return early;
    const now = new Date().toISOString();
    const next: TicketRecord = { ...t!, status: 'checked_in', checkedInAt: now, checkedInBy: by, updatedAt: now };
    // Conditional on status still being valid, so a concurrent scan on another device cannot also win.
    const { data, error } = await remote().from(TABLE).update(row(next)).eq('id', t!.id).eq('status', 'valid').select('id');
    if (error) throw new Error(`Ticket store write failed: ${error.message}`);
    if (!data?.length) {
      const latest = await findById(t!.id);
      return decide(latest) ?? { result: 'already_checked_in', ticket: latest! };
    }
    return { result: 'checked_in', ticket: next };
  }

  return mutateFile((records) => {
    const t = lookup.code
      ? records.find((r) => r.code === lookup.code)
      : records.find((r) => r.eventId === eventId && r.shortCode === lookup.shortCode);
    const early = decide(t);
    if (early) return early;
    const now = new Date().toISOString();
    Object.assign(t!, { status: 'checked_in', checkedInAt: now, checkedInBy: by, updatedAt: now });
    return { result: 'checked_in', ticket: { ...t! } } as const;
  });
}

/** Cancels, restores, or undoes a check-in. */
export async function setTicketStatus(id: string, status: 'valid' | 'cancelled'): Promise<TicketRecord> {
  const apply = (t: TicketRecord): TicketRecord => {
    const now = new Date().toISOString();
    const next: TicketRecord = { ...t, status, updatedAt: now };
    if (status === 'valid') {
      delete next.checkedInAt;
      delete next.checkedInBy;
    }
    return next;
  };
  if (isSupabaseAdminConfigured()) {
    const t = await findById(id);
    if (!t) throw new TicketError('Ticket not found.', 404);
    const next = apply(t);
    const { error } = await remote().from(TABLE).update(row(next)).eq('id', id);
    if (error) throw new Error(`Ticket store write failed: ${error.message}`);
    return next;
  }
  return mutateFile((records) => {
    const i = records.findIndex((r) => r.id === id);
    if (i < 0) throw new TicketError('Ticket not found.', 404);
    records[i] = apply(records[i]);
    return records[i];
  });
}
