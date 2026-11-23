import { createHash, timingSafeEqual } from 'crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { getSupabaseAdmin, isSupabaseAdminConfigured } from '../lib/supabase.js';
import { getGDriveClient, isGDriveConfigured } from '../lib/gdrive.js';
import { convertJsonToParquetBuffer, isParquetEngineAvailable } from '../lib/duckdb-engine.js';
import { jsonBody } from '../middleware/json-body.js';
import { runReminders } from '../lib/events/hub.js';

const HIGH_WATERMARK_BYTES = 375 * 1024 * 1024; // 375 MB (75% of 500 MB)
const BATCH_SIZE = 5000;

/**
 * Fails closed: without CRON_SECRET_TOKEN configured the endpoint is disabled.
 * Compares SHA-256 digests with timingSafeEqual so the check is constant-time.
 */
function authorizeCron(req: Request, res: Response, next: NextFunction) {
  const secret = process.env.CRON_SECRET_TOKEN;
  if (!secret || secret.length < 32) {
    res.status(503).json({ error: 'Cron endpoint is disabled (CRON_SECRET_TOKEN not configured).' });
    return;
  }
  const header = req.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const a = createHash('sha256').update(token).digest();
  const b = createHash('sha256').update(secret).digest();
  if (!token || !timingSafeEqual(a, b)) {
    res.status(401).json({ error: 'Unauthorized.' });
    return;
  }
  next();
}

const parseForceFlag = jsonBody(1024);

/** The body is optional: a scheduled call sends none. */
function optionalBody(req: Request, res: Response, next: NextFunction) {
  if (Number(req.get('content-length') || 0) > 0) parseForceFlag(req, res, next);
  else next();
}

export const cronRouter = Router();

cronRouter.post('/offload', authorizeCron, optionalBody, async (req: Request, res: Response) => {
  if (!isSupabaseAdminConfigured() || !isGDriveConfigured()) {
    res.status(503).json({ status: 'pending_configuration', offloadedRecordCount: 0 });
    return;
  }
  // Never archive without a real Parquet engine: rows would be deleted with no readable copy.
  if (!(await isParquetEngineAvailable())) {
    res.status(503).json({ status: 'engine_unavailable', message: 'Install @duckdb/node-api to enable offloading.', offloadedRecordCount: 0 });
    return;
  }

  const force = req.body?.force === true;

  const supabase = getSupabaseAdmin()!;
  const drive = getGDriveClient();

  // 1. Only offload once the database crosses the high watermark (unless forced).
  const { data: sizeData, error: sizeError } = await supabase.rpc('get_db_size_bytes');
  if (sizeError) throw sizeError;
  const sizeInBytes = Number(sizeData) || 0;
  if (!force && sizeInBytes < HIGH_WATERMARK_BYTES) {
    res.json({
      success: true,
      message: 'Below storage watermark; nothing to offload.',
      currentSizeBytes: sizeInBytes,
      watermarkBytes: HIGH_WATERMARK_BYTES,
      offloadedRecordCount: 0,
    });
    return;
  }

  // 2. Oldest submissions past the 6-month retention window, in submitted_at order.
  const retentionDate = new Date();
  retentionDate.setMonth(retentionDate.getMonth() - 6);
  const { data: coldData, error: fetchError } = await supabase
    .from('form_submissions')
    .select('*')
    .lt('submitted_at', retentionDate.toISOString())
    .order('submitted_at', { ascending: true })
    .limit(BATCH_SIZE);
  if (fetchError) throw fetchError;

  if (!coldData || coldData.length === 0) {
    res.json({ success: true, message: 'No cold records eligible for offloading.', offloadedRecordCount: 0 });
    return;
  }

  // 3. Compress to Parquet and upload to Drive.
  const parquetBuffer = await convertJsonToParquetBuffer(coldData);
  const fileName = `archive_${Date.now()}.parquet`;
  const driveResponse = await drive.files.create({
    requestBody: { name: fileName, parents: [process.env.GOOGLE_DRIVE_FOLDER_ID!] },
    media: { mimeType: 'application/vnd.apache.parquet', body: parquetBuffer },
    fields: 'id',
  });
  const fileId = driveResponse.data.id;
  if (!fileId) throw new Error('Drive upload returned no file id.');

  // 4. Record the file in the manifest. If this fails, remove the upload and keep the rows.
  const { data: catalogData, error: catalogError } = await supabase
    .from('archived_catalog')
    .select('manifest')
    .eq('table_name', 'form_submissions_archive')
    .maybeSingle();
  if (catalogError) throw catalogError;

  const manifest = catalogData?.manifest || {
    tableName: 'form_submissions_archive',
    currentSnapshotId: 'snap_init',
    schemas: { v1: { fields: [] } },
    snapshots: [],
  };
  const newSnapshotId = `snap_${Date.now()}`;
  const prevSnapshot = manifest.snapshots?.[manifest.snapshots.length - 1];
  manifest.snapshots = [
    ...(manifest.snapshots || []),
    {
      snapshotId: newSnapshotId,
      timestamp: new Date().toISOString(),
      schemaVersion: 'v1',
      files: [
        ...(prevSnapshot?.files || []),
        {
          fileId,
          fileName,
          rowCount: coldData.length,
          // Rows are ordered by submitted_at, so first/last are the true min/max.
          stats: { submitted_at: { min: coldData[0].submitted_at, max: coldData[coldData.length - 1].submitted_at } },
        },
      ],
    },
  ];
  manifest.currentSnapshotId = newSnapshotId;

  const { error: upsertError } = await supabase
    .from('archived_catalog')
    .upsert(
      { table_name: 'form_submissions_archive', manifest, updated_at: new Date().toISOString() },
      { onConflict: 'table_name' }
    );
  if (upsertError) {
    await drive.files.delete({ fileId }).catch((e) => console.error('[cron/offload] cleanup failed', e));
    throw upsertError;
  }

  // 5. Only now purge the archived rows from hot storage.
  const offloadedIds = coldData.map((record: { id: string }) => record.id);
  const { error: deleteError } = await supabase.from('form_submissions').delete().in('id', offloadedIds);
  if (deleteError) throw deleteError; // rows remain in both places; the manifest copy is valid

  res.json({ success: true, offloadedRecordCount: coldData.length, driveFileId: fileId, newSnapshotId });
});

cronRouter.get('/offload', authorizeCron, async (_req: Request, res: Response) => {
  res.json({
    name: 'Mini-OTF Cold Offloader Engine',
    status: isSupabaseAdminConfigured() && isGDriveConfigured() ? 'ready' : 'pending_configuration',
    parquetEngine: (await isParquetEngineAvailable()) ? 'available' : 'unavailable',
  });
});

/** Sends event reminders that are due. For hosts without a long-running process. */
cronRouter.post('/reminders', authorizeCron, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.json(await runReminders());
  } catch (err) {
    next(err);
  }
});
