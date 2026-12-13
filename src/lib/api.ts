import type { FinancialYearConfig } from '../shared/constants.ts';
import type {
  AccountConfig,
  AccountHealthCheckResult,
  AccountSummaryData,
  AuditLogRecord,
  AuthSessionResponse,
  BackupRecord,
  EntryPayload,
  LoginEventRecord,
  MonthLedgerData,
  UpdateEntryPayload,
  UserPublic,
  UserRole,
} from '../shared/types.ts';

let csrfTokenMemory: string | null = null;
let onUnauthorizedCallback: (() => void) | null = null;

export function setCsrfToken(token: string | null): void {
  csrfTokenMemory = token;
}

export function setOnUnauthorized(cb: (() => void) | null): void {
  onUnauthorizedCallback = cb;
}

export class ApiError extends Error {
  status: number;
  code?: string;
  details?: Record<string, unknown>;

  constructor(message: string, status: number, code?: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function request<T>(
  url: string,
  options: RequestInit = {}
): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const headers = new Headers(options.headers || {});
  headers.set('X-Requested-With', 'XMLHttpRequest');

  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && csrfTokenMemory) {
    headers.set('X-CSRF-Token', csrfTokenMemory);
  }

  const res = await fetch(url, {
    ...options,
    method,
    headers,
    credentials: 'include',
  });

  const isJson = res.headers.get('content-type')?.includes('application/json');
  const body = isJson ? await res.json().catch(() => ({})) : {};

  if (!res.ok) {
    if (res.status === 401 && url !== '/api/auth/login' && url !== '/api/auth/me') {
      onUnauthorizedCallback?.();
    }
    throw new ApiError(
      body.error || `Request failed (${res.status})`,
      res.status,
      body.code,
      body
    );
  }

  return body as T;
}

