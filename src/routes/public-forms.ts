// Public forms: anyone with the link can read an open public form and send a response. Built for
// many people at once: each response is a single insert, and a retried send is not stored twice.
// Also the public "ask to join" signup.
import { randomBytes, randomUUID } from 'crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { isRole } from '../lib/auth/policy.js';
import { SESSION_COOKIE, verifySession } from '../lib/auth/session.js';
import { findUserById } from '../lib/auth/user-store.js';
import { checkAnswers, type Answers, type ConditionalRule, type FormField } from '../lib/forms.js';
import { clientIp, isEmail, optionalString } from '../lib/http.js';
import { rateLimit } from '../lib/rate-limit.js';
import { insert, now } from '../lib/records.js';
import { canAccessOrg, withEffectiveRole } from '../lib/tenancy.js';
import { issueTickets } from '../lib/tickets/ticket-store.js';
import { bumpRevision, COLLECTIONS, recordOf, recordsOf, type Item, type WorkspaceRecord } from '../lib/workspace.js';
import { jsonBody } from '../middleware/json-body.js';

export const publicFormsRouter = Router();

const ID = /^[^\s|]{1,150}$/;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^[A-Za-z0-9_-]{16,64}$/;
const FORM_CACHE_MS = 2000;

const submitLimit = () => Number(process.env.FORM_SUBMIT_LIMIT_PER_MINUTE) || 300;

function limit(name: string, max: () => number, windowMs: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const r = rateLimit(`${name}:${clientIp(req)}:${req.params.id ?? ''}`, max(), windowMs);
    if (!r.allowed) {
      res.set('Retry-After', String(r.retryAfterSeconds)).status(429).json({ error: 'Too many requests. Please wait a moment and try again.' });
      return;
    }
    next();
  };
}

// A busy form is read thousands of times, so its definition is kept for a moment.
const formCache = new Map<string, { at: number; form: Promise<WorkspaceRecord | undefined> }>();
function findForm(id: string) {
  const cached = formCache.get(id);
  if (cached && Date.now() - cached.at < FORM_CACHE_MS) return cached.form;
  if (formCache.size > 500) formCache.clear();
  const form = recordOf('forms', id);
  formCache.set(id, { at: Date.now(), form });
  form.catch(() => formCache.delete(id));
  return form;
}
export const clearFormCache = () => formCache.clear();

/** The form, if this visitor may fill it: open to everyone, or private and theirs to see. */
async function openForm(req: Request, id: string): Promise<WorkspaceRecord | undefined> {
  const record = ID.test(id) ? await findForm(id) : undefined;
  if (!record || record.data.status !== 'Active') return undefined;
  if (record.data.visibility === 'Public') return record;
  const session = await verifySession(req.cookies?.[SESSION_COOKIE]);
  const stored = session ? await findUserById(session.sub) : undefined;
  if (!session || !stored || stored.status !== 'Active' || stored.sessionVersion !== session.sv) return undefined;
  return canAccessOrg(withEffectiveRole(stored), record.organizationId) ? record : undefined;
}

const NOT_AVAILABLE = { error: 'This form is not available. It may be closed or private.' };

publicFormsRouter.get('/forms/:id', limit('form-view', () => submitLimit() * 4, 60_000), async (req: Request<{ id: string }>, res: Response) => {
  const record = await openForm(req, req.params.id);
  if (!record) {
    res.status(404).json(NOT_AVAILABLE);
    return;
  }
  const f = record.data;
  const organization = await recordOf('organizations', record.organizationId);
  // Only what is needed to fill it in: no owners, sharing lists or counts.
  res.json({
    form: {
      id: record.id,
      title: f.title,
      description: f.description,
      pages: f.pages ?? [],
      fields: f.fields ?? [],
      conditionalRules: f.conditionalRules ?? [],
      qrOnSubmit: !!f.qrOnSubmit,
      status: f.status,
      visibility: f.visibility,
    },
    organization: organization ? { id: organization.id, name: organization.data.name, logo: organization.data.logo } : null,
  });
});

interface Receipt {
  reference: string;
  qr?: { kind: 'ticket'; code: string; shortCode: string; eventTitle: string } | { kind: 'receipt'; code: string };
  /** An event ticket already went to this email address. */
  alreadyTicketed?: boolean;
}

