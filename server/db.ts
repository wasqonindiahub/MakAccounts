import { createClient, type Client, type InValue, type ResultSet } from '@libsql/client';
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { getActiveFyConfig, getAllDatesInMonth } from '../src/shared/constants.ts';
import type { AccountConfig } from '../src/shared/types.ts';

export function isRunningOnVercel(): boolean {
  return process.env.VERCEL === '1' || Boolean(process.env.VERCEL_ENV);
}

export function isTursoConfigured(): boolean {
  return Boolean(process.env.TURSO_DATABASE_URL?.trim());
}

export function getLocalDbPath(): string {
  if (process.env.SQLITE_DB_PATH?.trim()) {
    return path.resolve(process.env.SQLITE_DB_PATH.trim());
  }
  if (isRunningOnVercel()) {
    // Vercel serverless filesystem is read-only except /tmp
    return path.join('/tmp', 'makaccounts.db');
  }
  return path.resolve(process.cwd(), 'data', 'makaccounts.db');
}

let clientInstance: Client | null = null;
let initPromise: Promise<Client> | null = null;

function createDbClient(): Client {
  const tursoUrl = process.env.TURSO_DATABASE_URL?.trim();
  const tursoToken = process.env.TURSO_AUTH_TOKEN?.trim();

  if (tursoUrl) {
    return createClient({
      url: tursoUrl,
      authToken: tursoToken || undefined,
    });
  }

  if (isRunningOnVercel()) {
    console.warn(
      '[MAKAccounts] TURSO_DATABASE_URL is not set on Vercel. Using ephemeral /tmp/makaccounts.db — configure Turso in Vercel Environment Variables for persistent storage.'
    );
  }

  const dbPath = getLocalDbPath();
  const dir = path.dirname(dbPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  return createClient({
    url: pathToFileURL(dbPath).href,
  });
}

export async function getDb(): Promise<Client> {
  if (clientInstance && initPromise) {
    await initPromise;
    return clientInstance;
  }
  if (!initPromise) {
    initPromise = (async () => {
      const client = createDbClient();
      clientInstance = client;
      await initializeSchema(client);
      await seedDefaultAccounts(client);
      return client;
    })();
  }
  return initPromise;
}

export async function dbExecute(sql: string, args: InValue[] = []): Promise<ResultSet> {
  const db = await getDb();
  return db.execute({ sql, args });
}

export async function dbQueryAll<T>(sql: string, args: InValue[] = []): Promise<T[]> {
  const res = await dbExecute(sql, args);
  return res.rows.map((row) => ({ ...row }) as unknown as T);
}

export async function dbQueryOne<T>(sql: string, args: InValue[] = []): Promise<T | undefined> {
  const res = await dbExecute(sql, args);
  const first = res.rows[0];
  return first ? ({ ...first } as unknown as T) : undefined;
}

export async function dbBatch(
  statements: Array<{ sql: string; args?: InValue[] }>
): Promise<ResultSet[]> {
  const db = await getDb();
  return db.batch(
    statements.map((s) => ({ sql: s.sql, args: s.args ?? [] })),
    'write'
  );
}

async function initializeSchema(db: Client): Promise<void> {
  if (!isTursoConfigured()) {
    await db.execute('PRAGMA journal_mode = WAL');
    await db.execute('PRAGMA foreign_keys = ON');
    await db.execute('PRAGMA busy_timeout = 5000');
  } else {
    await db.execute('PRAGMA foreign_keys = ON');
  }

  const ddlStatements = [
    `CREATE TABLE IF NOT EXISTS accounts (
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
    )`,
    `CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'accountant', 'viewer')),
      allowed_accounts TEXT NOT NULL DEFAULT '["MA","SF"]',
      is_active INTEGER NOT NULL DEFAULT 1,
      must_change_password INTEGER NOT NULL DEFAULT 0,
      failed_attempts INTEGER NOT NULL DEFAULT 0,
      locked_until TEXT,
      session_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE TABLE IF NOT EXISTS sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      csrf_token TEXT NOT NULL,
      ip_address TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_activity_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions(token_hash)`,
    `CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id)`,
    `CREATE TABLE IF NOT EXISTS audit_log (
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
    )`,
    `CREATE INDEX IF NOT EXISTS idx_audit_log_account ON audit_log(account, created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS login_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      success INTEGER NOT NULL,
      ip_address TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT '',
      reason TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_login_events_created ON login_events(created_at DESC)`,
    `CREATE TABLE IF NOT EXISTS ledger_sheets (
      account_code TEXT NOT NULL REFERENCES accounts(code) ON DELETE CASCADE,
      month_tab TEXT NOT NULL,
      sheet_title TEXT NOT NULL,
      headers_json TEXT NOT NULL,
      opening_label TEXT NOT NULL,
      structure_corrupted INTEGER NOT NULL DEFAULT 0,
      corruption_reason TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (account_code, month_tab)
    )`,
    `CREATE TABLE IF NOT EXISTS ledger_rows (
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
    )`,
    `CREATE INDEX IF NOT EXISTS idx_ledger_rows_lookup ON ledger_rows(account_code, month_tab, sheet_row)`,
    `CREATE INDEX IF NOT EXISTS idx_ledger_rows_voucher ON ledger_rows(account_code, voucher_no)`,
    `CREATE TABLE IF NOT EXISTS backups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_code TEXT NOT NULL,
      backend_type TEXT NOT NULL,
      backup_target TEXT NOT NULL,
      status TEXT NOT NULL,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      triggered_by TEXT NOT NULL DEFAULT 'system'
    )`,
    `CREATE TABLE IF NOT EXISTS write_locks (
      account_code TEXT PRIMARY KEY,
      owner_token TEXT NOT NULL,
      acquired_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    )`,
  ];

  await db.batch(
    ddlStatements.map((sql) => ({ sql, args: [] })),
    'write'
  );

  try {
    await db.execute('ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 1');
  } catch {
    // Column already exists
  }

  // Upgrade legacy SQLite `users` table CHECK constraint to support 'viewer' role
  try {
    const schemaRes = await db.execute(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'`
    );
    const createSql = String(schemaRes.rows[0]?.sql || '');
    if (createSql && !createSql.includes("'viewer'")) {
      await db.execute('PRAGMA foreign_keys = OFF');
      await db.batch(
        [
          {
            sql: `CREATE TABLE users_new (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              username TEXT NOT NULL UNIQUE COLLATE NOCASE,
              password_hash TEXT NOT NULL,
              role TEXT NOT NULL CHECK (role IN ('admin', 'accountant', 'viewer')),
              allowed_accounts TEXT NOT NULL DEFAULT '["MA","SF"]',
              is_active INTEGER NOT NULL DEFAULT 1,
              must_change_password INTEGER NOT NULL DEFAULT 0,
              failed_attempts INTEGER NOT NULL DEFAULT 0,
              locked_until TEXT,
              session_version INTEGER NOT NULL DEFAULT 1,
              created_at TEXT NOT NULL DEFAULT (datetime('now')),
              updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            )`,
            args: [],
          },
          {
            sql: `INSERT INTO users_new (id, username, password_hash, role, allowed_accounts, is_active, must_change_password, failed_attempts, locked_until, session_version, created_at, updated_at)
                  SELECT id, username, password_hash, role, allowed_accounts, is_active, must_change_password, failed_attempts, locked_until, session_version, created_at, updated_at FROM users`,
            args: [],
          },
          { sql: `DROP TABLE users`, args: [] },
          { sql: `ALTER TABLE users_new RENAME TO users`, args: [] },
        ],
        'write'
      );
      await db.execute('PRAGMA foreign_keys = ON');
    }
  } catch (err) {
    console.warn('[MAKAccounts] Users role constraint migration skipped:', err instanceof Error ? err.message : err);
    try {
      await db.execute('PRAGMA foreign_keys = ON');
    } catch {
      // ignore
    }
  }
}

async function seedDefaultAccounts(db: Client): Promise<void> {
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

  for (const acc of defaultAccounts) {
    const spreadsheetUrl = acc.spreadsheet_id
      ? `https://docs.google.com/spreadsheets/d/${acc.spreadsheet_id}/edit`
      : null;

    await db.execute({
      sql: `INSERT OR IGNORE INTO accounts (code, display_name, sheet_title, balance_label, spreadsheet_id, spreadsheet_url, accent_color)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [
        acc.code,
        acc.display_name,
        acc.sheet_title,
        acc.balance_label,
        acc.spreadsheet_id,
        spreadsheetUrl,
        acc.accent_color,
      ],
    });

    if (acc.spreadsheet_id) {
      await db.execute({
        sql: `UPDATE accounts
              SET spreadsheet_id = ?,
                  spreadsheet_url = ?,
                  updated_at = datetime('now')
              WHERE code = ?`,
        args: [acc.spreadsheet_id, spreadsheetUrl, acc.code],
      });
    }

    await ensureLocalSheetsInitialized(db, acc.code, acc.sheet_title, false);
  }
}

export async function ensureLocalSheetsInitialized(
  db: Client,
  accountCode: string,
  sheetTitle: string,
  forceReset = false
): Promise<void> {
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

  const existingSheetsRes = await db.execute({
    sql: 'SELECT month_tab FROM ledger_sheets WHERE account_code = ?',
    args: [accountCode],
  });
  const existingSet = new Set(existingSheetsRes.rows.map((r) => String(r.month_tab)));

  const stmts: Array<{ sql: string; args: InValue[] }> = [];
  for (const monthDef of getActiveFyConfig().months) {
    if (!forceReset && existingSet.has(monthDef.tabName)) continue;

    stmts.push({
      sql: `INSERT OR REPLACE INTO ledger_sheets
            (account_code, month_tab, sheet_title, headers_json, opening_label, structure_corrupted, corruption_reason, updated_at)
            VALUES (?, ?, ?, ?, ?, 0, NULL, datetime('now'))`,
      args: [accountCode, monthDef.tabName, sheetTitle, defaultHeaders, openingLabel],
    });
    stmts.push({
      sql: 'DELETE FROM ledger_rows WHERE account_code = ? AND month_tab = ?',
      args: [accountCode, monthDef.tabName],
    });

    const dates = getAllDatesInMonth(monthDef);
    dates.forEach((isoDate, idx) => {
      stmts.push({
        sql: `INSERT INTO ledger_rows
              (account_code, month_tab, sheet_row, day_key, is_main_row, particulars, mode, voucher_no, receipt, expense)
              VALUES (?, ?, ?, ?, 1, '', '', '', NULL, NULL)`,
        args: [accountCode, monthDef.tabName, 7 + idx, isoDate],
      });
    });
  }

  if (stmts.length > 0) {
    // Batch in chunks of 250 statements for clean execution on Turso HTTP
    for (let i = 0; i < stmts.length; i += 250) {
      await db.batch(stmts.slice(i, i + 250), 'write');
    }
  }
}

export function parseGoogleServiceAccountCredentials(): {
  client_email: string;
  private_key: string;
} | null {
  const rawJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  const keyPath = process.env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH?.trim();

  let parsed: { client_email?: string; private_key?: string } | null = null;
  if (rawJson) {
    const cleaned =
      (rawJson.startsWith("'") && rawJson.endsWith("'")) ||
      (rawJson.startsWith('"') && rawJson.endsWith('"') && rawJson.includes('\\"'))
        ? rawJson.slice(1, -1)
        : rawJson;
    if (cleaned.startsWith('{')) {
      try {
        parsed = JSON.parse(cleaned);
      } catch {
        parsed = null;
      }
    }
  }

  // Fallback to explicit key file path if JSON env var was missing or malformed
  if (!parsed && keyPath && fs.existsSync(path.resolve(keyPath))) {
    try {
      parsed = JSON.parse(fs.readFileSync(path.resolve(keyPath), 'utf8'));
    } catch {
      parsed = null;
    }
  }

  // Convenience local fallback: auto-detect ./service-account.json in project root
  if (!parsed) {
    const defaultLocalKey = path.resolve(process.cwd(), 'service-account.json');
    if (fs.existsSync(defaultLocalKey)) {
      try {
        parsed = JSON.parse(fs.readFileSync(defaultLocalKey, 'utf8'));
      } catch {
        parsed = null;
      }
    }
  }

  if (!parsed?.client_email || !parsed?.private_key) return null;
  return {
    client_email: parsed.client_email,
    private_key: parsed.private_key.replace(/\\n/g, '\n'),
  };
}

export function isGoogleServiceAccountConfigured(): boolean {
  return parseGoogleServiceAccountCredentials() !== null;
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
    code: String(row.code),
    display_name: String(row.display_name),
    sheet_title: String(row.sheet_title),
    balance_label: String(row.balance_label),
    spreadsheet_id: row.spreadsheet_id ? String(row.spreadsheet_id) : null,
    spreadsheet_url: row.spreadsheet_url ? String(row.spreadsheet_url) : null,
    opening_balance: Number(row.opening_balance ?? 0),
    opening_balance_locked: Boolean(row.opening_balance_locked),
    accent_color: String(row.accent_color || '#0F766E'),
    backend_mode: googleReady ? 'google_sheets' : 'local_ledger',
  };
}

export async function getAllAccounts(): Promise<AccountConfig[]> {
  const rows = await dbQueryAll<AccountDbRow>(
    'SELECT * FROM accounts ORDER BY created_at ASC, code ASC'
  );
  return rows.map(mapAccountRow);
}

export async function getAccountByCode(code: string): Promise<AccountConfig | null> {
  const row = await dbQueryOne<AccountDbRow>('SELECT * FROM accounts WHERE code = ?', [code]);
  return row ? mapAccountRow(row) : null;
}