export const api = {
  // Auth
  getSession: () => request<AuthSessionResponse>('/api/auth/me'),
  setupInitialAdmin: (username: string, password: string) =>
    request<{
      user: UserPublic;
      csrfToken: string;
      accounts: AccountConfig[];
      googleConfigured: boolean;
      fy: FinancialYearConfig;
    }>('/api/auth/setup', { method: 'POST', body: JSON.stringify({ username, password }) }),
  login: (username: string, password: string) =>
    request<{
      user: UserPublic;
      csrfToken: string;
      accounts: AccountConfig[];
      googleConfigured: boolean;
      fy: FinancialYearConfig;
    }>('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ ok: boolean; user: UserPublic; csrfToken: string }>('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword }),
    }),

  // Dashboard & Ledger
  getDashboard: () => request<{ summaries: AccountSummaryData[] }>('/api/dashboard'),
  getAccountSummary: (code: string) =>
    request<AccountSummaryData>(`/api/accounts/${encodeURIComponent(code)}/summary`),
  getMonthLedger: (code: string, monthTab: string) =>
    request<MonthLedgerData>(
      `/api/accounts/${encodeURIComponent(code)}/months/${encodeURIComponent(monthTab)}`
    ),
  checkVoucher: (
    code: string,
    voucherNo: string,
    exclude?: { monthTab: string; sheetRow: number }
  ) => {
    const qs = new URLSearchParams({ voucherNo });
    if (exclude) {
      qs.set('excludeMonth', exclude.monthTab);
      qs.set('excludeRow', String(exclude.sheetRow));
    }
    return request<{
      isDuplicate: boolean;
      existingLocation?: { monthTab: string; sheetRow: number; date: string; particulars: string };
    }>(`/api/accounts/${encodeURIComponent(code)}/check-voucher?${qs.toString()}`);
  },
  addEntry: (code: string, payload: EntryPayload) =>
    request<{ monthTab: string; sheetRow: number; insertedRow: boolean; ledger: MonthLedgerData }>(
      `/api/accounts/${encodeURIComponent(code)}/entries`,
      { method: 'POST', body: JSON.stringify(payload) }
    ),
  editEntry: (code: string, monthTab: string, sheetRow: number, payload: UpdateEntryPayload) =>
    request<{ monthTab: string; sheetRow: number; ledger: MonthLedgerData }>(
      `/api/accounts/${encodeURIComponent(code)}/months/${encodeURIComponent(monthTab)}/entries/${sheetRow}`,
      { method: 'PUT', body: JSON.stringify(payload) }
    ),
  deleteEntry: (code: string, monthTab: string, sheetRow: number, reason: string) =>
    request<{ deletedRowCompletely: boolean; ledger: MonthLedgerData }>(
      `/api/accounts/${encodeURIComponent(code)}/months/${encodeURIComponent(monthTab)}/entries/${sheetRow}`,
      { method: 'DELETE', body: JSON.stringify({ reason }) }
    ),
  downloadMonthPdf: async (code: string, monthTab: string): Promise<void> => {
    const res = await fetch(
      `/api/accounts/${encodeURIComponent(code)}/months/${encodeURIComponent(monthTab)}/pdf`,
      { credentials: 'include' }
    );
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new ApiError(errData.error || 'Failed to export PDF', res.status);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `MAKAccounts_${code}_${monthTab}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },

  // Admin
  getUsers: () => request<{ users: UserPublic[] }>('/api/admin/users'),
  createUser: (payload: {
    username: string;
    password: string;
    role: UserRole;
    allowed_accounts: string[];
    must_change_password: boolean;
  }) =>
    request<{ user: UserPublic }>('/api/admin/users', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateUser: (
    userId: number,
    payload: {
      role?: UserRole;
      allowed_accounts?: string[];
      is_active?: boolean;
      unlock?: boolean;
    }
  ) =>
    request<{ user: UserPublic }>(`/api/admin/users/${userId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  resetUserPassword: (userId: number, newPassword: string, mustChangePassword?: boolean) =>
    request<{ ok: boolean }>(`/api/admin/users/${userId}/reset-password`, {
      method: 'POST',
      body: JSON.stringify({ newPassword, mustChangePassword }),
    }),
  getAuditLog: (filters?: { account?: string; action?: string; monthTab?: string }) => {
    const qs = new URLSearchParams();
    if (filters?.account) qs.set('account', filters.account);
    if (filters?.action) qs.set('action', filters.action);
    if (filters?.monthTab) qs.set('monthTab', filters.monthTab);
    return request<{ logs: AuditLogRecord[] }>(`/api/admin/audit-log?${qs.toString()}`);
  },
  getLoginEvents: () => request<{ events: LoginEventRecord[] }>('/api/admin/login-events'),
  setOpeningBalance: (code: string, openingBalance: number, forceOverride = false) =>
    request<{ account: AccountConfig }>(
      `/api/admin/accounts/${encodeURIComponent(code)}/opening-balance`,
      { method: 'POST', body: JSON.stringify({ openingBalance, forceOverride }) }
    ),
  provisionAccount: (code: string, resetLocalData = false) =>
    request<{
      account: AccountConfig;
      mode: 'google_sheets' | 'local_ledger';
      spreadsheetId: string | null;
      spreadsheetUrl: string | null;
      tabsCreated: number;
    }>(`/api/admin/accounts/${encodeURIComponent(code)}/provision`, {
      method: 'POST',
      body: JSON.stringify({ resetLocalData }),
    }),
  runHealthCheck: (code: string) =>
    request<AccountHealthCheckResult>(
      `/api/admin/accounts/${encodeURIComponent(code)}/health-check`,
      { method: 'POST' }
    ),
  createAccount: (payload: {
    code: string;
    display_name: string;
    sheet_title: string;
    balance_label: string;
    accent_color: string;
  }) =>
    request<{ account: AccountConfig }>('/api/admin/accounts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getBackups: () => request<{ backups: BackupRecord[] }>('/api/admin/backups'),
  runBackupNow: () => request<{ backups: BackupRecord[] }>('/api/admin/backups/run', { method: 'POST' }),
};
