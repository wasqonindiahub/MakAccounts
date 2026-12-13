import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Home,
  Pencil,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import {
  ASSOCIATION_FOOTER,
  OPENING_ROW_DESCRIPTION,
  SIGNATURE_LABELS,
  formatDateSheet,
  formatINR,
  type FinancialYearConfig,
} from '../shared/constants.ts';
import type { LedgerRow, MonthLedgerData } from '../shared/types.ts';
import { Button, Input, Select } from './ui/primitives.tsx';

interface MonthLedgerViewProps {
  ledger: MonthLedgerData | null;
  fy: FinancialYearConfig;
  loading: boolean;
  readOnly?: boolean;
  onSelectMonth: (monthTab: string) => void;
  onBackToDashboard: () => void;
  onOpenAddEntry: (prefillDate?: string) => void;
  onEditRow: (row: LedgerRow) => void;
  onDeleteRow: (row: LedgerRow) => void;
  onExportPdf: () => void;
  exportingPdf: boolean;
}

export function MonthLedgerView({
  ledger,
  fy,
  loading,
  readOnly = false,
  onSelectMonth,
  onBackToDashboard,
  onOpenAddEntry,
  onEditRow,
  onDeleteRow,
  onExportPdf,
  exportingPdf,
}: MonthLedgerViewProps) {
  const [search, setSearch] = useState('');
  const [entriesOnly, setEntriesOnly] = useState(false);

  const filteredRows = useMemo(() => {
    if (!ledger) return [];
    const q = search.trim().toLowerCase();
    return ledger.rows.filter((row) => {
      if (entriesOnly && !row.hasEntry) return false;
      if (!q) return true;
      return (
        row.dateFormatted.toLowerCase().includes(q) ||
        row.dayKey.includes(q) ||
        row.particulars.toLowerCase().includes(q) ||
        row.voucherNo.toLowerCase().includes(q) ||
        row.mode.toLowerCase().includes(q)
      );
    });
  }, [ledger, search, entriesOnly]);

  if (loading && !ledger) {
    return (
      <div className="space-y-4">
        <div className="h-24 rounded-lg border border-slate-200 bg-white animate-pulse" />
        <div className="h-[540px] rounded-lg border border-slate-200 bg-white animate-pulse" />
      </div>
    );
  }

  if (!ledger) {
    return (
      <div className="rounded-lg border border-slate-200 bg-white p-10 text-center text-sm text-slate-600">
        Select an account and month to view its ledger.
      </div>
    );
  }

  const isSF = ledger.account.code === 'SF';
  const bannerBg = isSF ? 'bg-blue-900' : 'bg-emerald-900';
  const closingTint = isSF ? 'bg-blue-50/80 text-blue-950' : 'bg-emerald-50/80 text-emerald-950';

  return (
    <div className="space-y-4">
      {/* Integrity Error Alert if sheet was altered outside app */}
      {!ledger.structureValid && (
        <div className="rounded-lg border border-red-300 bg-red-50 px-5 py-4 text-sm text-red-900 flex items-start gap-3">
          <AlertTriangle className="h-5 w-5 text-red-700 shrink-0 mt-0.5" />
          <div>
            <p className="font-semibold">Sheet structure integrity warning</p>
            <p className="mt-0.5 text-xs text-red-800">
              {ledger.structureError || 'This month tab failed structural validation. Writes are blocked until an administrator verifies or reprovisions the sheet.'}
            </p>
          </div>
        </div>
      )}

      {/* Main Sheet Paper Container mirroring the exact workbook */}
      <div className="rounded-lg border border-slate-200 bg-white overflow-hidden shadow-xs">
        {/* Row 1 & Row 2 equivalent: Account Title + Month Navigation + Date Safety Check */}
        <div className="border-b border-slate-200 px-5 py-4 flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-3">
            <span
              className={`inline-block rounded px-3 py-1.5 text-xs font-bold tracking-wide text-white ${bannerBg}`}
            >
              {ledger.account.sheet_title}
            </span>
            <div className="flex items-center gap-1.5 text-xs font-semibold">
              {ledger.dateCheck.ok ? (
                <span className="inline-flex items-center gap-1 text-emerald-700">
                  <CheckCircle2 className="h-4 w-4" />
                  {ledger.dateCheck.message}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 text-red-700">
                  <AlertTriangle className="h-4 w-4" />
                  {ledger.dateCheck.message}
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" onClick={onBackToDashboard}>
              <Home className="h-3.5 w-3.5" />
              Summary
            </Button>

            <div className="flex items-center gap-1">
              <Button
                size="icon"
                variant="outline"
                disabled={!ledger.prevTab}
                onClick={() => ledger.prevTab && onSelectMonth(ledger.prevTab)}
                aria-label="Previous month"
                title={ledger.prevTab ? `Prev: ${ledger.prevTab}` : 'First month of FY'}
              >
                <ChevronLeft className="h-4 w-4" />
              </Button>
              <Select
                aria-label="Select month tab"
                value={ledger.monthTab}
                onChange={(e) => onSelectMonth(e.target.value)}
                className="h-9 w-36 text-xs font-semibold"
              >
                {fy.months.map((m) => (
                  <option key={m.tabName} value={m.tabName}>
                    {m.tabName}
                  </option>
                ))}
              </Select>
              <Button
                size="icon"
                variant="outline"
                disabled={!ledger.nextTab}
                onClick={() => ledger.nextTab && onSelectMonth(ledger.nextTab)}
                aria-label="Next month"
                title={ledger.nextTab ? `Next: ${ledger.nextTab}` : 'Last month of FY'}
              >
                <ChevronRight className="h-4 w-4" />
              </Button>
            </div>

            <Button size="sm" variant="outline" onClick={onExportPdf} disabled={exportingPdf}>
              <Download className="h-3.5 w-3.5" />
              {exportingPdf ? 'Exporting...' : 'Export PDF'}
            </Button>

            {!readOnly && ledger.account.spreadsheet_url && (
              <a
                href={ledger.account.spreadsheet_url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex h-9 items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 text-xs font-medium text-slate-800 hover:bg-slate-50 whitespace-nowrap shrink-0"
              >
                Google Sheets
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            )}

            {!readOnly && (
              <Button
                size="sm"
                onClick={() => onOpenAddEntry(ledger.firstDateISO)}
                className={isSF ? 'bg-blue-800 hover:bg-blue-900 text-white' : 'bg-emerald-800 hover:bg-emerald-900 text-white'}
              >
                <Plus className="h-3.5 w-3.5" />
                Add Entry
              </Button>
            )}
          </div>
        </div>

        {/* Row 3 / Row 4 equivalent: 5 Ledger Tiles */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 divide-y lg:divide-y-0 divide-x divide-slate-200 border-b border-slate-200 bg-slate-50/50">
          <div className="px-4 py-3">
            <p className="text-[11px] font-semibold text-slate-500">Month</p>
            <p className="mt-0.5 text-sm font-bold text-slate-900">{ledger.monthDisplayLabel}</p>
          </div>
          <div className="px-4 py-3">
            <p className="text-[11px] font-semibold text-slate-500">Opening Balance (₹)</p>
            <p className="mt-0.5 font-numeric text-sm font-bold text-slate-900">
              {formatINR(ledger.openingBalance)}
            </p>
          </div>
          <div className="px-4 py-3">
            <p className="text-[11px] font-semibold text-slate-500">Total Receipts (₹)</p>
            <p className="mt-0.5 font-numeric text-sm font-bold text-emerald-700">
              {formatINR(ledger.totalReceipts)}
            </p>
          </div>
          <div className="px-4 py-3">
            <p className="text-[11px] font-semibold text-slate-500">Total Expenses (₹)</p>
            <p className="mt-0.5 font-numeric text-sm font-bold text-red-700">
              {formatINR(ledger.totalExpenses)}
            </p>
          </div>
          <div className={`px-4 py-3 col-span-2 sm:col-span-1 ${closingTint}`}>
            <p className="text-[11px] font-semibold opacity-80">Closing Balance (₹)</p>
            <p
              className={`mt-0.5 font-numeric text-sm font-bold ${
                ledger.closingBalance < 0 ? 'text-red-700' : ''
              }`}
            >
              {formatINR(ledger.closingBalance)}
            </p>
          </div>
        </div>

        {/* Filter Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 bg-white px-5 py-2.5">
          <div className="relative w-full sm:w-72">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search particulars, voucher, mode..."
              className="h-9 pl-8 text-xs"
            />
          </div>
          <div className="flex items-center gap-4 text-xs text-slate-600">
            <span>
              {ledger.entryCount} {ledger.entryCount === 1 ? 'entry' : 'entries'} · {ledger.rows.length} sheet rows
            </span>
            <div className="flex items-center gap-1 rounded-md bg-slate-100 p-0.5">
              <button
                type="button"
                onClick={() => setEntriesOnly(false)}
                className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer ${
                  !entriesOnly ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Full Calendar Grid
              </button>
              <button
                type="button"
                onClick={() => setEntriesOnly(true)}
                className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer ${
                  entriesOnly ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Posted Entries Only
              </button>
            </div>
          </div>
        </div>

        {/* Ledger Table (Freeze panes at A6 -> sticky header) */}
        <div className="overflow-x-auto max-h-[62vh] ledger-scroll">
          <table className="w-full text-left border-collapse min-w-[920px]">
            <thead className="sticky top-0 z-10 bg-slate-900 text-white text-xs">
              <tr>
                <th className="py-2.5 px-3 font-semibold w-12 text-center text-slate-400">Row</th>
                <th className="py-2.5 px-3 font-semibold w-36">Date</th>
                <th className="py-2.5 px-3 font-semibold">Particulars / Description</th>
                <th className="py-2.5 px-3 font-semibold w-28">Mode</th>
                <th className="py-2.5 px-3 font-semibold w-36">Receipt / Voucher No.</th>
                <th className="py-2.5 px-3 font-semibold w-32 text-right">Receipts (₹)</th>
                <th className="py-2.5 px-3 font-semibold w-32 text-right">Expenses (₹)</th>
                <th className="py-2.5 px-3 font-semibold w-36 text-right">Balance (₹)</th>
                {!readOnly && <th className="py-2.5 px-3 font-semibold w-24 text-right">Actions</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200/80 text-xs">
              {/* Row 6: Highlighted Opening Row */}
              <tr className="bg-amber-50/90 font-semibold text-slate-900 border-b border-amber-200">
                <td className="py-2.5 px-3 text-center font-numeric text-[11px] text-amber-800">6</td>
                <td className="py-2.5 px-3 font-numeric whitespace-nowrap">
                  {formatDateSheet(ledger.firstDateISO)}
                </td>
                <td className="py-2.5 px-3 italic">{OPENING_ROW_DESCRIPTION}</td>
                <td className="py-2.5 px-3" />
                <td className="py-2.5 px-3" />
                <td className="py-2.5 px-3" />
                <td className="py-2.5 px-3" />
                <td className="py-2.5 px-3 text-right font-numeric">
                  {formatINR(ledger.openingBalance, { showSymbol: false })}
                </td>
                {!readOnly && <td className="py-2.5 px-3" />}
              </tr>

              {/* Day Rows */}
              {filteredRows.length === 0 ? (
                <tr>
                  <td colSpan={readOnly ? 8 : 9} className="py-10 px-4 text-center text-sm text-slate-500">
                    {entriesOnly
                      ? `No entries recorded in ${ledger.monthDisplayLabel} yet.`
                      : 'No rows match your search filter.'}
                  </td>
                </tr>
              ) : (
                filteredRows.map((row) => {
                  const isEvenDay = row.dayOfMonth % 2 === 0;
                  return (
                    <tr
                      key={`${row.sheetRow}-${row.dayKey}`}
                      className={`group transition-colors ${
                        isEvenDay ? 'bg-slate-50/80' : 'bg-white'
                      } hover:bg-slate-100/70`}
                    >
                      <td className="py-2 px-3 text-center font-numeric text-[11px] text-slate-400">
                        {row.sheetRow}
                      </td>
                      <td className="py-2 px-3 font-numeric whitespace-nowrap text-slate-700">
                        {row.dateFormatted}
                      </td>
                      <td className="py-2 px-3 text-slate-900">
                        {row.hasEntry ? (
                          <span className="font-medium">{row.particulars}</span>
                        ) : (
                          <span className="text-slate-300">—</span>
                        )}
                      </td>
                      <td className="py-2 px-3 text-slate-700 whitespace-nowrap">{row.mode}</td>
                      <td className="py-2 px-3 font-numeric text-slate-700 whitespace-nowrap">
                        {row.voucherNo}
                      </td>
                      <td className="py-2 px-3 text-right font-numeric font-medium text-emerald-700 whitespace-nowrap">
                        {row.receipt !== null ? formatINR(row.receipt, { showSymbol: false }) : ''}
                      </td>
                      <td className="py-2 px-3 text-right font-numeric font-medium text-red-700 whitespace-nowrap">
                        {row.expense !== null ? formatINR(row.expense, { showSymbol: false }) : ''}
                      </td>
                      <td
                        className={`py-2 px-3 text-right font-numeric font-semibold whitespace-nowrap ${
                          row.balance !== null && row.balance < 0 ? 'text-red-700' : 'text-slate-900'
                        }`}
                      >
                        {row.balance !== null ? formatINR(row.balance, { showSymbol: false }) : ''}
                      </td>
                      {!readOnly && (
                        <td className="py-2 px-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center justify-end gap-1">
                            {row.hasEntry ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() => onEditRow(row)}
                                  title="Edit entry"
                                  aria-label={`Edit entry on ${row.dateFormatted}`}
                                  className="rounded p-1.5 text-slate-500 hover:bg-slate-200 hover:text-slate-900 cursor-pointer"
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => onDeleteRow(row)}
                                  title="Delete entry"
                                  aria-label={`Delete entry on ${row.dateFormatted}`}
                                  className="rounded p-1.5 text-slate-500 hover:bg-red-100 hover:text-red-700 cursor-pointer"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </>
                            ) : null}
                            <button
                              type="button"
                              onClick={() => onOpenAddEntry(row.dayKey)}
                              title={`Add entry on ${row.dateFormatted}`}
                              aria-label={`Add entry on ${row.dateFormatted}`}
                              className="rounded p-1.5 text-slate-400 hover:bg-slate-200 hover:text-slate-900 cursor-pointer"
                            >
                              <Plus className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </td>
                      )}
                    </tr>
                  );
                })
              )}
            </tbody>

            {/* TOTAL Row (7+D) and Balance in Account Row (8+D) */}
            <tfoot>
              <tr className="border-t-2 border-slate-400 bg-slate-100 text-xs font-bold text-slate-900">
                <td className="py-2.5 px-3 text-center font-numeric text-[11px] text-slate-500">
                  {ledger.totalRowNumber}
                </td>
                <td colSpan={4} className="py-2.5 px-3 text-right tracking-wide">
                  TOTAL
                </td>
                <td className="py-2.5 px-3 text-right font-numeric text-emerald-800">
                  {formatINR(ledger.totalReceipts, { showSymbol: false })}
                </td>
                <td className="py-2.5 px-3 text-right font-numeric text-red-800">
                  {formatINR(ledger.totalExpenses, { showSymbol: false })}
                </td>
                <td className="py-2.5 px-3 text-right font-numeric">
                  {formatINR(ledger.closingBalance, { showSymbol: false })}
                </td>
                {!readOnly && <td className="py-2.5 px-3" />}
              </tr>

              <tr className={`border-t border-slate-300 text-xs font-bold ${closingTint}`}>
                <td className="py-2.5 px-3 text-center font-numeric text-[11px] opacity-60">
                  {ledger.balanceRowNumber}
                </td>
                <td colSpan={3} />
                <td colSpan={3} className="py-2.5 px-3 text-right">
                  {ledger.account.balance_label}
                </td>
                <td className="py-2.5 px-3 text-right font-numeric text-sm">
                  {formatINR(ledger.closingBalance)}
                </td>
                {!readOnly && <td className="py-2.5 px-3" />}
              </tr>
            </tfoot>
          </table>
        </div>

        {/* Signature Lines + Official Footer (Mirroring Sheet Layout) */}
        <div className="border-t border-slate-200 bg-white px-6 py-8">
          <div className="grid grid-cols-1 gap-8 sm:grid-cols-3 max-w-4xl mx-auto pt-4">
            {SIGNATURE_LABELS.map((sig) => (
              <div key={sig} className="text-center">
                <div className="mx-auto w-44 border-t border-slate-400 pt-2 text-xs font-semibold text-slate-700">
                  {sig}
                </div>
              </div>
            ))}
          </div>
          <p className="mt-8 text-center text-xs text-slate-500">{ASSOCIATION_FOOTER}</p>
        </div>
      </div>
    </div>
  );
}
