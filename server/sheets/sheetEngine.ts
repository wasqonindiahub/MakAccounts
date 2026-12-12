import fs from 'fs';
import path from 'path';
import { google, type sheets_v4, type drive_v3 } from 'googleapis';
import {
  FY_MONTHS,
  LEDGER_HEADERS,
  OPENING_ROW_DESCRIPTION,
  PAYMENT_MODES,
  formatDateSheet,
  getDayOfMonth,
  getMonthDefByTab,
  getMonthDefForDate,
  roundMoney,
  type MonthDefinition,
  type PaymentMode,
} from '../../src/shared/constants.ts';
import type {
  AccountConfig,
  AccountHealthCheckResult,
  AccountSummaryData,
  DateSafetyCheck,
  EntryPayload,
  LedgerRow,
  MonthHealthResult,
  MonthLedgerData,
  SummaryMonthRow,
  UpdateEntryPayload,
} from '../../src/shared/types.ts';
import {
  ensureLocalSheetsInitialized,
  getAccountByCode,
  getDb,
  isGoogleServiceAccountConfigured,
} from '../db.ts';
import {
  buildDateCheckFormula,
  buildProvisionBatchRequests,
  buildRowBalanceFormula,
  buildSpreadsheetCreateRequest,
} from './templateBuilder.ts';

// ---------------------------------------------------------------------------
// Per-account sequential write lock (Section 2a & Section 5 Rule 5)
// ---------------------------------------------------------------------------
const accountLocks = new Map<string, Promise<void>>();

export async function withAccountLock<T>(accountCode: string, fn: () => Promise<T>): Promise<T> {
  const prev = accountLocks.get(accountCode) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  accountLocks.set(accountCode, chained);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (accountLocks.get(accountCode) === chained) {
      accountLocks.delete(accountCode);
    }
  }
}

// ---------------------------------------------------------------------------
// Exponential backoff retry for Google API rate limits (Section 8)
// ---------------------------------------------------------------------------
export async function withRetry<T>(operation: () => Promise<T>, maxAttempts = 4): Promise<T> {
  let attempt = 0;
  let lastError: unknown;
  while (attempt < maxAttempts) {
    try {
      return await operation();
    } catch (err: unknown) {
      lastError = err;
      const status = (err as { code?: number; response?: { status?: number } })?.response?.status
        ?? (err as { code?: number })?.code;
      const retryable = status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
      attempt += 1;
      if (!retryable || attempt >= maxAttempts) {
        throw err;
      }
      const delayMs = Math.min(8000, 400 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 250));
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastError;
}

// ---------------------------------------------------------------------------
// Google Auth Client (server-side service account only)
// ---------------------------------------------------------------------------
export function getGoogleClients(): {
  sheets: sheets_v4.Sheets;
  drive: drive_v3.Drive;
  serviceAccountEmail: string;
} {
  const rawJson = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  const keyPath = process.env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH?.trim();

  let credentials: { client_email: string; private_key: string } | undefined;
  if (rawJson && rawJson.startsWith('{')) {
    credentials = JSON.parse(rawJson);
  } else if (keyPath && fs.existsSync(path.resolve(keyPath))) {
    credentials = JSON.parse(fs.readFileSync(path.resolve(keyPath), 'utf8'));
  }

  if (!credentials?.client_email || !credentials?.private_key) {
    throw new Error('Google Service Account credentials are not configured on the server.');
  }

  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: [
      'https://www.googleapis.com/auth/spreadsheets',
      'https://www.googleapis.com/auth/drive',
    ],
  });

  return {
    sheets: google.sheets({ version: 'v4', auth }),
    drive: google.drive({ version: 'v3', auth }),
    serviceAccountEmail: credentials.client_email,
  };
}

// ---------------------------------------------------------------------------
// Date safety verification (Section 3.1 & Section 4 Rule 3)
// ---------------------------------------------------------------------------
export function evaluateDateSafetyCheck(def: MonthDefinition, dayKeys: string[]): DateSafetyCheck {
  const validSet = new Set<string>();
  let blankDayKeys = 0;
  let outOfRangeDayKeys = 0;

  for (const key of dayKeys) {
    const trimmed = (key || '').trim();
    if (!trimmed) {
      blankDayKeys += 1;
      continue;
    }
    if (trimmed < def.firstDateISO || trimmed > def.lastDateISO) {
      outOfRangeDayKeys += 1;
      continue;
    }
    const parsedDef = getMonthDefForDate(trimmed);
    if (!parsedDef || parsedDef.tabName !== def.tabName) {
      outOfRangeDayKeys += 1;
      continue;
    }
    validSet.add(trimmed);
  }

  const ok =
    validSet.size === def.daysInMonth && blankDayKeys === 0 && outOfRangeDayKeys === 0;

  return {
    ok,
    expectedDays: def.daysInMonth,
    distinctValidDays: validSet.size,
    blankDayKeys,
    outOfRangeDayKeys,
    message: ok
      ? `✔ All ${def.daysInMonth} dates OK`
      : '⚠ DATE MISSING – press Ctrl+Z',
  };
}

// ---------------------------------------------------------------------------
// Helpers to parse Google Sheet date values into YYYY-MM-DD
// ---------------------------------------------------------------------------
function normalizeGoogleDateCell(val: unknown): string {
  if (typeof val === 'number' && val > 20000) {
    // Google Sheets serial date (epoch 1899-12-30)
    const ms = Date.UTC(1899, 11, 30) + Math.round(val) * 86400000;
    const d = new Date(ms);
    return d.toISOString().slice(0, 10);
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString().slice(0, 10);
    }
  }
  return '';
}

function parseMoneyCell(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') return Number.isFinite(val) ? roundMoney(val) : null;
  const cleaned = String(val).replace(/[₹,\s]/g, '').trim();
  if (!cleaned || cleaned === '-') return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? roundMoney(num) : null;
}

// ---------------------------------------------------------------------------
// Entry Input Validation (Section 5 Rule 1)
// ---------------------------------------------------------------------------
export interface DuplicateVoucherCheck {
  isDuplicate: boolean;
  existingLocation?: { monthTab: string; sheetRow: number; date: string; particulars: string };
}

export async function checkDuplicateVoucher(
  accountCode: string,
  voucherNo: string,
  exclude?: { monthTab: string; sheetRow: number }
): Promise<DuplicateVoucherCheck> {
  const cleaned = voucherNo.trim();
  if (!cleaned) return { isDuplicate: false };

  const account = getAccountByCode(accountCode);
  if (!account) throw new Error(`Unknown account: ${accountCode}`);

  if (account.backend_mode === 'google_sheets') {
    for (const def of FY_MONTHS) {
      const month = await readMonthLedger(accountCode, def.tabName);
      for (const row of month.rows) {
        if (
          row.hasEntry &&
          row.voucherNo.trim().toLowerCase() === cleaned.toLowerCase() &&
          !(exclude && exclude.monthTab === def.tabName && exclude.sheetRow === row.sheetRow)
        ) {
          return {
            isDuplicate: true,
            existingLocation: {
              monthTab: def.tabName,
              sheetRow: row.sheetRow,
              date: row.dayKey,
              particulars: row.particulars,
            },
          };
        }
      }
    }
    return { isDuplicate: false };
  }

  // Local SQLite ledger check
  const db = getDb();
  const rows = db
    .prepare(`
      SELECT month_tab, sheet_row, day_key, particulars
      FROM ledger_rows
      WHERE account_code = ? AND LOWER(TRIM(voucher_no)) = LOWER(?)
        AND (receipt IS NOT NULL OR expense IS NOT NULL)
    `)
    .all(accountCode, cleaned) as Array<{
    month_tab: string;
    sheet_row: number;
    day_key: string;
    particulars: string;
  }>;

  for (const r of rows) {
    if (exclude && exclude.monthTab === r.month_tab && exclude.sheetRow === r.sheet_row) {
      continue;
    }
    return {
      isDuplicate: true,
      existingLocation: {
        monthTab: r.month_tab,
        sheetRow: r.sheet_row,
        date: r.day_key,
        particulars: r.particulars,
      },
    };
  }
  return { isDuplicate: false };
}

