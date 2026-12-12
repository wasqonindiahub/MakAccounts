export const ASSOCIATION_NAME = 'MAK The Address Apartment Owners Association (R)';
export const ASSOCIATION_ADDRESS = 'Sturrock Road, Mangalore';
export const ASSOCIATION_FOOTER = `${ASSOCIATION_NAME}  |  ${ASSOCIATION_ADDRESS}`;

export const FY_LABEL = 'Dec 2026 – Dec 2027';
export const FY_START_DATE = '2026-12-01';
export const FY_END_DATE = '2027-12-31';

export const PAYMENT_MODES = [
  'Cash',
  'Bank Transfer',
  'UPI',
  'Cheque',
  'Card',
] as const;

export type PaymentMode = (typeof PAYMENT_MODES)[number];

export interface MonthDefinition {
  index: number; // 0..12
  tabName: string; // e.g. 'Dec-2026'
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

const RAW_MONTHS: Array<{ year: number; month: number }> = [
  { year: 2026, month: 12 },
  { year: 2027, month: 1 },
  { year: 2027, month: 2 },
  { year: 2027, month: 3 },
  { year: 2027, month: 4 },
  { year: 2027, month: 5 },
  { year: 2027, month: 6 },
  { year: 2027, month: 7 },
  { year: 2027, month: 8 },
  { year: 2027, month: 9 },
  { year: 2027, month: 10 },
  { year: 2027, month: 11 },
  { year: 2027, month: 12 },
];

export const FY_MONTHS: MonthDefinition[] = RAW_MONTHS.map(({ year, month }, idx) => {
  const shortMonth = MONTH_NAMES_SHORT[month - 1];
  const fullMonth = MONTH_NAMES_FULL[month - 1];
  const days = getDaysInMonth(year, month);
  const tabName = `${shortMonth}-${year}`;
  const prevRaw = idx > 0 ? RAW_MONTHS[idx - 1] : null;
  const nextRaw = idx < RAW_MONTHS.length - 1 ? RAW_MONTHS[idx + 1] : null;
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

export const FY_MONTH_MAP: Record<string, MonthDefinition> = Object.fromEntries(
  FY_MONTHS.map((m) => [m.tabName, m])
);

export function getMonthDefByTab(tabName: string): MonthDefinition | undefined {
  return FY_MONTH_MAP[tabName];
}

export function getMonthDefForDate(isoDate: string): MonthDefinition | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return undefined;
  const [yStr, mStr, dStr] = isoDate.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  const def = FY_MONTHS.find((m) => m.year === year && m.month === month);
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
 * Format numeric amount in Indian Rupee grouping with 2 decimal places.
 * Example: 123456.5 -> "1,23,456.50", -500 -> "-500.00"
 */
export function formatINR(amount: number | null | undefined, options?: { showSymbol?: boolean; zeroAsDash?: boolean }): string {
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
