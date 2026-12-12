export const ASSOCIATION_NAME = 'MAK The Address Apartment Owners Association (R)';
export const ASSOCIATION_ADDRESS = 'Sturrock Road, Mangalore';
export const ASSOCIATION_FOOTER = `${ASSOCIATION_NAME}  |  ${ASSOCIATION_ADDRESS}`;

export const DEFAULT_FY_START_MONTH = '2026-12';
export const DEFAULT_FY_END_MONTH = '2027-12';

export const PAYMENT_MODES = [
  'Cash',
  'Bank Transfer',
  'UPI',
  'Cheque',
  'Card',
] as const;

export type PaymentMode = (typeof PAYMENT_MODES)[number];

export interface MonthDefinition {
  index: number; // 0..(monthCount-1)
  tabName: string; // e.g. 'Dec-2026' or 'Jan-2028'
  displayLabel: string; // e.g. 'December 2026'
  shortLabel: string; // e.g. 'Dec 2026'
  year: number;
  month: number; // 1..12
  daysInMonth: number;
  firstDateISO: string; // YYYY-MM-DD
  lastDateISO: string; // YYYY-MM-DD
  prevTab: string | null;
  nextTab: string | null;
}

export interface FinancialYearConfig {
  startMonth: string; // YYYY-MM
  endMonth: string; // YYYY-MM
  label: string; // e.g. 'Dec 2026 – Dec 2027'
  shortPeriod: string; // e.g. '2026-27' or '2028'
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  firstMonthTab: string; // e.g. 'Dec-2026'
  firstMonthShort: string; // e.g. 'Dec 2026'
  firstMonthCompact: string; // e.g. 'Dec-26'
  monthCount: number; // e.g. 13 or 12
  months: MonthDefinition[];
}

const MONTH_NAMES_SHORT = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
] as const;

const MONTH_NAMES_FULL = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
] as const;

const DAY_NAMES_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

function getDaysInMonth(year: number, month1Based: number): number {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function parseYearMonth(raw: string | undefined, fallback: string): { year: number; month: number } {
  const cleaned = (raw || '').trim();
  const match = /^(\d{4})-(\d{2})$/.exec(cleaned);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    if (year >= 2020 && year <= 2100 && month >= 1 && month <= 12) {
      return { year, month };
    }
  }
  const [fy, fm] = fallback.split('-').map(Number);
  return { year: fy, month: fm };
}

