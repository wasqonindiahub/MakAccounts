import type { sheets_v4 } from 'googleapis';
import {
  ASSOCIATION_FOOTER,
  ASSOCIATION_NAME,
  LEDGER_HEADERS,
  OPENING_ROW_DESCRIPTION,
  PAYMENT_MODES,
  SIGNATURE_LABELS,
  getActiveFyConfig,
  type FinancialYearConfig,
  type MonthDefinition,
} from '../../src/shared/constants.ts';
import type { AccountConfig } from '../../src/shared/types.ts';

export const SUMMARY_SHEET_ID = 100;
export function getMonthSheetId(monthIndex: number): number {
  return 101 + monthIndex;
}

function hexToRgb(hex: string): { red: number; green: number; blue: number } {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return { red: r, green: g, blue: b };
}

function cellText(val: string, format?: sheets_v4.Schema$CellFormat): sheets_v4.Schema$CellData {
  return {
    userEnteredValue: { stringValue: val },
    userEnteredFormat: format,
  };
}

function cellFormula(formula: string, format?: sheets_v4.Schema$CellFormat): sheets_v4.Schema$CellData {
  return {
    userEnteredValue: { formulaValue: formula },
    userEnteredFormat: format,
  };
}

function cellNumber(num: number, format?: sheets_v4.Schema$CellFormat): sheets_v4.Schema$CellData {
  return {
    userEnteredValue: { numberValue: num },
    userEnteredFormat: format,
  };
}

const CURRENCY_NUMBER_FORMAT: sheets_v4.Schema$NumberFormat = {
  type: 'NUMBER',
  pattern: '#,##0.00;[Red]-#,##0.00;"-"',
};

const DATE_SHEET_FORMAT: sheets_v4.Schema$NumberFormat = {
  type: 'DATE',
  pattern: 'dd-mmm-yy (ddd)',
};

const MONTH_TILE_FORMAT: sheets_v4.Schema$NumberFormat = {
  type: 'DATE',
  pattern: 'mmm-yyyy',
};

const THIN_BORDER: sheets_v4.Schema$Border = {
  style: 'SOLID',
  color: { red: 0.82, green: 0.85, blue: 0.89 },
};

const DARK_BORDER: sheets_v4.Schema$Border = {
  style: 'SOLID_MEDIUM',
  color: { red: 0.15, green: 0.2, blue: 0.28 },
};

const ALL_THIN_BORDERS: sheets_v4.Schema$Borders = {
  top: THIN_BORDER,
  bottom: THIN_BORDER,
  left: THIN_BORDER,
  right: THIN_BORDER,
};

export function buildDateCheckFormula(def: MonthDefinition, lastDataRow: number): string {
  const endY = def.year;
  const endM = def.month;
  const endD = def.daysInMonth;
  return `=IF(AND(COUNTUNIQUE(FILTER(H7:H${lastDataRow},H7:H${lastDataRow}<>""))=${def.daysInMonth},COUNTBLANK(H7:H${lastDataRow})=0,COUNTIF(H7:H${lastDataRow},"<"&DATE(${endY},${endM},1))=0,COUNTIF(H7:H${lastDataRow},">"&DATE(${endY},${endM},${endD}))=0),"✔ All ${def.daysInMonth} dates OK","⚠ DATE MISSING – press Ctrl+Z")`;
}

export function buildRowBalanceFormula(sheetRow: number): string {
  return `=IF(AND(E${sheetRow}="",F${sheetRow}=""),"",$B$4+SUM($E$7:E${sheetRow})-SUM($F$7:F${sheetRow}))`;
}

export function buildSpreadsheetCreateRequest(
  account: AccountConfig,
  fy: FinancialYearConfig = getActiveFyConfig()
): sheets_v4.Schema$Spreadsheet {
  const tabColor = hexToRgb(account.accent_color || '#0F766E');

  const sheets: sheets_v4.Schema$Sheet[] = [
    {
      properties: {
        sheetId: SUMMARY_SHEET_ID,
        title: 'Summary',
        index: 0,
        tabColorStyle: { rgbColor: tabColor },
        gridProperties: {
          rowCount: Math.max(35, fy.monthCount + 20),
          columnCount: 8,
          frozenRowCount: 6,
        },
      },
    },
    ...fy.months.map((m) => ({
      properties: {
        sheetId: getMonthSheetId(m.index),
        title: m.tabName,
        index: m.index + 1,
        gridProperties: {
          rowCount: m.daysInMonth + 25,
          columnCount: 8,
          frozenRowCount: 5, // Freeze panes at A6 -> rows 1..5 frozen
        },
      },
    })),
  ];

  return {
    properties: {
      title: `MAKAccounts — ${account.display_name} (${fy.label})`,
      locale: 'en_IN',
      timeZone: 'Asia/Kolkata',
    },
    sheets,
  };
}