export function validateEntryPayload(payload: EntryPayload): {
  monthDef: MonthDefinition;
  receipt: number | null;
  expense: number | null;
} {
  const monthDef = getMonthDefForDate(payload.date);
  if (!monthDef) {
    throw new Error('Date must be a valid calendar date within FY Dec-2026 to Dec-2027 (2026-12-01 to 2027-12-31).');
  }
  if (!payload.particulars || !payload.particulars.trim()) {
    throw new Error('Particulars / Description is required.');
  }
  if (payload.particulars.trim().length > 300) {
    throw new Error('Particulars / Description cannot exceed 300 characters.');
  }
  if (!PAYMENT_MODES.includes(payload.mode)) {
    throw new Error(`Mode must be one of: ${PAYMENT_MODES.join(', ')}.`);
  }
  if (!payload.voucherNo || !payload.voucherNo.trim()) {
    throw new Error('Receipt / Voucher No. is required.');
  }
  if (payload.voucherNo.trim().length > 80) {
    throw new Error('Receipt / Voucher No. cannot exceed 80 characters.');
  }
  if (typeof payload.amount !== 'number' || !Number.isFinite(payload.amount) || payload.amount <= 0) {
    throw new Error('Amount must be a positive number greater than 0.');
  }
  const amount = roundMoney(payload.amount);
  if (payload.entryType === 'receipt') {
    return { monthDef, receipt: amount, expense: null };
  }
  if (payload.entryType === 'expense') {
    return { monthDef, receipt: null, expense: amount };
  }
  throw new Error('Entry type must be either receipt or expense.');
}

// ---------------------------------------------------------------------------
// Audit log writer (SQLite only — never in Google Sheets)
// ---------------------------------------------------------------------------
export function writeAuditLog(params: {
  account: string;
  monthTab: string;
  sheetRow: number;
  action: 'add' | 'edit' | 'delete' | 'opening_balance' | 'provision' | 'reprovision';
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  userId: number | null;
  username: string;
  reason?: string | null;
}): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO audit_log (account, month_tab, sheet_row, action, before, after, user_id, username, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    params.account,
    params.monthTab,
    params.sheetRow,
    params.action,
    params.before ? JSON.stringify(params.before) : null,
    params.after ? JSON.stringify(params.after) : null,
    params.userId,
    params.username,
    params.reason || null
  );
}

// ---------------------------------------------------------------------------
// Opening Balance calculation for Local Ledger (chained across months)
// ---------------------------------------------------------------------------
function getLocalMonthOpeningBalance(account: AccountConfig, targetIndex: number): number {
  const db = getDb();
  let running = roundMoney(account.opening_balance);
  for (let i = 0; i < targetIndex; i++) {
    const tab = FY_MONTHS[i].tabName;
    const agg = db
      .prepare(`
        SELECT COALESCE(SUM(receipt), 0) as total_r, COALESCE(SUM(expense), 0) as total_e
        FROM ledger_rows
        WHERE account_code = ? AND month_tab = ?
      `)
      .get(account.code, tab) as { total_r: number; total_e: number };
    running = roundMoney(running + agg.total_r - agg.total_e);
  }
  return running;
}

// ---------------------------------------------------------------------------
// READ MONTH LEDGER (supports both Google Sheets API v4 and Local SQLite)
// ---------------------------------------------------------------------------
export async function readMonthLedger(
  accountCode: string,
  monthTab: string
): Promise<MonthLedgerData> {
  const account = getAccountByCode(accountCode);
  if (!account) throw new Error(`Account not found: ${accountCode}`);
  const def = getMonthDefByTab(monthTab);
  if (!def) throw new Error(`Invalid month tab: ${monthTab}`);

  if (account.backend_mode === 'google_sheets' && account.spreadsheet_id) {
    return readMonthFromGoogleSheets(account, def);
  }
  return readMonthFromLocalLedger(account, def);
}

function readMonthFromLocalLedger(account: AccountConfig, def: MonthDefinition): MonthLedgerData {
  const db = getDb();
  ensureLocalSheetsInitialized(db, account.code, account.sheet_title, false);

  const sheetMeta = db
    .prepare('SELECT * FROM ledger_sheets WHERE account_code = ? AND month_tab = ?')
    .get(account.code, def.tabName) as
    | {
        sheet_title: string;
        headers_json: string;
        opening_label: string;
        structure_corrupted: number;
        corruption_reason: string | null;
      }
    | undefined;

  let structureValid = true;
  let structureError: string | undefined;

  if (!sheetMeta) {
    structureValid = false;
    structureError = `Sheet metadata missing for ${def.tabName}.`;
  } else if (sheetMeta.structure_corrupted) {
    structureValid = false;
    structureError = sheetMeta.corruption_reason || 'Sheet structure was modified outside MAKAccounts.';
  } else if (sheetMeta.sheet_title !== account.sheet_title) {
    structureValid = false;
    structureError = `Expected title "${account.sheet_title}" in E1, found "${sheetMeta.sheet_title}".`;
  } else if (sheetMeta.opening_label !== OPENING_ROW_DESCRIPTION) {
    structureValid = false;
    structureError = `Opening row B6 modified outside app.`;
  } else {
    try {
      const headers = JSON.parse(sheetMeta.headers_json);
      if (!Array.isArray(headers) || headers.length !== LEDGER_HEADERS.length) {
        structureValid = false;
        structureError = 'Row 5 column headers do not match the expected template.';
      }
    } catch {
      structureValid = false;
      structureError = 'Corrupted header metadata.';
    }
  }

  const openingBalance = getLocalMonthOpeningBalance(account, def.index);
  const rawRows = db
    .prepare(`
      SELECT sheet_row, day_key, is_main_row, particulars, mode, voucher_no, receipt, expense
      FROM ledger_rows
      WHERE account_code = ? AND month_tab = ?
      ORDER BY sheet_row ASC
    `)
    .all(account.code, def.tabName) as Array<{
    sheet_row: number;
    day_key: string;
    is_main_row: number;
    particulars: string;
    mode: string;
    voucher_no: string;
    receipt: number | null;
    expense: number | null;
  }>;

  let cumReceipts = 0;
  let cumExpenses = 0;
  let entryCount = 0;

  const rows: LedgerRow[] = rawRows.map((r) => {
    const rec = r.receipt !== null ? roundMoney(r.receipt) : null;
    const exp = r.expense !== null ? roundMoney(r.expense) : null;
    const hasEntry = rec !== null || exp !== null;
    if (rec !== null) cumReceipts = roundMoney(cumReceipts + rec);
    if (exp !== null) cumExpenses = roundMoney(cumExpenses + exp);
    if (hasEntry) entryCount += 1;

    const balance = hasEntry ? roundMoney(openingBalance + cumReceipts - cumExpenses) : null;

    return {
      sheetRow: r.sheet_row,
      dayKey: r.day_key,
      dateFormatted: formatDateSheet(r.day_key),
      dayOfMonth: getDayOfMonth(r.day_key),
      isMainRow: Boolean(r.is_main_row),
      particulars: r.particulars,
      mode: (r.mode || '') as PaymentMode | '',
      voucherNo: r.voucher_no,
      receipt: rec,
      expense: exp,
      balance,
      hasEntry,
    };
  });

  const dateCheck = evaluateDateSafetyCheck(
    def,
    rows.map((r) => r.dayKey)
  );
  if (!dateCheck.ok && structureValid) {
    structureValid = false;
    structureError = `Date safety check failed for ${def.tabName}: ${dateCheck.message} (expected ${def.daysInMonth} distinct valid days, found ${dateCheck.distinctValidDays}).`;
  }

  const totalRowNumber = 7 + rows.length;
  const balanceRowNumber = 8 + rows.length;
  const signatureRowNumber = 11 + rows.length;
  const footerRowNumber = 13 + rows.length;
  const closingBalance = roundMoney(openingBalance + cumReceipts - cumExpenses);

  return {
    account,
    monthTab: def.tabName,
    monthDisplayLabel: def.displayLabel,
    shortLabel: def.shortLabel,
    daysInMonth: def.daysInMonth,
    firstDateISO: def.firstDateISO,
    lastDateISO: def.lastDateISO,
    prevTab: def.prevTab,
    nextTab: def.nextTab,
    dateCheck,
    openingBalance,
    totalReceipts: cumReceipts,
    totalExpenses: cumExpenses,
    closingBalance,
    entryCount,
    rows,
    totalRowNumber,
    balanceRowNumber,
    signatureRowNumber,
    footerRowNumber,
    structureValid,
    structureError,
  };
}

