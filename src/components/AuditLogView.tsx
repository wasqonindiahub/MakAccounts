import React, { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { FinancialYearConfig } from '../shared/constants.ts';
import type { AccountConfig, AuditLogRecord, LoginEventRecord } from '../shared/types.ts';
import { api } from '../lib/api.ts';
import { Button, Select } from './ui/primitives.tsx';

interface AuditLogViewProps {
  accounts: AccountConfig[];
  fy: FinancialYearConfig;
}

function summarizePayload(obj: Record<string, unknown> | null): string {
  if (!obj) return '—';
  const parts: string[] = [];
  if (obj.date) parts.push(String(obj.date));
  if (obj.particulars) parts.push(`"${String(obj.particulars)}"`);
  if (obj.voucherNo) parts.push(`Vch: ${String(obj.voucherNo)}`);
  if (obj.receipt !== undefined && obj.receipt !== null) parts.push(`Rec: ₹${Number(obj.receipt).toFixed(2)}`);
  if (obj.expense !== undefined && obj.expense !== null) parts.push(`Exp: ₹${Number(obj.expense).toFixed(2)}`);
  if (obj.opening_balance !== undefined) parts.push(`Opening: ₹${Number(obj.opening_balance).toFixed(2)}`);
  if (obj.spreadsheet_id) parts.push(`Sheet: ${String(obj.spreadsheet_id)}`);
  if (obj.deletedRowCompletely !== undefined) {
    parts.push(obj.deletedRowCompletely ? 'Extra row removed' : 'Main row cleared');
  }
  return parts.length > 0 ? parts.join(' · ') : JSON.stringify(obj);
}

export function AuditLogView({ accounts, fy }: AuditLogViewProps) {
  const [tab, setTab] = useState<'ledger' | 'logins'>('ledger');
  const [accountFilter, setAccountFilter] = useState('ALL');
  const [actionFilter, setActionFilter] = useState('ALL');
  const [monthFilter, setMonthFilter] = useState('ALL');
  const [logs, setLogs] = useState<AuditLogRecord[]>([]);
  const [loginEvents, setLoginEvents] = useState<LoginEventRecord[]>([]);
  const [loading, setLoading] = useState(false);

  const loadData = async () => {
    setLoading(true);
    try {
      if (tab === 'ledger') {
        const res = await api.getAuditLog({
          account: accountFilter,
          action: actionFilter,
          monthTab: monthFilter,
        });
        setLogs(res.logs);
      } else {
        const res = await api.getLoginEvents();
        setLoginEvents(res.events);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [tab, accountFilter, actionFilter, monthFilter]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Audit Trail & Security Events</h2>
          <p className="text-xs text-slate-500">
            Stored exclusively in SQLite outside the Google Sheets workbooks
          </p>
        </div>

        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1 rounded-md bg-slate-200/70 p-1">
            <button
              type="button"
              onClick={() => setTab('ledger')}
              className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
                tab === 'ledger' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Ledger Audit Log
            </button>
            <button
              type="button"
              onClick={() => setTab('logins')}
              className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
                tab === 'logins' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Sign-In Events
            </button>
          </div>
          <Button size="sm" variant="outline" onClick={loadData} disabled={loading}>
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </Button>
        </div>
      </div>

      {tab === 'ledger' ? (
        <div className="rounded-lg border border-slate-200 bg-white overflow-hidden">
          <div className="flex flex-wrap items-center gap-3 border-b border-slate-200 bg-slate-50 px-4 py-3">
            <Select
              aria-label="Filter by account"
              value={accountFilter}
              onChange={(e) => setAccountFilter(e.target.value)}
              className="h-9 w-48 text-xs"
            >
              <option value="ALL">All Accounts</option>
              {accounts.map((a) => (
                <option key={a.code} value={a.code}>
                  {a.code} — {a.display_name}
                </option>
              ))}
            </Select>

            <Select
              aria-label="Filter by action"
              value={actionFilter}
              onChange={(e) => setActionFilter(e.target.value)}
              className="h-9 w-44 text-xs"
            >
              <option value="ALL">All Actions</option>
              <option value="add">Add Entry</option>
              <option value="edit">Edit Entry</option>
              <option value="delete">Delete Entry</option>
              <option value="opening_balance">Opening Balance</option>
              <option value="provision">Provision</option>
              <option value="reprovision">Reprovision</option>
            </Select>

            <Select
              aria-label="Filter by month"
              value={monthFilter}
              onChange={(e) => setMonthFilter(e.target.value)}
              className="h-9 w-40 text-xs"
            >
              <option value="ALL">All Months</option>
              <option value="Summary">Summary</option>
              {fy.months.map((m) => (
                <option key={m.tabName} value={m.tabName}>
                  {m.tabName}
                </option>
              ))}
            </Select>
          </div>

          <div className="overflow-x-auto ledger-scroll">
            <table className="w-full text-left border-collapse min-w-[900px]">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-900 text-white text-xs">
                  <th className="py-2.5 px-4 font-semibold w-40">Timestamp (UTC)</th>
                  <th className="py-2.5 px-4 font-semibold w-28">User</th>
                  <th className="py-2.5 px-4 font-semibold w-24">Account</th>
                  <th className="py-2.5 px-4 font-semibold w-32">Tab / Row</th>
                  <th className="py-2.5 px-4 font-semibold w-28">Action</th>
                  <th className="py-2.5 px-4 font-semibold">Before / After</th>
                  <th className="py-2.5 px-4 font-semibold w-52">Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {logs.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-10 text-center text-sm text-slate-500">
                      No audit records match the selected filters.
                    </td>
                  </tr>
                ) : (
                  logs.map((log) => (
                    <tr key={log.id} className="hover:bg-slate-50">
                      <td className="py-2.5 px-4 font-numeric text-slate-600 whitespace-nowrap">
                        {log.created_at.replace('T', ' ').slice(0, 19)}
                      </td>
                      <td className="py-2.5 px-4 font-medium text-slate-900">{log.username}</td>
                      <td className="py-2.5 px-4 font-mono font-semibold text-slate-800">{log.account}</td>
                      <td className="py-2.5 px-4 font-numeric text-slate-700 whitespace-nowrap">
                        {log.month_tab} {log.sheet_row > 0 ? `· R${log.sheet_row}` : ''}
                      </td>
                      <td className="py-2.5 px-4 font-semibold capitalize text-slate-900">
                        <span
                          className={
                            log.action === 'delete'
                              ? 'text-red-700'
                              : log.action === 'add'
                                ? 'text-emerald-700'
                                : 'text-slate-800'
                          }
                        >
                          {log.action.replace('_', ' ')}
                        </span>
                      </td>
                      <td className="py-2.5 px-4 text-slate-700 space-y-1">
                        {log.before && (
                          <div className="text-[11px] text-slate-500">
                            <span className="font-semibold text-slate-600">Before:</span> {summarizePayload(log.before)}
                          </div>
                        )}
                        {log.after && (
                          <div className="text-[11px] text-slate-800">
                            <span className="font-semibold text-slate-600">After:</span> {summarizePayload(log.after)}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-4 text-slate-600">{log.reason || '—'}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="rounded-lg border border-slate-200 bg-white overflow-hidden">
          <div className="overflow-x-auto ledger-scroll">
            <table className="w-full text-left border-collapse min-w-[700px]">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-900 text-white text-xs">
                  <th className="py-2.5 px-4 font-semibold w-44">Timestamp (UTC)</th>
                  <th className="py-2.5 px-4 font-semibold">Username</th>
                  <th className="py-2.5 px-4 font-semibold w-28">Outcome</th>
                  <th className="py-2.5 px-4 font-semibold w-36">IP Address</th>
                  <th className="py-2.5 px-4 font-semibold">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {loginEvents.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-10 text-center text-sm text-slate-500">
                      No sign-in events recorded yet.
                    </td>
                  </tr>
                ) : (
                  loginEvents.map((ev) => (
                    <tr key={ev.id} className="hover:bg-slate-50">
                      <td className="py-2.5 px-4 font-numeric text-slate-600 whitespace-nowrap">
                        {ev.created_at.replace('T', ' ').slice(0, 19)}
                      </td>
                      <td className="py-2.5 px-4 font-medium text-slate-900">{ev.username}</td>
                      <td className="py-2.5 px-4 font-semibold">
                        <span className={ev.success ? 'text-emerald-700' : 'text-red-700'}>
                          {ev.success ? 'Success' : 'Failed'}
                        </span>
                      </td>
                      <td className="py-2.5 px-4 font-numeric text-slate-600">{ev.ip_address}</td>
                      <td className="py-2.5 px-4 text-slate-600">{ev.reason || '—'}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
