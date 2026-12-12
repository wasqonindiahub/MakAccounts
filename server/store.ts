import {
  dbExecute,
  dbQueryAll,
  dbQueryOne,
  ensureLocalSheetsInitialized,
  getAccountByCode as getSqlAccountByCode,
  getAllAccounts as getSqlAllAccounts,
  getDb,
} from './db.ts';
import {
  ensureSystemSheetInitialized,
  googleSystemStore,
  isGoogleSystemSheetConfigured,
  type StoredUserRow,
} from './googleSystemStore.ts';
import type {
  AccountConfig,
  AuditLogRecord,
  BackupRecord,
  LoginEventRecord,
  UserRole,
} from '../src/shared/types.ts';

export type { StoredUserRow };

export function useGoogleSystemStore(): boolean {
  return isGoogleSystemSheetConfigured();
}

interface SqlUserRow {
  id: number;
  username: string;
  password_hash: string;
  role: UserRole;
  allowed_accounts: string;
  is_active: number;
  must_change_password: number;
  failed_attempts: number;
  locked_until: string | null;
  session_version?: number;
  created_at: string;
  updated_at?: string;
}

function mapSqlUser(row: SqlUserRow): StoredUserRow {
  let allowed: string[] = [];
  try {
    const parsed = JSON.parse(String(row.allowed_accounts || '[]'));
    if (Array.isArray(parsed)) allowed = parsed.map(String);
  } catch {
    allowed = [];
  }
  return {
    id: Number(row.id),
    username: String(row.username),
    password_hash: String(row.password_hash),
    role: row.role as UserRole,
    allowed_accounts: allowed,
    is_active: Boolean(row.is_active),
    must_change_password: Boolean(row.must_change_password),
    failed_attempts: Number(row.failed_attempts ?? 0),
    locked_until: row.locked_until ? String(row.locked_until) : null,
    session_version: Math.max(1, Number(row.session_version ?? 1)),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at || row.created_at),
  };
}

