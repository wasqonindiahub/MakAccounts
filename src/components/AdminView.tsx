import React, { useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  DatabaseBackup,
  ExternalLink,
  Plus,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { toast } from 'sonner';
import { formatINR, type FinancialYearConfig } from '../shared/constants.ts';
import type {
  AccountConfig,
  AccountHealthCheckResult,
  BackupRecord,
} from '../shared/types.ts';
import { api, ApiError } from '../lib/api.ts';
import { Button, Input, Label, Modal } from './ui/primitives.tsx';

interface AdminViewProps {
  accounts: AccountConfig[];
  fy: FinancialYearConfig;
  googleConfigured: boolean;
  onRefreshAccounts: () => Promise<void>;
}

export function AdminView({
  accounts,
  fy,
  googleConfigured,
  onRefreshAccounts,
}: AdminViewProps) {
  const totalTabs = fy.monthCount + 1;
  const [openingInputs, setOpeningInputs] = useState<Record<string, string>>({});
  const [overrideLock, setOverrideLock] = useState<Record<string, boolean>>({});
  const [savingOpening, setSavingOpening] = useState<string | null>(null);

  const [healthResults, setHealthResults] = useState<Record<string, AccountHealthCheckResult>>({});
  const [checkingHealth, setCheckingHealth] = useState<string | null>(null);
  const [provisioning, setProvisioning] = useState<string | null>(null);

  const [backups, setBackups] = useState<BackupRecord[]>([]);
  const [runningBackup, setRunningBackup] = useState(false);

  // Add new account modal (proves Section 2a multi-account extensibility)
  const [addAccOpen, setAddAccOpen] = useState(false);
  const [accCode, setAccCode] = useState('');
  const [accDisplayName, setAccDisplayName] = useState('');
  const [accSheetTitle, setAccSheetTitle] = useState('');
  const [accBalanceLabel, setAccBalanceLabel] = useState('');
  const [accColor, setAccColor] = useState('#4338CA');
  const [creatingAcc, setCreatingAcc] = useState(false);

  useEffect(() => {
    const initial: Record<string, string> = {};
    accounts.forEach((a) => {
      initial[a.code] = String(a.opening_balance);
    });
    setOpeningInputs(initial);
  }, [accounts]);

  const loadBackups = async () => {
    try {
      const res = await api.getBackups();
      setBackups(res.backups);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    loadBackups();
  }, []);

  const handleSaveOpeningBalance = async (acc: AccountConfig) => {
    const raw = Number(openingInputs[acc.code]);
    if (!Number.isFinite(raw)) {
      toast.error('Enter a valid numeric opening balance.');
      return;
    }
    setSavingOpening(acc.code);
    try {
      await api.setOpeningBalance(acc.code, raw, Boolean(overrideLock[acc.code]));
      toast.success(`${fy.firstMonthTab} opening balance updated for ${acc.display_name}.`);
      setOverrideLock((prev) => ({ ...prev, [acc.code]: false }));
      await onRefreshAccounts();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Unable to save opening balance.');
    } finally {
      setSavingOpening(null);
    }
  };

  const handleRunHealthCheck = async (code: string) => {
    setCheckingHealth(code);
    try {
      const res = await api.runHealthCheck(code);
      setHealthResults((prev) => ({ ...prev, [code]: res }));
      if (res.overallOk) {
        toast.success(`${res.displayName}: All ${fy.monthCount} months passed date & carry-forward checks.`);
      } else {
        toast.error(`${res.displayName}: Health check detected issues.`);
      }
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Health check failed.');
    } finally {
      setCheckingHealth(null);
    }
  };

  const handleProvision = async (acc: AccountConfig) => {
    setProvisioning(acc.code);
    try {
      const res = await api.provisionAccount(acc.code, false);
      toast.success(
        res.mode === 'google_sheets'
          ? `Provisioned native ${res.tabsCreated}-tab Google Sheet for ${acc.display_name}.`
          : `Verified & synchronized ${res.tabsCreated}-tab ledger template for ${acc.display_name}.`
      );
      await onRefreshAccounts();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Provisioning failed.');
    } finally {
      setProvisioning(null);
    }
  };

  const handleRunBackup = async () => {
    setRunningBackup(true);
    try {
      await api.runBackupNow();
      toast.success('Backup completed (SQLite snapshot + ledger archives).');
      await loadBackups();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Backup failed.');
    } finally {
      setRunningBackup(false);
    }
  };

  const handleCreateAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatingAcc(true);
    try {
      await api.createAccount({
        code: accCode.trim().toUpperCase(),
        display_name: accDisplayName.trim(),
        sheet_title: accSheetTitle.trim().toUpperCase(),
        balance_label: accBalanceLabel.trim(),
        accent_color: accColor,
      });
      toast.success(`Added account ${accCode.trim().toUpperCase()} — ${accDisplayName.trim()}.`);
      setAddAccOpen(false);
      setAccCode('');
      setAccDisplayName('');
      setAccSheetTitle('');
      setAccBalanceLabel('');
      await onRefreshAccounts();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Failed to create account.');
    } finally {
      setCreatingAcc(false);
    }
  };

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">Ledger Administration & Integrity</h2>
          <p className="text-xs text-slate-500">
            Active Financial Year: {fy.label} ({fy.monthCount} months) · Configure opening balances, verify carry-forward health, provision Google Sheets, and manage backups
          </p>
        </div>
        <Button size="sm" variant="outline" onClick={() => setAddAccOpen(true)}>
          <Plus className="h-4 w-4" />
          Add Account
        </Button>
      </div>

      {/* Section 1: Opening Balances (One-time first month B4) */}
      <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="border-b border-slate-200 px-6 py-4">
          <h3 className="text-sm font-semibold text-slate-900">
            {fy.firstMonthTab} Opening Balance Setup (Cell B4)
          </h3>
          <p className="mt-0.5 text-xs text-slate-500">
            {fy.firstMonthTab} B4 is the sole typed opening balance per account for FY {fy.label}. Every subsequent month carries forward automatically from the prior month closing balance.
          </p>
        </div>
        <div className="divide-y divide-slate-200">
          {accounts.map((acc) => (
            <div
              key={acc.code}
              className="flex flex-col gap-4 px-6 py-4 sm:flex-row sm:items-end sm:justify-between"
            >
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-xs text-slate-500">
                  <span className="font-mono font-semibold text-slate-800">{acc.code}</span>
                  <span aria-hidden="true">·</span>
                  <span>{acc.opening_balance_locked ? 'Configured & locked' : 'Not yet set'}</span>
                </div>
                <p className="text-sm font-semibold text-slate-900">{acc.display_name}</p>
                {acc.opening_balance_locked && (
                  <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 pt-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={Boolean(overrideLock[acc.code])}
                      onChange={(e) =>
                        setOverrideLock((prev) => ({ ...prev, [acc.code]: e.target.checked }))
                      }
                      className="h-3.5 w-3.5 rounded border-slate-300"
                    />
                    Unlock to correct opening balance (audited)
                  </label>
                )}
              </div>

              <div className="flex items-end gap-2">
                <div className="w-48">
                  <Label htmlFor={`ob-${acc.code}`}>Opening Balance (₹)</Label>
                  <Input
                    id={`ob-${acc.code}`}
                    type="number"
                    step="0.01"
                    className="font-numeric"
                    disabled={acc.opening_balance_locked && !overrideLock[acc.code]}
                    value={openingInputs[acc.code] ?? ''}
                    onChange={(e) =>
                      setOpeningInputs((prev) => ({ ...prev, [acc.code]: e.target.value }))
                    }
                  />
                </div>
                <Button
                  size="default"
                  disabled={
                    savingOpening === acc.code ||
                    (acc.opening_balance_locked && !overrideLock[acc.code])
                  }
                  onClick={() => handleSaveOpeningBalance(acc)}
                >
                  {savingOpening === acc.code ? 'Saving...' : 'Save'}
                </Button>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Section 2: Google Sheets Provisioning & Health Checks */}
      <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="border-b border-slate-200 px-6 py-4 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Workbook Provisioning & {fy.monthCount}-Month Health Checks
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              {googleConfigured
                ? `Google Service Account detected on server. Provisioning creates native ${totalTabs}-tab Google Spreadsheets (${fy.label}) with protected formulas.`
                : 'Running in SQLite Ledger Engine mode. Configure GOOGLE_SERVICE_ACCOUNT_JSON on the server and run provisioning to link live Google Spreadsheets.'}
            </p>
          </div>
          <span className="text-xs font-medium text-slate-600">
            Backend: {googleConfigured ? 'Google Sheets API v4' : 'Local SQLite Ledger Engine'}
          </span>
        </div>

        <div className="divide-y divide-slate-200">
          {accounts.map((acc) => {
            const health = healthResults[acc.code];
            return (
              <div key={acc.code} className="px-6 py-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="flex items-center gap-2 text-xs text-slate-500">
                      <span className="font-mono font-semibold text-slate-800">{acc.code}</span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {acc.backend_mode === 'google_sheets'
                          ? `Google Sheet ID: ${acc.spreadsheet_id}`
                          : `Local ${totalTabs}-tab template active`}
                      </span>
                    </div>
                    <p className="text-sm font-semibold text-slate-900 mt-0.5">{acc.display_name}</p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {acc.spreadsheet_url && (
                      <a
                        href={acc.spreadsheet_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex h-9 items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 text-xs font-medium text-slate-800 hover:bg-slate-50"
                      >
                        Open Sheet
                        <ExternalLink className="h-3.5 w-3.5" />
                      </a>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={provisioning === acc.code}
                      onClick={() => handleProvision(acc)}
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${provisioning === acc.code ? 'animate-spin' : ''}`} />
                      {acc.spreadsheet_id ? 'Reprovision Sheet' : `Provision ${totalTabs} Tabs`}
                    </Button>
                    <Button
                      size="sm"
                      disabled={checkingHealth === acc.code}
                      onClick={() => handleRunHealthCheck(acc.code)}
                    >
                      <Activity className="h-3.5 w-3.5" />
                      {checkingHealth === acc.code ? 'Checking...' : 'Run Health Check'}
                    </Button>
                  </div>
                </div>

                {health && (
                  <div className="rounded-md border border-slate-200 overflow-hidden">
                    <div
                      className={`px-4 py-2.5 text-xs font-semibold flex items-center justify-between ${
                        health.overallOk
                          ? 'bg-emerald-50 text-emerald-900 border-b border-emerald-200'
                          : 'bg-red-50 text-red-900 border-b border-red-200'
                      }`}
                    >
                      <span className="inline-flex items-center gap-1.5">
                        {health.overallOk ? (
                          <CheckCircle2 className="h-4 w-4 text-emerald-700" />
                        ) : (
                          <AlertTriangle className="h-4 w-4 text-red-700" />
                        )}
                        {health.overallOk
                          ? `All ${fy.monthCount} months passed date safety, structure, and balance carry-forward verification.`
                          : 'One or more months failed integrity checks.'}
                      </span>
                      <span className="font-numeric font-normal opacity-80">
                        Checked {health.checkedAt.slice(0, 19).replace('T', ' ')} UTC
                      </span>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse text-xs min-w-[680px]">
                        <thead>
                          <tr className="bg-slate-50 border-b border-slate-200 text-slate-600">
                            <th className="py-2 px-3 font-semibold">Month</th>
                            <th className="py-2 px-3 font-semibold">Date Check</th>
                            <th className="py-2 px-3 font-semibold">Structure</th>
                            <th className="py-2 px-3 font-semibold">Carry-Forward</th>
                            <th className="py-2 px-3 font-semibold text-right">Opening (₹)</th>
                            <th className="py-2 px-3 font-semibold text-right">Closing (₹)</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {health.months.map((m) => (
                            <tr key={m.monthTab}>
                              <td className="py-1.5 px-3 font-medium text-slate-900">{m.monthTab}</td>
                              <td className="py-1.5 px-3">
                                <span className={m.dateCheck.ok ? 'text-emerald-700 font-medium' : 'text-red-700 font-semibold'}>
                                  {m.dateCheck.message}
                                </span>
                              </td>
                              <td className="py-1.5 px-3">
                                <span className={m.structureOk ? 'text-emerald-700' : 'text-red-700 font-semibold'}>
                                  {m.structureOk ? 'OK' : m.structureError || 'Failed'}
                                </span>
                              </td>
                              <td className="py-1.5 px-3">
                                <span className={m.carryForwardOk && m.balanceMathOk ? 'text-emerald-700' : 'text-red-700 font-semibold'}>
                                  {m.carryForwardOk && m.balanceMathOk ? 'Verified' : 'Mismatch'}
                                </span>
                              </td>
                              <td className="py-1.5 px-3 text-right font-numeric text-slate-700">
                                {formatINR(m.openingBalance, { showSymbol: false })}
                              </td>
                              <td className="py-1.5 px-3 text-right font-numeric font-medium text-slate-900">
                                {formatINR(m.closingBalance, { showSymbol: false })}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Section 3: Backups */}
      <section className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="border-b border-slate-200 px-6 py-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">Daily Automated & Manual Backups</h3>
            <p className="mt-0.5 text-xs text-slate-500">
              Snapshots SQLite database (outside web root) and copies configured Google Spreadsheets to the Drive backup folder
            </p>
          </div>
          <Button size="sm" variant="outline" onClick={handleRunBackup} disabled={runningBackup}>
            <DatabaseBackup className="h-4 w-4" />
            {runningBackup ? 'Running Backup...' : 'Run Backup Now'}
          </Button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs min-w-[680px]">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                <th className="py-2.5 px-4 font-semibold">Timestamp (UTC)</th>
                <th className="py-2.5 px-4 font-semibold">Scope</th>
                <th className="py-2.5 px-4 font-semibold">Type</th>
                <th className="py-2.5 px-4 font-semibold">Status</th>
                <th className="py-2.5 px-4 font-semibold">Triggered By</th>
                <th className="py-2.5 px-4 font-semibold">Notes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {backups.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-500">
                    No backups triggered yet. Click “Run Backup Now” to create a verified snapshot.
                  </td>
                </tr>
              ) : (
                backups.map((b) => (
                  <tr key={b.id}>
                    <td className="py-2.5 px-4 font-numeric text-slate-600 whitespace-nowrap">
                      {b.created_at.replace('T', ' ').slice(0, 19)}
                    </td>
                    <td className="py-2.5 px-4 font-mono font-semibold text-slate-800">{b.account_code}</td>
                    <td className="py-2.5 px-4 text-slate-700">{b.backend_type}</td>
                    <td className="py-2.5 px-4 font-semibold">
                      <span className={b.status === 'success' ? 'text-emerald-700' : 'text-red-700'}>
                        {b.status === 'success' ? 'Success' : 'Failed'}
                      </span>
                    </td>
                    <td className="py-2.5 px-4 text-slate-700">{b.triggered_by}</td>
                    <td className="py-2.5 px-4 text-slate-600">{b.notes || b.backup_target}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Add Account Modal */}
      <Modal
        open={addAccOpen}
        onClose={() => setAddAccOpen(false)}
        title="Add New Account Ledger"
        description={`Adding a new account requires zero code changes. Provisioning will automatically create its ${totalTabs} tabs for FY ${fy.label}.`}
      >
        <form onSubmit={handleCreateAccount} className="space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <div>
              <Label htmlFor="acc-code">Account Code (2–8 chars)</Label>
              <Input
                id="acc-code"
                value={accCode}
                onChange={(e) => setAccCode(e.target.value.toUpperCase())}
                placeholder="e.g. CORPUS"
                maxLength={8}
                required
              />
            </div>
            <div>
              <Label htmlFor="acc-color">Accent Color</Label>
              <Input
                id="acc-color"
                type="color"
                value={accColor}
                onChange={(e) => setAccColor(e.target.value)}
                className="p-1"
              />
            </div>
          </div>
          <div>
            <Label htmlFor="acc-name">Display Name</Label>
            <Input
              id="acc-name"
              value={accDisplayName}
              onChange={(e) => setAccDisplayName(e.target.value)}
              placeholder="e.g. Corpus Fund Account"
              required
            />
          </div>
          <div>
            <Label htmlFor="acc-title">Sheet Title (Cell E1)</Label>
            <Input
              id="acc-title"
              value={accSheetTitle}
              onChange={(e) => setAccSheetTitle(e.target.value.toUpperCase())}
              placeholder="e.g. CORPUS FUND ACCOUNT"
              required
            />
          </div>
          <div>
            <Label htmlFor="acc-bal">Balance Row Label (Row 8+D)</Label>
            <Input
              id="acc-bal"
              value={accBalanceLabel}
              onChange={(e) => setAccBalanceLabel(e.target.value)}
              placeholder="e.g. Balance in Corpus Fund Account"
              required
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setAddAccOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={creatingAcc}>
              <ShieldCheck className="h-4 w-4" />
              {creatingAcc ? 'Adding...' : 'Add Account'}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
