import fs from 'fs';
import path from 'path';
import { getAllAccounts, getDb, getDbPath, isGoogleServiceAccountConfigured } from './db.ts';
import { getGoogleClients, withRetry } from './sheets/sheetEngine.ts';
import type { BackupRecord } from '../src/shared/types.ts';

/**
 * Runs a full backup:
 * 1. Always snapshots the SQLite database (outside web root) into data/backups/.
 * 2. When Google Service Account + spreadsheet_id + GOOGLE_DRIVE_BACKUP_FOLDER_ID are configured,
 *    copies each account's Google Spreadsheet into the Drive backup folder.
 */
export async function runBackup(triggeredBy = 'system'): Promise<BackupRecord[]> {
  const db = getDb();
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const results: BackupRecord[] = [];

  // 1. SQLite hot backup via better-sqlite3 backup API
  const backupDir = path.resolve(path.dirname(getDbPath()), 'backups');
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }

  const sqliteBackupFile = path.join(backupDir, `makaccounts-${timestamp}.db`);
  try {
    await db.backup(sqliteBackupFile);
    const info = db
      .prepare(`
        INSERT INTO backups (account_code, backend_type, backup_target, status, notes, triggered_by)
        VALUES ('SQLITE', 'sqlite_file', ?, 'success', 'SQLite database snapshot (users, sessions, audit_log, ledger mirror)', ?)
      `)
      .run(sqliteBackupFile, triggeredBy);

    results.push(
      db.prepare('SELECT * FROM backups WHERE id = ?').get(info.lastInsertRowid) as BackupRecord
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'SQLite backup failed';
    const info = db
      .prepare(`
        INSERT INTO backups (account_code, backend_type, backup_target, status, notes, triggered_by)
        VALUES ('SQLITE', 'sqlite_file', ?, 'failed', ?, ?)
      `)
      .run(sqliteBackupFile, msg, triggeredBy);
    results.push(
      db.prepare('SELECT * FROM backups WHERE id = ?').get(info.lastInsertRowid) as BackupRecord
    );
  }

  // 2. Google Drive backup copies for each configured account spreadsheet
  const accounts = getAllAccounts();
  const driveFolderId = process.env.GOOGLE_DRIVE_BACKUP_FOLDER_ID?.trim();
  const googleReady = isGoogleServiceAccountConfigured();

  for (const acc of accounts) {
    if (googleReady && acc.spreadsheet_id && driveFolderId) {
      try {
        const { drive } = getGoogleClients();
        const copyName = `BACKUP_${acc.code}_${timestamp.slice(0, 10)}_${acc.display_name}`;
        const copied = await withRetry(() =>
          drive.files.copy({
            fileId: acc.spreadsheet_id!,
            requestBody: {
              name: copyName,
              parents: [driveFolderId],
            },
          })
        );
        const target = `drive://${copied.data.id || copyName}`;
        const info = db
          .prepare(`
            INSERT INTO backups (account_code, backend_type, backup_target, status, notes, triggered_by)
            VALUES (?, 'google_drive', ?, 'success', ?, ?)
          `)
          .run(acc.code, target, `Copied spreadsheet to Drive backup folder (${copyName})`, triggeredBy);

        results.push(
          db.prepare('SELECT * FROM backups WHERE id = ?').get(info.lastInsertRowid) as BackupRecord
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Drive copy failed';
        const info = db
          .prepare(`
            INSERT INTO backups (account_code, backend_type, backup_target, status, notes, triggered_by)
            VALUES (?, 'google_drive', ?, 'failed', ?, ?)
          `)
          .run(acc.code, `folder:${driveFolderId}`, msg, triggeredBy);
        results.push(
          db.prepare('SELECT * FROM backups WHERE id = ?').get(info.lastInsertRowid) as BackupRecord
        );
      }
    } else {
      // Record local JSON ledger archive alongside SQLite backup
      const archiveFile = path.join(backupDir, `${acc.code}-ledger-${timestamp}.json`);
      const rows = db
        .prepare('SELECT * FROM ledger_rows WHERE account_code = ? ORDER BY month_tab, sheet_row')
        .all(acc.code);
      fs.writeFileSync(
        archiveFile,
        JSON.stringify({ account: acc, exportedAt: new Date().toISOString(), rows }, null, 2),
        'utf8'
      );
      const info = db
        .prepare(`
          INSERT INTO backups (account_code, backend_type, backup_target, status, notes, triggered_by)
          VALUES (?, 'local_archive', ?, 'success', 'Local ledger snapshot archived (configure Google Drive folder ID for cloud Drive copies)', ?)
        `)
        .run(acc.code, archiveFile, triggeredBy);
      results.push(
        db.prepare('SELECT * FROM backups WHERE id = ?').get(info.lastInsertRowid) as BackupRecord
      );
    }
  }

  return results;
}

let dailyTimer: NodeJS.Timeout | null = null;

export function startDailyBackupScheduler(): void {
  if (dailyTimer) return;
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;
  dailyTimer = setInterval(() => {
    runBackup('daily_scheduler').catch((err) => {
      console.error('[MAKAccounts] Scheduled daily backup failed:', err);
    });
  }, ONE_DAY_MS);
  dailyTimer.unref?.();
}