async function readMonthFromGoogleSheets(
  account: AccountConfig,
  def: MonthDefinition
): Promise<MonthLedgerData> {
  const { sheets } = getGoogleClients();
  const spreadsheetId = account.spreadsheet_id!;

  const res = await withRetry(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `'${def.tabName}'!A1:H250`,
      valueRenderOption: 'UNFORMATTED_VALUE',
      dateTimeRenderOption: 'SERIAL_NUMBER',
    })
  );

  const values = res.data.values || [];
  let structureValid = true;
  let structureError: string | undefined;

  const titleE1 = String(values[0]?.[4] ?? '').trim();
  const row5Headers = (values[4] || []).slice(0, 8).map((v) => String(v ?? '').trim());
  const openingB6 = String(values[5]?.[1] ?? '').trim();

  if (titleE1 !== account.sheet_title) {
    structureValid = false;
    structureError = `Expected title "${account.sheet_title}" in E1, found "${titleE1}".`;
  } else if (row5Headers[0] !== 'Date' || row5Headers[7] !== 'DayKey') {
    structureValid = false;
    structureError = 'Row 5 headers have been altered outside MAKAccounts.';
  } else if (openingB6 !== OPENING_ROW_DESCRIPTION) {
    structureValid = false;
    structureError = 'Row 6 opening balance row has been altered outside MAKAccounts.';
  }

  const openingBalance = parseMoneyCell(values[3]?.[1]) ?? 0;

  // Locate TOTAL row starting from row 7 (index 6)
  let totalIdx = -1;
  for (let i = 6; i < values.length; i++) {
    const colA = String(values[i]?.[0] ?? '').trim();
    if (colA === 'TOTAL') {
      totalIdx = i;
      break;
    }
  }

  if (totalIdx === -1) {
    structureValid = false;
    structureError = `TOTAL row not found in ${def.tabName}.`;
    totalIdx = Math.min(values.length, 6 + def.daysInMonth);
  }

  const seenDayKeys = new Set<string>();
  const rows: LedgerRow[] = [];
  let cumReceipts = 0;
  let cumExpenses = 0;
  let entryCount = 0;

  for (let i = 6; i < totalIdx; i++) {
    const rowArr = values[i] || [];
    const sheetRow = i + 1;
    const dayKey = normalizeGoogleDateCell(rowArr[7]);
    const isMainRow = dayKey ? !seenDayKeys.has(dayKey) : false;
    if (dayKey) seenDayKeys.add(dayKey);

    const particulars = String(rowArr[1] ?? '');
    const mode = String(rowArr[2] ?? '') as PaymentMode | '';
    const voucherNo = String(rowArr[3] ?? '');
    const rec = parseMoneyCell(rowArr[4]);
    const exp = parseMoneyCell(rowArr[5]);
    const hasEntry = rec !== null || exp !== null;

    if (rec !== null) cumReceipts = roundMoney(cumReceipts + rec);
    if (exp !== null) cumExpenses = roundMoney(cumExpenses + exp);
    if (hasEntry) entryCount += 1;

    const sheetBalance = parseMoneyCell(rowArr[6]);
    const computedBalance = hasEntry ? roundMoney(openingBalance + cumReceipts - cumExpenses) : null;

    rows.push({
      sheetRow,
      dayKey,
      dateFormatted: dayKey ? formatDateSheet(dayKey) : '',
      dayOfMonth: dayKey ? getDayOfMonth(dayKey) : 0,
      isMainRow,
      particulars,
      mode,
      voucherNo,
      receipt: rec,
      expense: exp,
      balance: sheetBalance ?? computedBalance,
      hasEntry,
    });
  }

  const dateCheck = evaluateDateSafetyCheck(
    def,
    rows.map((r) => r.dayKey)
  );
  if (!dateCheck.ok && structureValid) {
    structureValid = false;
    structureError = `Date safety check failed for ${def.tabName}: ${dateCheck.message}`;
  }

  const sheetTotalReceipts = parseMoneyCell(values[totalIdx]?.[4]) ?? cumReceipts;
  const sheetTotalExpenses = parseMoneyCell(values[totalIdx]?.[5]) ?? cumExpenses;
  const sheetClosing = parseMoneyCell(values[totalIdx]?.[6]) ?? roundMoney(openingBalance + cumReceipts - cumExpenses);

  const totalRowNumber = totalIdx + 1;

  return {
    account,
    monthTab: def.tabName,
    monthDisplayLabel: def.displayLabel,
    shortLabel: def.shortLabel,
    daysInMonth: def.daysInMonth,
    firstDateISO: def.firstDateISO,
    lastDateISO: def.lastDateISO,
    prevTab: def.prevTab,
    nextTab: def.nextTab,
    dateCheck,
    openingBalance,
    totalReceipts: sheetTotalReceipts,
    totalExpenses: sheetTotalExpenses,
    closingBalance: sheetClosing,
    entryCount,
    rows,
    totalRowNumber,
    balanceRowNumber: totalRowNumber + 1,
    signatureRowNumber: totalRowNumber + 4,
    footerRowNumber: totalRowNumber + 6,
    structureValid,
    structureError,
  };
}

// ---------------------------------------------------------------------------
// SUMMARY (Mirrors Summary tab for an account)
// ---------------------------------------------------------------------------
export async function readAccountSummary(accountCode: string): Promise<AccountSummaryData> {
  const account = getAccountByCode(accountCode);
  if (!account) throw new Error(`Account not found: ${accountCode}`);

  const todayISO = new Date().toISOString().slice(0, 10);
  const months: SummaryMonthRow[] = [];
  let totalReceipts = 0;
  let totalExpenses = 0;
  let totalEntries = 0;
  let openingBalanceDec2026 = roundMoney(account.opening_balance);

  for (const def of FY_MONTHS) {
    const ledger = await readMonthLedger(accountCode, def.tabName);
    if (def.index === 0) {
      openingBalanceDec2026 = ledger.openingBalance;
    }
    const netSurplus = roundMoney(ledger.totalReceipts - ledger.totalExpenses);
    const hasStarted = todayISO >= def.firstDateISO;
    const visible = hasStarted || ledger.entryCount > 0 || def.index === 0;

    totalReceipts = roundMoney(totalReceipts + ledger.totalReceipts);
    totalExpenses = roundMoney(totalExpenses + ledger.totalExpenses);
    totalEntries += ledger.entryCount;

    months.push({
      index: def.index + 1,
      monthTab: def.tabName,
      displayLabel: def.displayLabel,
      shortLabel: def.shortLabel,
      opening: ledger.openingBalance,
      receipts: ledger.totalReceipts,
      expenses: ledger.totalExpenses,
      netSurplus,
      closing: ledger.closingBalance,
      entryCount: ledger.entryCount,
      hasStarted,
      visible,
      dateCheckOk: ledger.dateCheck.ok && ledger.structureValid,
    });
  }

  const netSurplus = roundMoney(totalReceipts - totalExpenses);
  const currentBalance = roundMoney(openingBalanceDec2026 + totalReceipts - totalExpenses);

  return {
    account,
    openingBalanceDec2026,
    totalReceipts,
    totalExpenses,
    currentBalance,
    netSurplus,
    months,
    totalEntries,
  };
}

