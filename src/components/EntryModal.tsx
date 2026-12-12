import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import {
  PAYMENT_MODES,
  formatDateSheet,
  formatINR,
  type FinancialYearConfig,
  type PaymentMode,
} from '../shared/constants.ts';
import type { AccountConfig, LedgerRow, MonthLedgerData } from '../shared/types.ts';
import { api, ApiError } from '../lib/api.ts';
import { Button, Input, Label, Modal, Select, Textarea } from './ui/primitives.tsx';

interface EntryModalProps {
  open: boolean;
  mode: 'add' | 'edit';
  account: AccountConfig;
  fy: FinancialYearConfig;
  initialDate?: string;
  editContext?: { monthTab: string; row: LedgerRow } | null;
  onClose: () => void;
  onSaved: (monthTab: string, ledger: MonthLedgerData) => void;
}

export function EntryModal({
  open,
  mode,
  account,
  fy,
  initialDate,
  editContext,
  onClose,
  onSaved,
}: EntryModalProps) {
  const [date, setDate] = useState(initialDate || fy.startDate);
  const [entryType, setEntryType] = useState<'receipt' | 'expense'>('receipt');
  const [amountStr, setAmountStr] = useState('');
  const [particulars, setParticulars] = useState('');
  const [paymentMode, setPaymentMode] = useState<PaymentMode>('UPI');
  const [voucherNo, setVoucherNo] = useState('');
  const [editReason, setEditReason] = useState('');

  // Duplicate voucher state
  const [dupInfo, setDupInfo] = useState<{
    monthTab: string;
    sheetRow: number;
    date: string;
    particulars: string;
  } | null>(null);
  const [overrideDuplicate, setOverrideDuplicate] = useState(false);
  const [duplicateReason, setDuplicateReason] = useState('');

  // Step 2 confirmation for Add Entry (Section 2a: "Show the account name on the Add Entry confirmation")
  const [confirmStep, setConfirmStep] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setConfirmStep(false);
    setDupInfo(null);
    setOverrideDuplicate(false);
    setDuplicateReason('');
    setEditReason('');

    if (mode === 'edit' && editContext) {
      const r = editContext.row;
      setDate(r.dayKey);
      setEntryType(r.receipt !== null ? 'receipt' : 'expense');
      setAmountStr(String(r.receipt !== null ? r.receipt : r.expense ?? ''));
      setParticulars(r.particulars);
      setPaymentMode((r.mode as PaymentMode) || 'UPI');
      setVoucherNo(r.voucherNo);
    } else {
      setDate(initialDate || fy.startDate);
      setEntryType('receipt');
      setAmountStr('');
      setParticulars('');
      setPaymentMode('UPI');
      setVoucherNo('');
    }
  }, [open, mode, initialDate, editContext, fy.startDate]);

  const checkVoucherLive = async (val: string) => {
    const trimmed = val.trim();
    if (!trimmed) {
      setDupInfo(null);
      return;
    }
    try {
      const res = await api.checkVoucher(
        account.code,
        trimmed,
        mode === 'edit' && editContext
          ? { monthTab: editContext.monthTab, sheetRow: editContext.row.sheetRow }
          : undefined
      );
      if (res.isDuplicate && res.existingLocation) {
        setDupInfo(res.existingLocation);
      } else {
        setDupInfo(null);
        setOverrideDuplicate(false);
        setDuplicateReason('');
      }
    } catch {
      // Ignore transient check errors; server validates on submit
    }
  };

  const parsedAmount = Number(amountStr);

  const validateLocal = (): boolean => {
    setError(null);
    if (!date || date < fy.startDate || date > fy.endDate) {
      setError(`Date must fall within FY ${fy.label} (${fy.startDate} to ${fy.endDate}).`);
      return false;
    }
    if (!particulars.trim()) {
      setError('Particulars / Description is required.');
      return false;
    }
    if (!voucherNo.trim()) {
      setError('Receipt / Voucher No. is required.');
      return false;
    }
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      setError('Amount must be greater than 0.');
      return false;
    }
    if (dupInfo && (!overrideDuplicate || !duplicateReason.trim())) {
      setError('Duplicate Receipt / Voucher No. detected. Check the override box and provide a reason to proceed.');
      return false;
    }
    if (mode === 'edit' && editReason.trim().length < 3) {
      setError('Please enter a reason for editing this entry (at least 3 characters).');
      return false;
    }
    return true;
  };

  const handleContinueOrSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!validateLocal()) return;

    if (mode === 'add' && !confirmStep) {
      setConfirmStep(true);
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      if (mode === 'add') {
        const res = await api.addEntry(account.code, {
          date,
          particulars: particulars.trim(),
          mode: paymentMode,
          voucherNo: voucherNo.trim(),
          entryType,
          amount: Math.round(parsedAmount * 100) / 100,
          overrideDuplicateVoucher: overrideDuplicate,
          duplicateReason: duplicateReason.trim() || undefined,
        });
        onSaved(res.monthTab, res.ledger);
        onClose();
      } else if (editContext) {
        const res = await api.editEntry(account.code, editContext.monthTab, editContext.row.sheetRow, {
          date,
          particulars: particulars.trim(),
          mode: paymentMode,
          voucherNo: voucherNo.trim(),
          entryType,
          amount: Math.round(parsedAmount * 100) / 100,
          overrideDuplicateVoucher: overrideDuplicate,
          duplicateReason: duplicateReason.trim() || undefined,
          reason: editReason.trim(),
        });
        onSaved(res.monthTab, res.ledger);
        onClose();
      }
    } catch (err) {
      if (err instanceof ApiError && err.code === 'DUPLICATE_VOUCHER') {
        const loc = err.details?.existingLocation as
          | { monthTab: string; sheetRow: number; date: string; particulars: string }
          | undefined;
        if (loc) setDupInfo(loc);
        setConfirmStep(false);
        setError(err.message);
      } else {
        setError(err instanceof ApiError ? err.message : 'Unable to save ledger entry.');
        setConfirmStep(false);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const isSF = account.code === 'SF';
  const accountBannerClasses = isSF
    ? 'border-blue-200 bg-blue-50 text-blue-950'
    : 'border-emerald-200 bg-emerald-50 text-emerald-950';

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={mode === 'add' ? 'Add Ledger Entry' : `Edit Entry (Row ${editContext?.row.sheetRow ?? ''})`}
      description={
        mode === 'add'
          ? 'Verify the active account carefully before posting.'
          : 'Changes are verified and recorded in the audit log.'
      }
      maxWidthClass="max-w-xl"
    >
      {/* Clear Target Account Banner (Section 2a) */}
      <div className={`mb-5 rounded-md border px-4 py-3 ${accountBannerClasses}`}>
        <div className="flex items-center justify-between gap-2">
          <div>
            <p className="text-[11px] font-semibold opacity-75">Target Account</p>
            <p className="text-sm font-bold">
              {account.display_name} ({account.code})
            </p>
          </div>
          <span className="font-mono text-xs font-semibold opacity-80">{account.sheet_title}</span>
        </div>
      </div>

      {confirmStep ? (
        <form onSubmit={handleContinueOrSubmit} className="space-y-5">
          <div className="rounded-md border border-slate-200 bg-slate-50 p-4 space-y-2.5 text-sm">
            <div className="flex items-center gap-2 text-slate-900 font-semibold pb-2 border-b border-slate-200">
              <CheckCircle2 className="h-4 w-4 text-slate-700" />
              Confirm posting to {account.display_name}
            </div>
            <div className="grid grid-cols-2 gap-y-2 text-xs">
              <span className="text-slate-500">Account</span>
              <span className="font-semibold text-slate-900 text-right">
                {account.display_name} ({account.code})
              </span>
              <span className="text-slate-500">Date</span>
              <span className="font-numeric font-semibold text-slate-900 text-right">
                {formatDateSheet(date)}
              </span>
              <span className="text-slate-500">Entry Type</span>
              <span
                className={`font-semibold text-right ${
                  entryType === 'receipt' ? 'text-emerald-700' : 'text-red-700'
                }`}
              >
                {entryType === 'receipt' ? 'Receipt (+)' : 'Expense (−)'}
              </span>
              <span className="text-slate-500">Amount</span>
              <span className="font-numeric font-bold text-slate-900 text-right">
                {formatINR(parsedAmount)}
              </span>
              <span className="text-slate-500">Mode</span>
              <span className="font-medium text-slate-900 text-right">{paymentMode}</span>
              <span className="text-slate-500">Receipt / Voucher No.</span>
              <span className="font-numeric font-medium text-slate-900 text-right">{voucherNo.trim()}</span>
              <span className="text-slate-500">Particulars</span>
              <span className="font-medium text-slate-900 text-right">{particulars.trim()}</span>
            </div>
          </div>

          {error && (
            <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2.5 text-xs font-medium text-red-800">
              {error}
            </div>
          )}

          <div className="flex items-center justify-between gap-3 pt-1">
            <Button type="button" variant="outline" onClick={() => setConfirmStep(false)}>
              Back to Edit
            </Button>
            <Button
              type="submit"
              disabled={submitting}
              className={isSF ? 'bg-blue-800 hover:bg-blue-900' : 'bg-emerald-800 hover:bg-emerald-900'}
            >
              {submitting ? 'Posting to Ledger...' : `Confirm & Post to ${account.code}`}
            </Button>
          </div>
        </form>
      ) : (
        <form onSubmit={handleContinueOrSubmit} className="space-y-4">
          {/* Receipt vs Expense Segmented Toggle */}
          <div>
            <Label>Transaction Type</Label>
            <div className="grid grid-cols-2 gap-1 rounded-md bg-slate-100 p-1">
              <button
                type="button"
                onClick={() => setEntryType('receipt')}
                className={`rounded py-2 text-xs font-semibold transition-colors cursor-pointer ${
                  entryType === 'receipt'
                    ? 'bg-emerald-700 text-white shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Receipt (Inflow)
              </button>
              <button
                type="button"
                onClick={() => setEntryType('expense')}
                className={`rounded py-2 text-xs font-semibold transition-colors cursor-pointer ${
                  entryType === 'expense'
                    ? 'bg-red-700 text-white shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Expense (Outflow)
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <Label htmlFor="entry-date">Date (FY {fy.label})</Label>
              <Input
                id="entry-date"
                type="date"
                min={fy.startDate}
                max={fy.endDate}
                value={date}
                onChange={(e) => setDate(e.target.value)}
                required
              />
            </div>
            <div>
              <Label htmlFor="entry-amount">
                {entryType === 'receipt' ? 'Receipt Amount (₹)' : 'Expense Amount (₹)'}
              </Label>
              <Input
                id="entry-amount"
                type="number"
                step="0.01"
                min="0.01"
                placeholder="0.00"
                className="font-numeric"
                value={amountStr}
                onChange={(e) => setAmountStr(e.target.value)}
                required
              />
            </div>
          </div>

          <div>
            <Label htmlFor="entry-particulars">Particulars / Description</Label>
            <Input
              id="entry-particulars"
              type="text"
              maxLength={300}
              placeholder={
                entryType === 'receipt'
                  ? `e.g. Maintenance dues — Flat 304 (${fy.firstMonthShort})`
                  : 'e.g. MESCOM common area electricity bill'
              }
              value={particulars}
              onChange={(e) => setParticulars(e.target.value)}
              required
            />
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <Label htmlFor="entry-mode">Payment Mode</Label>
              <Select
                id="entry-mode"
                value={paymentMode}
                onChange={(e) => setPaymentMode(e.target.value as PaymentMode)}
              >
                {PAYMENT_MODES.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <Label htmlFor="entry-voucher">Receipt / Voucher No.</Label>
              <Input
                id="entry-voucher"
                type="text"
                maxLength={80}
                placeholder={`e.g. ${account.code}-${fy.months[0]?.year || 2026}-001`}
                className="font-numeric"
                value={voucherNo}
                onChange={(e) => setVoucherNo(e.target.value)}
                onBlur={(e) => checkVoucherLive(e.target.value)}
                required
              />
            </div>
          </div>

          {/* Duplicate Voucher Warning & Override */}
          {dupInfo && (
            <div className="rounded-md border border-amber-300 bg-amber-50 p-3.5 space-y-2.5 text-xs text-amber-950">
              <div className="flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 text-amber-700 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold">Duplicate Receipt / Voucher No. in {account.display_name}</p>
                  <p className="mt-0.5 text-amber-900">
                    Already recorded in <span className="font-mono font-semibold">{dupInfo.monthTab}</span> (row {dupInfo.sheetRow}, {dupInfo.date}): “{dupInfo.particulars}”.
                  </p>
                </div>
              </div>
              <label className="flex items-center gap-2 font-medium cursor-pointer">
                <input
                  type="checkbox"
                  checked={overrideDuplicate}
                  onChange={(e) => setOverrideDuplicate(e.target.checked)}
                  className="h-4 w-4 rounded border-amber-400"
                />
                Override duplicate voucher warning with an audit reason
              </label>
              {overrideDuplicate && (
                <Input
                  type="text"
                  placeholder="Reason for reusing voucher number (required)"
                  value={duplicateReason}
                  onChange={(e) => setDuplicateReason(e.target.value)}
                  required
                />
              )}
            </div>
          )}

          {mode === 'edit' && (
            <div>
              <Label htmlFor="edit-reason">Reason for Edit (required for audit log)</Label>
              <Textarea
                id="edit-reason"
                placeholder="e.g. Corrected bank transfer reference / amount per statement"
                value={editReason}
                onChange={(e) => setEditReason(e.target.value)}
                required
              />
            </div>
          )}

          {error && (
            <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2.5 text-xs font-medium text-red-800">
              {error}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={submitting}>
              {mode === 'add' ? 'Review & Confirm' : submitting ? 'Saving...' : 'Save Changes'}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

export function DeleteEntryModal({
  open,
  account,
  monthTab,
  row,
  onClose,
  onDeleted,
}: {
  open: boolean;
  account: AccountConfig;
  monthTab: string;
  row: LedgerRow | null;
  onClose: () => void;
  onDeleted: (ledger: MonthLedgerData) => void;
}) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (open) {
      setReason('');
      setError(null);
    }
  }, [open]);

  if (!row) return null;

  const handleDelete = async (e: React.FormEvent) => {
    e.preventDefault();
    if (reason.trim().length < 3) {
      setError('Please provide a reason for deleting this entry.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.deleteEntry(account.code, monthTab, row.sheetRow, reason.trim());
      onDeleted(res.ledger);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to delete entry.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Delete Ledger Entry"
      description={`${account.display_name} · ${monthTab} · Row ${row.sheetRow}`}
    >
      <form onSubmit={handleDelete} className="space-y-4">
        <div className="rounded-md border border-red-200 bg-red-50 p-3.5 text-xs text-red-900 space-y-1">
          <p className="font-semibold">
            {row.dateFormatted} — {row.particulars}
          </p>
          <p>
            Voucher: <span className="font-mono">{row.voucherNo}</span> ·{' '}
            {row.receipt !== null
              ? `Receipt: ${formatINR(row.receipt)}`
              : `Expense: ${formatINR(row.expense)}`}
          </p>
          <p className="pt-1 text-red-800">
            {row.isMainRow
              ? 'Because this is the primary calendar day row, its values will be cleared (or replaced by the next entry on the same date). The calendar date row itself is never removed.'
              : 'This inserted extra row will be removed from the sheet and running balances will recalculate automatically.'}
          </p>
        </div>

        <div>
          <Label htmlFor="del-reason">Reason for Deletion (required for audit log)</Label>
          <Textarea
            id="del-reason"
            placeholder="e.g. Posted to wrong date / cancelled cheque"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            required
          />
        </div>

        {error && (
          <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-800">
            {error}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="destructive" disabled={submitting}>
            {submitting ? 'Deleting...' : 'Confirm Delete'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
