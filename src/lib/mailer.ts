// Outgoing email. With SMTP_URL set, mail goes out over SMTP; without it, nothing leaves the
// server and each message is kept in the outbox with status "not_sent" so staff can see exactly
// what would have gone out. Every message is recorded in the outbox either way.
import nodemailer, { type Transporter } from 'nodemailer';
import { newId } from './http.js';
import { list, mutate, now, type BaseRecord } from './records.js';

export interface OutboxRecord extends BaseRecord {
  to: string;
  subject: string;
  text: string;
  kind: 'confirmation' | 'waitlist' | 'campaign' | 'reminder' | 'receipt' | 'certificate' | 'promotion';
  status: 'sent' | 'not_sent' | 'failed';
  error?: string;
  campaignId?: string;
}

export interface MailInput {
  to: string;
  subject: string;
  text: string;
  kind: OutboxRecord['kind'];
  eventId?: string;
  campaignId?: string;
  /** Optional iCalendar invite attached as invite.ics. */
  ics?: string;
}

let transport: Transporter | null | undefined;
function getTransport(): Transporter | null {
  if (transport !== undefined) return transport;
  transport = process.env.SMTP_URL ? nodemailer.createTransport(process.env.SMTP_URL) : null;
  return transport;
}

export const isMailConfigured = () => !!process.env.SMTP_URL;

export async function sendMail(input: MailInput): Promise<OutboxRecord> {
  const t = getTransport();
  let status: OutboxRecord['status'] = 'not_sent';
  let error: string | undefined;
  if (t) {
    try {
      await t.sendMail({
        from: process.env.MAIL_FROM || `${process.env.APP_NAME || 'Amai'} <no-reply@localhost>`,
        to: input.to,
        subject: input.subject,
        text: input.text,
        attachments: input.ics ? [{ filename: 'invite.ics', content: input.ics, contentType: 'text/calendar; method=PUBLISH' }] : undefined,
      });
      status = 'sent';
    } catch (err) {
      status = 'failed';
      error = (err as Error).message.slice(0, 300);
    }
  }
  const at = now();
  const record: OutboxRecord = {
    id: newId('mail'),
    eventId: input.eventId,
    to: input.to,
    subject: input.subject,
    text: input.text,
    kind: input.kind,
    status,
    error,
    campaignId: input.campaignId,
    createdAt: at,
    updatedAt: at,
  };
  await mutate<OutboxRecord, void>('outbox', (all) => {
    all.push(record);
    // Keep the outbox bounded.
    if (all.length > 5000) all.splice(0, all.length - 5000);
  });
  return record;
}

export function listOutbox(eventId?: string) {
  return list<OutboxRecord>('outbox', (m) => !eventId || m.eventId === eventId);
}
