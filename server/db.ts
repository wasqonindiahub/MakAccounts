import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { FY_MONTHS, getAllDatesInMonth } from '../src/shared/constants.ts';
import type { AccountConfig } from '../src/shared/types.ts';

const DB_PATH = process.env.SQLITE_DB_PATH
  ? path.resolve(process.env.SQLITE_DB_PATH)
  : path.resolve(process.cwd(), 'data', 'makaccounts.db');

export function getDbPath(): string {
  return DB_PATH;
}

let dbInstance: Database.Database | null = null;

export function getDb(): Database.Database {
  if (dbInstance) return dbInstance;

  const dir = path.dirname(DB_PATH);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  initializeSchema(db);
  seedDefaultAccounts(db);

  dbInstance = db;
  return db;
}

function initializeSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      code TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      sheet_title TEXT NOT NULL,
      balance_label TEXT NOT NULL,
      spreadsheet_id TEXT,
      spreadsheet_url TEXT,
      opening_balance REAL NOT NULL DEFAULT 0,
      opening_balance_locked INTEGER NOT NULL DEFAULT 0,
      accent_color TEXT NOT NULL DEFAULT '#0F766E',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'accountant')),
      allowed_accounts TEXT NOT NULL DEFAULT '["MA","SF"]',
      is_active INTEGER NOT NULL DEFAULT 1,
      must_change_password INTEGER NOT NULL DEFAULT 0,
      failed_attempts INTEGER NOT NULL DEFAULT 0,
      locked_until TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      csrf_token TEXT NOT NULL,
      ip_address TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_activity_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash);
    CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);

    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account TEXT NOT NULL,
      month_tab TEXT NOT NULL,
      sheet_row INTEGER NOT NULL DEFAULT 0,
      action TEXT NOT NULL CHECK (action IN ('add', 'edit', 'delete', 'opening_balance', 'provision', 'reprovision')),
      before TEXT,
      after TEXT,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      username TEXT NOT NULL DEFAULT 'system',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_audit_log_account ON audit_log(account, created_at DESC);

    CREATE TABLE IF NOT EXISTS login_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      success INTEGER NOT NULL,
      ip_address TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT '',
      reason TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_login_events_created ON login_events(created_at DESC);

    CREATE TABLE IF NOT EXISTS ledger_sheets (
      account_code TEXT NOT NULL REFERENCES accounts(code) ON DELETE CASCADE,
      month_tab TEXT NOT NULL,
      sheet_title TEXT NOT NULL,
      headers_json TEXT NOT NULL,
      opening_label TEXT NOT NULL,
      structure_corrupted INTEGER NOT NULL DEFAULT 0,
      corruption_reason TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (account_code, month_tab)
    );

    CREATE TABLE IF NOT EXISTS ledger_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_code TEXT NOT NULL REFERENCES accounts(code) ON DELETE CASCADE,
      month_tab TEXT NOT NULL,
      sheet_row INTEGER NOT NULL,
      day_key TEXT NOT NULL,
      is_main_row INTEGER NOT NULL DEFAULT 1,
      particulars TEXT NOT NULL DEFAULT '',
      mode TEXT NOT NULL DEFAULT '',
      voucher_no TEXT NOT NULL DEFAULT '',
      receipt REAL,
      expense REAL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (account_code, month_tab, sheet_row)
    );
    CREATE INDEX IF NOT EXISTS idx_ledger_rows_lookup ON ledger_rows(account_code, month_tab, sheet_row);
    CREATE INDEX IF NOT EXISTS idx_ledger_rows_voucher ON ledger_rows(account_code, voucher_no);

    CREATE TABLE IF NOT EXISTS backups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_code TEXT NOT NULL,
      backend_type TEXT NOT NULL,
      backup_target TEXT NOT NULL,
      status TEXT NOT NULL,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      triggered_by TEXT NOT NULL DEFAULT 'system'
    );
  `);
}

function seedDefaultAccounts(db: Database.Database): void {
  const defaultAccounts = [
    {
      code: 'MA',
      display_name: 'Maintenance Account',
      sheet_title: 'MAINTENANCE ACCOUNT',
      balance_label: 'Balance in Maintenance Account',
      spreadsheet_id: process.env.MA_SPREADSHEET_ID?.trim() || null,
      accent_color: '#0F766E',
    },
    {
      code: 'SF',
      display_name: 'Sinking Fund Account',
      sheet_title: 'SINKING FUND ACCOUNT',
      balance_label: 'Balance in Sinking Fund Account',
      spreadsheet_id: process.env.SF_SPREADSHEET_ID?.trim() || null,
      accent_color: '#1D4ED8',
    },
  ];

  const insertAccount = db.prepare(`
    INSERT OR IGNORE INTO accounts (code, display_name, sheet_title, balance_label, spreadsheet_id, spreadsheet_url, accent_color)
    VALUES (@code, @display_name, @sheet_title, @balance_label, @spreadsheet_id, @spreadsheet_url, @accent_color)
  `);

  for (const acc of defaultAccounts) {
    const spreadsheetUrl = acc.spreadsheet_id
      ? `https://docs.google.com/spreadsheets/d/${acc.spreadsheet_id}/edit`
      : null;
    insertAccount.run({ ...acc, spreadsheet_url: spreadsheetUrl });

    // If env var provides a spreadsheet_id and DB doesn't have one yet, sync it
    if (acc.spreadsheet_id) {
      db.prepare(`
        UPDATE accounts
        SET spreadsheet_id = COALESCE(spreadsheet_id, ?),
            spreadsheet_url = COALESCE(spreadsheet_url, ?)
        WHERE code = ?
      `).run(acc.spreadsheet_id, spreadsheetUrl, acc.code);
    }

    ensureLocalSheetsInitialized(db, acc.code, acc.sheet_title);
  }
}