/**
 * Builds all Google Sheets API v4 batchUpdate requests to construct the native workbook
 * (Summary + all configured FY Month tabs) with ordinary A1 formulas, formatting, dropdowns,
 * conditional shading, hidden DayKey column, internal navigation links, and range protections.
 */
export function buildProvisionBatchRequests(
  account: AccountConfig,
  editorEmails: string[],
  fy: FinancialYearConfig = getActiveFyConfig()
): sheets_v4.Schema$Request[] {
  const requests: sheets_v4.Schema$Request[] = [];
  const accentRgb = hexToRgb(account.accent_color || '#0F766E');
  const lightTintRgb =
    account.code === 'SF'
      ? { red: 0.93, green: 0.96, blue: 1.0 }
      : { red: 0.92, green: 0.98, blue: 0.96 };
  const slateHeaderRgb = { red: 0.08, green: 0.13, blue: 0.2 };
  const openingRowRgb = { red: 0.99, green: 0.96, blue: 0.87 };
  const evenDayRgb = { red: 0.96, green: 0.97, blue: 0.99 };
  const totalRowRgb = { red: 0.93, green: 0.95, blue: 0.97 };

  // 1. Build Summary Tab
  requests.push(...buildSummaryTabRequests(account, fy, accentRgb, lightTintRgb, slateHeaderRgb, totalRowRgb, editorEmails));

  // 2. Build all Month Tabs for the active Financial Year
  for (const def of fy.months) {
    requests.push(
      ...buildMonthTabRequests(
        account,
        def,
        accentRgb,
        lightTintRgb,
        slateHeaderRgb,
        openingRowRgb,
        evenDayRgb,
        totalRowRgb,
        editorEmails
      )
    );
  }

  return requests;
}

