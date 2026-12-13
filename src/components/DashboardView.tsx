import React, { useState } from 'react';
import { ArrowRight, CheckCircle2, AlertTriangle, ExternalLink, Plus } from 'lucide-react';
import { formatINR, type FinancialYearConfig } from '../shared/constants.ts';
import type { AccountConfig, AccountSummaryData } from '../shared/types.ts';
import { Button } from './ui/primitives.tsx';

interface DashboardViewProps {
  summaries: AccountSummaryData[];
  fy: FinancialYearConfig;
  activeAccountCode: string;
  loading: boolean;
  readOnly?: boolean;
  onSelectAccount: (code: string) => void;
  onOpenLedger: (accountCode: string, monthTab: string) => void;
  onOpenAddEntry: (accountCode: string) => void;
}

export function DashboardView({
  summaries,
  fy,
  activeAccountCode,
  loading,
  readOnly = false,
  onSelectAccount,
  onOpenLedger,
  onOpenAddEntry,
}: DashboardViewProps) {
  const [showAllMonths, setShowAllMonths] = useState(true);

  const activeSummary =
    summaries.find((s) => s.account.code === activeAccountCode) || summaries[0];

  if (loading && summaries.length === 0) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {[0, 1].map((i) => (
            <div key={i} className="h-52 rounded-lg border border-slate-200 bg-white p-6 animate-pulse" />
          ))}
        </div>
        <div className="h-96 rounded-lg border border-slate-200 bg-white p-6 animate-pulse" />
      </div>
    );
  }

  const getAccountAccentStyle = (acc: AccountConfig) => {
    if (acc.code === 'SF') {
      return {
        headerBg: 'bg-blue-950 text-white',
        softBg: 'bg-blue-50/70',
        textAccent: 'text-blue-800',
        ringActive: 'ring-2 ring-blue-700',
      };
    }
    return {
      headerBg: 'bg-emerald-900 text-white',
      softBg: 'bg-emerald-50/70',
      textAccent: 'text-emerald-800',
      ringActive: 'ring-2 ring-emerald-700',
    };
  };

  return (
    <div className="space-y-8">
      {/* Side-by-side Account Cards (Section 2a) */}
      <section aria-label="Accounts overview">
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h2 className="text-lg font-semibold text-slate-900">Association Accounts Overview</h2>
            <p className="text-xs text-slate-500">
              Independent ledgers for FY {fy.label} · Select an account to inspect its monthly summary
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
          {summaries.map((sum) => {
            const isSelected = sum.account.code === activeSummary?.account.code;
            const style = getAccountAccentStyle(sum.account);
            return (
              <div
                key={sum.account.code}
                className={`rounded-lg border bg-white transition-shadow ${
                  isSelected ? `border-slate-300 ${style.ringActive}` : 'border-slate-200 hover:border-slate-300'
                }`}
              >
                <div className="flex items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-xs text-slate-500">
                      <span className="font-mono font-semibold text-slate-700">{sum.account.code}</span>
                      <span aria-hidden="true">·</span>
                      <span>{sum.totalEntries} {sum.totalEntries === 1 ? 'entry' : 'entries'}</span>
                      {isSelected && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className={`font-semibold ${style.textAccent}`}>Active account</span>
                        </>
                      )}
                    </div>
                    <h3 className="mt-0.5 text-base font-semibold text-slate-900 truncate">
                      {sum.account.display_name}
                    </h3>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {!readOnly && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          onSelectAccount(sum.account.code);
                          onOpenAddEntry(sum.account.code);
                        }}
                      >
                        <Plus className="h-3.5 w-3.5" />
                        Add Entry
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant={isSelected ? 'default' : 'secondary'}
                      onClick={() => {
                        onSelectAccount(sum.account.code);
                        onOpenLedger(sum.account.code, fy.firstMonthTab);
                      }}
                    >
                      Open Ledger
                      <ArrowRight className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>

                <div
                  onClick={() => onSelectAccount(sum.account.code)}
                  className="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-100 cursor-pointer"
                >
                  <div className="px-4 py-3.5">
                    <p className="text-[11px] font-medium text-slate-500">Opening ({fy.firstMonthCompact})</p>
                    <p className="mt-1 font-numeric text-sm font-semibold text-slate-900">
                      {formatINR(sum.openingBalanceDec2026)}
                    </p>
                  </div>
                  <div className="px-4 py-3.5">
                    <p className="text-[11px] font-medium text-slate-500">Total Receipts</p>
                    <p className="mt-1 font-numeric text-sm font-semibold text-emerald-700">
                      {formatINR(sum.totalReceipts)}
                    </p>
                  </div>
                  <div className="px-4 py-3.5">
                    <p className="text-[11px] font-medium text-slate-500">Total Expenses</p>
                    <p className="mt-1 font-numeric text-sm font-semibold text-red-700">
                      {formatINR(sum.totalExpenses)}
                    </p>
                  </div>
                  <div className={`px-4 py-3.5 ${style.softBg}`}>
                    <p className="text-[11px] font-medium text-slate-600">Closing Balance</p>
                    <p className={`mt-1 font-numeric text-sm font-bold ${sum.currentBalance < 0 ? 'text-red-700' : style.textAccent}`}>
                      {formatINR(sum.currentBalance)}
                    </p>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Active Account Summary Tab Mirror (Section 3.2 & Section 7) */}
      {activeSummary && (
        <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 px-6 py-4">
            <div>
              <div className="flex items-center gap-2 text-xs text-slate-500">
                <span className="font-mono font-semibold text-slate-800">
                  {activeSummary.account.sheet_title}
                </span>
                <span aria-hidden="true">·</span>
                <span>Annual Summary / Dashboard • {fy.label}</span>
              </div>
              <h2 className="mt-0.5 text-base font-semibold text-slate-900">
                {activeSummary.account.display_name} — {fy.monthCount}-Month Statement
              </h2>
            </div>

            <div className="flex items-center gap-3">
              <div className="flex items-center gap-1 rounded-md bg-slate-100 p-1">
                <button
                  type="button"
                  onClick={() => setShowAllMonths(false)}
                  className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                    !showAllMonths
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Active Months
                </button>
                <button
                  type="button"
                  onClick={() => setShowAllMonths(true)}
                  className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                    showAllMonths
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  All {fy.monthCount} Months
                </button>
              </div>

              {!readOnly && activeSummary.account.spreadsheet_url && (
                <a
                  href={activeSummary.account.spreadsheet_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                >
                  Open in Google Sheets
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              )}
            </div>
          </div>

          {/* 4 Summary Tiles */}
          <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 divide-x divide-slate-200 border-b border-slate-200 bg-slate-50/50">
            <div className="px-6 py-4">
              <p className="text-xs font-medium text-slate-500">Opening Balance ({fy.firstMonthShort})</p>
              <p className="mt-1 font-numeric text-lg font-bold text-slate-900">
                {formatINR(activeSummary.openingBalanceDec2026)}
              </p>
            </div>
            <div className="px-6 py-4">
              <p className="text-xs font-medium text-slate-500">Total Receipts</p>
              <p className="mt-1 font-numeric text-lg font-bold text-emerald-700">
                {formatINR(activeSummary.totalReceipts)}
              </p>
            </div>
            <div className="px-6 py-4">
              <p className="text-xs font-medium text-slate-500">Total Expenses</p>
              <p className="mt-1 font-numeric text-lg font-bold text-red-700">
                {formatINR(activeSummary.totalExpenses)}
              </p>
            </div>
            <div className="px-6 py-4">
              <p className="text-xs font-medium text-slate-500">Current Balance</p>
              <p
                className={`mt-1 font-numeric text-lg font-bold ${
                  activeSummary.currentBalance < 0 ? 'text-red-700' : 'text-slate-900'
                }`}
              >
                {formatINR(activeSummary.currentBalance)}
              </p>
            </div>
          </div>

          {/* 13-Row Table */}
          <div className="overflow-x-auto ledger-scroll">
            <table className="w-full text-left border-collapse min-w-[760px]">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-900 text-white text-xs">
                  <th className="py-2.5 px-4 font-semibold w-12 text-center">#</th>
                  <th className="py-2.5 px-4 font-semibold">Month</th>
                  <th className="py-2.5 px-4 font-semibold text-right">Opening (₹)</th>
                  <th className="py-2.5 px-4 font-semibold text-right">Receipts (₹)</th>
                  <th className="py-2.5 px-4 font-semibold text-right">Expenses (₹)</th>
                  <th className="py-2.5 px-4 font-semibold text-right">Net Surplus/(Deficit) (₹)</th>
                  <th className="py-2.5 px-4 font-semibold text-right">Closing (₹)</th>
                  <th className="py-2.5 px-4 font-semibold text-center w-24">Check</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {activeSummary.months.map((m) => {
                  const shouldDisplayNumbers = showAllMonths || m.visible;
                  return (
                    <tr
                      key={m.monthTab}
                      onClick={() => onOpenLedger(activeSummary.account.code, m.monthTab)}
                      className="hover:bg-slate-50 transition-colors cursor-pointer"
                    >
                      <td className="py-2.5 px-4 text-center font-numeric text-xs text-slate-500">
                        {m.index}
                      </td>
                      <td className="py-2.5 px-4 font-medium text-slate-900">
                        <span className="hover:underline">{m.monthTab}</span>
                        {m.entryCount > 0 && (
                          <span className="ml-2 text-xs text-slate-400">
                            · {m.entryCount} {m.entryCount === 1 ? 'entry' : 'entries'}
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-4 text-right font-numeric text-slate-700">
                        {shouldDisplayNumbers ? formatINR(m.opening, { showSymbol: false }) : ''}
                      </td>
                      <td className="py-2.5 px-4 text-right font-numeric text-emerald-700">
                        {shouldDisplayNumbers
                          ? formatINR(m.receipts, { showSymbol: false, zeroAsDash: true })
                          : ''}
                      </td>
                      <td className="py-2.5 px-4 text-right font-numeric text-red-700">
                        {shouldDisplayNumbers
                          ? formatINR(m.expenses, { showSymbol: false, zeroAsDash: true })
                          : ''}
                      </td>
                      <td
                        className={`py-2.5 px-4 text-right font-numeric ${
                          m.netSurplus < 0
                            ? 'text-red-700'
                            : m.netSurplus > 0
                              ? 'text-emerald-700'
                              : 'text-slate-500'
                        }`}
                      >
                        {shouldDisplayNumbers
                          ? formatINR(m.netSurplus, { showSymbol: false, zeroAsDash: true })
                          : ''}
                      </td>
                      <td className="py-2.5 px-4 text-right font-numeric font-semibold text-slate-900">
                        {shouldDisplayNumbers ? formatINR(m.closing, { showSymbol: false }) : ''}
                      </td>
                      <td className="py-2.5 px-4 text-center">
                        {m.dateCheckOk ? (
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            OK
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-red-700">
                            <AlertTriangle className="h-3.5 w-3.5" />
                            Check
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr className="border-t-2 border-slate-300 bg-slate-100 text-sm font-bold text-slate-900">
                  <td colSpan={2} className="py-3 px-4">
                    TOTAL FOR THE PERIOD
                  </td>
                  <td className="py-3 px-4 text-right font-numeric">
                    {formatINR(activeSummary.openingBalanceDec2026, { showSymbol: false })}
                  </td>
                  <td className="py-3 px-4 text-right font-numeric text-emerald-800">
                    {formatINR(activeSummary.totalReceipts, { showSymbol: false })}
                  </td>
                  <td className="py-3 px-4 text-right font-numeric text-red-800">
                    {formatINR(activeSummary.totalExpenses, { showSymbol: false })}
                  </td>
                  <td
                    className={`py-3 px-4 text-right font-numeric ${
                      activeSummary.netSurplus < 0 ? 'text-red-800' : 'text-emerald-800'
                    }`}
                  >
                    {formatINR(activeSummary.netSurplus, { showSymbol: false })}
                  </td>
                  <td className="py-3 px-4 text-right font-numeric">
                    {formatINR(activeSummary.currentBalance, { showSymbol: false })}
                  </td>
                  <td className="py-3 px-4" />
                </tr>
              </tfoot>
            </table>
          </div>

          <div className="border-t border-slate-200 bg-slate-50 px-6 py-3 text-xs text-slate-500">
            All balances carry forward sequentially from {fy.firstMonthTab} to {fy.months[fy.months.length - 1]?.tabName}.{' '}
            {readOnly
              ? 'Click any month row to inspect its daily ledger or export a PDF statement.'
              : 'Click any month row to inspect its daily ledger or record receipts and expenses.'}
          </div>
        </section>
      )}
    </div>
  );
}
