import { google, type sheets_v4 } from 'googleapis';
import { parseGoogleServiceAccountCredentials } from './db.ts';
import type {
  AccountConfig,
  AuditLogRecord,
  BackupRecord,
  LoginEventRecord,
  UserRole,
} from '../src/shared/types.ts';

export interface StoredUserRow {
  id: number;
  username: string;
  password_hash: string;
  role: UserRole;
  allowed_accounts: string[];
  is_active: boolean;
  must_change_password: boolean;
  failed_attempts: number;
  locked_until: string | null;
  session_version: number;
  created_at: string;
  updated_at: string;
}

const SYSTEM_TABS = {
  accounts: {
    title: '_accounts',
    headers: [
      'code',
      'display_name',
      'sheet_title',
      'balance_label',
      'spreadsheet_id',
      'spreadsheet_url',
      'opening_balance',
      'opening_balance_locked',
      'accent_color',
      'created_at',
      'updated_at',
    ],
  },
  users: {
    title: '_users',
    headers: [
      'id',
      'username',
      'password_hash',
      'role',
      'allowed_accounts',
      'is_active',
      'must_change_password',
      'failed_attempts',
      'locked_until',
      'session_version',
      'created_at',
      'updated_at',
    ],
  },
  audit_log: {
    title: '_audit_log',
    headers: [
      'id',
      'account',
      'month_tab',
      'sheet_row',
      'action',
      'before',
      'after',
      'user_id',
      'username',
      'created_at',
      'reason',
    ],
  },
  login_events: {
    title: '_login_events',
    headers: ['id', 'username', 'user_id', 'success', 'ip_address', 'user_agent', 'reason', 'created_at'],
  },
  backups: {
    title: '_backups',
    headers: ['id', 'account_code', 'backend_type', 'backup_target', 'status', 'notes', 'created_at', 'triggered_by'],
  },
} as const;

export function isGoogleSystemSheetConfigured(): boolean {
  const sysId = process.env.GOOGLE_SYSTEM_SPREADSHEET_ID?.trim();
  if (!sysId) return false;
  return parseGoogleServiceAccountCredentials() !== null;
}

function getSystemSpreadsheetId(): string {
  const id = process.env.GOOGLE_SYSTEM_SPREADSHEET_ID?.trim();
  if (!id) throw new Error('GOOGLE_SYSTEM_SPREADSHEET_ID is not configured.');
  return id;
}

let cachedSystemSheets: { key: string; client: sheets_v4.Sheets } | null = null;