// ---------------------------------------------------------------------------
// ADD ENTRY (Section 5: Structure check -> Lock -> Write / Insert -> Verify -> Rollback)
// ---------------------------------------------------------------------------
export async function addEntry(
  accountCode: string,
  payload: EntryPayload,
  actor: { id: number | null; username: string }
): Promise<{ monthTab: string; sheetRow: number; insertedRow: boolean; ledger: MonthLedgerData }> {
  const { monthDef, receipt, expense } = validateEntryPayload(payload);

  return withAccountLock(accountCode, async () => {
    const account = getAccountByCode(accountCode);
    if (!account) throw new Error(`Account not found: ${accountCode}`);

    // Duplicate voucher check (warn unless overrideDuplicateVoucher with reason)
    const dupCheck = await checkDuplicateVoucher(accountCode, payload.voucherNo);
    if (dupCheck.isDuplicate) {
      if (!payload.overrideDuplicateVoucher || !payload.duplicateReason?.trim()) {
        const err = new Error(
          `Duplicate Receipt / Voucher No. "${payload.voucherNo.trim()}" already exists in ${dupCheck.existingLocation?.monthTab} (row ${dupCheck.existingLocation?.sheetRow}). Provide an override reason to proceed.`
        ) as Error & { code?: string; existingLocation?: unknown };
        err.code = 'DUPLICATE_VOUCHER';
        err.existingLocation = dupCheck.existingLocation;
        throw err;
      }
    }

    // 1. Pre-write structure check
    const beforeLedger = await readMonthLedger(accountCode, monthDef.tabName);
    if (!beforeLedger.structureValid) {
      throw new Error(
        `Write blocked — sheet integrity check failed for ${monthDef.tabName}: ${beforeLedger.structureError}`
      );
    }

    // 2. Locate date block by DayKey
    const blockRows = beforeLedger.rows.filter((r) => r.dayKey === payload.date);
    if (blockRows.length === 0) {
      throw new Error(`Date ${payload.date} not found in ${monthDef.tabName} DayKey column.`);
    }

    const mainRow = blockRows[0];
    const lastBlockRow = blockRows[blockRows.length - 1];
    const useMainRowInPlace = !mainRow.hasEntry;

    let targetSheetRow: number;
    let insertedRow = false;

    if (account.backend_mode === 'google_sheets' && account.spreadsheet_id) {
      const result = await writeEntryToGoogleSheets(
        account,
        monthDef,
        beforeLedger,
        mainRow,
        lastBlockRow,
        useMainRowInPlace,
        {
          dayKey: payload.date,
          particulars: payload.particulars.trim(),
          mode: payload.mode,
          voucherNo: payload.voucherNo.trim(),
          receipt,
          expense,
        }
      );
      targetSheetRow = result.sheetRow;
      insertedRow = result.insertedRow;
    } else {
      const result = writeEntryToLocalLedger(
        account,
        monthDef,
        mainRow,
        lastBlockRow,
        useMainRowInPlace,
        {
          dayKey: payload.date,
          particulars: payload.particulars.trim(),
          mode: payload.mode,
          voucherNo: payload.voucherNo.trim(),
          receipt,
          expense,
        }
      );
      targetSheetRow = result.sheetRow;
      insertedRow = result.insertedRow;
    }

    // 3. Post-write verification
    const afterLedger = await readMonthLedger(accountCode, monthDef.tabName);
    const expectedClosing = roundMoney(
      afterLedger.openingBalance + afterLedger.totalReceipts - afterLedger.totalExpenses
    );
    const closingMatches = Math.abs(afterLedger.closingBalance - expectedClosing) < 0.01;

    if (!afterLedger.dateCheck.ok || !afterLedger.structureValid || !closingMatches) {
      // Rollback!
      if (account.backend_mode === 'google_sheets' && account.spreadsheet_id) {
        await rollbackGoogleSheetAdd(account, monthDef, targetSheetRow, insertedRow);
      } else {
        rollbackLocalAdd(account.code, monthDef.tabName, targetSheetRow, insertedRow);
      }
      throw new Error(
        `Post-write verification failed and changes were rolled back (dateCheck=${afterLedger.dateCheck.ok}, balanceOk=${closingMatches}).`
      );
    }

    // 4. Write audit log
    writeAuditLog({
      account: accountCode,
      monthTab: monthDef.tabName,
      sheetRow: targetSheetRow,
      action: 'add',
      before: null,
      after: {
        date: payload.date,
        particulars: payload.particulars.trim(),
        mode: payload.mode,
        voucherNo: payload.voucherNo.trim(),
        receipt,
        expense,
        insertedRow,
      },
      userId: actor.id,
      username: actor.username,
      reason: payload.duplicateReason?.trim() || null,
    });

    return {
      monthTab: monthDef.tabName,
      sheetRow: targetSheetRow,
      insertedRow,
      ledger: afterLedger,
    };
  });
}

function writeEntryToLocalLedger(
  account: AccountConfig,
  _monthDef: MonthDefinition,
  mainRow: LedgerRow,
  lastBlockRow: LedgerRow,
  useMainRowInPlace: boolean,
  entry: {
    dayKey: string;
    particulars: string;
    mode: PaymentMode;
    voucherNo: string;
    receipt: number | null;
    expense: number | null;
  }
): { sheetRow: number; insertedRow: boolean } {
  const db = getDb();

  if (useMainRowInPlace) {
    db.prepare(`
      UPDATE ledger_rows
      SET particulars = ?, mode = ?, voucher_no = ?, receipt = ?, expense = ?, updated_at = datetime('now')
      WHERE account_code = ? AND month_tab = ? AND sheet_row = ?
    `).run(
      entry.particulars,
      entry.mode,
      entry.voucherNo,
      entry.receipt,
      entry.expense,
      account.code,
      _monthDef.tabName,
      mainRow.sheetRow
    );
    return { sheetRow: mainRow.sheetRow, insertedRow: false };
  }

  // Insert directly below last row of that date's block
  const newSheetRow = lastBlockRow.sheetRow + 1;
  const tx = db.transaction(() => {
    // Shift subsequent rows down safely using temporary negative offset to preserve UNIQUE constraint
    db.prepare(`
      UPDATE ledger_rows
      SET sheet_row = -(sheet_row + 1)
      WHERE account_code = ? AND month_tab = ? AND sheet_row >= ?
    `).run(account.code, _monthDef.tabName, newSheetRow);

    db.prepare(`
      UPDATE ledger_rows
      SET sheet_row = -sheet_row
      WHERE account_code = ? AND month_tab = ? AND sheet_row < 0
    `).run(account.code, _monthDef.tabName);

    db.prepare(`
      INSERT INTO ledger_rows (account_code, month_tab, sheet_row, day_key, is_main_row, particulars, mode, voucher_no, receipt, expense)
      VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
    `).run(
      account.code,
      _monthDef.tabName,
      newSheetRow,
      entry.dayKey,
      entry.particulars,
      entry.mode,
      entry.voucherNo,
      entry.receipt,
      entry.expense
    );
  });

  tx();
  return { sheetRow: newSheetRow, insertedRow: true };
}

