import { google, drive_v3 } from 'googleapis';

let driveClient: drive_v3.Drive | null = null;

export function isGDriveConfigured(): boolean {
  return Boolean(process.env.GOOGLE_SERVICE_ACCOUNT_KEY && process.env.GOOGLE_DRIVE_FOLDER_ID);
}

export function getGDriveClient(): drive_v3.Drive {
  if (driveClient) return driveClient;

  const keyEnv = process.env.GOOGLE_SERVICE_ACCOUNT_KEY;
  if (!keyEnv) {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_KEY environment variable is not configured.');
  }

  let credentials;
  try {
    credentials = typeof keyEnv === 'string' ? JSON.parse(keyEnv) : keyEnv;
  } catch (err) {
    throw new Error('Failed to parse GOOGLE_SERVICE_ACCOUNT_KEY JSON credentials.');
  }

  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/drive.file', 'https://www.googleapis.com/auth/drive.readonly'],
  });

  driveClient = google.drive({ version: 'v3', auth });
  return driveClient;
}