function buildSummaryTabRequests(
  account: AccountConfig,
  fy: FinancialYearConfig,
  accentRgb: { red: number; green: number; blue: number },
  lightTintRgb: { red: number; green: number; blue: number },
  slateHeaderRgb: { red: number; green: number; blue: number },
  totalRowRgb: { red: number; green: number; blue: number },
  editorEmails: string[]
): sheets_v4.Schema$Request[] {
  const sheetId = SUMMARY_SHEET_ID;
  const reqs: sheets_v4.Schema$Request[] = [];
  const M = fy.monthCount; // e.g., 13 for Dec-2026..Dec-2027, 12 for Jan-2028..Dec-2028
  const lastMonthRow1 = 6 + M; // 1-based: 19 for 13 months, 18 for 12 months
  const totalRow1 = 7 + M; // 1-based: 20 for 13 months, 19 for 12 months
  const totalRow0 = totalRow1 - 1;
  const notesHeaderRow0 = totalRow0 + 2; // 21 for 13 months
  const notesBodyStart0 = notesHeaderRow0 + 1;
  const notesBodyEnd0 = notesBodyStart0 + 3;
  const footerRow0 = notesBodyEnd0 + 1;
  const firstTabRef = `'${fy.firstMonthTab}'!B4`;

  // Merges
  const merges: Array<[number, number, number, number]> = [
    [0, 1, 0, 7], // A1:G1 title
    [1, 2, 0, 7], // A2:G2 subtitle
    [2, 3, 0, 2], // A3:B3 Opening tile header
    [3, 4, 0, 2], // A4:B4 Opening tile value
    [2, 3, 2, 4], // C3:D3 Receipts tile header
    [3, 4, 2, 4], // C4:D4 Receipts tile value
    [2, 3, 4, 5], // E3 Expenses
    [3, 4, 4, 5], // E4
    [2, 3, 5, 7], // F3:G3 Current Balance header
    [3, 4, 5, 7], // F4:G4 Current Balance value
    [totalRow0, totalRow0 + 1, 0, 2], // TOTAL FOR THE PERIOD
    [notesHeaderRow0, notesHeaderRow0 + 1, 0, 7], // Usage Notes header
    [notesBodyStart0, notesBodyEnd0, 0, 7], // Usage Notes body
    [footerRow0, footerRow0 + 1, 0, 7], // Footer
  ];

  for (const [r1, r2, c1, c2] of merges) {
    reqs.push({
      mergeCells: {
        range: { sheetId, startRowIndex: r1, endRowIndex: r2, startColumnIndex: c1, endColumnIndex: c2 },
        mergeType: 'MERGE_ALL',
      },
    });
  }

  // Row 1: Title
  reqs.push({
    updateCells: {
      start: { sheetId, rowIndex: 0, columnIndex: 0 },
      fields: 'userEnteredValue,userEnteredFormat',
      rows: [
        {
          values: [
            cellText(`${account.sheet_title} — Annual Summary / Dashboard • ${fy.label}`, {
              backgroundColor: accentRgb,
              textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, bold: true, fontSize: 13 },
              horizontalAlignment: 'LEFT',
              verticalAlignment: 'MIDDLE',
            }),
          ],
        },
        {
          values: [
            cellText(`${ASSOCIATION_NAME}  |  Sturrock Road, Mangalore`, {
              backgroundColor: lightTintRgb,
              textFormat: { foregroundColor: { red: 0.15, green: 0.2, blue: 0.28 }, bold: false, fontSize: 10 },
              horizontalAlignment: 'LEFT',
              verticalAlignment: 'MIDDLE',
            }),
          ],
        },
        // Row 3: 4 Tile Headers
        {
          values: [
            cellText(`OPENING BALANCE (${fy.firstMonthShort.toUpperCase()}) (₹)`, {
              backgroundColor: slateHeaderRgb,
              textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, bold: true, fontSize: 9 },
              horizontalAlignment: 'CENTER',
              borders: ALL_THIN_BORDERS,
            }),
            {},
            cellText('TOTAL RECEIPTS (₹)', {
              backgroundColor: slateHeaderRgb,
              textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, bold: true, fontSize: 9 },
              horizontalAlignment: 'CENTER',
              borders: ALL_THIN_BORDERS,
            }),
            {},
            cellText('TOTAL EXPENSES (₹)', {
              backgroundColor: slateHeaderRgb,
              textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, bold: true, fontSize: 9 },
              horizontalAlignment: 'CENTER',
              borders: ALL_THIN_BORDERS,
            }),
            cellText('CURRENT BALANCE (₹)', {
              backgroundColor: accentRgb,
              textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, bold: true, fontSize: 9 },
              horizontalAlignment: 'CENTER',
              borders: ALL_THIN_BORDERS,
            }),
            {},
          ],
        },
        // Row 4: 4 Tile Values
        {
          values: [
            cellFormula(`=${firstTabRef}`, {
              numberFormat: CURRENCY_NUMBER_FORMAT,
              textFormat: { bold: true, fontSize: 12 },
              horizontalAlignment: 'RIGHT',
              borders: ALL_THIN_BORDERS,
            }),
            {},
            cellFormula(`=SUM(D7:D${lastMonthRow1})`, {
              numberFormat: CURRENCY_NUMBER_FORMAT,
              textFormat: { bold: true, fontSize: 12, foregroundColor: { red: 0.08, green: 0.5, blue: 0.24 } },
              horizontalAlignment: 'RIGHT',
              borders: ALL_THIN_BORDERS,
            }),
            {},
            cellFormula(`=SUM(E7:E${lastMonthRow1})`, {
              numberFormat: CURRENCY_NUMBER_FORMAT,
              textFormat: { bold: true, fontSize: 12, foregroundColor: { red: 0.72, green: 0.11, blue: 0.11 } },
              horizontalAlignment: 'RIGHT',
              borders: ALL_THIN_BORDERS,
            }),
            cellFormula(`=${firstTabRef}+SUM(D7:D${lastMonthRow1})-SUM(E7:E${lastMonthRow1})`, {
              backgroundColor: lightTintRgb,
              numberFormat: CURRENCY_NUMBER_FORMAT,
              textFormat: { bold: true, fontSize: 12 },
              horizontalAlignment: 'RIGHT',
              borders: ALL_THIN_BORDERS,
            }),
            {},
          ],
        },
        { values: [] }, // Row 5 spacer
        // Row 6: Table Headers
        {
          values: ['#', 'Month', 'Opening (₹)', 'Receipts (₹)', 'Expenses (₹)', 'Net Surplus/(Deficit) (₹)', 'Closing (₹)'].map(
            (h, idx) =>
              cellText(h, {
                backgroundColor: slateHeaderRgb,
                textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, bold: true, fontSize: 10 },
                horizontalAlignment: idx >= 2 ? 'RIGHT' : idx === 0 ? 'CENTER' : 'LEFT',
                verticalAlignment: 'MIDDLE',
                borders: ALL_THIN_BORDERS,
              })
          ),
        },
      ],
    },
  });

  // Rows 7..(6+M): Months table (plain cell references so Sheets auto-adjusts on inserts)
  const monthRows: sheets_v4.Schema$RowData[] = fy.months.map((m) => {
    const tab = `'${m.tabName}'`;
    const gid = getMonthSheetId(m.index);
    const visCond = `OR(TODAY()>=DATE(${m.year},${m.month},1),${tab}!E4>0,${tab}!F4>0)`;
    return {
      values: [
        cellNumber(m.index + 1, { horizontalAlignment: 'CENTER', borders: ALL_THIN_BORDERS }),
        cellFormula(`=HYPERLINK("#gid=${gid}","${m.tabName}")`, {
          textFormat: { bold: true, foregroundColor: accentRgb },
          horizontalAlignment: 'LEFT',
          borders: ALL_THIN_BORDERS,
        }),
        cellFormula(`=IF(${visCond},${tab}!B4,"")`, {
          numberFormat: CURRENCY_NUMBER_FORMAT,
          horizontalAlignment: 'RIGHT',
          borders: ALL_THIN_BORDERS,
        }),
        cellFormula(`=IF(${visCond},${tab}!E4,"")`, {
          numberFormat: CURRENCY_NUMBER_FORMAT,
          horizontalAlignment: 'RIGHT',
          borders: ALL_THIN_BORDERS,
        }),
        cellFormula(`=IF(${visCond},${tab}!F4,"")`, {
          numberFormat: CURRENCY_NUMBER_FORMAT,
          horizontalAlignment: 'RIGHT',
          borders: ALL_THIN_BORDERS,
        }),
        cellFormula(`=IF(${visCond},${tab}!E4-${tab}!F4,"")`, {
          numberFormat: CURRENCY_NUMBER_FORMAT,
          horizontalAlignment: 'RIGHT',
          borders: ALL_THIN_BORDERS,
        }),
        cellFormula(`=IF(${visCond},${tab}!G4,"")`, {
          numberFormat: CURRENCY_NUMBER_FORMAT,
          textFormat: { bold: true },
          horizontalAlignment: 'RIGHT',
          borders: ALL_THIN_BORDERS,
        }),
      ],
    };
  });

  // TOTAL FOR THE PERIOD
  const totalRow: sheets_v4.Schema$RowData = {
    values: [
      cellText('TOTAL FOR THE PERIOD', {
        backgroundColor: totalRowRgb,
        textFormat: { bold: true, fontSize: 10 },
        horizontalAlignment: 'LEFT',
        borders: { top: DARK_BORDER, bottom: DARK_BORDER, left: THIN_BORDER, right: THIN_BORDER },
      }),
      {},
      cellFormula(`=${firstTabRef}`, {
        backgroundColor: totalRowRgb,
        numberFormat: CURRENCY_NUMBER_FORMAT,
        textFormat: { bold: true },
        horizontalAlignment: 'RIGHT',
        borders: { top: DARK_BORDER, bottom: DARK_BORDER, left: THIN_BORDER, right: THIN_BORDER },
      }),
      cellFormula(`=SUM(D7:D${lastMonthRow1})`, {
        backgroundColor: totalRowRgb,
        numberFormat: CURRENCY_NUMBER_FORMAT,
        textFormat: { bold: true },
        horizontalAlignment: 'RIGHT',
        borders: { top: DARK_BORDER, bottom: DARK_BORDER, left: THIN_BORDER, right: THIN_BORDER },
      }),
      cellFormula(`=SUM(E7:E${lastMonthRow1})`, {
        backgroundColor: totalRowRgb,
        numberFormat: CURRENCY_NUMBER_FORMAT,
        textFormat: { bold: true },
        horizontalAlignment: 'RIGHT',
        borders: { top: DARK_BORDER, bottom: DARK_BORDER, left: THIN_BORDER, right: THIN_BORDER },
      }),
      cellFormula(`=D${totalRow1}-E${totalRow1}`, {
        backgroundColor: totalRowRgb,
        numberFormat: CURRENCY_NUMBER_FORMAT,
        textFormat: { bold: true },
        horizontalAlignment: 'RIGHT',
        borders: { top: DARK_BORDER, bottom: DARK_BORDER, left: THIN_BORDER, right: THIN_BORDER },
      }),
      cellFormula(`=C${totalRow1}+D${totalRow1}-E${totalRow1}`, {
        backgroundColor: lightTintRgb,
        numberFormat: CURRENCY_NUMBER_FORMAT,
        textFormat: { bold: true },
        horizontalAlignment: 'RIGHT',
        borders: { top: DARK_BORDER, bottom: DARK_BORDER, left: THIN_BORDER, right: THIN_BORDER },
      }),
    ],
  };

  reqs.push({
    updateCells: {
      start: { sheetId, rowIndex: 6, columnIndex: 0 },
      fields: 'userEnteredValue,userEnteredFormat',
      rows: [...monthRows, totalRow],
    },
  });

  // Usage Notes + Footer
  reqs.push({
    updateCells: {
      start: { sheetId, rowIndex: notesHeaderRow0, columnIndex: 0 },
      fields: 'userEnteredValue,userEnteredFormat',
      rows: [
        {
          values: [
            cellText('Usage Notes & Governance', {
              backgroundColor: totalRowRgb,
              textFormat: { bold: true, fontSize: 10 },
              borders: ALL_THIN_BORDERS,
            }),
          ],
        },
        {
          values: [
            cellText(
              '1. This spreadsheet is the official view-only record maintained automatically by the MAKAccounts web application.\n' +
                '2. Do not manually edit formulas, dates, or rows. All receipts and expenses must be recorded through MAKAccounts.\n' +
                `3. Opening balance is configured once in ${fy.firstMonthTab}; every subsequent month carries forward automatically from the prior month closing balance.`,
              {
                wrapStrategy: 'WRAP',
                verticalAlignment: 'TOP',
                textFormat: { fontSize: 9, foregroundColor: { red: 0.28, green: 0.34, blue: 0.42 } },
                borders: ALL_THIN_BORDERS,
              }
            ),
          ],
        },
        { values: [] },
        { values: [] },
        { values: [] },
        {
          values: [
            cellText(ASSOCIATION_FOOTER, {
              textFormat: { italic: true, fontSize: 9, foregroundColor: { red: 0.4, green: 0.45, blue: 0.52 } },
              horizontalAlignment: 'CENTER',
            }),
          ],
        },
      ],
    },
  });

  // Column widths
  const colWidths = [55, 160, 150, 150, 150, 175, 160];
  colWidths.forEach((px, idx) => {
    reqs.push({
      updateDimensionProperties: {
        range: { sheetId, dimension: 'COLUMNS', startIndex: idx, endIndex: idx + 1 },
        properties: { pixelSize: px },
        fields: 'pixelSize',
      },
    });
  });

  // Protect entire Summary tab
  reqs.push({
    addProtectedRange: {
      protectedRange: {
        range: { sheetId },
        description: 'Summary tab is read-only and managed by MAKAccounts',
        warningOnly: false,
        editors: { users: editorEmails },
      },
    },
  });

  return reqs;
}