function rollbackLocalAdd(
  accountCode: string,
  monthTab: string,
  sheetRow: number,
  insertedRow: boolean
): void {
  const db = getDb();
  const tx = db.transaction(() => {
    if (insertedRow) {
      db.prepare('DELETE FROM ledger_rows WHERE account_code = ? AND month_tab = ? AND sheet_row = ?').run(
        accountCode,
        monthTab,
        sheetRow
      );
      db.prepare(`
        UPDATE ledger_rows
        SET sheet_row = -(sheet_row - 1)
        WHERE account_code = ? AND month_tab = ? AND sheet_row > ?
      `).run(accountCode, monthTab, sheetRow);
      db.prepare(`
        UPDATE ledger_rows
        SET sheet_row = -sheet_row
        WHERE account_code = ? AND month_tab = ? AND sheet_row < 0
      `).run(accountCode, monthTab);
    } else {
      db.prepare(`
        UPDATE ledger_rows
        SET particulars = '', mode = '', voucher_no = '', receipt = NULL, expense = NULL
        WHERE account_code = ? AND month_tab = ? AND sheet_row = ?
      `).run(accountCode, monthTab, sheetRow);
    }
  });
  tx();
}

async function getGoogleSheetTabId(
  sheets: sheets_v4.Sheets,
  spreadsheetId: string,
  tabName: string
): Promise<number> {
  const meta = await withRetry(() =>
    sheets.spreadsheets.get({
      spreadsheetId,
      fields: 'sheets.properties(sheetId,title)',
    })
  );
  const found = meta.data.sheets?.find((s) => s.properties?.title === tabName);
  if (found?.properties?.sheetId === undefined || found.properties.sheetId === null) {
    throw new Error(`Worksheet "${tabName}" not found in spreadsheet.`);
  }
  return found.properties.sheetId;
}

async function writeEntryToGoogleSheets(
  account: AccountConfig,
  monthDef: MonthDefinition,
  beforeLedger: MonthLedgerData,
  mainRow: LedgerRow,
  lastBlockRow: LedgerRow,
  useMainRowInPlace: boolean,
  entry: {
    dayKey: string;
    particulars: string;
    mode: PaymentMode;
    voucherNo: string;
    receipt: number | null;
    expense: number | null;
  }
): Promise<{ sheetRow: number; insertedRow: boolean }> {
  const { sheets } = getGoogleClients();
  const spreadsheetId = account.spreadsheet_id!;
  const sheetId = await getGoogleSheetTabId(sheets, spreadsheetId, monthDef.tabName);

  const bToFValues: sheets_v4.Schema$CellData[] = [
    { userEnteredValue: { stringValue: entry.particulars } },
    { userEnteredValue: { stringValue: entry.mode } },
    { userEnteredValue: { stringValue: entry.voucherNo } },
    entry.receipt !== null ? { userEnteredValue: { numberValue: entry.receipt } } : { userEnteredValue: { stringValue: '' } },
    entry.expense !== null ? { userEnteredValue: { numberValue: entry.expense } } : { userEnteredValue: { stringValue: '' } },
  ];

  if (useMainRowInPlace) {
    await withRetry(() =>
      sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [
            {
              updateCells: {
                start: { sheetId, rowIndex: mainRow.sheetRow - 1, columnIndex: 1 },
                fields: 'userEnteredValue',
                rows: [{ values: bToFValues }],
              },
            },
          ],
        },
      })
    );
    return { sheetRow: mainRow.sheetRow, insertedRow: false };
  }

  // Insert row directly below lastBlockRow
  const insertRowIndex0 = lastBlockRow.sheetRow; // 0-based index right after lastBlockRow (1-based = lastBlockRow.sheetRow + 1)
  const newSheetRow1 = lastBlockRow.sheetRow + 1;
  const [y, m, d] = entry.dayKey.split('-').map(Number);
  const newLastDataRow = beforeLedger.totalRowNumber; // TOTAL row shifts down by 1 -> old totalRowNumber becomes last data row
  const newTotalRow = beforeLedger.totalRowNumber + 1;

  const requests: sheets_v4.Schema$Request[] = [
    {
      insertDimension: {
        range: {
          sheetId,
          dimension: 'ROWS',
          startIndex: insertRowIndex0,
          endIndex: insertRowIndex0 + 1,
        },
        inheritFromBefore: true,
      },
    },
    // Copy formats, validations, and formulas from row above
    {
      copyPaste: {
        source: {
          sheetId,
          startRowIndex: insertRowIndex0 - 1,
          endRowIndex: insertRowIndex0,
          startColumnIndex: 0,
          endColumnIndex: 8,
        },
        destination: {
          sheetId,
          startRowIndex: insertRowIndex0,
          endRowIndex: insertRowIndex0 + 1,
          startColumnIndex: 0,
          endColumnIndex: 8,
        },
        pasteType: 'PASTE_NORMAL',
      },
    },
    // Write DayKey (H), Date formula (A), Balance formula (G), and B:F entry values
    {
      updateCells: {
        start: { sheetId, rowIndex: insertRowIndex0, columnIndex: 0 },
        fields: 'userEnteredValue',
        rows: [
          {
            values: [
              { userEnteredValue: { formulaValue: `=H${newSheetRow1}` } },
              ...bToFValues,
              { userEnteredValue: { formulaValue: buildRowBalanceFormula(newSheetRow1) } },
              { userEnteredValue: { formulaValue: `=DATE(${y},${m},${d})` } },
            ],
          },
        ],
      },
    },
    // Ensure B2 date check and TOTAL SUM ranges always include the last data row even on last day of month
    {
      updateCells: {
        start: { sheetId, rowIndex: 1, columnIndex: 1 },
        fields: 'userEnteredValue',
        rows: [
          {
            values: [{ userEnteredValue: { formulaValue: buildDateCheckFormula(monthDef, newLastDataRow) } }],
          },
        ],
      },
    },
    {
      updateCells: {
        start: { sheetId, rowIndex: newTotalRow - 1, columnIndex: 4 },
        fields: 'userEnteredValue',
        rows: [
          {
            values: [
              { userEnteredValue: { formulaValue: `=SUM(E7:E${newLastDataRow})` } },
              { userEnteredValue: { formulaValue: `=SUM(F7:F${newLastDataRow})` } },
              { userEnteredValue: { formulaValue: `=B4+E${newTotalRow}-F${newTotalRow}` } },
            ],
          },
        ],
      },
    },
  ];

  await withRetry(() =>
    sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests },
    })
  );

  return { sheetRow: newSheetRow1, insertedRow: true };
}

async function rollbackGoogleSheetAdd(
  account: AccountConfig,
  monthDef: MonthDefinition,
  sheetRow: number,
  insertedRow: boolean
): Promise<void> {
  const { sheets } = getGoogleClients();
  const spreadsheetId = account.spreadsheet_id!;
  const sheetId = await getGoogleSheetTabId(sheets, spreadsheetId, monthDef.tabName);

  if (insertedRow) {
    await withRetry(() =>
      sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [
            {
              deleteDimension: {
                range: {
                  sheetId,
                  dimension: 'ROWS',
                  startIndex: sheetRow - 1,
                  endIndex: sheetRow,
                },
              },
            },
          ],
        },
      })
    );
  } else {
    await withRetry(() =>
      sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [
            {
              updateCells: {
                start: { sheetId, rowIndex: sheetRow - 1, columnIndex: 1 },
                fields: 'userEnteredValue',
                rows: [
                  {
                    values: Array.from({ length: 5 }, () => ({ userEnteredValue: { stringValue: '' } })),
                  },
                ],
              },
            },
          ],
        },
      })
    );
  }
}