function getSheetsClient(): sheets_v4.Sheets {
  const credentials = parseGoogleServiceAccountCredentials();
  if (!credentials) {
    throw new Error('Google Service Account credentials are not configured or invalid JSON.');
  }
  const cacheKey = `${credentials.client_email}:${credentials.private_key.slice(0, 40)}`;
  if (cachedSystemSheets && cachedSystemSheets.key === cacheKey) {
    return cachedSystemSheets.client;
  }
  const auth = new google.auth.JWT({
    email: credentials.client_email,
    key: credentials.private_key,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  const client = google.sheets({ version: 'v4', auth });
  cachedSystemSheets = { key: cacheKey, client };
  return client;
}

async function withSheetsRetry<T>(fn: () => Promise<T>, maxAttempts = 4): Promise<T> {
  let attempt = 0;
  let lastErr: unknown;
  while (attempt < maxAttempts) {
    try {
      return await fn();
    } catch (err: unknown) {
      lastErr = err;
      const status =
        (err as { code?: number; response?: { status?: number } })?.response?.status ??
        (err as { code?: number })?.code;
      const retryable = status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
      attempt += 1;
      if (!retryable || attempt >= maxAttempts) throw err;
      await new Promise((r) => setTimeout(r, Math.min(6000, 350 * Math.pow(2, attempt - 1))));
    }
  }
  throw lastErr;
}

// 60-second read-through cache + in-flight deduplication for auth/account lookups (invalidated on every write)
let initDone = false;
let initPromise: Promise<void> | null = null;
let usersCache: { data: StoredUserRow[]; expiresAt: number } | null = null;
let accountsCache: { data: AccountConfig[]; expiresAt: number } | null = null;
let usersInFlight: Promise<StoredUserRow[]> | null = null;
let accountsInFlight: Promise<AccountConfig[]> | null = null;
const CACHE_TTL_MS = 60_000;

export function invalidateSystemSheetCache(): void {
  usersCache = null;
  accountsCache = null;
}

export async function ensureSystemSheetInitialized(): Promise<void> {
  if (initDone) return;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const sheets = getSheetsClient();
    const spreadsheetId = getSystemSpreadsheetId();

    const meta = await withSheetsRetry(() =>
      sheets.spreadsheets.get({
        spreadsheetId,
        fields: 'sheets.properties(sheetId,title)',
      })
    );

    const existingSheets = meta.data.sheets || [];
    const existingTitles = new Set(existingSheets.map((s) => s.properties?.title || ''));

    const addReqs: sheets_v4.Schema$Request[] = [];
    for (const tab of Object.values(SYSTEM_TABS)) {
      if (!existingTitles.has(tab.title)) {
        addReqs.push({
          addSheet: {
            properties: {
              title: tab.title,
              gridProperties: { frozenRowCount: 1 },
            },
          },
        });
      }
    }

    // If this is a brand-new blank spreadsheet with only Sheet1, remove Sheet1 after adding the 5 system tabs
    const blankDefaultSheet =
      existingSheets.length === 1 && existingSheets[0].properties?.title === 'Sheet1'
        ? existingSheets[0].properties?.sheetId
        : undefined;
    if (addReqs.length > 0 && blankDefaultSheet !== undefined) {
      addReqs.push({
        deleteSheet: { sheetId: blankDefaultSheet },
      });
    }

    if (addReqs.length > 0) {
      await withSheetsRetry(() =>
        sheets.spreadsheets.batchUpdate({
          spreadsheetId,
          requestBody: { requests: addReqs },
        })
      );
    }

    // Ensure row 1 headers exist on each tab
    for (const tab of Object.values(SYSTEM_TABS)) {
      const headRes = await withSheetsRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId,
          range: `'${tab.title}'!A1:Z1`,
        })
      );
      if (!headRes.data.values || headRes.data.values.length === 0) {
        await withSheetsRetry(() =>
          sheets.spreadsheets.values.update({
            spreadsheetId,
            range: `'${tab.title}'!A1`,
            valueInputOption: 'RAW',
            requestBody: { values: [[...tab.headers]] },
          })
        );
      }
    }

    // Seed MA and SF accounts if _accounts is empty
    const accRes = await withSheetsRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId,
        range: `'${SYSTEM_TABS.accounts.title}'!A2:K100`,
      })
    );
    const existingRows = accRes.data.values || [];
    const existingByCode = new Map<string, { rowNumber: number; row: unknown[] }>();
    existingRows.forEach((r, idx) => {
      const code = String(r[0] || '').trim();
      if (code) existingByCode.set(code, { rowNumber: idx + 2, row: r });
    });

    const now = new Date().toISOString();
    const defaults = [
      {
        code: 'MA',
        display_name: 'Maintenance Account',
        sheet_title: 'MAINTENANCE ACCOUNT',
        balance_label: 'Balance in Maintenance Account',
        spreadsheet_id: process.env.MA_SPREADSHEET_ID?.trim() || '',
        accent_color: '#0F766E',
      },
      {
        code: 'SF',
        display_name: 'Sinking Fund Account',
        sheet_title: 'SINKING FUND ACCOUNT',
        balance_label: 'Balance in Sinking Fund Account',
        spreadsheet_id: process.env.SF_SPREADSHEET_ID?.trim() || '',
        accent_color: '#1D4ED8',
      },
    ];

    const toAppend: (string | number)[][] = [];
    for (const d of defaults) {
      const url = d.spreadsheet_id
        ? `https://docs.google.com/spreadsheets/d/${d.spreadsheet_id}/edit`
        : '';
      const existing = existingByCode.get(d.code);
      if (!existing) {
        toAppend.push([
          d.code,
          d.display_name,
          d.sheet_title,
          d.balance_label,
          d.spreadsheet_id,
          url,
          0,
          0,
          d.accent_color,
          now,
          now,
        ]);
      } else if (d.spreadsheet_id && String(existing.row[4] || '').trim() !== d.spreadsheet_id) {
        // Keep _accounts synced when MA_SPREADSHEET_ID / SF_SPREADSHEET_ID is updated in env
        await withSheetsRetry(() =>
          sheets.spreadsheets.values.update({
            spreadsheetId,
            range: `'${SYSTEM_TABS.accounts.title}'!E${existing.rowNumber}:F${existing.rowNumber}`,
            valueInputOption: 'RAW',
            requestBody: { values: [[d.spreadsheet_id, url]] },
          })
        );
      }
    }
    if (toAppend.length > 0) {
      await withSheetsRetry(() =>
        sheets.spreadsheets.values.append({
          spreadsheetId,
          range: `'${SYSTEM_TABS.accounts.title}'!A:K`,
          valueInputOption: 'RAW',
          insertDataOption: 'INSERT_ROWS',
          requestBody: { values: toAppend },
        })
      );
    }

    initDone = true;
  })();

  try {
    await initPromise;
  } finally {
    if (!initDone) initPromise = null;
  }
}

