-- ==============================================================================
-- SUPABASE POSTGRESQL SCHEMA FOR ROLE-BASED NGO MANAGEMENT PLATFORM
-- ==============================================================================
-- Security model:
--   * RLS is enabled on EVERY table. A table with RLS and no policy is reachable only
--     through the service-role key (server-side code), never with the public anon key.
--   * Users can never change their own role, active flag or password-reset flag.
--   * Role checks go through SECURITY DEFINER helpers to avoid recursive RLS lookups.

-- Enable UUID extension
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- 1. ROLES & PERMISSIONS
CREATE TABLE IF NOT EXISTS public.roles (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name VARCHAR(50) UNIQUE NOT NULL,
    description TEXT,
    permissions JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Default roles (must match the Role type in types/ngo.ts)
INSERT INTO public.roles (name, description, permissions) VALUES
('Super Admin', 'Full access to all platform resources', '["*"]'::jsonb),
('Org Admin', 'Manages one organization, its hierarchy and staff', '["org.manage", "users.create", "users.invite", "branches.manage", "form.create", "events.schedule", "reports.view"]'::jsonb),
('Branch Admin', 'Manages a branch and its departments', '["users.create", "form.create", "events.schedule", "reports.view"]'::jsonb),
('Dept Admin', 'Manages a department and its units', '["users.create", "form.create", "events.schedule"]'::jsonb),
('Dept Unit Head', 'Leads a department unit', '["form.create", "events.schedule"]'::jsonb),
('Field Officer', 'Access to designated forms and community channels', '["forms.read", "forms.submit", "form.create", "chat.read", "chat.write"]'::jsonb),
('Auditor', 'Read-only access to submissions and metrics', '["forms.read", "submissions.read", "metrics.read"]'::jsonb),
('Volunteer', 'Submits forms and participates in permitted channels', '["forms.submit", "chat.read", "chat.write"]'::jsonb)
ON CONFLICT (name) DO NOTHING;

-- 2. USER PROFILES
CREATE TABLE IF NOT EXISTS public.profiles (
    id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    email VARCHAR(255) UNIQUE NOT NULL,
    full_name VARCHAR(100),
    role_id UUID REFERENCES public.roles(id),
    is_active BOOLEAN DEFAULT TRUE,
    must_reset_password BOOLEAN DEFAULT TRUE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 3. FORMS TABLE
CREATE TABLE IF NOT EXISTS public.forms (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    title VARCHAR(255) NOT NULL,
    description TEXT,
    is_active BOOLEAN DEFAULT TRUE,
    is_public BOOLEAN DEFAULT TRUE,
    schema JSONB NOT NULL, -- Multi-page form schema definition
    shared_with_roles JSONB DEFAULT '[]'::jsonb,
    created_by UUID REFERENCES public.profiles(id),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- 4. FORM SUBMISSIONS (HOT STORAGE)
CREATE TABLE IF NOT EXISTS public.form_submissions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    form_id UUID REFERENCES public.forms(id) ON DELETE CASCADE,
    submitted_by UUID REFERENCES public.profiles(id),
    answers JSONB NOT NULL,
    notes TEXT,
    ranking_tag VARCHAR(50) DEFAULT 'Under Review',
    submitted_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS form_submissions_submitted_at_idx ON public.form_submissions (submitted_at);

-- 5. ARCHIVED MANIFEST CATALOG (MINI-OTF) - server (service role) access only
CREATE TABLE IF NOT EXISTS public.archived_catalog (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    table_name VARCHAR(100) UNIQUE NOT NULL,
    manifest JSONB NOT NULL,
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Initialize Empty Manifest Catalog for Submissions
INSERT INTO public.archived_catalog (table_name, manifest) VALUES
('form_submissions_archive', '{
  "tableName": "form_submissions_archive",
  "currentSnapshotId": "snap_init",
  "schemas": { "v1": { "fields": [] } },
  "snapshots": [{ "snapshotId": "snap_init", "timestamp": "2026-01-01T00:00:00Z", "schemaVersion": "v1", "files": [] }]
}'::jsonb)
ON CONFLICT (table_name) DO NOTHING;

-- ==============================================================================
-- ROW LEVEL SECURITY
-- ==============================================================================
ALTER TABLE public.roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.forms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.form_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.archived_catalog ENABLE ROW LEVEL SECURITY; -- no policies: service role only

-- Role name of the calling user (NULL when anonymous or deactivated).
CREATE OR REPLACE FUNCTION public.current_role_name()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT r.name
  FROM public.profiles p
  JOIN public.roles r ON r.id = p.role_id
  WHERE p.id = auth.uid() AND p.is_active = TRUE;
$$;
REVOKE ALL ON FUNCTION public.current_role_name() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.current_role_name() TO authenticated;

-- Helper to calculate DB size for watermark monitoring (server/cron only).
CREATE OR REPLACE FUNCTION public.get_db_size_bytes()
RETURNS bigint
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT pg_database_size(current_database());
$$;
REVOKE ALL ON FUNCTION public.get_db_size_bytes() FROM PUBLIC, anon, authenticated;

-- Roles: readable by signed-in users; writable only by the service role.
DROP POLICY IF EXISTS "Roles readable by authenticated" ON public.roles;
CREATE POLICY "Roles readable by authenticated" ON public.roles FOR SELECT TO authenticated USING (TRUE);

-- Profiles: users see their own row; admins and managers see everyone.
DROP POLICY IF EXISTS "Allow read profiles for authenticated" ON public.profiles;
DROP POLICY IF EXISTS "Profiles readable by self or managers" ON public.profiles;
CREATE POLICY "Profiles readable by self or managers" ON public.profiles FOR SELECT TO authenticated USING (
  id = auth.uid()
  OR public.current_role_name() IN ('Super Admin', 'Org Admin', 'Branch Admin', 'Dept Admin', 'Dept Unit Head')
);

-- Self-service updates are limited to the display name. Column privileges stop users from
-- changing role_id, is_active, must_reset_password or email on their own row.
DROP POLICY IF EXISTS "Allow self update profile" ON public.profiles;
CREATE POLICY "Allow self update profile" ON public.profiles FOR UPDATE TO authenticated
  USING (auth.uid() = id)
  WITH CHECK (auth.uid() = id);
REVOKE UPDATE ON public.profiles FROM anon, authenticated;
GRANT UPDATE (full_name, updated_at) ON public.profiles TO authenticated;
REVOKE INSERT, DELETE ON public.profiles FROM anon, authenticated;

-- Forms: public+active forms are viewable by anyone; staff see forms shared with their role.
DROP POLICY IF EXISTS "Allow public form viewing" ON public.forms;
CREATE POLICY "Allow public form viewing" ON public.forms FOR SELECT USING (is_public = TRUE AND is_active = TRUE);

DROP POLICY IF EXISTS "Forms visible to shared roles" ON public.forms;
CREATE POLICY "Forms visible to shared roles" ON public.forms FOR SELECT TO authenticated USING (
  shared_with_roles ? public.current_role_name() OR created_by = auth.uid()
);

DROP POLICY IF EXISTS "Allow full access for Super Admin" ON public.forms;
CREATE POLICY "Allow full access for Super Admin" ON public.forms FOR ALL TO authenticated
  USING (public.current_role_name() = 'Super Admin')
  WITH CHECK (public.current_role_name() = 'Super Admin');

-- Submissions: only into public, open forms; the submitter cannot set review fields.
DROP POLICY IF EXISTS "Allow public submission insert" ON public.form_submissions;
CREATE POLICY "Allow public submission insert" ON public.form_submissions FOR INSERT WITH CHECK (
  EXISTS (SELECT 1 FROM public.forms f WHERE f.id = form_id AND f.is_public = TRUE AND f.is_active = TRUE)
  AND (submitted_by IS NULL OR submitted_by = auth.uid())
);
REVOKE INSERT ON public.form_submissions FROM anon, authenticated;
GRANT INSERT (form_id, submitted_by, answers) ON public.form_submissions TO anon, authenticated;

DROP POLICY IF EXISTS "Allow submission viewing for authorized roles" ON public.form_submissions;
CREATE POLICY "Allow submission viewing for authorized roles" ON public.form_submissions FOR SELECT TO authenticated USING (
  public.current_role_name() IN ('Super Admin', 'Auditor')
);


-- ------------------------------------------------------------------------------
-- Login accounts used by the Next.js server (lib/auth/user-store.ts).
-- RLS on with no policy: reachable only with the service-role key, never the anon key.
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.auth_accounts (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    data JSONB NOT NULL
);
ALTER TABLE public.auth_accounts ENABLE ROW LEVEL SECURITY;


-- ------------------------------------------------------------------------------
-- Event tickets and check-ins (src/lib/tickets/ticket-store.ts).
-- RLS on with no policy: reachable only with the service-role key, never the anon key.
-- status is a column so a check-in can be a conditional update that only one scanner wins.
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.event_tickets (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL UNIQUE,
    short_code TEXT NOT NULL,
    event_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('valid', 'checked_in', 'cancelled')),
    holder_email TEXT,
    data JSONB NOT NULL,
    UNIQUE (event_id, short_code)
);
CREATE INDEX IF NOT EXISTS event_tickets_event_idx ON public.event_tickets (event_id);
ALTER TABLE public.event_tickets ENABLE ROW LEVEL SECURITY;

-- Event features (registrations, program, polls, donations, certificates, outbox, webhooks, ...).
-- One generic table; each row is a JSON record in a named collection. Written only by the API
-- with the service-role key, so RLS is on with no policies.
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