function person(fields: FormField[], answers: Answers) {
  const value = (f?: FormField) => (f && typeof answers[f.id] === 'string' ? (answers[f.id] as string) : '');
  const name = fields.find((f) => f.type === 'text' && /name/i.test(f.label)) ?? fields.find((f) => f.type === 'text');
  return { name: value(name) || 'Anonymous respondent', email: value(fields.find((f) => f.type === 'email')) };
}

publicFormsRouter.post(
  '/forms/:id/submissions',
  limit('form-submit', submitLimit, 60_000),
  jsonBody(256 * 1024),
  async (req: Request<{ id: string }>, res: Response) => {
    const record = await openForm(req, req.params.id);
    if (!record) {
      res.status(404).json(NOT_AVAILABLE);
      return;
    }
    const form = record.data;
    const fields = (form.fields ?? []) as FormField[];
    const checked = checkAnswers(fields, (form.conditionalRules ?? []) as ConditionalRule[], req.body.answers);
    if (!checked.ok) {
      res.status(400).json({ error: 'Please check your answers.', problems: checked.problems });
      return;
    }

    // The browser sends one id per filled-in form, so a retry after a dropped connection is safe.
    const requestId = typeof req.body.requestId === 'string' && REQUEST_ID.test(req.body.requestId) ? req.body.requestId.toLowerCase() : randomUUID();
    const id = `sub-${requestId}`;
    const at = now();
    const { name, email } = person(fields, checked.answers);
    const draft: Item = {
      id,
      formId: record.id,
      organizationId: record.organizationId,
      applicantName: name,
      applicantEmail: email,
      submittedAt: at.replace('T', ' ').slice(0, 16),
      status: 'Under Review',
      data: checked.answers,
      notes: '',
      rating: 0,
      source: 'public',
      ...(form.qrOnSubmit ? { receiptCode: randomBytes(18).toString('base64url') } : {}),
    };
    const saved = await insert<WorkspaceRecord>(COLLECTIONS.submissions, {
      id,
      organizationId: record.organizationId,
      version: randomUUID(),
      seq: -Date.now() * 1000,
      data: draft,
      createdAt: at,
      updatedAt: at,
    });
    if (saved.record.data.formId !== record.id) {
      res.status(409).json({ error: 'Please reload the form and send it again.' });
      return;
    }

    const receipt: Receipt = { reference: id.slice(4, 12).toUpperCase() };
    if (form.qrOnSubmit) {
      const event = typeof form.eventId === 'string' ? await recordOf('events', form.eventId) : undefined;
      if (event && event.organizationId === record.organizationId) {
        // The QR is a real entry ticket, so Check-in recognises it.
        const { tickets } = await issueTickets({
          organizationId: record.organizationId,
          event: {
            id: event.id,
            title: String(event.data.title ?? 'Event'),
            date: String(event.data.date ?? at.slice(0, 10)).slice(0, 10),
            location: optionalString(event.data.venue ?? event.data.location, 200),
          },
          holders: [{ name: String(saved.record.data.applicantName), email: String(saved.record.data.applicantEmail) || undefined, submissionId: id }],
          issuedBy: 'Online form',
        });
        const ticket = tickets[0];
        // Never hand someone else's ticket to a person who only knows their email address.
        if (ticket.submissionId === id) receipt.qr = { kind: 'ticket', code: ticket.code, shortCode: ticket.shortCode, eventTitle: ticket.eventTitle };
        else receipt.alreadyTicketed = true;
      } else if (typeof saved.record.data.receiptCode === 'string') {
        receipt.qr = { kind: 'receipt', code: saved.record.data.receiptCode };
      }
    }

    if (saved.created) await bumpRevision();
    res.status(saved.created ? 201 : 200).json(receipt);
  }
);

// What a receipt QR opens: proof that a response was received.
publicFormsRouter.get('/form-receipts/:code', limit('receipt-view', () => 120, 60_000), async (req: Request<{ code: string }>, res: Response) => {
  const found = CODE.test(req.params.code) ? (await recordsOf('submissions', (r) => r.data.receiptCode === req.params.code))[0] : undefined;
  if (!found) {
    res.status(404).json({ error: 'Receipt not found.' });
    return;
  }
  const form = await recordOf('forms', String(found.data.formId));
  res.json({
    receipt: {
      reference: found.id.slice(4, 12).toUpperCase(),
      name: found.data.applicantName,
      formTitle: form?.data.title ?? 'Form',
      submittedAt: found.data.submittedAt,
    },
  });
});