function rowToAccount(r: unknown[]): AccountConfig {
  const spreadsheetId = String(r[4] || '').trim() || null;
  const spreadsheetUrl =
    String(r[5] || '').trim() ||
    (spreadsheetId ? `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit` : null);
  return {
    code: String(r[0] || '').trim(),
    display_name: String(r[1] || ''),
    sheet_title: String(r[2] || ''),
    balance_label: String(r[3] || ''),
    spreadsheet_id: spreadsheetId,
    spreadsheet_url: spreadsheetUrl,
    opening_balance: Number(r[6] || 0),
    opening_balance_locked: String(r[7] || '0') === '1' || String(r[7] || '').toLowerCase() === 'true',
    accent_color: String(r[8] || '#0F766E'),
    backend_mode: spreadsheetId ? 'google_sheets' : 'local_ledger',
  };
}

function rowToUser(r: unknown[]): StoredUserRow {
  let allowed: string[] = [];
  try {
    const parsed = JSON.parse(String(r[4] || '[]'));
    if (Array.isArray(parsed)) allowed = parsed.map(String);
  } catch {
    allowed = [];
  }
  const rawRole = String(r[3] || 'accountant').trim();
  const role: UserRole =
    rawRole === 'admin' || rawRole === 'accountant' || rawRole === 'viewer' ? rawRole : 'viewer';
  return {
    id: Number(r[0]),
    username: String(r[1] || ''),
    password_hash: String(r[2] || ''),
    role,
    allowed_accounts: allowed,
    is_active: String(r[5] || '1') === '1' || String(r[5] || '').toLowerCase() === 'true',
    must_change_password: String(r[6] || '0') === '1' || String(r[6] || '').toLowerCase() === 'true',
    failed_attempts: Number(r[7] || 0),
    locked_until: String(r[8] || '').trim() || null,
    session_version: Math.max(1, Number(r[9] || 1)),
    created_at: String(r[10] || new Date().toISOString()),
    updated_at: String(r[11] || new Date().toISOString()),
  };
}