export function buildFinancialYearConfig(
  startMonthInput?: string,
  endMonthInput?: string
): FinancialYearConfig {
  const start = parseYearMonth(startMonthInput, DEFAULT_FY_START_MONTH);
  const end = parseYearMonth(endMonthInput, DEFAULT_FY_END_MONTH);

  const startTotal = start.year * 12 + (start.month - 1);
  const endTotal = end.year * 12 + (end.month - 1);

  // Guard against inverted or excessively long ranges (> 24 months); fall back to default
  const validRange = endTotal >= startTotal && endTotal - startTotal + 1 <= 24;
  const effectiveStart = validRange ? start : parseYearMonth(DEFAULT_FY_START_MONTH, DEFAULT_FY_START_MONTH);
  const effectiveEnd = validRange ? end : parseYearMonth(DEFAULT_FY_END_MONTH, DEFAULT_FY_END_MONTH);

  const rawMonths: Array<{ year: number; month: number }> = [];
  let y = effectiveStart.year;
  let m = effectiveStart.month;
  while (y < effectiveEnd.year || (y === effectiveEnd.year && m <= effectiveEnd.month)) {
    rawMonths.push({ year: y, month: m });
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }

  const months: MonthDefinition[] = rawMonths.map(({ year, month }, idx) => {
    const shortMonth = MONTH_NAMES_SHORT[month - 1];
    const fullMonth = MONTH_NAMES_FULL[month - 1];
    const days = getDaysInMonth(year, month);
    const tabName = `${shortMonth}-${year}`;
    const prevRaw = idx > 0 ? rawMonths[idx - 1] : null;
    const nextRaw = idx < rawMonths.length - 1 ? rawMonths[idx + 1] : null;
    return {
      index: idx,
      tabName,
      displayLabel: `${fullMonth} ${year}`,
      shortLabel: `${shortMonth} ${year}`,
      year,
      month,
      daysInMonth: days,
      firstDateISO: `${year}-${pad2(month)}-01`,
      lastDateISO: `${year}-${pad2(month)}-${pad2(days)}`,
      prevTab: prevRaw ? `${MONTH_NAMES_SHORT[prevRaw.month - 1]}-${prevRaw.year}` : null,
      nextTab: nextRaw ? `${MONTH_NAMES_SHORT[nextRaw.month - 1]}-${nextRaw.year}` : null,
    };
  });

  const first = months[0];
  const last = months[months.length - 1];
  const shortPeriod =
    first.year === last.year
      ? String(first.year)
      : `${first.year}-${String(last.year).slice(-2)}`;

  return {
    startMonth: `${first.year}-${pad2(first.month)}`,
    endMonth: `${last.year}-${pad2(last.month)}`,
    label: `${first.shortLabel} – ${last.shortLabel}`,
    shortPeriod,
    startDate: first.firstDateISO,
    endDate: last.lastDateISO,
    firstMonthTab: first.tabName,
    firstMonthShort: first.shortLabel,
    firstMonthCompact: `${MONTH_NAMES_SHORT[first.month - 1]}-${String(first.year).slice(-2)}`,
    monthCount: months.length,
    months,
  };
}

export const DEFAULT_FY_CONFIG: FinancialYearConfig = buildFinancialYearConfig(
  DEFAULT_FY_START_MONTH,
  DEFAULT_FY_END_MONTH
);

let cachedEnvKey = '';
let cachedEnvConfig: FinancialYearConfig | null = null;

/**
 * Resolves the active Financial Year dynamically from FY_START_MONTH & FY_END_MONTH
 * on the server (or returns DEFAULT_FY_CONFIG in the browser until /api/auth/me loads).
 */
export function getActiveFyConfig(): FinancialYearConfig {
  if (typeof process !== 'undefined' && process.env) {
    const startEnv = process.env.FY_START_MONTH?.trim() || DEFAULT_FY_START_MONTH;
    const endEnv = process.env.FY_END_MONTH?.trim() || DEFAULT_FY_END_MONTH;
    const key = `${startEnv}|${endEnv}`;
    if (cachedEnvConfig && cachedEnvKey === key) {
      return cachedEnvConfig;
    }
    cachedEnvKey = key;
    cachedEnvConfig = buildFinancialYearConfig(startEnv, endEnv);
    return cachedEnvConfig;
  }
  return DEFAULT_FY_CONFIG;
}

// Legacy default exports (used as initial fallbacks; prefer getActiveFyConfig() or server-provided fy)
export const FY_LABEL = DEFAULT_FY_CONFIG.label;
export const FY_START_DATE = DEFAULT_FY_CONFIG.startDate;
export const FY_END_DATE = DEFAULT_FY_CONFIG.endDate;
export const FY_MONTHS: MonthDefinition[] = DEFAULT_FY_CONFIG.months;
export const FY_MONTH_MAP: Record<string, MonthDefinition> = Object.fromEntries(
  FY_MONTHS.map((m) => [m.tabName, m])
);

export function getMonthDefByTab(
  tabName: string,
  fy: FinancialYearConfig = getActiveFyConfig()
): MonthDefinition | undefined {
  return fy.months.find((m) => m.tabName === tabName);
}

export function getMonthDefForDate(
  isoDate: string,
  fy: FinancialYearConfig = getActiveFyConfig()
): MonthDefinition | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return undefined;
  const [yStr, mStr, dStr] = isoDate.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  const def = fy.months.find((m) => m.year === year && m.month === month);
  if (!def) return undefined;
  if (day < 1 || day > def.daysInMonth) return undefined;
  return def;
}

