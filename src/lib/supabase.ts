import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { resilientFetcher } from './resilient-fetch.js';

let supabaseAdminClient: SupabaseClient | null = null;

/** Service-role (RLS-bypassing) client is configured. */
export function isSupabaseAdminConfigured(): boolean {
  return Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}

/** Bypasses RLS, so callers must authorize the request themselves first. */
export function getSupabaseAdmin(): SupabaseClient | null {
  if (supabaseAdminClient) return supabaseAdminClient;
  const url = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) return null;
  supabaseAdminClient = createClient(url, serviceKey, { auth: { persistSession: false }, global: { fetch: resilientFetcher() } });
  return supabaseAdminClient;
}
