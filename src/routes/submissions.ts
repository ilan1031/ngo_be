import { Router, type Request, type Response } from 'express';
import { getSupabaseAdmin, isSupabaseAdminConfigured } from '../lib/supabase.js';
import { getGDriveClient, isGDriveConfigured } from '../lib/gdrive.js';
import { isParquetEngineAvailable, queryArchivedSubmissions } from '../lib/duckdb-engine.js';
import { requireAuth } from '../middleware/auth.js';
import { jsonBody } from '../middleware/json-body.js';
import { hasRole, SUBMISSION_READ_ROLES } from '../lib/auth/policy.js';
import type { Role } from '../types.js';

interface ManifestFile {
  fileId: string;
  fileName: string;
  rowCount: number;
  stats?: { submitted_at?: { min: string; max: string } };
}

interface CatalogManifest {
  currentSnapshotId: string;
  snapshots: { snapshotId: string; files: ManifestFile[] }[];
}

// Roles that may read submissions across every form; others only forms shared with their role.
const ALL_FORMS_ROLES: Role[] = ['Super Admin', 'Org Admin', 'Auditor'];
const FORM_ID = /^[A-Za-z0-9_-]{1,100}$/;
const MAX_RANGE_MS = 5 * 365 * 24 * 60 * 60 * 1000;

function parseDate(value: unknown, fallback: Date): Date | null {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string' || value.length > 40) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export const submissionsRouter = Router();

// The service-role client below bypasses RLS, so authorize explicitly first.
submissionsRouter.post('/query', requireAuth({ roles: SUBMISSION_READ_ROLES }), jsonBody(2048), async (req: Request, res: Response) => {
  const user = req.user!;
  const input = req.body as { dateFrom?: unknown; dateTo?: unknown; formId?: unknown };

  const from = parseDate(input.dateFrom, new Date(Date.now() - 365 * 24 * 60 * 60 * 1000));
  const to = parseDate(input.dateTo, new Date());
  if (!from || !to || from > to || to.getTime() - from.getTime() > MAX_RANGE_MS) {
    res.status(400).json({ error: 'dateFrom/dateTo must be valid ISO dates in order, at most 5 years apart.' });
    return;
  }
  const formId = input.formId;
  if (formId !== undefined && (typeof formId !== 'string' || !FORM_ID.test(formId))) {
    res.status(400).json({ error: 'Invalid formId.' });
    return;
  }
  const dateFrom = from.toISOString();
  const dateTo = to.toISOString();

  if (!isSupabaseAdminConfigured()) {
    res.status(503).json({ status: 'pending_configuration', totalCount: 0, hotCount: 0, coldCount: 0, data: [] });
    return;
  }
  const supabase = getSupabaseAdmin()!;

  // Mirror the forms RLS policy here, since the service-role client bypasses it.
  if (!hasRole(user.role, ALL_FORMS_ROLES)) {
    if (!formId) {
      res.status(400).json({ error: 'formId is required for your role.' });
      return;
    }
    const { data: form, error: formError } = await supabase
      .from('forms')
      .select('shared_with_roles')
      .eq('id', formId)
      .maybeSingle();
    if (formError) throw formError;
    const shared = Array.isArray(form?.shared_with_roles) ? (form.shared_with_roles as unknown[]) : [];
    if (!form || !shared.includes(user.role)) {
      res.status(403).json({ error: 'You do not have access to this form.' });
      return;
    }
  }

  // 1. Hot records
  let query = supabase.from('form_submissions').select('*').gte('submitted_at', dateFrom).lte('submitted_at', dateTo);
  if (formId) query = query.eq('form_id', formId);
  const { data: hotSubmissions, error: hotError } = await query;
  if (hotError) throw hotError;

  // 2. Cold records (Parquet on Drive), pruned by the manifest's per-file date ranges
  let coldSubmissions: Record<string, unknown>[] = [];
  let coldStatus: 'ok' | 'not_configured' | 'engine_unavailable' | 'error' = 'ok';

  if (!isGDriveConfigured()) {
    coldStatus = 'not_configured';
  } else if (!(await isParquetEngineAvailable())) {
    coldStatus = 'engine_unavailable';
  } else {
    try {
      const { data: catalog } = await supabase
        .from('archived_catalog')
        .select('manifest')
        .eq('table_name', 'form_submissions_archive')
        .maybeSingle();
      const manifest = catalog?.manifest as CatalogManifest | undefined;
      const snapshot = manifest?.snapshots?.find((s) => s.snapshotId === manifest.currentSnapshotId);

      const eligible = (snapshot?.files || []).filter((file) => {
        const stats = file.stats?.submitted_at;
        if (!stats) return true;
        return new Date(stats.max) >= from && new Date(stats.min) <= to;
      });

      if (eligible.length > 0) {
        const drive = getGDriveClient();
        const buffers: Buffer[] = [];
        for (const file of eligible) {
          const driveRes = await drive.files.get({ fileId: file.fileId, alt: 'media' }, { responseType: 'arraybuffer' });
          buffers.push(Buffer.from(driveRes.data as ArrayBuffer));
        }
        coldSubmissions = await queryArchivedSubmissions(buffers, { dateFrom, dateTo, formId });
      }
    } catch (err) {
      console.error('[submissions/query] cold storage read failed', err);
      coldStatus = 'error';
    }
  }

  const combinedData = [...(hotSubmissions || []), ...coldSubmissions];
  res.json({
    totalCount: combinedData.length,
    hotCount: hotSubmissions?.length || 0,
    coldCount: coldSubmissions.length,
    coldStatus,
    data: combinedData,
  });
});