export function getAllDatesInMonth(def: MonthDefinition): string[] {
  const dates: string[] = [];
  for (let d = 1; d <= def.daysInMonth; d++) {
    dates.push(`${def.year}-${pad2(def.month)}-${pad2(d)}`);
  }
  return dates;
}

/**
 * Format YYYY-MM-DD to exact sheet date display: dd-mmm-yy (ddd)
 * e.g. 2026-12-01 -> "01-Dec-26 (Tue)"
 */
export function formatDateSheet(isoDate: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return isoDate;
  const [yStr, mStr, dStr] = isoDate.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  const dt = new Date(Date.UTC(year, month - 1, day));
  const dow = DAY_NAMES_SHORT[dt.getUTCDay()];
  const mmm = MONTH_NAMES_SHORT[month - 1];
  const yy = String(year).slice(-2);
  return `${pad2(day)}-${mmm}-${yy} (${dow})`;
}

export function getDayOfMonth(isoDate: string): number {
  const parts = isoDate.split('-');
  return Number(parts[2] || 0);
}

/**
 * Format an ISO / SQLite UTC timestamp into Indian Standard Time (Asia/Kolkata).
 * Example: "12 Dec 2026, 02:46:44 pm"
 */
export function formatIST(
  iso: string | Date | null | undefined,
  options?: { includeSeconds?: boolean }
): string {
  if (!iso) return '—';
  const includeSeconds = options?.includeSeconds ?? true;
  let d: Date;
  if (iso instanceof Date) {
    d = iso;
  } else {
    const trimmed = iso.trim();
    const hasZone = /([zZ]|[+-]\d{2}:?\d{2})$/.test(trimmed);
    const normalized = trimmed.includes('T')
      ? hasZone
        ? trimmed
        : `${trimmed}Z`
      : `${trimmed.replace(' ', 'T')}Z`;
    d = new Date(normalized);
    if (Number.isNaN(d.getTime())) return iso;
  }
  return d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    ...(includeSeconds ? { second: '2-digit' } : {}),
    hour12: true,
  });
}

/**
 * Current calendar date (YYYY-MM-DD) in Indian Standard Time (Asia/Kolkata).
 */
export function getTodayISOInIST(date: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(date);
}

/**
 * Format numeric amount in Indian Rupee grouping with 2 decimal places.
 * Example: 123456.5 -> "1,23,456.50", -500 -> "-500.00"
 */
export function formatINR(
  amount: number | null | undefined,
  options?: { showSymbol?: boolean; zeroAsDash?: boolean }
): string {
  const showSymbol = options?.showSymbol ?? true;
  const zeroAsDash = options?.zeroAsDash ?? false;
  if (amount === null || amount === undefined || Number.isNaN(amount)) {
    return zeroAsDash ? '-' : '';
  }
  const rounded = Math.round(amount * 100) / 100;
  if (zeroAsDash && rounded === 0) return '-';
  const isNeg = rounded < 0;
  const absVal = Math.abs(rounded);
  const formatted = new Intl.NumberFormat('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(absVal);
  const prefix = isNeg ? '-' : '';
  return showSymbol ? `${prefix}₹${formatted}` : `${prefix}${formatted}`;
}

export function roundMoney(val: number): number {
  return Math.round((val + Number.EPSILON) * 100) / 100;
}

export const LEDGER_HEADERS = [
  'Date',
  'Particulars / Description',
  'Mode',
  'Receipt / Voucher No.',
  'Receipts (₹)',
  'Expenses (₹)',
  'Balance (₹)',
  'DayKey',
] as const;

export const OPENING_ROW_DESCRIPTION = 'Balance brought forward (Opening Balance)';
export const SIGNATURE_LABELS = [
  'Prepared by',
  'Verified by (Treasurer)',
  'Approved by (Secretary)',
] as const;
