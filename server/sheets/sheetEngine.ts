import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { google, type sheets_v4, type drive_v3 } from 'googleapis';
import {
  LEDGER_HEADERS,
  OPENING_ROW_DESCRIPTION,
  PAYMENT_MODES,
  formatDateSheet,
  getActiveFyConfig,
  getDayOfMonth,
  getMonthDefByTab,
  getMonthDefForDate,
  getTodayISOInIST,
  roundMoney,
  type FinancialYearConfig,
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
  dbBatch,
  dbExecute,
  dbQueryAll,
  dbQueryOne,
  ensureLocalSheetsInitialized,
  getDb,
  isGoogleServiceAccountConfigured,
  parseGoogleServiceAccountCredentials,
} from '../db.ts';
import { store, useGoogleSystemStore } from '../store.ts';
import {
  SUMMARY_SHEET_ID,
  buildDateCheckFormula,
  buildProvisionBatchRequests,
  buildRowBalanceFormula,
  buildSpreadsheetCreateRequest,
  getMonthSheetId,
} from './templateBuilder.ts';

// ---------------------------------------------------------------------------
// Per-account sequential write lock
// ---------------------------------------------------------------------------
const inProcessLocks = new Map<string, Promise<void>>();
const LOCK_TTL_MS = 45_000;
const LOCK_WAIT_TIMEOUT_MS = 25_000;

async function withInProcessLock<T>(accountCode: string, fn: () => Promise<T>): Promise<T> {
  const prev = inProcessLocks.get(accountCode) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  inProcessLocks.set(accountCode, chained);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (inProcessLocks.get(accountCode) === chained) {
      inProcessLocks.delete(accountCode);
    }
  }
}

// ---------------------------------------------------------------------------
// 60-second Google Sheets year-snapshot cache + in-flight deduplication
// Reduces committee-wide reads to ~1 batchGet/min per account (well under 60/min)
// while invalidating immediately on every ledger write.
// ---------------------------------------------------------------------------
const LEDGER_CACHE_TTL_MS = 60_000;
const accountYearCache = new Map<string, { months: MonthLedgerData[]; expiresAt: number }>();
const accountYearInFlight = new Map<string, Promise<MonthLedgerData[]>>();

export function invalidateAccountLedgerCache(accountCode?: string): void {
  if (!accountCode) {
    accountYearCache.clear();
    return;
  }
  const prefix = `${accountCode.toUpperCase()}:`;
  for (const key of accountYearCache.keys()) {
    if (key.startsWith(prefix)) {
      accountYearCache.delete(key);
    }
  }
}

