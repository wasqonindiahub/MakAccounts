import fs from 'fs';
import path from 'path';
import {
  dbQueryAll,
  getLocalDbPath,
  isGoogleServiceAccountConfigured,
  isRunningOnVercel,
  isTursoConfigured,
} from './db.ts';
import { getGoogleClients, withRetry } from './sheets/sheetEngine.ts';
import { store, useGoogleSystemStore } from './store.ts';
import type { BackupRecord } from '../src/shared/types.ts';

/**
 * Runs a full backup:
 * 1. Copies configured Google Spreadsheets (Maintenance, Sinking Fund, and optional System Vault)
 *    to GOOGLE_DRIVE_BACKUP_FOLDER_ID in Google Drive.
 * 2. When running locally with a local SQLite file, also snapshots the SQLite file to data/backups/.
 */
export async function runBackup(triggeredBy = 'system'): Promise<BackupRecord[]> {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const results: BackupRecord[] = [];
  const onVercel = isRunningOnVercel();
  const driveFolderId = process.env.GOOGLE_DRIVE_BACKUP_FOLDER_ID?.trim();
  const googleReady = isGoogleServiceAccountConfigured();

  // 1. System database backup
  if (useGoogleSystemStore()) {
    const sysId = process.env.GOOGLE_SYSTEM_SPREADSHEET_ID?.trim();
    if (googleReady && sysId && driveFolderId) {
      try {
        const { drive } = getGoogleClients();
        const copyName = `BACKUP_SYSTEM_${timestamp.slice(0, 10)}_MAKAccounts`;
        const copied = await withRetry(() =>
          drive.files.copy({
            fileId: sysId,
            requestBody: { name: copyName, parents: [driveFolderId] },
          })
        );
        results.push(
          await store.appendBackup({
            accountCode: 'SYSTEM',
            backendType: 'google_drive',
            backupTarget: `drive://${copied.data.id || copyName}`,
            status: 'success',
            notes: `Copied private System Vault spreadsheet to Drive backup folder (${copyName})`,
            triggeredBy,
          })
        );
      } catch (err) {
        results.push(
          await store.appendBackup({
            accountCode: 'SYSTEM',
            backendType: 'google_drive',
            backupTarget: `folder:${driveFolderId}`,
            status: 'failed',
            notes: err instanceof Error ? err.message : 'Drive copy failed',
            triggeredBy,
          })
        );
      }
    } else {
      results.push(
        await store.appendBackup({
          accountCode: 'SYSTEM',
          backendType: 'google_sheets_vault',
          backupTarget: sysId || 'system_sheet',
          status: 'success',
          notes: 'Private Google System Vault active (set GOOGLE_DRIVE_BACKUP_FOLDER_ID to also copy snapshots to Drive)',
          triggeredBy,
        })
      );
    }
  } else if (isTursoConfigured()) {
    results.push(
      await store.appendBackup({
        accountCode: 'TURSO',
        backendType: 'turso_cloud',
        backupTarget: process.env.TURSO_DATABASE_URL?.split('@').pop() || 'turso',
        status: 'success',
        notes: 'Turso managed SQLite cloud database active',
        triggeredBy,
      })
    );
  } else if (!onVercel) {
    const localDb = getLocalDbPath();
    const backupDir = path.resolve(path.dirname(localDb), 'backups');
    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true });
    }
    const sqliteBackupFile = path.join(backupDir, `makaccounts-${timestamp}.db`);
    try {
      fs.copyFileSync(localDb, sqliteBackupFile);
      results.push(
        await store.appendBackup({
          accountCode: 'SQLITE',
          backendType: 'sqlite_file',
          backupTarget: sqliteBackupFile,
          status: 'success',
          notes: 'SQLite database snapshot (users, audit_log, ledger mirror)',
          triggeredBy,
        })
      );
    } catch (err) {
      results.push(
        await store.appendBackup({
          accountCode: 'SQLITE',
          backendType: 'sqlite_file',
          backupTarget: sqliteBackupFile,
          status: 'failed',
          notes: err instanceof Error ? err.message : 'SQLite backup failed',
          triggeredBy,
        })
      );
    }
  }

  // 2. Account ledger spreadsheet backups
  const accounts = await store.listAccounts();
  for (const acc of accounts) {
    if (googleReady && acc.spreadsheet_id && driveFolderId) {
      try {
        const { drive } = getGoogleClients();
        const copyName = `BACKUP_${acc.code}_${timestamp.slice(0, 10)}_${acc.display_name}`;
        const copied = await withRetry(() =>
          drive.files.copy({
            fileId: acc.spreadsheet_id!,
            requestBody: { name: copyName, parents: [driveFolderId] },
          })
        );
        results.push(
          await store.appendBackup({
            accountCode: acc.code,
            backendType: 'google_drive',
            backupTarget: `drive://${copied.data.id || copyName}`,
            status: 'success',
            notes: `Copied spreadsheet to Drive backup folder (${copyName})`,
            triggeredBy,
          })
        );
      } catch (err) {
        results.push(
          await store.appendBackup({
            accountCode: acc.code,
            backendType: 'google_drive',
            backupTarget: `folder:${driveFolderId}`,
            status: 'failed',
            notes: err instanceof Error ? err.message : 'Drive copy failed',
            triggeredBy,
          })
        );
      }
    } else if (!onVercel && !useGoogleSystemStore()) {
      const localDb = getLocalDbPath();
      const backupDir = path.resolve(path.dirname(localDb), 'backups');
      if (!fs.existsSync(backupDir)) {
        fs.mkdirSync(backupDir, { recursive: true });
      }
      const archiveFile = path.join(backupDir, `${acc.code}-ledger-${timestamp}.json`);
      const rows = await dbQueryAll(
        'SELECT * FROM ledger_rows WHERE account_code = ? ORDER BY month_tab, sheet_row',
        [acc.code]
      );
      fs.writeFileSync(
        archiveFile,
        JSON.stringify({ account: acc, exportedAt: new Date().toISOString(), rows }, null, 2),
        'utf8'
      );
      results.push(
        await store.appendBackup({
          accountCode: acc.code,
          backendType: 'local_archive',
          backupTarget: archiveFile,
          status: 'success',
          notes: 'Local ledger snapshot archived',
          triggeredBy,
        })
      );
    } else {
      results.push(
        await store.appendBackup({
          accountCode: acc.code,
          backendType: 'cloud_check',
          backupTarget: acc.spreadsheet_id || 'unlinked',
          status: 'success',
          notes: 'Ledger active; set GOOGLE_DRIVE_BACKUP_FOLDER_ID to create automated Drive backup copies',
          triggeredBy,
        })
      );
    }
  }

  return results;
}

let dailyTimer: NodeJS.Timeout | null = null;

export function startDailyBackupScheduler(): void {
  if (isRunningOnVercel() || dailyTimer) return;
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;
  dailyTimer = setInterval(() => {
    runBackup('daily_scheduler').catch((err) => {
      console.error('[MAKAccounts] Scheduled daily backup failed:', err);
    });
  }, ONE_DAY_MS);
  dailyTimer.unref?.();
}
