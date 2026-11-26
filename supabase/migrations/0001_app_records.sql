-- Shared workspace, permissions, public form responses and event features.
-- Run once in the Supabase dashboard (SQL Editor). Safe to run again.
-- Row level security is on with no policies: only the API's service-role key can read or write.

create table if not exists public.app_records (
  collection text not null,
  id text not null,
  event_id text,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (collection, id)
);
create index if not exists app_records_event_idx on public.app_records (collection, event_id);
alter table public.app_records enable row level security;

-- Event tickets and check-ins (also issued by forms that give a QR code).
create table if not exists public.event_tickets (
  id text primary key,
  code text not null unique,
  short_code text not null,
  event_id text not null,
  status text not null check (status in ('valid', 'checked_in', 'cancelled')),
  holder_email text,
  data jsonb not null,
  unique (event_id, short_code)
);
create index if not exists event_tickets_event_idx on public.event_tickets (event_id);
alter table public.event_tickets enable row level security;