export const googleSystemStore = {
  async listAccounts(): Promise<AccountConfig[]> {
    await ensureSystemSheetInitialized();
    if (accountsCache && Date.now() < accountsCache.expiresAt) {
      return accountsCache.data;
    }
    if (accountsInFlight) return accountsInFlight;

    accountsInFlight = (async () => {
      const sheets = getSheetsClient();
      const res = await withSheetsRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: getSystemSpreadsheetId(),
          range: `'${SYSTEM_TABS.accounts.title}'!A2:K200`,
        })
      );
      const list = (res.data.values || [])
        .filter((r) => String(r[0] || '').trim().length > 0)
        .map(rowToAccount);
      accountsCache = { data: list, expiresAt: Date.now() + CACHE_TTL_MS };
      return list;
    })().finally(() => {
      accountsInFlight = null;
    });

    return accountsInFlight;
  },

  async getAccount(code: string): Promise<AccountConfig | null> {
    const list = await this.listAccounts();
    return list.find((a) => a.code === code) || null;
  },

  async createAccount(params: {
    code: string;
    display_name: string;
    sheet_title: string;
    balance_label: string;
    accent_color: string;
  }): Promise<AccountConfig> {
    await ensureSystemSheetInitialized();
    const sheets = getSheetsClient();
    const now = new Date().toISOString();
    await withSheetsRetry(() =>
      sheets.spreadsheets.values.append({
        spreadsheetId: getSystemSpreadsheetId(),
        range: `'${SYSTEM_TABS.accounts.title}'!A:K`,
        valueInputOption: 'RAW',
        insertDataOption: 'INSERT_ROWS',
        requestBody: {
          values: [[
            params.code,
            params.display_name,
            params.sheet_title,
            params.balance_label,
            '',
            '',
            0,
            0,
            params.accent_color,
            now,
            now,
          ]],
        },
      })
    );
    invalidateSystemSheetCache();
    return (await this.getAccount(params.code))!;
  },

  async updateAccount(
    code: string,
    patch: Partial<{
      spreadsheet_id: string | null;
      spreadsheet_url: string | null;
      opening_balance: number;
      opening_balance_locked: boolean;
    }>
  ): Promise<AccountConfig> {
    await ensureSystemSheetInitialized();
    const sheets = getSheetsClient();
    const spreadsheetId = getSystemSpreadsheetId();
    const res = await withSheetsRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId,
        range: `'${SYSTEM_TABS.accounts.title}'!A2:K200`,
      })
    );
    const rows = res.data.values || [];
    const idx = rows.findIndex((r) => String(r[0] || '').trim() === code);
    if (idx === -1) throw new Error(`Account not found: ${code}`);

    const cur = rows[idx];
    const nextRow = [
      cur[0] ?? code,
      cur[1] ?? '',
      cur[2] ?? '',
      cur[3] ?? '',
      patch.spreadsheet_id !== undefined ? (patch.spreadsheet_id || '') : (cur[4] ?? ''),
      patch.spreadsheet_url !== undefined ? (patch.spreadsheet_url || '') : (cur[5] ?? ''),
      patch.opening_balance !== undefined ? patch.opening_balance : Number(cur[6] ?? 0),
      patch.opening_balance_locked !== undefined
        ? (patch.opening_balance_locked ? 1 : 0)
        : Number(cur[7] ?? 0),
      cur[8] ?? '#0F766E',
      cur[9] ?? new Date().toISOString(),
      new Date().toISOString(),
    ];

    const sheetRowNum = idx + 2;
    await withSheetsRetry(() =>
      sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `'${SYSTEM_TABS.accounts.title}'!A${sheetRowNum}:K${sheetRowNum}`,
        valueInputOption: 'RAW',
        requestBody: { values: [nextRow] },
      })
    );
    invalidateSystemSheetCache();
    return (await this.getAccount(code))!;
  },

  async listUsers(): Promise<StoredUserRow[]> {
    await ensureSystemSheetInitialized();
    if (usersCache && Date.now() < usersCache.expiresAt) {
      return usersCache.data;
    }
    if (usersInFlight) return usersInFlight;

    usersInFlight = (async () => {
      const sheets = getSheetsClient();
      const res = await withSheetsRetry(() =>
        sheets.spreadsheets.values.get({
          spreadsheetId: getSystemSpreadsheetId(),
          range: `'${SYSTEM_TABS.users.title}'!A2:L500`,
        })
      );
      const list = (res.data.values || [])
        .filter((r) => String(r[0] || '').trim().length > 0)
        .map(rowToUser);
      usersCache = { data: list, expiresAt: Date.now() + CACHE_TTL_MS };
      return list;
    })().finally(() => {
      usersInFlight = null;
    });

    return usersInFlight;
  },

  async getUserById(id: number): Promise<StoredUserRow | null> {
    const users = await this.listUsers();
    return users.find((u) => u.id === id) || null;
  },

  async getUserByUsername(username: string): Promise<StoredUserRow | null> {
    const users = await this.listUsers();
    const lower = username.trim().toLowerCase();
    return users.find((u) => u.username.toLowerCase() === lower) || null;
  },

  async createUser(params: {
    username: string;
    password_hash: string;
    role: UserRole;
    allowed_accounts: string[];
    must_change_password: boolean;
  }): Promise<StoredUserRow> {
    invalidateSystemSheetCache();
    const existing = await this.listUsers();
    const nextId = existing.reduce((max, u) => Math.max(max, u.id), 0) + 1;
    const now = new Date().toISOString();

    const sheets = getSheetsClient();
    await withSheetsRetry(() =>
      sheets.spreadsheets.values.append({
        spreadsheetId: getSystemSpreadsheetId(),
        range: `'${SYSTEM_TABS.users.title}'!A:L`,
        valueInputOption: 'RAW',
        insertDataOption: 'INSERT_ROWS',
        requestBody: {
          values: [[
            nextId,
            params.username,
            params.password_hash,
            params.role,
            JSON.stringify(params.allowed_accounts),
            1,
            params.must_change_password ? 1 : 0,
            0,
            '',
            1,
            now,
            now,
          ]],
        },
      })
    );
    invalidateSystemSheetCache();
    return (await this.getUserById(nextId))!;
  },

  async updateUser(
    id: number,
    patch: Partial<{
      password_hash: string;
      role: UserRole;
      allowed_accounts: string[];
      is_active: boolean;
      must_change_password: boolean;
      failed_attempts: number;
      locked_until: string | null;
      bump_session_version: boolean;
    }>
  ): Promise<StoredUserRow> {
    await ensureSystemSheetInitialized();
    const sheets = getSheetsClient();
    const spreadsheetId = getSystemSpreadsheetId();
    const res = await withSheetsRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId,
        range: `'${SYSTEM_TABS.users.title}'!A2:L500`,
      })
    );
    const rows = res.data.values || [];
    const idx = rows.findIndex((r) => Number(r[0]) === id);
    if (idx === -1) throw new Error('User not found.');

    const cur = rowToUser(rows[idx]);
    const nextVer = patch.bump_session_version ? cur.session_version + 1 : cur.session_version;
    const nextRow = [
      cur.id,
      cur.username,
      patch.password_hash !== undefined ? patch.password_hash : cur.password_hash,
      patch.role !== undefined ? patch.role : cur.role,
      JSON.stringify(
        patch.allowed_accounts !== undefined ? patch.allowed_accounts : cur.allowed_accounts
      ),
      (patch.is_active !== undefined ? patch.is_active : cur.is_active) ? 1 : 0,
      (patch.must_change_password !== undefined
        ? patch.must_change_password
        : cur.must_change_password)
        ? 1
        : 0,
      patch.failed_attempts !== undefined ? patch.failed_attempts : cur.failed_attempts,
      patch.locked_until !== undefined ? (patch.locked_until || '') : (cur.locked_until || ''),
      nextVer,
      cur.created_at,
      new Date().toISOString(),
    ];

    const sheetRowNum = idx + 2;
    await withSheetsRetry(() =>
      sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `'${SYSTEM_TABS.users.title}'!A${sheetRowNum}:L${sheetRowNum}`,
        valueInputOption: 'RAW',
        requestBody: { values: [nextRow] },
      })
    );
    invalidateSystemSheetCache();
    return (await this.getUserById(id))!;
  },

  async appendAuditLog(params: {
    account: string;
    monthTab: string;
    sheetRow: number;
    action: AuditLogRecord['action'];
    before: Record<string, unknown> | null;
    after: Record<string, unknown> | null;
    userId: number | null;
    username: string;
    reason?: string | null;
  }): Promise<void> {
    await ensureSystemSheetInitialized();
    const sheets = getSheetsClient();
    const now = new Date().toISOString();
    const id = Date.now();
    await withSheetsRetry(() =>
      sheets.spreadsheets.values.append({
        spreadsheetId: getSystemSpreadsheetId(),
        range: `'${SYSTEM_TABS.audit_log.title}'!A:K`,
        valueInputOption: 'RAW',
        insertDataOption: 'INSERT_ROWS',
        requestBody: {
          values: [[
            id,
            params.account,
            params.monthTab,
            params.sheetRow,
            params.action,
            params.before ? JSON.stringify(params.before) : '',
            params.after ? JSON.stringify(params.after) : '',
            params.userId ?? '',
            params.username,
            now,
            params.reason || '',
          ]],
        },
      })
    );
  },

  async listAuditLogs(filters: {
    account?: string;
    action?: string;
    monthTab?: string;
    limit: number;
  }): Promise<AuditLogRecord[]> {
    await ensureSystemSheetInitialized();
    const sheets = getSheetsClient();
    const res = await withSheetsRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: getSystemSpreadsheetId(),
        range: `'${SYSTEM_TABS.audit_log.title}'!A2:K2000`,
      })
    );
    const all: AuditLogRecord[] = (res.data.values || [])
      .filter((r) => String(r[0] || '').trim().length > 0)
      .map((r) => ({
        id: Number(r[0]),
        account: String(r[1] || ''),
        month_tab: String(r[2] || ''),
        sheet_row: Number(r[3] || 0),
        action: String(r[4] || 'add') as AuditLogRecord['action'],
        before: r[5] ? JSON.parse(String(r[5])) : null,
        after: r[6] ? JSON.parse(String(r[6])) : null,
        user_id: r[7] !== undefined && String(r[7]).trim() !== '' ? Number(r[7]) : null,
        username: String(r[8] || 'system'),
        created_at: String(r[9] || ''),
        reason: String(r[10] || '').trim() || null,
      }))
      .reverse();

    return all
      .filter((l) => {
        if (filters.account && filters.account !== 'ALL' && l.account !== filters.account) return false;
        if (filters.action && filters.action !== 'ALL' && l.action !== filters.action) return false;
        if (filters.monthTab && filters.monthTab !== 'ALL' && l.month_tab !== filters.monthTab) return false;
        return true;
      })
      .slice(0, filters.limit);
  },

  async appendLoginEvent(params: {
    username: string;
    userId: number | null;
    success: boolean;
    ip: string;
    userAgent: string;
    reason?: string;
  }): Promise<void> {
    await ensureSystemSheetInitialized();
    const sheets = getSheetsClient();
    await withSheetsRetry(() =>
      sheets.spreadsheets.values.append({
        spreadsheetId: getSystemSpreadsheetId(),
        range: `'${SYSTEM_TABS.login_events.title}'!A:H`,
        valueInputOption: 'RAW',
        insertDataOption: 'INSERT_ROWS',
        requestBody: {
          values: [[
            Date.now(),
            params.username,
            params.userId ?? '',
            params.success ? 1 : 0,
            params.ip,
            params.userAgent.slice(0, 250),
            params.reason || '',
            new Date().toISOString(),
          ]],
        },
      })
    );
  },

  async listLoginEvents(limit = 100): Promise<LoginEventRecord[]> {
    await ensureSystemSheetInitialized();
    const sheets = getSheetsClient();
    const res = await withSheetsRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: getSystemSpreadsheetId(),
        range: `'${SYSTEM_TABS.login_events.title}'!A2:H1000`,
      })
    );
    return (res.data.values || [])
      .filter((r) => String(r[0] || '').trim().length > 0)
      .map((r) => ({
        id: Number(r[0]),
        username: String(r[1] || ''),
        user_id: r[2] !== undefined && String(r[2]).trim() !== '' ? Number(r[2]) : null,
        success: String(r[3] || '0') === '1',
        ip_address: String(r[4] || ''),
        user_agent: String(r[5] || ''),
        reason: String(r[6] || '').trim() || null,
        created_at: String(r[7] || ''),
      }))
      .reverse()
      .slice(0, limit);
  },

  async countRecentFailedLoginsByIp(ip: string, windowMs: number): Promise<number> {
    const events = await this.listLoginEvents(200);
    const cutoff = Date.now() - windowMs;
    return events.filter(
      (e) => !e.success && e.ip_address === ip && new Date(e.created_at).getTime() >= cutoff
    ).length;
  },

  async appendBackup(params: {
    accountCode: string;
    backendType: string;
    backupTarget: string;
    status: string;
    notes: string | null;
    triggeredBy: string;
  }): Promise<BackupRecord> {
    await ensureSystemSheetInitialized();
    const sheets = getSheetsClient();
    const id = Date.now();
    const now = new Date().toISOString();
    await withSheetsRetry(() =>
      sheets.spreadsheets.values.append({
        spreadsheetId: getSystemSpreadsheetId(),
        range: `'${SYSTEM_TABS.backups.title}'!A:H`,
        valueInputOption: 'RAW',
        insertDataOption: 'INSERT_ROWS',
        requestBody: {
          values: [[
            id,
            params.accountCode,
            params.backendType,
            params.backupTarget,
            params.status,
            params.notes || '',
            now,
            params.triggeredBy,
          ]],
        },
      })
    );
    return {
      id,
      account_code: params.accountCode,
      backend_type: params.backendType,
      backup_target: params.backupTarget,
      status: params.status,
      notes: params.notes,
      created_at: now,
      triggered_by: params.triggeredBy,
    };
  },

  async listBackups(limit = 50): Promise<BackupRecord[]> {
    await ensureSystemSheetInitialized();
    const sheets = getSheetsClient();
    const res = await withSheetsRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId: getSystemSpreadsheetId(),
        range: `'${SYSTEM_TABS.backups.title}'!A2:H500`,
      })
    );
    return (res.data.values || [])
      .filter((r) => String(r[0] || '').trim().length > 0)
      .map((r) => ({
        id: Number(r[0]),
        account_code: String(r[1] || ''),
        backend_type: String(r[2] || ''),
        backup_target: String(r[3] || ''),
        status: String(r[4] || ''),
        notes: String(r[5] || '').trim() || null,
        created_at: String(r[6] || ''),
        triggered_by: String(r[7] || 'system'),
      }))
      .reverse()
      .slice(0, limit);
  },
};