// ---------------------------------------------------------------------------
// EDIT ENTRY (Section 5: Same date -> update B:F in place; Date changed -> delete + add)
// ---------------------------------------------------------------------------
export async function editEntry(
  accountCode: string,
  monthTab: string,
  sheetRow: number,
  payload: UpdateEntryPayload,
  actor: { id: number | null; username: string }
): Promise<{ monthTab: string; sheetRow: number; ledger: MonthLedgerData }> {
  if (!payload.reason || !payload.reason.trim()) {
    throw new Error('A reason is required when editing an entry.');
  }
  const { monthDef: newMonthDef, receipt, expense } = validateEntryPayload(payload);

  return withAccountLock(accountCode, async () => {
    const account = getAccountByCode(accountCode);
    if (!account) throw new Error(`Account not found: ${accountCode}`);

    const currentLedger = await readMonthLedger(accountCode, monthTab);
    if (!currentLedger.structureValid) {
      throw new Error(`Write blocked — sheet integrity check failed: ${currentLedger.structureError}`);
    }

    const existingRow = currentLedger.rows.find((r) => r.sheetRow === sheetRow);
    if (!existingRow || !existingRow.hasEntry) {
      throw new Error(`No editable entry found at ${monthTab} row ${sheetRow}.`);
    }

    // Duplicate voucher check excluding this row
    const dupCheck = await checkDuplicateVoucher(accountCode, payload.voucherNo, {
      monthTab,
      sheetRow,
    });
    if (dupCheck.isDuplicate) {
      if (!payload.overrideDuplicateVoucher || !payload.duplicateReason?.trim()) {
        const err = new Error(
          `Duplicate Receipt / Voucher No. "${payload.voucherNo.trim()}" already exists in ${dupCheck.existingLocation?.monthTab} (row ${dupCheck.existingLocation?.sheetRow}).`
        ) as Error & { code?: string; existingLocation?: unknown };
        err.code = 'DUPLICATE_VOUCHER';
        err.existingLocation = dupCheck.existingLocation;
        throw err;
      }
    }

    const beforeSnapshot = {
      date: existingRow.dayKey,
      particulars: existingRow.particulars,
      mode: existingRow.mode,
      voucherNo: existingRow.voucherNo,
      receipt: existingRow.receipt,
      expense: existingRow.expense,
    };

    // Case A: Date unchanged -> update B:F of the same row
    if (existingRow.dayKey === payload.date) {
      if (account.backend_mode === 'google_sheets' && account.spreadsheet_id) {
        const { sheets } = getGoogleClients();
        const sheetId = await getGoogleSheetTabId(sheets, account.spreadsheet_id, monthTab);
        await withRetry(() =>
          sheets.spreadsheets.batchUpdate({
            spreadsheetId: account.spreadsheet_id!,
            requestBody: {
              requests: [
                {
                  updateCells: {
                    start: { sheetId, rowIndex: sheetRow - 1, columnIndex: 1 },
                    fields: 'userEnteredValue',
                    rows: [
                      {
                        values: [
                          { userEnteredValue: { stringValue: payload.particulars.trim() } },
                          { userEnteredValue: { stringValue: payload.mode } },
                          { userEnteredValue: { stringValue: payload.voucherNo.trim() } },
                          receipt !== null ? { userEnteredValue: { numberValue: receipt } } : { userEnteredValue: { stringValue: '' } },
                          expense !== null ? { userEnteredValue: { numberValue: expense } } : { userEnteredValue: { stringValue: '' } },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          })
        );
      } else {
        const db = getDb();
        db.prepare(`
          UPDATE ledger_rows
          SET particulars = ?, mode = ?, voucher_no = ?, receipt = ?, expense = ?, updated_at = datetime('now')
          WHERE account_code = ? AND month_tab = ? AND sheet_row = ?
        `).run(
          payload.particulars.trim(),
          payload.mode,
          payload.voucherNo.trim(),
          receipt,
          expense,
          accountCode,
          monthTab,
          sheetRow
        );
      }

      const afterLedger = await readMonthLedger(accountCode, monthTab);
      if (!afterLedger.dateCheck.ok || !afterLedger.structureValid) {
        throw new Error('Post-edit verification failed.');
      }

      writeAuditLog({
        account: accountCode,
        monthTab,
        sheetRow,
        action: 'edit',
        before: beforeSnapshot,
        after: {
          date: payload.date,
          particulars: payload.particulars.trim(),
          mode: payload.mode,
          voucherNo: payload.voucherNo.trim(),
          receipt,
          expense,
        },
        userId: actor.id,
        username: actor.username,
        reason: payload.reason.trim(),
      });

      return { monthTab, sheetRow, ledger: afterLedger };
    }

    // Case B: Date changed -> delete old row + add to new date (Section 5)
    const oldMonthDef = getMonthDefByTab(monthTab)!;
    await performDeleteInternal(account, oldMonthDef, currentLedger, existingRow);

    const targetMonthLedger = await readMonthLedger(accountCode, newMonthDef.tabName);
    if (!targetMonthLedger.structureValid) {
      throw new Error(`Target month ${newMonthDef.tabName} failed structure check: ${targetMonthLedger.structureError}`);
    }
    const blockRows = targetMonthLedger.rows.filter((r) => r.dayKey === payload.date);
    const mainRow = blockRows[0];
    const lastBlockRow = blockRows[blockRows.length - 1];
    const useMain = !mainRow.hasEntry;

    let newSheetRow: number;
    if (account.backend_mode === 'google_sheets' && account.spreadsheet_id) {
      const res = await writeEntryToGoogleSheets(
        account,
        newMonthDef,
        targetMonthLedger,
        mainRow,
        lastBlockRow,
        useMain,
        {
          dayKey: payload.date,
          particulars: payload.particulars.trim(),
          mode: payload.mode,
          voucherNo: payload.voucherNo.trim(),
          receipt,
          expense,
        }
      );
      newSheetRow = res.sheetRow;
    } else {
      const res = writeEntryToLocalLedger(account, newMonthDef, mainRow, lastBlockRow, useMain, {
        dayKey: payload.date,
        particulars: payload.particulars.trim(),
        mode: payload.mode,
        voucherNo: payload.voucherNo.trim(),
        receipt,
        expense,
      });
      newSheetRow = res.sheetRow;
    }

    const afterLedger = await readMonthLedger(accountCode, newMonthDef.tabName);
    writeAuditLog({
      account: accountCode,
      monthTab: newMonthDef.tabName,
      sheetRow: newSheetRow,
      action: 'edit',
      before: { ...beforeSnapshot, previousMonthTab: monthTab, previousSheetRow: sheetRow },
      after: {
        date: payload.date,
        particulars: payload.particulars.trim(),
        mode: payload.mode,
        voucherNo: payload.voucherNo.trim(),
        receipt,
        expense,
        movedDate: true,
      },
      userId: actor.id,
      username: actor.username,
      reason: payload.reason.trim(),
    });

    return { monthTab: newMonthDef.tabName, sheetRow: newSheetRow, ledger: afterLedger };
  });
}

// ---------------------------------------------------------------------------
// DELETE ENTRY (Section 5: Clear B:F on main row; delete row if extra row; never delete main or opening)
// ---------------------------------------------------------------------------
export async function deleteEntry(
  accountCode: string,
  monthTab: string,
  sheetRow: number,
  reason: string,
  actor: { id: number | null; username: string }
): Promise<{ deletedRowCompletely: boolean; ledger: MonthLedgerData }> {
  if (!reason || !reason.trim()) {
    throw new Error('A reason is required when deleting an entry.');
  }
  if (sheetRow <= 6) {
    throw new Error('Cannot delete the opening row or header rows.');
  }

  return withAccountLock(accountCode, async () => {
    const account = getAccountByCode(accountCode);
    if (!account) throw new Error(`Account not found: ${accountCode}`);
    const monthDef = getMonthDefByTab(monthTab);
    if (!monthDef) throw new Error(`Invalid month tab: ${monthTab}`);

    const currentLedger = await readMonthLedger(accountCode, monthTab);
    if (!currentLedger.structureValid) {
      throw new Error(`Delete blocked — sheet integrity check failed: ${currentLedger.structureError}`);
    }

    const targetRow = currentLedger.rows.find((r) => r.sheetRow === sheetRow);
    if (!targetRow || !targetRow.hasEntry) {
      throw new Error(`No entry found at ${monthTab} row ${sheetRow}.`);
    }

    const beforeSnapshot = {
      date: targetRow.dayKey,
      particulars: targetRow.particulars,
      mode: targetRow.mode,
      voucherNo: targetRow.voucherNo,
      receipt: targetRow.receipt,
      expense: targetRow.expense,
      isMainRow: targetRow.isMainRow,
    };

    const deletedRowCompletely = await performDeleteInternal(account, monthDef, currentLedger, targetRow);

    const afterLedger = await readMonthLedger(accountCode, monthTab);
    if (!afterLedger.dateCheck.ok || !afterLedger.structureValid) {
      throw new Error('Post-delete verification failed.');
    }

    writeAuditLog({
      account: accountCode,
      monthTab,
      sheetRow,
      action: 'delete',
      before: beforeSnapshot,
      after: { deletedRowCompletely },
      userId: actor.id,
      username: actor.username,
      reason: reason.trim(),
    });

    return { deletedRowCompletely, ledger: afterLedger };
  });
}

async function performDeleteInternal(
  account: AccountConfig,
  monthDef: MonthDefinition,
  ledger: MonthLedgerData,
  targetRow: LedgerRow
): Promise<boolean> {
  // Check how many rows exist for this dayKey
  const sameDayRows = ledger.rows.filter((r) => r.dayKey === targetRow.dayKey);

  // If this is the main row and there are extra rows below it, promote the next extra row into the main row
  // OR if it is the main row with no extra rows, simply clear B:F (never delete a date's main row!)
  if (targetRow.isMainRow) {
    if (sameDayRows.length > 1) {
      const nextExtra = sameDayRows[1];
      if (account.backend_mode === 'google_sheets' && account.spreadsheet_id) {
        const { sheets } = getGoogleClients();
        const sheetId = await getGoogleSheetTabId(sheets, account.spreadsheet_id, monthDef.tabName);
        await withRetry(() =>
          sheets.spreadsheets.batchUpdate({
            spreadsheetId: account.spreadsheet_id!,
            requestBody: {
              requests: [
                {
                  updateCells: {
                    start: { sheetId, rowIndex: targetRow.sheetRow - 1, columnIndex: 1 },
                    fields: 'userEnteredValue',
                    rows: [
                      {
                        values: [
                          { userEnteredValue: { stringValue: nextExtra.particulars } },
                          { userEnteredValue: { stringValue: nextExtra.mode } },
                          { userEnteredValue: { stringValue: nextExtra.voucherNo } },
                          nextExtra.receipt !== null ? { userEnteredValue: { numberValue: nextExtra.receipt } } : { userEnteredValue: { stringValue: '' } },
                          nextExtra.expense !== null ? { userEnteredValue: { numberValue: nextExtra.expense } } : { userEnteredValue: { stringValue: '' } },
                        ],
                      },
                    ],
                  },
                },
                {
                  deleteDimension: {
                    range: {
                      sheetId,
                      dimension: 'ROWS',
                      startIndex: nextExtra.sheetRow - 1,
                      endIndex: nextExtra.sheetRow,
                    },
                  },
                },
              ],
            },
          })
        );
      } else {
        const db = getDb();
        const tx = db.transaction(() => {
          db.prepare(`
            UPDATE ledger_rows
            SET particulars = ?, mode = ?, voucher_no = ?, receipt = ?, expense = ?, updated_at = datetime('now')
            WHERE account_code = ? AND month_tab = ? AND sheet_row = ?
          `).run(
            nextExtra.particulars,
            nextExtra.mode,
            nextExtra.voucherNo,
            nextExtra.receipt,
            nextExtra.expense,
            account.code,
            monthDef.tabName,
            targetRow.sheetRow
          );
          db.prepare('DELETE FROM ledger_rows WHERE account_code = ? AND month_tab = ? AND sheet_row = ?').run(
            account.code,
            monthDef.tabName,
            nextExtra.sheetRow
          );
          db.prepare(`
            UPDATE ledger_rows
            SET sheet_row = -(sheet_row - 1)
            WHERE account_code = ? AND month_tab = ? AND sheet_row > ?
          `).run(account.code, monthDef.tabName, nextExtra.sheetRow);
          db.prepare(`
            UPDATE ledger_rows
            SET sheet_row = -sheet_row
            WHERE account_code = ? AND month_tab = ? AND sheet_row < 0
          `).run(account.code, monthDef.tabName);
        });
        tx();
      }
      return true;
    }

    // Main row with no extra rows: clear B:F only, keep row intact
    if (account.backend_mode === 'google_sheets' && account.spreadsheet_id) {
      const { sheets } = getGoogleClients();
      const sheetId = await getGoogleSheetTabId(sheets, account.spreadsheet_id, monthDef.tabName);
      await withRetry(() =>
        sheets.spreadsheets.batchUpdate({
          spreadsheetId: account.spreadsheet_id!,
          requestBody: {
            requests: [
              {
                updateCells: {
                  start: { sheetId, rowIndex: targetRow.sheetRow - 1, columnIndex: 1 },
                  fields: 'userEnteredValue',
                  rows: [
                    {
                      values: Array.from({ length: 5 }, () => ({ userEnteredValue: { stringValue: '' } })),
                    },
                  ],
                },
              },
            ],
          },
        })
      );
    } else {
      const db = getDb();
      db.prepare(`
        UPDATE ledger_rows
        SET particulars = '', mode = '', voucher_no = '', receipt = NULL, expense = NULL, updated_at = datetime('now')
        WHERE account_code = ? AND month_tab = ? AND sheet_row = ?
      `).run(account.code, monthDef.tabName, targetRow.sheetRow);
    }
    return false;
  }

  // Extra inserted row: delete the row entirely
  if (account.backend_mode === 'google_sheets' && account.spreadsheet_id) {
    const { sheets } = getGoogleClients();
    const sheetId = await getGoogleSheetTabId(sheets, account.spreadsheet_id, monthDef.tabName);
    await withRetry(() =>
      sheets.spreadsheets.batchUpdate({
        spreadsheetId: account.spreadsheet_id!,
        requestBody: {
          requests: [
            {
              deleteDimension: {
                range: {
                  sheetId,
                  dimension: 'ROWS',
                  startIndex: targetRow.sheetRow - 1,
                  endIndex: targetRow.sheetRow,
                },
              },
            },
          ],
        },
      })
    );
  } else {
    rollbackLocalAdd(account.code, monthDef.tabName, targetRow.sheetRow, true);
  }
  return true;
}

// ---------------------------------------------------------------------------
// SET OPENING BALANCE (One-time Dec-2026 B4 configuration)
// ---------------------------------------------------------------------------
export async function setOpeningBalance(
  accountCode: string,
  amount: number,
  actor: { id: number | null; username: string },
  forceUnlock = false
): Promise<AccountConfig> {
  if (!Number.isFinite(amount)) {
    throw new Error('Opening balance must be a valid number.');
  }
  const rounded = roundMoney(amount);

  return withAccountLock(accountCode, async () => {
    const account = getAccountByCode(accountCode);
    if (!account) throw new Error(`Account not found: ${accountCode}`);
    if (account.opening_balance_locked && !forceUnlock) {
      throw new Error(
        `Opening balance for ${account.display_name} has already been set and locked. Use explicit override only if correcting an initial setup mistake.`
      );
    }

    const beforeVal = account.opening_balance;

    if (account.backend_mode === 'google_sheets' && account.spreadsheet_id) {
      const { sheets } = getGoogleClients();
      await withRetry(() =>
        sheets.spreadsheets.values.update({
          spreadsheetId: account.spreadsheet_id!,
          range: `'Dec-2026'!B4`,
          valueInputOption: 'USER_ENTERED',
          requestBody: { values: [[rounded]] },
        })
      );
    }

    const db = getDb();
    db.prepare(`
      UPDATE accounts
      SET opening_balance = ?, opening_balance_locked = 1, updated_at = datetime('now')
      WHERE code = ?
    `).run(rounded, accountCode);

    writeAuditLog({
      account: accountCode,
      monthTab: 'Dec-2026',
      sheetRow: 4,
      action: 'opening_balance',
      before: { opening_balance: beforeVal, locked: account.opening_balance_locked },
      after: { opening_balance: rounded, locked: true },
      userId: actor.id,
      username: actor.username,
      reason: forceUnlock ? 'Admin corrected opening balance' : 'Initial Dec-2026 opening balance configured',
    });

    return getAccountByCode(accountCode)!;
  });
}

// ---------------------------------------------------------------------------
// PROVISION / REPROVISION SPREADSHEET (Google Sheets native or Local Ledger)
// ---------------------------------------------------------------------------
export async function provisionAccountSheet(
  accountCode: string,
  actor: { id: number | null; username: string },
  options?: { resetLocalData?: boolean }
): Promise<{
  account: AccountConfig;
  mode: 'google_sheets' | 'local_ledger';
  spreadsheetId: string | null;
  spreadsheetUrl: string | null;
  tabsCreated: number;
}> {
  return withAccountLock(accountCode, async () => {
    const account = getAccountByCode(accountCode);
    if (!account) throw new Error(`Account not found: ${accountCode}`);

    const db = getDb();
    const googleReady = isGoogleServiceAccountConfigured();

    if (googleReady) {
      const { sheets, drive, serviceAccountEmail } = getGoogleClients();
      const adminEmail = process.env.GOOGLE_ADMIN_EMAIL?.trim();
      const viewerEmails = (process.env.GOOGLE_VIEWER_EMAILS || '')
        .split(',')
        .map((e) => e.trim())
        .filter(Boolean);

      const editorEmails = [serviceAccountEmail, ...(adminEmail ? [adminEmail] : [])];

      // Create brand-new native spreadsheet with all 14 tabs
      const createRes = await withRetry(() =>
        sheets.spreadsheets.create({
          requestBody: buildSpreadsheetCreateRequest(account),
        })
      );
      const spreadsheetId = createRes.data.spreadsheetId!;
      const spreadsheetUrl =
        createRes.data.spreadsheetUrl || `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;

      // Apply all layout, formulas, formatting, validations, protections in batched calls
      const allRequests = buildProvisionBatchRequests(account, editorEmails);
      // Chunk requests into groups of 200 to stay well within Google Sheets API limits
      for (let i = 0; i < allRequests.length; i += 200) {
        const chunk = allRequests.slice(i, i + 200);
        await withRetry(() =>
          sheets.spreadsheets.batchUpdate({
            spreadsheetId,
            requestBody: { requests: chunk },
          })
        );
      }

      // Grant Drive permissions: admin = writer, committee viewers = reader
      if (adminEmail) {
        await withRetry(() =>
          drive.permissions.create({
            fileId: spreadsheetId,
            sendNotificationEmail: false,
            requestBody: { type: 'user', role: 'writer', emailAddress: adminEmail },
          })
        );
      }
      for (const viewer of viewerEmails) {
        await withRetry(() =>
          drive.permissions.create({
            fileId: spreadsheetId,
            sendNotificationEmail: false,
            requestBody: { type: 'user', role: 'reader', emailAddress: viewer },
          })
        );
      }

      db.prepare(`
        UPDATE accounts
        SET spreadsheet_id = ?, spreadsheet_url = ?, updated_at = datetime('now')
        WHERE code = ?
      `).run(spreadsheetId, spreadsheetUrl, accountCode);

      writeAuditLog({
        account: accountCode,
        monthTab: 'Summary',
        sheetRow: 0,
        action: account.spreadsheet_id ? 'reprovision' : 'provision',
        before: { spreadsheet_id: account.spreadsheet_id },
        after: { spreadsheet_id: spreadsheetId, spreadsheet_url: spreadsheetUrl, tabs: 14 },
        userId: actor.id,
        username: actor.username,
        reason: 'Provisioned native 14-tab Google Spreadsheet',
      });

      return {
        account: getAccountByCode(accountCode)!,
        mode: 'google_sheets',
        spreadsheetId,
        spreadsheetUrl,
        tabsCreated: 14,
      };
    }

    // Local SQLite Sheet Engine Provision / Reprovision
    ensureLocalSheetsInitialized(db, account.code, account.sheet_title, Boolean(options?.resetLocalData));
    // Also repair any corrupted flag on reprovision
    db.prepare(`
      UPDATE ledger_sheets
      SET sheet_title = ?, opening_label = ?, structure_corrupted = 0, corruption_reason = NULL, updated_at = datetime('now')
      WHERE account_code = ?
    `).run(account.sheet_title, OPENING_ROW_DESCRIPTION, account.code);

    writeAuditLog({
      account: accountCode,
      monthTab: 'Summary',
      sheetRow: 0,
      action: 'reprovision',
      before: null,
      after: { mode: 'local_ledger', resetLocalData: Boolean(options?.resetLocalData), tabs: 14 },
      userId: actor.id,
      username: actor.username,
      reason: options?.resetLocalData
        ? 'Reprovisioned local 14-tab ledger template (fresh reset)'
        : 'Verified & repaired 14-tab local ledger structure',
    });

    return {
      account: getAccountByCode(accountCode)!,
      mode: 'local_ledger',
      spreadsheetId: account.spreadsheet_id,
      spreadsheetUrl: account.spreadsheet_url,
      tabsCreated: 14,
    };
  });
}

// ---------------------------------------------------------------------------
// HEALTH CHECK (Date checks + Balance carry-forward across all 13 months)
// ---------------------------------------------------------------------------
export async function runAccountHealthCheck(accountCode: string): Promise<AccountHealthCheckResult> {
  const account = getAccountByCode(accountCode);
  if (!account) throw new Error(`Account not found: ${accountCode}`);

  const months: MonthHealthResult[] = [];
  let expectedOpening = roundMoney(account.opening_balance);
  let overallOk = true;

  for (const def of FY_MONTHS) {
    const ledger = await readMonthLedger(accountCode, def.tabName);
    const carryForwardOk =
      def.index === 0
        ? Math.abs(ledger.openingBalance - expectedOpening) < 0.01
        : Math.abs(ledger.openingBalance - expectedOpening) < 0.01;

    const expectedClosing = roundMoney(
      ledger.openingBalance + ledger.totalReceipts - ledger.totalExpenses
    );
    const balanceMathOk = Math.abs(ledger.closingBalance - expectedClosing) < 0.01;
    const structureOk = ledger.structureValid;

    if (!ledger.dateCheck.ok || !structureOk || !carryForwardOk || !balanceMathOk) {
      overallOk = false;
    }

    months.push({
      monthTab: def.tabName,
      expectedDays: def.daysInMonth,
      dateCheck: ledger.dateCheck,
      structureOk,
      structureError: ledger.structureError,
      openingBalance: ledger.openingBalance,
      expectedOpeningBalance: expectedOpening,
      carryForwardOk,
      totalReceipts: ledger.totalReceipts,
      totalExpenses: ledger.totalExpenses,
      closingBalance: ledger.closingBalance,
      balanceMathOk,
      rowCount: ledger.rows.length,
    });

    expectedOpening = ledger.closingBalance;
  }

  return {
    accountCode: account.code,
    displayName: account.display_name,
    backendMode: account.backend_mode,
    overallOk,
    checkedAt: new Date().toISOString(),
    months,
  };
}