export const store = {
  async init(): Promise<void> {
    if (useGoogleSystemStore()) {
      await ensureSystemSheetInitialized();
    } else {
      await getDb();
    }
  },

  async listAccounts(): Promise<AccountConfig[]> {
    if (useGoogleSystemStore()) return googleSystemStore.listAccounts();
    return getSqlAllAccounts();
  },

  async getAccount(code: string): Promise<AccountConfig | null> {
    if (useGoogleSystemStore()) return googleSystemStore.getAccount(code);
    return getSqlAccountByCode(code);
  },

  async createAccount(params: {
    code: string;
    display_name: string;
    sheet_title: string;
    balance_label: string;
    accent_color: string;
  }): Promise<AccountConfig> {
    if (useGoogleSystemStore()) {
      return googleSystemStore.createAccount(params);
    }
    await dbExecute(
      `INSERT INTO accounts (code, display_name, sheet_title, balance_label, accent_color)
       VALUES (?, ?, ?, ?, ?)`,
      [
        params.code,
        params.display_name,
        params.sheet_title,
        params.balance_label,
        params.accent_color,
      ]
    );
    const db = await getDb();
    await ensureLocalSheetsInitialized(db, params.code, params.sheet_title, true);
    return (await getSqlAccountByCode(params.code))!;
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
    if (useGoogleSystemStore()) {
      return googleSystemStore.updateAccount(code, patch);
    }
    const sets: string[] = [];
    const args: (string | number | null)[] = [];
    if (patch.spreadsheet_id !== undefined) {
      sets.push('spreadsheet_id = ?');
      args.push(patch.spreadsheet_id);
    }
    if (patch.spreadsheet_url !== undefined) {
      sets.push('spreadsheet_url = ?');
      args.push(patch.spreadsheet_url);
    }
    if (patch.opening_balance !== undefined) {
      sets.push('opening_balance = ?');
      args.push(patch.opening_balance);
    }
    if (patch.opening_balance_locked !== undefined) {
      sets.push('opening_balance_locked = ?');
      args.push(patch.opening_balance_locked ? 1 : 0);
    }
    if (sets.length > 0) {
      sets.push("updated_at = datetime('now')");
      args.push(code);
      await dbExecute(`UPDATE accounts SET ${sets.join(', ')} WHERE code = ?`, args);
    }
    return (await getSqlAccountByCode(code))!;
  },

  async listUsers(): Promise<StoredUserRow[]> {
    if (useGoogleSystemStore()) return googleSystemStore.listUsers();
    const rows = await dbQueryAll<SqlUserRow>('SELECT * FROM users ORDER BY created_at ASC');
    return rows.map(mapSqlUser);
  },

  async countUsers(): Promise<number> {
    if (useGoogleSystemStore()) {
      const users = await googleSystemStore.listUsers();
      return users.length;
    }
    const row = await dbQueryOne<{ cnt: number }>('SELECT COUNT(*) as cnt FROM users');
    return Number(row?.cnt ?? 0);
  },

  async getUserById(id: number): Promise<StoredUserRow | null> {
    if (useGoogleSystemStore()) return googleSystemStore.getUserById(id);
    const row = await dbQueryOne<SqlUserRow>('SELECT * FROM users WHERE id = ?', [id]);
    return row ? mapSqlUser(row) : null;
  },

  async getUserByUsername(username: string): Promise<StoredUserRow | null> {
    if (useGoogleSystemStore()) return googleSystemStore.getUserByUsername(username);
    const row = await dbQueryOne<SqlUserRow>(
      'SELECT * FROM users WHERE username = ? COLLATE NOCASE',
      [username]
    );
    return row ? mapSqlUser(row) : null;
  },

  async createUser(params: {
    username: string;
    password_hash: string;
    role: UserRole;
    allowed_accounts: string[];
    must_change_password: boolean;
  }): Promise<StoredUserRow> {
    if (useGoogleSystemStore()) return googleSystemStore.createUser(params);
    const info = await dbExecute(
      `INSERT INTO users (username, password_hash, role, allowed_accounts, is_active, must_change_password, session_version)
       VALUES (?, ?, ?, ?, 1, ?, 1)`,
      [
        params.username,
        params.password_hash,
        params.role,
        JSON.stringify(params.allowed_accounts),
        params.must_change_password ? 1 : 0,
      ]
    );
    return (await this.getUserById(Number(info.lastInsertRowid)))!;
  },

  async createInitialAdminIfEmpty(params: {
    username: string;
    password_hash: string;
    allowed_accounts: string[];
  }): Promise<StoredUserRow | null> {
    if (useGoogleSystemStore()) {
      const users = await googleSystemStore.listUsers();
      if (users.length > 0) return null;
      return googleSystemStore.createUser({
        username: params.username,
        password_hash: params.password_hash,
        role: 'admin',
        allowed_accounts: params.allowed_accounts,
        must_change_password: false,
      });
    }
    const res = await dbExecute(
      `INSERT INTO users (username, password_hash, role, allowed_accounts, is_active, must_change_password, session_version)
       SELECT ?, ?, 'admin', ?, 1, 0, 1
       WHERE NOT EXISTS (SELECT 1 FROM users)`,
      [params.username, params.password_hash, JSON.stringify(params.allowed_accounts)]
    );
    if (res.rowsAffected === 0) return null;
    return this.getUserById(Number(res.lastInsertRowid));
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
    if (useGoogleSystemStore()) return googleSystemStore.updateUser(id, patch);

    const sets: string[] = [];
    const args: (string | number | null)[] = [];
    if (patch.password_hash !== undefined) {
      sets.push('password_hash = ?');
      args.push(patch.password_hash);
    }
    if (patch.role !== undefined) {
      sets.push('role = ?');
      args.push(patch.role);
    }
    if (patch.allowed_accounts !== undefined) {
      sets.push('allowed_accounts = ?');
      args.push(JSON.stringify(patch.allowed_accounts));
    }
    if (patch.is_active !== undefined) {
      sets.push('is_active = ?');
      args.push(patch.is_active ? 1 : 0);
    }
    if (patch.must_change_password !== undefined) {
      sets.push('must_change_password = ?');
      args.push(patch.must_change_password ? 1 : 0);
    }
    if (patch.failed_attempts !== undefined) {
      sets.push('failed_attempts = ?');
      args.push(patch.failed_attempts);
    }
    if (patch.locked_until !== undefined) {
      sets.push('locked_until = ?');
      args.push(patch.locked_until);
    }
    if (patch.bump_session_version) {
      sets.push('session_version = COALESCE(session_version, 1) + 1');
    }
    if (sets.length > 0) {
      sets.push("updated_at = datetime('now')");
      args.push(id);
      await dbExecute(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, args);
    }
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
    if (useGoogleSystemStore()) return googleSystemStore.appendAuditLog(params);
    await dbExecute(
      `INSERT INTO audit_log (account, month_tab, sheet_row, action, before, after, user_id, username, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        params.account,
        params.monthTab,
        params.sheetRow,
        params.action,
        params.before ? JSON.stringify(params.before) : null,
        params.after ? JSON.stringify(params.after) : null,
        params.userId,
        params.username,
        params.reason || null,
      ]
    );
  },

  async listAuditLogs(filters: {
    account?: string;
    action?: string;
    monthTab?: string;
    limit: number;
  }): Promise<AuditLogRecord[]> {
    if (useGoogleSystemStore()) return googleSystemStore.listAuditLogs(filters);
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filters.account && filters.account !== 'ALL') {
      where.push('account = ?');
      params.push(filters.account);
    }
    if (filters.action && filters.action !== 'ALL') {
      where.push('action = ?');
      params.push(filters.action);
    }
    if (filters.monthTab && filters.monthTab !== 'ALL') {
      where.push('month_tab = ?');
      params.push(filters.monthTab);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = await dbQueryAll<{
      id: number;
      account: string;
      month_tab: string;
      sheet_row: number;
      action: AuditLogRecord['action'];
      before: string | null;
      after: string | null;
      user_id: number | null;
      username: string;
      created_at: string;
      reason: string | null;
    }>(`SELECT * FROM audit_log ${whereSql} ORDER BY id DESC LIMIT ?`, [...params, filters.limit]);

    return rows.map((r) => ({
      id: Number(r.id),
      account: String(r.account),
      month_tab: String(r.month_tab),
      sheet_row: Number(r.sheet_row),
      action: r.action,
      before: r.before ? JSON.parse(String(r.before)) : null,
      after: r.after ? JSON.parse(String(r.after)) : null,
      user_id: r.user_id !== null ? Number(r.user_id) : null,
      username: String(r.username),
      created_at: String(r.created_at),
      reason: r.reason ? String(r.reason) : null,
    }));
  },

  async appendLoginEvent(params: {
    username: string;
    userId: number | null;
    success: boolean;
    ip: string;
    userAgent: string;
    reason?: string;
  }): Promise<void> {
    if (useGoogleSystemStore()) return googleSystemStore.appendLoginEvent(params);
    await dbExecute(
      `INSERT INTO login_events (username, user_id, success, ip_address, user_agent, reason)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        params.username,
        params.userId,
        params.success ? 1 : 0,
        params.ip,
        params.userAgent.slice(0, 250),
        params.reason || null,
      ]
    );
  },

  async listLoginEvents(limit = 100): Promise<LoginEventRecord[]> {
    if (useGoogleSystemStore()) return googleSystemStore.listLoginEvents(limit);
    const rows = await dbQueryAll<Omit<LoginEventRecord, 'success'> & { success: number }>(
      'SELECT * FROM login_events ORDER BY id DESC LIMIT ?',
      [limit]
    );
    return rows.map((r) => ({
      id: Number(r.id),
      username: String(r.username),
      user_id: r.user_id !== null ? Number(r.user_id) : null,
      success: Boolean(r.success),
      ip_address: String(r.ip_address),
      user_agent: String(r.user_agent),
      reason: r.reason ? String(r.reason) : null,
      created_at: String(r.created_at),
    }));
  },

  async countRecentFailedLoginsByIp(ip: string, windowMs: number): Promise<number> {
    if (useGoogleSystemStore()) return googleSystemStore.countRecentFailedLoginsByIp(ip, windowMs);
    const windowStart = new Date(Date.now() - windowMs).toISOString().replace('T', ' ').slice(0, 19);
    const row = await dbQueryOne<{ cnt: number }>(
      `SELECT COUNT(*) as cnt FROM login_events
       WHERE ip_address = ? AND success = 0 AND created_at >= ?`,
      [ip, windowStart]
    );
    return Number(row?.cnt ?? 0);
  },

  async appendBackup(params: {
    accountCode: string;
    backendType: string;
    backupTarget: string;
    status: string;
    notes: string | null;
    triggeredBy: string;
  }): Promise<BackupRecord> {
    if (useGoogleSystemStore()) return googleSystemStore.appendBackup(params);
    const info = await dbExecute(
      `INSERT INTO backups (account_code, backend_type, backup_target, status, notes, triggered_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        params.accountCode,
        params.backendType,
        params.backupTarget,
        params.status,
        params.notes,
        params.triggeredBy,
      ]
    );
    return (await dbQueryOne<BackupRecord>('SELECT * FROM backups WHERE id = ?', [
      Number(info.lastInsertRowid),
    ]))!;
  },

  async listBackups(limit = 50): Promise<BackupRecord[]> {
    if (useGoogleSystemStore()) return googleSystemStore.listBackups(limit);
    return dbQueryAll<BackupRecord>('SELECT * FROM backups ORDER BY id DESC LIMIT ?', [limit]);
  },
};
