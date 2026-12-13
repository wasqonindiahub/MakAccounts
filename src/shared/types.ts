import type { FinancialYearConfig, PaymentMode } from './constants.ts';

export type UserRole = 'admin' | 'accountant' | 'viewer';

export interface AccountConfig {
  code: string;
  display_name: string;
  sheet_title: string;
  balance_label: string;
  spreadsheet_id: string | null;
  spreadsheet_url: string | null;
  opening_balance: number;
  opening_balance_locked: boolean;
  accent_color: string;
  backend_mode: 'google_sheets' | 'local_ledger';
}

export interface UserPublic {
  id: number;
  username: string;
  role: UserRole;
  allowed_accounts: string[];
  is_active: boolean;
  must_change_password: boolean;
  failed_attempts?: number;
  locked_until?: string | null;
  created_at: string;
}

export interface AuthSessionResponse {
  initialized: boolean;
  user: UserPublic | null;
  csrfToken: string | null;
  accounts: AccountConfig[];
  googleConfigured: boolean;
  fy: FinancialYearConfig;
}

export interface LedgerRow {
  sheetRow: number; // Exact 1-based sheet row (7, 8, ...)
  dayKey: string; // YYYY-MM-DD
  dateFormatted: string; // dd-mmm-yy (ddd)
  dayOfMonth: number;
  isMainRow: boolean;
  particulars: string;
  mode: PaymentMode | '';
  voucherNo: string;
  receipt: number | null;
  expense: number | null;
  balance: number | null; // Blank when no receipt/expense
  hasEntry: boolean;
}

export interface DateSafetyCheck {
  ok: boolean;
  expectedDays: number;
  distinctValidDays: number;
  blankDayKeys: number;
  outOfRangeDayKeys: number;
  message: string;
}

export interface MonthLedgerData {
  account: AccountConfig;
  monthTab: string;
  monthDisplayLabel: string;
  shortLabel: string;
  daysInMonth: number;
  firstDateISO: string;
  lastDateISO: string;
  prevTab: string | null;
  nextTab: string | null;
  dateCheck: DateSafetyCheck;
  openingBalance: number;
  totalReceipts: number;
  totalExpenses: number;
  closingBalance: number;
  entryCount: number;
  rows: LedgerRow[];
  totalRowNumber: number;
  balanceRowNumber: number;
  signatureRowNumber: number;
  footerRowNumber: number;
  structureValid: boolean;
  structureError?: string;
}

export interface SummaryMonthRow {
  index: number; // 1..13
  monthTab: string;
  displayLabel: string;
  shortLabel: string;
  opening: number;
  receipts: number;
  expenses: number;
  netSurplus: number;
  closing: number;
  entryCount: number;
  hasStarted: boolean;
  visible: boolean;
  dateCheckOk: boolean;
}

export interface AccountSummaryData {
  account: AccountConfig;
  openingBalanceDec2026: number;
  totalReceipts: number;
  totalExpenses: number;
  currentBalance: number;
  netSurplus: number;
  months: SummaryMonthRow[];
  totalEntries: number;
}

export interface EntryPayload {
  date: string; // YYYY-MM-DD
  particulars: string;
  mode: PaymentMode;
  voucherNo: string;
  entryType: 'receipt' | 'expense';
  amount: number;
  overrideDuplicateVoucher?: boolean;
  duplicateReason?: string;
}

export interface UpdateEntryPayload extends EntryPayload {
  reason: string;
}

export interface DeleteEntryPayload {
  reason: string;
}

export interface AuditLogRecord {
  id: number;
  account: string;
  month_tab: string;
  sheet_row: number;
  action: 'add' | 'edit' | 'delete' | 'opening_balance' | 'provision' | 'reprovision';
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  user_id: number | null;
  username: string;
  created_at: string;
  reason: string | null;
}

export interface LoginEventRecord {
  id: number;
  username: string;
  user_id: number | null;
  success: boolean;
  ip_address: string;
  user_agent: string;
  reason: string | null;
  created_at: string;
}

export interface MonthHealthResult {
  monthTab: string;
  expectedDays: number;
  dateCheck: DateSafetyCheck;
  structureOk: boolean;
  structureError?: string;
  openingBalance: number;
  expectedOpeningBalance: number;
  carryForwardOk: boolean;
  totalReceipts: number;
  totalExpenses: number;
  closingBalance: number;
  balanceMathOk: boolean;
  rowCount: number;
}

export interface AccountHealthCheckResult {
  accountCode: string;
  displayName: string;
  backendMode: 'google_sheets' | 'local_ledger';
  overallOk: boolean;
  checkedAt: string;
  months: MonthHealthResult[];
}

export interface BackupRecord {
  id: number;
  account_code: string;
  backend_type: string;
  backup_target: string;
  status: string;
  notes: string | null;
  created_at: string;
  triggered_by: string;
}