// ── signup ────────────────────────────────────────────────────────────────
const DEFAULT_SIGNUP = { allowNewSignups: true, showSignupLink: true, requireAdminApproval: true, orgAdminOnlySignup: true, blockedMessage: '' };
const signupSettings = async () => ({ ...DEFAULT_SIGNUP, ...((await recordOf('settings', 'signup'))?.data ?? {}) });

publicFormsRouter.get('/signup/settings', async (_req: Request, res: Response) => {
  const { id: _id, ...settings } = (await signupSettings()) as Item;
  // Branch names are listed so people can ask to join one.
  const branches = (await recordsOf('branches')).slice(0, 200).map((b) => ({ id: b.id, name: b.data.name, orgId: b.organizationId }));
  res.json({ settings, branches });
});

// The reference number is long and random, so only its owner can ask about it.
publicFormsRouter.get('/signup/:reference', limit('signup-status', () => 30, 60_000), async (req: Request<{ reference: string }>, res: Response) => {
  const found = /^req-[0-9a-f-]{36}$/.test(req.params.reference) ? await recordOf('signupRequests', req.params.reference) : undefined;
  if (!found) {
    res.status(404).json({ error: 'No application has that reference number.' });
    return;
  }
  const { id, fullName, requestedRole, organizationName, status, submittedAt, reviewedAt, rejectionReason } = found.data;
  res.json({ application: { id, fullName, requestedRole, organizationName, status, submittedAt, reviewedAt, rejectionReason } });
});

publicFormsRouter.post('/signup', limit('signup', () => 5, 60 * 60_000), jsonBody(16 * 1024), async (req: Request, res: Response) => {
  const settings = await signupSettings();
  if (!settings.allowNewSignups) {
    res.status(403).json({ error: String(settings.blockedMessage || 'New sign-ups are closed right now.') });
    return;
  }
  const b = req.body as Record<string, unknown>;
  const fullName = optionalString(b.fullName, 100);
  if (!fullName || !isEmail(b.email)) {
    res.status(400).json({ error: 'Your name and a valid email address are required.' });
    return;
  }
  const requestedRole = isRole(b.requestedRole) && b.requestedRole !== 'Super Admin' ? b.requestedRole : 'Volunteer';
  if (settings.orgAdminOnlySignup && requestedRole !== 'Org Admin') {
    res.status(403).json({ error: 'Only organization administrators can sign up right now.' });
    return;
  }
  const email = (b.email as string).trim().toLowerCase();
  const waiting = await recordsOf('signupRequests', (r) => r.data.email === email && r.data.status === 'Pending');
  if (waiting.length) {
    // The same answer as a new request, so this cannot be used to find out who has applied.
    res.status(201).json({ reference: waiting[0].id });
    return;
  }

  // Joining an existing branch files the request under that organization; a new one waits for the Super Admin.
  const branchId = optionalString(b.branchId, 100);
  const branch = requestedRole !== 'Org Admin' && branchId ? await recordOf('branches', branchId) : undefined;
  const id = `req-${randomUUID()}`;
  const organizationId = branch?.organizationId ?? `org-applicant-${randomUUID()}`;
  const at = now();
  const text = (key: string, max = 200) => optionalString(b[key], max);
  const data: Item = {
    id,
    fullName,
    email,
    phone: text('phone', 40) ?? '',
    requestedRole,
    organizationId,
    organizationName: text('organizationName'),
    orgCountry: text('orgCountry', 80),
    orgRegNumber: text('orgRegNumber', 80),
    orgDomain: text('orgDomain', 120),
    branchId: branch?.id,
    branchName: text('branchName'),
    department: text('department'),
    location: text('location') ?? '',
    skills: Array.isArray(b.skills) ? b.skills.filter((s): s is string => typeof s === 'string' && s.length <= 80).slice(0, 20) : [],
    experienceYears: text('experienceYears', 40),
    motivation: text('motivation', 2000) ?? '',
    emergencyContact: text('emergencyContact', 200),
    status: 'Pending',
    submittedAt: at.replace('T', ' ').slice(0, 16),
  };
  await insert<WorkspaceRecord>(COLLECTIONS.signupRequests, { id, organizationId, version: randomUUID(), data, createdAt: at, updatedAt: at });
  await bumpRevision();
  res.status(201).json({ reference: id });
});