function buildMonthTabRequests(
  account: AccountConfig,
  def: MonthDefinition,
  accentRgb: { red: number; green: number; blue: number },
  lightTintRgb: { red: number; green: number; blue: number },
  slateHeaderRgb: { red: number; green: number; blue: number },
  openingRowRgb: { red: number; green: number; blue: number },
  evenDayRgb: { red: number; green: number; blue: number },
  totalRowRgb: { red: number; green: number; blue: number },
  editorEmails: string[]
): sheets_v4.Schema$Request[] {
  const sheetId = getMonthSheetId(def.index);
  const reqs: sheets_v4.Schema$Request[] = [];
  const D = def.daysInMonth;
  const lastDataRow = 6 + D; // 1-based: 37 (31-day), 36 (30-day), 34 (Feb)
  const totalRow1 = 7 + D; // 38 (31-day), 37 (30-day), 35 (Feb)
  const balanceRow1 = 8 + D;
  const sigRow1 = 11 + D; // 3 rows below balance row
  const footerRow1 = 13 + D;

  // Merges
  const merges: Array<[number, number, number, number]> = [
    [0, 1, 0, 4], // A1:D1 Association name
    [0, 1, 4, 7], // E1:G1 Account Title
    [1, 2, 2, 5], // C2:E2 Summary link
    [2, 3, 1, 4], // B3:D3 Opening Balance tile label
    [3, 4, 1, 4], // B4:D4 Opening Balance tile value (stored in B4)
    [totalRow1 - 1, totalRow1, 0, 4], // A(7+D):D(7+D) TOTAL
    [balanceRow1 - 1, balanceRow1, 3, 6], // D(8+D):F(8+D) Balance in Account
    [sigRow1 - 1, sigRow1, 0, 2], // Prepared by
    [sigRow1 - 1, sigRow1, 2, 5], // Verified by (Treasurer)
    [sigRow1 - 1, sigRow1, 5, 7], // Approved by (Secretary)
    [footerRow1 - 1, footerRow1, 0, 7], // Footer
  ];

  for (const [r1, r2, c1, c2] of merges) {
    reqs.push({
      mergeCells: {
        range: { sheetId, startRowIndex: r1, endRowIndex: r2, startColumnIndex: c1, endColumnIndex: c2 },
        mergeType: 'MERGE_ALL',
      },
    });
  }

  const prevLinkCell = def.prevTab
    ? cellFormula(`=HYPERLINK("#gid=${getMonthSheetId(def.index - 1)}","◀ Prev Month")`, {
        textFormat: { bold: true, foregroundColor: accentRgb, fontSize: 9 },
        horizontalAlignment: 'LEFT',
      })
    : cellText('', {});

  const nextLinkCell = def.nextTab
    ? cellFormula(`=HYPERLINK("#gid=${getMonthSheetId(def.index + 1)}","Next Month ▶")`, {
        textFormat: { bold: true, foregroundColor: accentRgb, fontSize: 9 },
        horizontalAlignment: 'RIGHT',
      })
    : cellText('', {});

  const openingValueCell =
    def.index === 0
      ? cellNumber(account.opening_balance, {
          numberFormat: CURRENCY_NUMBER_FORMAT,
          textFormat: { bold: true, fontSize: 11 },
          horizontalAlignment: 'RIGHT',
          borders: ALL_THIN_BORDERS,
        })
      : cellFormula(`='${def.prevTab}'!G4`, {
          numberFormat: CURRENCY_NUMBER_FORMAT,
          textFormat: { bold: true, fontSize: 11 },
          horizontalAlignment: 'RIGHT',
          borders: ALL_THIN_BORDERS,
        });

  // Rows 1..6
  reqs.push({
    updateCells: {
      start: { sheetId, rowIndex: 0, columnIndex: 0 },
      fields: 'userEnteredValue,userEnteredFormat',
      rows: [
        // Row 1: Association + E1:G1 Account Title
        {
          values: [
            cellText(ASSOCIATION_NAME, {
              textFormat: { bold: true, fontSize: 11, foregroundColor: slateHeaderRgb },
              verticalAlignment: 'MIDDLE',
            }),
            {},
            {},
            {},
            cellText(account.sheet_title, {
              backgroundColor: accentRgb,
              textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, bold: true, fontSize: 13 },
              horizontalAlignment: 'CENTER',
              verticalAlignment: 'MIDDLE',
            }),
            {},
            {},
          ],
        },
        // Row 2: Navigation & Date Safety Check
        {
          values: [
            prevLinkCell,
            cellFormula(buildDateCheckFormula(def, lastDataRow), {
              textFormat: { bold: true, fontSize: 9, foregroundColor: { red: 0.08, green: 0.5, blue: 0.24 } },
              horizontalAlignment: 'CENTER',
            }),
            cellFormula(`=HYPERLINK("#gid=${SUMMARY_SHEET_ID}","⌂ Summary / Dashboard")`, {
              textFormat: { bold: true, fontSize: 9, foregroundColor: accentRgb },
              horizontalAlignment: 'CENTER',
            }),
            {},
            {},
            cellText('', {}),
            nextLinkCell,
          ],
        },
        // Row 3: Tile Headers
        {
          values: [
            cellText('MONTH', {
              backgroundColor: slateHeaderRgb,
              textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, bold: true, fontSize: 9 },
              horizontalAlignment: 'CENTER',
              borders: ALL_THIN_BORDERS,
            }),
            cellText('OPENING BALANCE (₹)', {
              backgroundColor: slateHeaderRgb,
              textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, bold: true, fontSize: 9 },
              horizontalAlignment: 'CENTER',
              borders: ALL_THIN_BORDERS,
            }),
            {},
            {},
            cellText('TOTAL RECEIPTS (₹)', {
              backgroundColor: slateHeaderRgb,
              textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, bold: true, fontSize: 9 },
              horizontalAlignment: 'CENTER',
              borders: ALL_THIN_BORDERS,
            }),
            cellText('TOTAL EXPENSES (₹)', {
              backgroundColor: slateHeaderRgb,
              textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, bold: true, fontSize: 9 },
              horizontalAlignment: 'CENTER',
              borders: ALL_THIN_BORDERS,
            }),
            cellText('CLOSING BALANCE (₹)', {
              backgroundColor: accentRgb,
              textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, bold: true, fontSize: 9 },
              horizontalAlignment: 'CENTER',
              borders: ALL_THIN_BORDERS,
            }),
          ],
        },
        // Row 4: Tile Values
        {
          values: [
            cellFormula(`=DATE(${def.year},${def.month},1)`, {
              numberFormat: MONTH_TILE_FORMAT,
              textFormat: { bold: true, fontSize: 11 },
              horizontalAlignment: 'CENTER',
              borders: ALL_THIN_BORDERS,
            }),
            openingValueCell,
            {},
            {},
            cellFormula(`=E${totalRow1}`, {
              numberFormat: CURRENCY_NUMBER_FORMAT,
              textFormat: { bold: true, fontSize: 11, foregroundColor: { red: 0.08, green: 0.5, blue: 0.24 } },
              horizontalAlignment: 'RIGHT',
              borders: ALL_THIN_BORDERS,
            }),
            cellFormula(`=F${totalRow1}`, {
              numberFormat: CURRENCY_NUMBER_FORMAT,
              textFormat: { bold: true, fontSize: 11, foregroundColor: { red: 0.72, green: 0.11, blue: 0.11 } },
              horizontalAlignment: 'RIGHT',
              borders: ALL_THIN_BORDERS,
            }),
            cellFormula(`=G${totalRow1}`, {
              backgroundColor: lightTintRgb,
              numberFormat: CURRENCY_NUMBER_FORMAT,
              textFormat: { bold: true, fontSize: 11 },
              horizontalAlignment: 'RIGHT',
              borders: ALL_THIN_BORDERS,
            }),
          ],
        },
        // Row 5: Column Headers
        {
          values: LEDGER_HEADERS.map((h, idx) =>
            cellText(h, {
              backgroundColor: slateHeaderRgb,
              textFormat: { foregroundColor: { red: 1, green: 1, blue: 1 }, bold: true, fontSize: 10 },
              horizontalAlignment: idx >= 4 && idx <= 6 ? 'RIGHT' : idx === 0 || idx === 2 ? 'CENTER' : 'LEFT',
              verticalAlignment: 'MIDDLE',
              borders: ALL_THIN_BORDERS,
            })
          ),
        },
        // Row 6: Opening Row
        {
          values: [
            cellFormula(`=DATE(${def.year},${def.month},1)`, {
              backgroundColor: openingRowRgb,
              numberFormat: DATE_SHEET_FORMAT,
              textFormat: { bold: true, fontSize: 9 },
              horizontalAlignment: 'CENTER',
              borders: ALL_THIN_BORDERS,
            }),
            cellText(OPENING_ROW_DESCRIPTION, {
              backgroundColor: openingRowRgb,
              textFormat: { bold: true, italic: true, fontSize: 10 },
              borders: ALL_THIN_BORDERS,
            }),
            cellText('', { backgroundColor: openingRowRgb, borders: ALL_THIN_BORDERS }),
            cellText('', { backgroundColor: openingRowRgb, borders: ALL_THIN_BORDERS }),
            cellText('', { backgroundColor: openingRowRgb, borders: ALL_THIN_BORDERS }),
            cellText('', { backgroundColor: openingRowRgb, borders: ALL_THIN_BORDERS }),
            cellFormula('=$B$4', {
              backgroundColor: openingRowRgb,
              numberFormat: CURRENCY_NUMBER_FORMAT,
              textFormat: { bold: true, fontSize: 10 },
              horizontalAlignment: 'RIGHT',
              borders: ALL_THIN_BORDERS,
            }),
            cellText('', { backgroundColor: openingRowRgb }),
          ],
        },
      ],
    },
  });

  // Rows 7 .. 6+D (One main row per calendar day)
  const dayRows: sheets_v4.Schema$RowData[] = [];
  for (let d = 1; d <= D; d++) {
    const r = 6 + d; // 1-based row number
    dayRows.push({
      values: [
        cellFormula(`=H${r}`, {
          numberFormat: DATE_SHEET_FORMAT,
          textFormat: { fontSize: 9 },
          horizontalAlignment: 'CENTER',
          borders: ALL_THIN_BORDERS,
        }),
        cellText('', { textFormat: { fontSize: 10 }, borders: ALL_THIN_BORDERS }),
        cellText('', { textFormat: { fontSize: 9 }, horizontalAlignment: 'CENTER', borders: ALL_THIN_BORDERS }),
        cellText('', { textFormat: { fontSize: 9 }, borders: ALL_THIN_BORDERS }),
        cellText('', { numberFormat: CURRENCY_NUMBER_FORMAT, horizontalAlignment: 'RIGHT', borders: ALL_THIN_BORDERS }),
        cellText('', { numberFormat: CURRENCY_NUMBER_FORMAT, horizontalAlignment: 'RIGHT', borders: ALL_THIN_BORDERS }),
        cellFormula(buildRowBalanceFormula(r), {
          numberFormat: CURRENCY_NUMBER_FORMAT,
          textFormat: { bold: true, fontSize: 10 },
          horizontalAlignment: 'RIGHT',
          borders: ALL_THIN_BORDERS,
        }),
        cellFormula(`=DATE(${def.year},${def.month},${d})`, {
          numberFormat: { type: 'DATE', pattern: 'yyyy-mm-dd' },
        }),
      ],
    });
  }

  // Row 7+D: TOTAL
  const totalRowData: sheets_v4.Schema$RowData = {
    values: [
      cellText('TOTAL', {
        backgroundColor: totalRowRgb,
        textFormat: { bold: true, fontSize: 10 },
        horizontalAlignment: 'RIGHT',
        borders: { top: DARK_BORDER, bottom: DARK_BORDER, left: THIN_BORDER, right: THIN_BORDER },
      }),
      {},
      {},
      {},
      cellFormula(`=SUM(E7:E${lastDataRow})`, {
        backgroundColor: totalRowRgb,
        numberFormat: CURRENCY_NUMBER_FORMAT,
        textFormat: { bold: true, fontSize: 10 },
        horizontalAlignment: 'RIGHT',
        borders: { top: DARK_BORDER, bottom: DARK_BORDER, left: THIN_BORDER, right: THIN_BORDER },
      }),
      cellFormula(`=SUM(F7:F${lastDataRow})`, {
        backgroundColor: totalRowRgb,
        numberFormat: CURRENCY_NUMBER_FORMAT,
        textFormat: { bold: true, fontSize: 10 },
        horizontalAlignment: 'RIGHT',
        borders: { top: DARK_BORDER, bottom: DARK_BORDER, left: THIN_BORDER, right: THIN_BORDER },
      }),
      cellFormula(`=B4+E${totalRow1}-F${totalRow1}`, {
        backgroundColor: totalRowRgb,
        numberFormat: CURRENCY_NUMBER_FORMAT,
        textFormat: { bold: true, fontSize: 10 },
        horizontalAlignment: 'RIGHT',
        borders: { top: DARK_BORDER, bottom: DARK_BORDER, left: THIN_BORDER, right: THIN_BORDER },
      }),
    ],
  };

  // Row 8+D: Balance in [Account]
  const balanceRowData: sheets_v4.Schema$RowData = {
    values: [
      cellText('', {}),
      cellText('', {}),
      cellText('', {}),
      cellText(account.balance_label, {
        backgroundColor: lightTintRgb,
        textFormat: { bold: true, fontSize: 10 },
        horizontalAlignment: 'RIGHT',
        borders: ALL_THIN_BORDERS,
      }),
      {},
      {},
      cellFormula(`=G${totalRow1}`, {
        backgroundColor: lightTintRgb,
        numberFormat: CURRENCY_NUMBER_FORMAT,
        textFormat: { bold: true, fontSize: 11 },
        horizontalAlignment: 'RIGHT',
        borders: ALL_THIN_BORDERS,
      }),
    ],
  };

  // Spacer rows (9+D, 10+D) + Signature row (11+D) + Spacer (12+D) + Footer (13+D)
  const sigRowData: sheets_v4.Schema$RowData = {
    values: [
      cellText(SIGNATURE_LABELS[0], {
        textFormat: { bold: true, fontSize: 9 },
        horizontalAlignment: 'CENTER',
        borders: { top: DARK_BORDER },
      }),
      {},
      cellText(SIGNATURE_LABELS[1], {
        textFormat: { bold: true, fontSize: 9 },
        horizontalAlignment: 'CENTER',
        borders: { top: DARK_BORDER },
      }),
      {},
      {},
      cellText(SIGNATURE_LABELS[2], {
        textFormat: { bold: true, fontSize: 9 },
        horizontalAlignment: 'CENTER',
        borders: { top: DARK_BORDER },
      }),
      {},
    ],
  };

  const footerRowData: sheets_v4.Schema$RowData = {
    values: [
      cellText(ASSOCIATION_FOOTER, {
        textFormat: { italic: true, fontSize: 9, foregroundColor: { red: 0.4, green: 0.45, blue: 0.52 } },
        horizontalAlignment: 'CENTER',
      }),
    ],
  };

  reqs.push({
    updateCells: {
      start: { sheetId, rowIndex: 6, columnIndex: 0 },
      fields: 'userEnteredValue,userEnteredFormat',
      rows: [
        ...dayRows,
        totalRowData,
        balanceRowData,
        { values: [] },
        { values: [] },
        sigRowData,
        { values: [] },
        footerRowData,
      ],
    },
  });

  // Data validation: Mode dropdown (C7:C{lastDataRow})
  reqs.push({
    setDataValidation: {
      range: {
        sheetId,
        startRowIndex: 6,
        endRowIndex: lastDataRow,
        startColumnIndex: 2,
        endColumnIndex: 3,
      },
      rule: {
        condition: {
          type: 'ONE_OF_LIST',
          values: PAYMENT_MODES.map((m) => ({ userEnteredValue: m })),
        },
        showCustomUi: true,
        strict: true,
      },
    },
  });

  // Data validation: Receipts & Expenses >= 0 (E7:F{lastDataRow})
  reqs.push({
    setDataValidation: {
      range: {
        sheetId,
        startRowIndex: 6,
        endRowIndex: lastDataRow,
        startColumnIndex: 4,
        endColumnIndex: 6,
      },
      rule: {
        condition: {
          type: 'NUMBER_GREATER_THAN_EQ',
          values: [{ userEnteredValue: '0' }],
        },
        strict: true,
      },
    },
  });

  // Conditional formatting: Alternating shading on even days (based on DAY($H7))
  reqs.push({
    addConditionalFormatRule: {
      index: 0,
      rule: {
        ranges: [
          {
            sheetId,
            startRowIndex: 6,
            endRowIndex: lastDataRow,
            startColumnIndex: 0,
            endColumnIndex: 7,
          },
        ],
        booleanRule: {
          condition: {
            type: 'CUSTOM_FORMULA',
            values: [{ userEnteredValue: '=ISEVEN(DAY($H7))' }],
          },
          format: {
            backgroundColor: evenDayRgb,
          },
        },
      },
    },
  });

  // Hide DayKey column H (index 7)
  reqs.push({
    updateDimensionProperties: {
      range: { sheetId, dimension: 'COLUMNS', startIndex: 7, endIndex: 8 },
      properties: { hiddenByUser: true, pixelSize: 95 },
      fields: 'hiddenByUser,pixelSize',
    },
  });

  // Set column widths A..G
  const colWidths = [135, 320, 120, 145, 130, 130, 145];
  colWidths.forEach((px, idx) => {
    reqs.push({
      updateDimensionProperties: {
        range: { sheetId, dimension: 'COLUMNS', startIndex: idx, endIndex: idx + 1 },
        properties: { pixelSize: px },
        fields: 'pixelSize',
      },
    });
  });

  // Named Print Area A1:G(footerRow1)
  reqs.push({
    addNamedRange: {
      namedRange: {
        name: `${account.code}_${def.tabName.replace('-', '_')}_PrintArea`,
        range: {
          sheetId,
          startRowIndex: 0,
          endRowIndex: footerRow1,
          startColumnIndex: 0,
          endColumnIndex: 7,
        },
      },
    },
  });

  // Protect the entire month sheet so only service account + admin can edit
  reqs.push({
    addProtectedRange: {
      protectedRange: {
        range: { sheetId },
        description: `${account.code} ${def.tabName} managed exclusively by MAKAccounts`,
        warningOnly: false,
        editors: { users: editorEmails },
      },
    },
  });

  return reqs;
}