export function ensureLocalSheetsInitialized(
  db: Database.Database,
  accountCode: string,
  sheetTitle: string,
  forceReset = false
): void {
  const defaultHeaders = JSON.stringify([
    'Date',
    'Particulars / Description',
    'Mode',
    'Receipt / Voucher No.',
    'Receipts (₹)',
    'Expenses (₹)',
    'Balance (₹)',
    'DayKey',
  ]);
  const openingLabel = 'Balance brought forward (Opening Balance)';

  const checkSheet = db.prepare(
    'SELECT COUNT(*) as cnt FROM ledger_sheets WHERE account_code = ? AND month_tab = ?'
  );
  const insertSheet = db.prepare(`
    INSERT OR REPLACE INTO ledger_sheets (account_code, month_tab, sheet_title, headers_json, opening_label, structure_corrupted, corruption_reason, updated_at)
    VALUES (?, ?, ?, ?, ?, 0, NULL, datetime('now'))
  `);
  const deleteRows = db.prepare(
    'DELETE FROM ledger_rows WHERE account_code = ? AND month_tab = ?'
  );
  const insertRow = db.prepare(`
    INSERT INTO ledger_rows (account_code, month_tab, sheet_row, day_key, is_main_row, particulars, mode, voucher_no, receipt, expense)
    VALUES (?, ?, ?, ?, 1, '', '', '', NULL, NULL)
  `);

  const tx = db.transaction(() => {
    for (const monthDef of FY_MONTHS) {
      const existing = checkSheet.get(accountCode, monthDef.tabName) as { cnt: number };
      if (!forceReset && existing.cnt > 0) continue;

      insertSheet.run(accountCode, monthDef.tabName, sheetTitle, defaultHeaders, openingLabel);
      deleteRows.run(accountCode, monthDef.tabName);

      const dates = getAllDatesInMonth(monthDef);
      dates.forEach((isoDate, idx) => {
        const sheetRow = 7 + idx; // Rows 7 .. 6+D
        insertRow.run(accountCode, monthDef.tabName, sheetRow, isoDate);
      });
    }
  });

  tx();
}

export function isGoogleServiceAccountConfigured(): boolean {
  const rawJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  const keyPath = process.env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH?.trim();
  if (rawJson && rawJson.startsWith('{')) return true;
  if (keyPath && fs.existsSync(path.resolve(keyPath))) return true;
  return false;
}

interface AccountDbRow {
  code: string;
  display_name: string;
  sheet_title: string;
  balance_label: string;
  spreadsheet_id: string | null;
  spreadsheet_url: string | null;
  opening_balance: number;
  opening_balance_locked: number;
  accent_color: string;
}

export function mapAccountRow(row: AccountDbRow): AccountConfig {
  const googleReady = isGoogleServiceAccountConfigured() && Boolean(row.spreadsheet_id);
  return {
    code: row.code,
    display_name: row.display_name,
    sheet_title: row.sheet_title,
    balance_label: row.balance_label,
    spreadsheet_id: row.spreadsheet_id,
    spreadsheet_url: row.spreadsheet_url,
    opening_balance: row.opening_balance,
    opening_balance_locked: Boolean(row.opening_balance_locked),
    accent_color: row.accent_color,
    backend_mode: googleReady ? 'google_sheets' : 'local_ledger',
  };
}

export function getAllAccounts(): AccountConfig[] {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM accounts ORDER BY created_at ASC, code ASC').all() as AccountDbRow[];
  return rows.map(mapAccountRow);
}

export function getAccountByCode(code: string): AccountConfig | null {
  const db = getDb();
  const row = db.prepare('SELECT * FROM accounts WHERE code = ?').get(code) as AccountDbRow | undefined;
  return row ? mapAccountRow(row) : null;
}