export async function withAccountLock<T>(accountCode: string, fn: () => Promise<T>): Promise<T> {
  return withInProcessLock(accountCode, async () => {
    // When using SQLite/Turso, also acquire the distributed write_locks row
    if (useGoogleSystemStore()) {
      try {
        return await fn();
      } finally {
        invalidateAccountLedgerCache(accountCode);
      }
    }

    const ownerToken = crypto.randomBytes(16).toString('hex');
    const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
    let acquired = false;

    while (Date.now() < deadline) {
      const nowIso = new Date().toISOString();
      const expiresIso = new Date(Date.now() + LOCK_TTL_MS).toISOString();
      try {
        await dbExecute('DELETE FROM write_locks WHERE account_code = ? AND expires_at < ?', [
          accountCode,
          nowIso,
        ]);
        const res = await dbExecute(
          `INSERT OR IGNORE INTO write_locks (account_code, owner_token, acquired_at, expires_at)
           VALUES (?, ?, ?, ?)`,
          [accountCode, ownerToken, nowIso, expiresIso]
        );
        if (res.rowsAffected === 1) {
          acquired = true;
          break;
        }
      } catch {
        // Retry briefly if busy
      }
      await new Promise((r) => setTimeout(r, 100 + Math.floor(Math.random() * 60)));
    }

    if (!acquired) {
      throw new Error(
        `Account ${accountCode} is busy processing another ledger update. Please retry in a moment.`
      );
    }

    try {
      return await fn();
    } finally {
      invalidateAccountLedgerCache(accountCode);
      await dbExecute('DELETE FROM write_locks WHERE account_code = ? AND owner_token = ?', [
        accountCode,
        ownerToken,
      ]).catch(() => {});
    }
  });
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
      const status =
        (err as { code?: number; response?: { status?: number } })?.response?.status ??
        (err as { code?: number })?.code;
      const retryable =
        status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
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
let cachedGoogleClients: {
  key: string;
  sheets: sheets_v4.Sheets;
  drive: drive_v3.Drive;
  serviceAccountEmail: string;
} | null = null;

export function getGoogleClients(): {
  sheets: sheets_v4.Sheets;
  drive: drive_v3.Drive;
  serviceAccountEmail: string;
} {
  const credentials = parseGoogleServiceAccountCredentials();

  if (!credentials) {
    throw new Error('Google Service Account credentials are not configured on the server.');
  }

  const cacheKey = `${credentials.client_email}:${credentials.private_key.slice(0, 40)}`;
  if (cachedGoogleClients && cachedGoogleClients.key === cacheKey) {
    return {
      sheets: cachedGoogleClients.sheets,
      drive: cachedGoogleClients.drive,
      serviceAccountEmail: cachedGoogleClients.serviceAccountEmail,
    };
  }

  const auth = new google.auth.JWT({
    email: credentials.client_email,
    key: credentials.private_key,
    scopes: [
      'https://www.googleapis.com/auth/spreadsheets',
      'https://www.googleapis.com/auth/drive',
    ],
  });

  const sheets = google.sheets({ version: 'v4', auth });
  const drive = google.drive({ version: 'v3', auth });
  cachedGoogleClients = {
    key: cacheKey,
    sheets,
    drive,
    serviceAccountEmail: credentials.client_email,
  };

  return {
    sheets,
    drive,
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

function normalizeGoogleDateCell(val: unknown): string {
  if (typeof val === 'number' && val > 20000) {
    const ms = Date.UTC(1899, 11, 30) + Math.round(val) * 86400000;
    return new Date(ms).toISOString().slice(0, 10);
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
  exclude?: { monthTab: string; sheetRow: number },
  options?: { bypassCache?: boolean }
): Promise<DuplicateVoucherCheck> {
  const cleaned = voucherNo.trim();
  if (!cleaned) return { isDuplicate: false };

  const account = await store.getAccount(accountCode);
  if (!account) throw new Error(`Unknown account: ${accountCode}`);

  if (account.backend_mode === 'google_sheets') {
    const allMonths = await readAllMonthsForAccount(account, getActiveFyConfig(), options);
    for (const month of allMonths) {
      for (const row of month.rows) {
        if (
          row.hasEntry &&
          row.voucherNo.trim().toLowerCase() === cleaned.toLowerCase() &&
          !(exclude && exclude.monthTab === month.monthTab && exclude.sheetRow === row.sheetRow)
        ) {
          return {
            isDuplicate: true,
            existingLocation: {
              monthTab: month.monthTab,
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

  const rows = await dbQueryAll<{
    month_tab: string;
    sheet_row: number;
    day_key: string;
    particulars: string;
  }>(
    `SELECT month_tab, sheet_row, day_key, particulars
     FROM ledger_rows
     WHERE account_code = ? AND LOWER(TRIM(voucher_no)) = LOWER(?)
       AND (receipt IS NOT NULL OR expense IS NOT NULL)`,
    [accountCode, cleaned]
  );

  for (const r of rows) {
    if (exclude && exclude.monthTab === r.month_tab && exclude.sheetRow === Number(r.sheet_row)) {
      continue;
    }
    return {
      isDuplicate: true,
      existingLocation: {
        monthTab: String(r.month_tab),
        sheetRow: Number(r.sheet_row),
        date: String(r.day_key),
        particulars: String(r.particulars),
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
  const fy = getActiveFyConfig();
  const monthDef = getMonthDefForDate(payload.date, fy);
  if (!monthDef) {
    throw new Error(
      `Date must be a valid calendar date within FY ${fy.label} (${fy.startDate} to ${fy.endDate}).`
    );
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

export async function writeAuditLog(params: {
  account: string;
  monthTab: string;
  sheetRow: number;
  action: 'add' | 'edit' | 'delete' | 'opening_balance' | 'provision' | 'reprovision';
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  userId: number | null;
  username: string;
  reason?: string | null;
}): Promise<void> {
  await store.appendAuditLog(params);
}

// ---------------------------------------------------------------------------
// Opening Balance calculation for Local Ledger
// ---------------------------------------------------------------------------
async function getLocalMonthOpeningBalance(
  account: AccountConfig,
  targetIndex: number
): Promise<number> {
  if (targetIndex === 0) return roundMoney(account.opening_balance);
  const priorTabs = getActiveFyConfig().months.slice(0, targetIndex).map((m) => m.tabName);
  const placeholders = priorTabs.map(() => '?').join(',');
  const agg = await dbQueryOne<{ total_r: number; total_e: number }>(
    `SELECT COALESCE(SUM(receipt), 0) as total_r, COALESCE(SUM(expense), 0) as total_e
     FROM ledger_rows
     WHERE account_code = ? AND month_tab IN (${placeholders})`,
    [account.code, ...priorTabs]
  );
  return roundMoney(
    account.opening_balance + Number(agg?.total_r ?? 0) - Number(agg?.total_e ?? 0)
  );
}

// ---------------------------------------------------------------------------
// READ MONTH LEDGER
// ---------------------------------------------------------------------------
export async function readMonthLedger(
  accountCode: string,
  monthTab: string,
  options?: { bypassCache?: boolean }
): Promise<MonthLedgerData> {
  const account = await store.getAccount(accountCode);
  if (!account) throw new Error(`Account not found: ${accountCode}`);
  const fy = getActiveFyConfig();
  const def = getMonthDefByTab(monthTab, fy);
  if (!def) throw new Error(`Invalid month tab: ${monthTab}`);

  if (account.backend_mode === 'google_sheets' && account.spreadsheet_id) {
    if (options?.bypassCache) {
      return readMonthFromGoogleSheets(account, def);
    }
    const allMonths = await readAllMonthsForAccount(account, fy);
    const matched = allMonths[def.index];
    if (matched) return matched;
    return readMonthFromGoogleSheets(account, def);
  }
  return readMonthFromLocalLedger(account, def);
}

async function readMonthFromLocalLedger(
  account: AccountConfig,
  def: MonthDefinition
): Promise<MonthLedgerData> {
  const db = await getDb();
  await ensureLocalSheetsInitialized(db, account.code, account.sheet_title, false);

  const sheetMeta = await dbQueryOne<{
    sheet_title: string;
    headers_json: string;
    opening_label: string;
    structure_corrupted: number;
    corruption_reason: string | null;
  }>('SELECT * FROM ledger_sheets WHERE account_code = ? AND month_tab = ?', [
    account.code,
    def.tabName,
  ]);

  let structureValid = true;
  let structureError: string | undefined;

  if (!sheetMeta) {
    structureValid = false;
    structureError = `Sheet metadata missing for ${def.tabName}.`;
  } else if (Number(sheetMeta.structure_corrupted)) {
    structureValid = false;
    structureError =
      sheetMeta.corruption_reason || 'Sheet structure was modified outside MAKAccounts.';
  } else if (String(sheetMeta.sheet_title) !== account.sheet_title) {
    structureValid = false;
    structureError = `Expected title "${account.sheet_title}" in E1, found "${sheetMeta.sheet_title}".`;
  } else if (String(sheetMeta.opening_label) !== OPENING_ROW_DESCRIPTION) {
    structureValid = false;
    structureError = `Opening row B6 modified outside app.`;
  } else {
    try {
      const headers = JSON.parse(String(sheetMeta.headers_json));
      if (!Array.isArray(headers) || headers.length !== LEDGER_HEADERS.length) {
        structureValid = false;
        structureError = 'Row 5 column headers do not match the expected template.';
      }
    } catch {
      structureValid = false;
      structureError = 'Corrupted header metadata.';
    }
  }

  const openingBalance = await getLocalMonthOpeningBalance(account, def.index);
  const rawRows = await dbQueryAll<{
    sheet_row: number;
    day_key: string;
    is_main_row: number;
    particulars: string;
    mode: string;
    voucher_no: string;
    receipt: number | null;
    expense: number | null;
  }>(
    `SELECT sheet_row, day_key, is_main_row, particulars, mode, voucher_no, receipt, expense
     FROM ledger_rows
     WHERE account_code = ? AND month_tab = ?
     ORDER BY sheet_row ASC`,
    [account.code, def.tabName]
  );

  let cumReceipts = 0;
  let cumExpenses = 0;
  let entryCount = 0;

  const rows: LedgerRow[] = rawRows.map((r) => {
    const rec =
      r.receipt !== null && r.receipt !== undefined ? roundMoney(Number(r.receipt)) : null;
    const exp =
      r.expense !== null && r.expense !== undefined ? roundMoney(Number(r.expense)) : null;
    const hasEntry = rec !== null || exp !== null;
    if (rec !== null) cumReceipts = roundMoney(cumReceipts + rec);
    if (exp !== null) cumExpenses = roundMoney(cumExpenses + exp);
    if (hasEntry) entryCount += 1;

    const balance = hasEntry ? roundMoney(openingBalance + cumReceipts - cumExpenses) : null;
    const dayKey = String(r.day_key);

    return {
      sheetRow: Number(r.sheet_row),
      dayKey,
      dateFormatted: formatDateSheet(dayKey),
      dayOfMonth: getDayOfMonth(dayKey),
      isMainRow: Boolean(r.is_main_row),
      particulars: String(r.particulars || ''),
      mode: String(r.mode || '') as PaymentMode | '',
      voucherNo: String(r.voucher_no || ''),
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

function isGoogleQuotaError(err: unknown): boolean {
  const status =
    (err as { code?: number; response?: { status?: number } })?.response?.status ??
    (err as { code?: number })?.code;
  const msg = err instanceof Error ? err.message : String(err || '');
  return status === 429 || /quota exceeded|rate limit/i.test(msg);
}

function parseGoogleMonthSheetValues(
  account: AccountConfig,
  def: MonthDefinition,
  values: unknown[][],
  fetchError?: string
): MonthLedgerData {
  const fy = getActiveFyConfig();
  const totalTabs = fy.monthCount + 1;
  let structureValid = !fetchError;
  let structureError: string | undefined = fetchError;

  if (structureValid) {
    const titleE1 = String(values[0]?.[4] ?? '').trim();
    const row5Headers = (values[4] || []).slice(0, 8).map((v) => String(v ?? '').trim());
    const openingB6 = String(values[5]?.[1] ?? '').trim();

    if (titleE1 !== account.sheet_title) {
      structureValid = false;
      structureError = `Expected title "${account.sheet_title}" in E1, found "${titleE1}". Click Admin → Provision ${totalTabs} Tabs if this is a brand-new sheet.`;
    } else if (row5Headers[0] !== 'Date' || row5Headers[7] !== 'DayKey') {
      structureValid = false;
      structureError = 'Row 5 headers have been altered outside MAKAccounts.';
    } else if (openingB6 !== OPENING_ROW_DESCRIPTION) {
      structureValid = false;
      structureError = 'Row 6 opening balance row has been altered outside MAKAccounts.';
    }
  }

  const openingBalance = parseMoneyCell(values[3]?.[1]) ?? 0;

  let totalIdx = -1;
  for (let i = 6; i < values.length; i++) {
    const colA = String(values[i]?.[0] ?? '').trim();
    if (colA === 'TOTAL') {
      totalIdx = i;
      break;
    }
  }

  if (totalIdx === -1) {
    if (structureValid) {
      structureValid = false;
      structureError = `TOTAL row not found in ${def.tabName}.`;
    }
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
  const sheetClosing =
    parseMoneyCell(values[totalIdx]?.[6]) ??
    roundMoney(openingBalance + cumReceipts - cumExpenses);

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

async function readMonthFromGoogleSheets(
  account: AccountConfig,
  def: MonthDefinition
): Promise<MonthLedgerData> {
  const { sheets } = getGoogleClients();
  const spreadsheetId = account.spreadsheet_id!;
  const fy = getActiveFyConfig();

  try {
    const res = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId,
        range: `'${def.tabName}'!A1:H250`,
        valueRenderOption: 'UNFORMATTED_VALUE',
        dateTimeRenderOption: 'SERIAL_NUMBER',
      })
    );
    return parseGoogleMonthSheetValues(account, def, res.data.values || []);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unable to read Google Sheet tab';
    const errorText = isGoogleQuotaError(err)
      ? 'Google Sheets API read rate limit reached (60 reads/min). Please wait 30 seconds and retry.'
      : `Tab "${def.tabName}" has not been provisioned yet (${msg}). Go to Admin → Provision ${fy.monthCount + 1} Tabs.`;
    return parseGoogleMonthSheetValues(account, def, [], errorText);
  }
}

/**
 * Reads all Financial Year months for an account in ONE single Google Sheets `values.batchGet`
 * request (~95% fewer API calls than reading each month individually).
 */
async function readAllMonthsForAccount(
  account: AccountConfig,
  fy: FinancialYearConfig = getActiveFyConfig(),
  options?: { bypassCache?: boolean }
): Promise<MonthLedgerData[]> {
  if (account.backend_mode !== 'google_sheets' || !account.spreadsheet_id) {
    const results: MonthLedgerData[] = [];
    for (const def of fy.months) {
      results.push(await readMonthFromLocalLedger(account, def));
    }
    return results;
  }

  const spreadsheetId = account.spreadsheet_id;
  const cacheKey = `${account.code.toUpperCase()}:${spreadsheetId}:${fy.startMonth}:${fy.endMonth}`;

  if (!options?.bypassCache) {
    const cached = accountYearCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.months;
    }
    const inFlight = accountYearInFlight.get(cacheKey);
    if (inFlight) {
      return inFlight;
    }
  }

  const fetchPromise = (async (): Promise<MonthLedgerData[]> => {
    const { sheets } = getGoogleClients();
    const ranges = fy.months.map((m) => `'${m.tabName}'!A1:H250`);

    try {
      const res = await withRetry(() =>
        sheets.spreadsheets.values.batchGet({
          spreadsheetId,
          ranges,
          valueRenderOption: 'UNFORMATTED_VALUE',
          dateTimeRenderOption: 'SERIAL_NUMBER',
        })
      );
      const valueRanges = res.data.valueRanges || [];
      const parsed = fy.months.map((def, idx) =>
        parseGoogleMonthSheetValues(account, def, valueRanges[idx]?.values || [])
      );
      accountYearCache.set(cacheKey, {
        months: parsed,
        expiresAt: Date.now() + LEDGER_CACHE_TTL_MS,
      });
      return parsed;
    } catch (err) {
      if (isGoogleQuotaError(err)) {
        throw new Error(
          'Google Sheets API read rate limit reached (60 reads/min). Please wait 30 seconds and try again.'
        );
      }
      // If one or more tabs are missing (unprovisioned sheet), fall back per-tab to pinpoint which tabs exist
      const results: MonthLedgerData[] = [];
      for (const def of fy.months) {
        results.push(await readMonthFromGoogleSheets(account, def));
      }
      return results;
    }
  })();

  if (!options?.bypassCache) {
    accountYearInFlight.set(cacheKey, fetchPromise);
    fetchPromise.finally(() => {
      if (accountYearInFlight.get(cacheKey) === fetchPromise) {
        accountYearInFlight.delete(cacheKey);
      }
    });
  }

  return fetchPromise;
}

// ---------------------------------------------------------------------------
// SUMMARY
// ---------------------------------------------------------------------------
export async function readAccountSummary(
  accountCode: string,
  options?: { bypassCache?: boolean }
): Promise<AccountSummaryData> {
  const account = await store.getAccount(accountCode);
  if (!account) throw new Error(`Account not found: ${accountCode}`);

  const fy = getActiveFyConfig();
  const allLedgers = await readAllMonthsForAccount(account, fy, options);
  const todayISO = getTodayISOInIST();
  const months: SummaryMonthRow[] = [];
  let totalReceipts = 0;
  let totalExpenses = 0;
  let totalEntries = 0;
  let openingBalanceDec2026 = roundMoney(account.opening_balance);

  fy.months.forEach((def, idx) => {
    const ledger = allLedgers[idx];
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
  });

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
// ADD ENTRY
// ---------------------------------------------------------------------------
export async function addEntry(
  accountCode: string,
  payload: EntryPayload,
  actor: { id: number | null; username: string }
): Promise<{ monthTab: string; sheetRow: number; insertedRow: boolean; ledger: MonthLedgerData }> {
  const { monthDef, receipt, expense } = validateEntryPayload(payload);

  return withAccountLock(accountCode, async () => {
    const account = await store.getAccount(accountCode);
    if (!account) throw new Error(`Account not found: ${accountCode}`);

    const dupCheck = await checkDuplicateVoucher(accountCode, payload.voucherNo, undefined, {
      bypassCache: true,
    });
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

    const beforeLedger = await readMonthLedger(accountCode, monthDef.tabName, { bypassCache: true });
    if (!beforeLedger.structureValid) {
      throw new Error(
        `Write blocked — sheet integrity check failed for ${monthDef.tabName}: ${beforeLedger.structureError}`
      );
    }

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
      const result = await writeEntryToLocalLedger(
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

    const afterLedger = await readMonthLedger(accountCode, monthDef.tabName, { bypassCache: true });
    const expectedClosing = roundMoney(
      afterLedger.openingBalance + afterLedger.totalReceipts - afterLedger.totalExpenses
    );
    const closingMatches = Math.abs(afterLedger.closingBalance - expectedClosing) < 0.01;

    if (!afterLedger.dateCheck.ok || !afterLedger.structureValid || !closingMatches) {
      if (account.backend_mode === 'google_sheets' && account.spreadsheet_id) {
        await rollbackGoogleSheetAdd(account, monthDef, targetSheetRow, insertedRow);
      } else {
        await rollbackLocalAdd(account.code, monthDef.tabName, targetSheetRow, insertedRow);
      }
      throw new Error(
        `Post-write verification failed and changes were rolled back (dateCheck=${afterLedger.dateCheck.ok}, balanceOk=${closingMatches}).`
      );
    }

    await writeAuditLog({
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

async function writeEntryToLocalLedger(
  account: AccountConfig,
  monthDef: MonthDefinition,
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
  if (useMainRowInPlace) {
    await dbExecute(
      `UPDATE ledger_rows
       SET particulars = ?, mode = ?, voucher_no = ?, receipt = ?, expense = ?, updated_at = datetime('now')
       WHERE account_code = ? AND month_tab = ? AND sheet_row = ?`,
      [
        entry.particulars,
        entry.mode,
        entry.voucherNo,
        entry.receipt,
        entry.expense,
        account.code,
        monthDef.tabName,
        mainRow.sheetRow,
      ]
    );
    return { sheetRow: mainRow.sheetRow, insertedRow: false };
  }

  const newSheetRow = lastBlockRow.sheetRow + 1;
  await dbBatch([
    {
      sql: `UPDATE ledger_rows
            SET sheet_row = -(sheet_row + 1)
            WHERE account_code = ? AND month_tab = ? AND sheet_row >= ?`,
      args: [account.code, monthDef.tabName, newSheetRow],
    },
    {
      sql: `UPDATE ledger_rows
            SET sheet_row = -sheet_row
            WHERE account_code = ? AND month_tab = ? AND sheet_row < 0`,
      args: [account.code, monthDef.tabName],
    },
    {
      sql: `INSERT INTO ledger_rows
            (account_code, month_tab, sheet_row, day_key, is_main_row, particulars, mode, voucher_no, receipt, expense)
            VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
      args: [
        account.code,
        monthDef.tabName,
        newSheetRow,
        entry.dayKey,
        entry.particulars,
        entry.mode,
        entry.voucherNo,
        entry.receipt,
        entry.expense,
      ],
    },
  ]);

  return { sheetRow: newSheetRow, insertedRow: true };
}

async function rollbackLocalAdd(
  accountCode: string,
  monthTab: string,
  sheetRow: number,
  insertedRow: boolean
): Promise<void> {
  if (insertedRow) {
    await dbBatch([
      {
        sql: 'DELETE FROM ledger_rows WHERE account_code = ? AND month_tab = ? AND sheet_row = ?',
        args: [accountCode, monthTab, sheetRow],
      },
      {
        sql: `UPDATE ledger_rows
              SET sheet_row = -(sheet_row - 1)
              WHERE account_code = ? AND month_tab = ? AND sheet_row > ?`,
        args: [accountCode, monthTab, sheetRow],
      },
      {
        sql: `UPDATE ledger_rows
              SET sheet_row = -sheet_row
              WHERE account_code = ? AND month_tab = ? AND sheet_row < 0`,
        args: [accountCode, monthTab],
      },
    ]);
  } else {
    await dbExecute(
      `UPDATE ledger_rows
       SET particulars = '', mode = '', voucher_no = '', receipt = NULL, expense = NULL
       WHERE account_code = ? AND month_tab = ? AND sheet_row = ?`,
      [accountCode, monthTab, sheetRow]
    );
  }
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
    entry.receipt !== null
      ? { userEnteredValue: { numberValue: entry.receipt } }
      : { userEnteredValue: { stringValue: '' } },
    entry.expense !== null
      ? { userEnteredValue: { numberValue: entry.expense } }
      : { userEnteredValue: { stringValue: '' } },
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

  const insertRowIndex0 = lastBlockRow.sheetRow;
  const newSheetRow1 = lastBlockRow.sheetRow + 1;
  const [y, m, d] = entry.dayKey.split('-').map(Number);
  const newLastDataRow = beforeLedger.totalRowNumber;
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
// EDIT ENTRY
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
    const account = await store.getAccount(accountCode);
    if (!account) throw new Error(`Account not found: ${accountCode}`);

    const currentLedger = await readMonthLedger(accountCode, monthTab, { bypassCache: true });
    if (!currentLedger.structureValid) {
      throw new Error(`Write blocked — sheet integrity check failed: ${currentLedger.structureError}`);
    }

    const existingRow = currentLedger.rows.find((r) => r.sheetRow === sheetRow);
    if (!existingRow || !existingRow.hasEntry) {
      throw new Error(`No editable entry found at ${monthTab} row ${sheetRow}.`);
    }

    const dupCheck = await checkDuplicateVoucher(
      accountCode,
      payload.voucherNo,
      { monthTab, sheetRow },
      { bypassCache: true }
    );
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
                          receipt !== null
                            ? { userEnteredValue: { numberValue: receipt } }
                            : { userEnteredValue: { stringValue: '' } },
                          expense !== null
                            ? { userEnteredValue: { numberValue: expense } }
                            : { userEnteredValue: { stringValue: '' } },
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
        await dbExecute(
          `UPDATE ledger_rows
           SET particulars = ?, mode = ?, voucher_no = ?, receipt = ?, expense = ?, updated_at = datetime('now')
           WHERE account_code = ? AND month_tab = ? AND sheet_row = ?`,
          [
            payload.particulars.trim(),
            payload.mode,
            payload.voucherNo.trim(),
            receipt,
            expense,
            accountCode,
            monthTab,
            sheetRow,
          ]
        );
      }

      const afterLedger = await readMonthLedger(accountCode, monthTab, { bypassCache: true });
      if (!afterLedger.dateCheck.ok || !afterLedger.structureValid) {
        throw new Error('Post-edit verification failed.');
      }

      await writeAuditLog({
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

    const oldMonthDef = getMonthDefByTab(monthTab)!;
    await performDeleteInternal(account, oldMonthDef, currentLedger, existingRow);

    const targetMonthLedger = await readMonthLedger(accountCode, newMonthDef.tabName, { bypassCache: true });
    if (!targetMonthLedger.structureValid) {
      throw new Error(
        `Target month ${newMonthDef.tabName} failed structure check: ${targetMonthLedger.structureError}`
      );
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
      const res = await writeEntryToLocalLedger(account, newMonthDef, mainRow, lastBlockRow, useMain, {
        dayKey: payload.date,
        particulars: payload.particulars.trim(),
        mode: payload.mode,
        voucherNo: payload.voucherNo.trim(),
        receipt,
        expense,
      });
      newSheetRow = res.sheetRow;
    }

    const afterLedger = await readMonthLedger(accountCode, newMonthDef.tabName, { bypassCache: true });
    await writeAuditLog({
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
// DELETE ENTRY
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
    const account = await store.getAccount(accountCode);
    if (!account) throw new Error(`Account not found: ${accountCode}`);
    const monthDef = getMonthDefByTab(monthTab);
    if (!monthDef) throw new Error(`Invalid month tab: ${monthTab}`);

    const currentLedger = await readMonthLedger(accountCode, monthTab, { bypassCache: true });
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

    const afterLedger = await readMonthLedger(accountCode, monthTab, { bypassCache: true });
    if (!afterLedger.dateCheck.ok || !afterLedger.structureValid) {
      throw new Error('Post-delete verification failed.');
    }

    await writeAuditLog({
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
  const sameDayRows = ledger.rows.filter((r) => r.dayKey === targetRow.dayKey);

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
                          nextExtra.receipt !== null
                            ? { userEnteredValue: { numberValue: nextExtra.receipt } }
                            : { userEnteredValue: { stringValue: '' } },
                          nextExtra.expense !== null
                            ? { userEnteredValue: { numberValue: nextExtra.expense } }
                            : { userEnteredValue: { stringValue: '' } },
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
        await dbBatch([
          {
            sql: `UPDATE ledger_rows
                  SET particulars = ?, mode = ?, voucher_no = ?, receipt = ?, expense = ?, updated_at = datetime('now')
                  WHERE account_code = ? AND month_tab = ? AND sheet_row = ?`,
            args: [
              nextExtra.particulars,
              nextExtra.mode,
              nextExtra.voucherNo,
              nextExtra.receipt,
              nextExtra.expense,
              account.code,
              monthDef.tabName,
              targetRow.sheetRow,
            ],
          },
          {
            sql: 'DELETE FROM ledger_rows WHERE account_code = ? AND month_tab = ? AND sheet_row = ?',
            args: [account.code, monthDef.tabName, nextExtra.sheetRow],
          },
          {
            sql: `UPDATE ledger_rows
                  SET sheet_row = -(sheet_row - 1)
                  WHERE account_code = ? AND month_tab = ? AND sheet_row > ?`,
            args: [account.code, monthDef.tabName, nextExtra.sheetRow],
          },
          {
            sql: `UPDATE ledger_rows
                  SET sheet_row = -sheet_row
                  WHERE account_code = ? AND month_tab = ? AND sheet_row < 0`,
            args: [account.code, monthDef.tabName],
          },
        ]);
      }
      return true;
    }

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
      await dbExecute(
        `UPDATE ledger_rows
         SET particulars = '', mode = '', voucher_no = '', receipt = NULL, expense = NULL, updated_at = datetime('now')
         WHERE account_code = ? AND month_tab = ? AND sheet_row = ?`,
        [account.code, monthDef.tabName, targetRow.sheetRow]
      );
    }
    return false;
  }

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
    await rollbackLocalAdd(account.code, monthDef.tabName, targetRow.sheetRow, true);
  }
  return true;
}

// ---------------------------------------------------------------------------
// SET OPENING BALANCE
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
    const account = await store.getAccount(accountCode);
    if (!account) throw new Error(`Account not found: ${accountCode}`);
    if (account.opening_balance_locked && !forceUnlock) {
      throw new Error(
        `Opening balance for ${account.display_name} has already been set and locked. Use explicit override only if correcting an initial setup mistake.`
      );
    }

    const beforeVal = account.opening_balance;

    const fy = getActiveFyConfig();
    const firstTab = fy.firstMonthTab;

    if (account.backend_mode === 'google_sheets' && account.spreadsheet_id) {
      const { sheets } = getGoogleClients();
      await withRetry(() =>
        sheets.spreadsheets.values.update({
          spreadsheetId: account.spreadsheet_id!,
          range: `'${firstTab}'!B4`,
          valueInputOption: 'USER_ENTERED',
          requestBody: { values: [[rounded]] },
        })
      );
    }

    const updated = await store.updateAccount(accountCode, {
      opening_balance: rounded,
      opening_balance_locked: true,
    });

    await writeAuditLog({
      account: accountCode,
      monthTab: firstTab,
      sheetRow: 4,
      action: 'opening_balance',
      before: { opening_balance: beforeVal, locked: account.opening_balance_locked },
      after: { opening_balance: rounded, locked: true },
      userId: actor.id,
      username: actor.username,
      reason: forceUnlock
        ? 'Admin corrected opening balance'
        : `Initial ${firstTab} opening balance configured`,
    });

    return updated;
  });
}

// ---------------------------------------------------------------------------
// PROVISION / REPROVISION SPREADSHEET
// Supports BOTH:
//   (a) In-place provisioning of an existing user-owned Google Sheet (MA_SPREADSHEET_ID / SF_SPREADSHEET_ID)
//       — works 100% free on personal Gmail accounts with zero Drive quota issues!
//   (b) Creating a brand-new Google Sheet when spreadsheet_id is blank.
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
    const account = await store.getAccount(accountCode);
    if (!account) throw new Error(`Account not found: ${accountCode}`);

    const googleReady = isGoogleServiceAccountConfigured();

    if (googleReady) {
      const { sheets, drive, serviceAccountEmail } = getGoogleClients();
      const adminEmail = process.env.GOOGLE_ADMIN_EMAIL?.trim();
      const viewerEmails = (process.env.GOOGLE_VIEWER_EMAILS || '')
        .split(',')
        .map((e) => e.trim())
        .filter(Boolean);

      const editorEmails = [serviceAccountEmail, ...(adminEmail ? [adminEmail] : [])];

      let spreadsheetId = account.spreadsheet_id;
      let spreadsheetUrl = account.spreadsheet_url;

      if (spreadsheetId) {
        // In-place provisioning inside the user-owned spreadsheet!
        const meta = await withRetry(() =>
          sheets.spreadsheets.get({
            spreadsheetId: spreadsheetId!,
            fields: 'spreadsheetUrl,sheets.properties(sheetId,title)',
          })
        );
        spreadsheetUrl =
          meta.data.spreadsheetUrl ||
          `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;

        const existingSheets = meta.data.sheets || [];
        const tempTitle = `__mak_temp_${Date.now()}`;
        const setupReqs: sheets_v4.Schema$Request[] = [
          // Add temporary tab so we can safely remove all old/default tabs cleanly
          { addSheet: { properties: { title: tempTitle } } },
        ];
        for (const s of existingSheets) {
          if (s.properties?.sheetId !== undefined && s.properties.sheetId !== null) {
            setupReqs.push({ deleteSheet: { sheetId: s.properties.sheetId } });
          }
        }
        await withRetry(() =>
          sheets.spreadsheets.batchUpdate({
            spreadsheetId: spreadsheetId!,
            requestBody: { requests: setupReqs },
          })
        );

        // Fetch temp sheetId and create all 14 exact tabs with fixed sheetIds (100..113)
        const afterClear = await withRetry(() =>
          sheets.spreadsheets.get({
            spreadsheetId: spreadsheetId!,
            fields: 'sheets.properties(sheetId,title)',
          })
        );
        const tempSheetId = afterClear.data.sheets?.[0]?.properties?.sheetId;

        const templateSpec = buildSpreadsheetCreateRequest(account);
        const tabCreateReqs: sheets_v4.Schema$Request[] = [
          {
            updateSpreadsheetProperties: {
              properties: templateSpec.properties,
              fields: 'title,locale,timeZone',
            },
          },
          ...(templateSpec.sheets || []).map((s) => ({
            addSheet: { properties: s.properties },
          })),
        ];
        if (tempSheetId !== undefined && tempSheetId !== null) {
          tabCreateReqs.push({ deleteSheet: { sheetId: tempSheetId } });
        }

        await withRetry(() =>
          sheets.spreadsheets.batchUpdate({
            spreadsheetId: spreadsheetId!,
            requestBody: { requests: tabCreateReqs },
          })
        );
      } else {
        // Create brand-new native spreadsheet (for Workspace / Shared Drive setups)
        const createRes = await withRetry(() =>
          sheets.spreadsheets.create({
            requestBody: buildSpreadsheetCreateRequest(account),
          })
        );
        spreadsheetId = createRes.data.spreadsheetId!;
        spreadsheetUrl =
          createRes.data.spreadsheetUrl ||
          `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`;
      }

      // Apply all layout, merges, A1 formulas, conditional shading, validations, and protections
      const allRequests = buildProvisionBatchRequests(account, editorEmails);
      for (let i = 0; i < allRequests.length; i += 200) {
        const chunk = allRequests.slice(i, i + 200);
        await withRetry(() =>
          sheets.spreadsheets.batchUpdate({
            spreadsheetId: spreadsheetId!,
            requestBody: { requests: chunk },
          })
        );
      }

      // Grant Drive permissions cleanly (best-effort if user already owns the sheet)
      if (adminEmail) {
        await withRetry(() =>
          drive.permissions.create({
            fileId: spreadsheetId!,
            sendNotificationEmail: false,
            requestBody: { type: 'user', role: 'writer', emailAddress: adminEmail },
          })
        ).catch(() => {});
      }
      for (const viewer of viewerEmails) {
        await withRetry(() =>
          drive.permissions.create({
            fileId: spreadsheetId!,
            sendNotificationEmail: false,
            requestBody: { type: 'user', role: 'reader', emailAddress: viewer },
          })
        ).catch(() => {});
      }

      const updatedAccount = await store.updateAccount(accountCode, {
        spreadsheet_id: spreadsheetId,
        spreadsheet_url: spreadsheetUrl,
      });

      const fy = getActiveFyConfig();
      const totalTabs = fy.monthCount + 1;

      await writeAuditLog({
        account: accountCode,
        monthTab: 'Summary',
        sheetRow: 0,
        action: account.spreadsheet_id ? 'reprovision' : 'provision',
        before: { spreadsheet_id: account.spreadsheet_id },
        after: {
          spreadsheet_id: spreadsheetId,
          spreadsheet_url: spreadsheetUrl,
          tabs: totalTabs,
          summarySheetId: SUMMARY_SHEET_ID,
          lastMonthSheetId: getMonthSheetId(fy.monthCount - 1),
        },
        userId: actor.id,
        username: actor.username,
        reason: `Provisioned native ${totalTabs}-tab Google Spreadsheet (${fy.label})`,
      });

      return {
        account: updatedAccount,
        mode: 'google_sheets',
        spreadsheetId,
        spreadsheetUrl,
        tabsCreated: totalTabs,
      };
    }

    // Local SQLite ledger mode
    const fy = getActiveFyConfig();
    const totalTabs = fy.monthCount + 1;
    const db = await getDb();
    await ensureLocalSheetsInitialized(db, account.code, account.sheet_title, Boolean(options?.resetLocalData));
    await dbExecute(
      `UPDATE ledger_sheets
       SET sheet_title = ?, opening_label = ?, structure_corrupted = 0, corruption_reason = NULL, updated_at = datetime('now')
       WHERE account_code = ?`,
      [account.sheet_title, OPENING_ROW_DESCRIPTION, account.code]
    );

    await writeAuditLog({
      account: accountCode,
      monthTab: 'Summary',
      sheetRow: 0,
      action: 'reprovision',
      before: null,
      after: { mode: 'local_ledger', resetLocalData: Boolean(options?.resetLocalData), tabs: totalTabs },
      userId: actor.id,
      username: actor.username,
      reason: options?.resetLocalData
        ? `Reprovisioned local ${totalTabs}-tab ledger template (fresh reset)`
        : `Verified & repaired ${totalTabs}-tab local ledger structure`,
    });

    return {
      account: (await store.getAccount(accountCode))!,
      mode: 'local_ledger',
      spreadsheetId: account.spreadsheet_id,
      spreadsheetUrl: account.spreadsheet_url,
      tabsCreated: totalTabs,
    };
  });
}

// ---------------------------------------------------------------------------
// HEALTH CHECK (Batched: 1 single Google Sheets API call for all months)
// ---------------------------------------------------------------------------
export async function runAccountHealthCheck(
  accountCode: string
): Promise<AccountHealthCheckResult> {
  const account = await store.getAccount(accountCode);
  if (!account) throw new Error(`Account not found: ${accountCode}`);

  const fy = getActiveFyConfig();
  const allLedgers = await readAllMonthsForAccount(account, fy, { bypassCache: true });
  const months: MonthHealthResult[] = [];
  let expectedOpening = roundMoney(account.opening_balance);
  let overallOk = true;

  fy.months.forEach((def, idx) => {
    const ledger = allLedgers[idx];
    if (idx === 0 && account.backend_mode === 'google_sheets') {
      // On live Google Sheets, anchor carry-forward verification to first month's B4 if account opening_balance wasn't set locally
      if (account.opening_balance === 0 && ledger.openingBalance !== 0) {
        expectedOpening = ledger.openingBalance;
      }
    }
    const carryForwardOk = Math.abs(ledger.openingBalance - expectedOpening) < 0.01;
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
  });

  return {
    accountCode: account.code,
    displayName: account.display_name,
    backendMode: account.backend_mode,
    overallOk,
    checkedAt: new Date().toISOString(),
    months,
  };
}
