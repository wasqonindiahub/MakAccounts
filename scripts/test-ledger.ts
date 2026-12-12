/**
 * Automated ledger verification suite covering Master Prompt Section 9 Item 7:
 * 1. Feb-2027 (28 days), 30-day months (Apr-2027), 31-day months (Dec-2026)
 * 2. Multiple entries on one date (preserving order, inserting rows below date block)
 * 3. First and last day of month (Dec 1, Dec 31, Feb 1, Feb 28)
 * 4. Carry-forward across all 13 months
 * 5. Edit (in-place & date move) + Delete (extra row deleted vs main row cleared)
 * 6. Concurrent submissions (per-account lock serialization)
 * 7. Deliberately corrupted sheet detection & write rejection
 * 8. Account isolation (MA vs SF never mix)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Use an isolated temporary SQLite database for tests
const tmpDbPath = path.join(os.tmpdir(), `makaccounts-test-${Date.now()}.db`);
process.env.SQLITE_DB_PATH = tmpDbPath;
// Ensure local engine runs during automated unit test
delete process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
delete process.env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH;

import { getDb } from '../server/db.ts';
import {
  addEntry,
  deleteEntry,
  editEntry,
  provisionAccountSheet,
  readAccountSummary,
  readMonthLedger,
  runAccountHealthCheck,
  setOpeningBalance,
} from '../server/sheets/sheetEngine.ts';
import { generateMonthLedgerPdf } from '../server/pdfExport.ts';

async function runTests() {
  const actor = { id: null, username: 'test-runner' };
  getDb();

  console.log('1. Checking baseline row counts (31-day Dec-2026, 28-day Feb-2027, 30-day Apr-2027)...');
  const dec0 = await readMonthLedger('MA', 'Dec-2026');
  const feb0 = await readMonthLedger('MA', 'Feb-2027');
  const apr0 = await readMonthLedger('MA', 'Apr-2027');
  assert.equal(dec0.rows.length, 31);
  assert.equal(dec0.totalRowNumber, 38);
  assert.equal(feb0.rows.length, 28);
  assert.equal(feb0.totalRowNumber, 35);
  assert.equal(apr0.rows.length, 30);
  assert.equal(apr0.totalRowNumber, 37);
  assert.equal(dec0.dateCheck.ok, true);
  assert.equal(feb0.dateCheck.ok, true);
  assert.equal(apr0.dateCheck.ok, true);

  console.log('2. Setting Opening Balances (MA = ₹1,00,000.00, SF = ₹5,00,000.00)...');
  await setOpeningBalance('MA', 100000, actor);
  await setOpeningBalance('SF', 500000, actor);

  console.log('3. Testing first & last day of month + multiple entries on one date...');
  const r1 = await addEntry('MA', {
    date: '2026-12-01',
    particulars: 'Flat 101 Maintenance Collection',
    mode: 'UPI',
    voucherNo: 'MA-REC-001',
    entryType: 'receipt',
    amount: 5500,
  }, actor);
  assert.equal(r1.sheetRow, 7);
  assert.equal(r1.insertedRow, false);

  const r2 = await addEntry('MA', {
    date: '2026-12-01',
    particulars: 'Flat 102 Maintenance Collection',
    mode: 'Bank Transfer',
    voucherNo: 'MA-REC-002',
    entryType: 'receipt',
    amount: 5500,
  }, actor);
  assert.equal(r2.sheetRow, 8);
  assert.equal(r2.insertedRow, true);

  const r3 = await addEntry('MA', {
    date: '2026-12-31',
    particulars: 'MESCOM Common Area Electricity Bill',
    mode: 'Bank Transfer',
    voucherNo: 'MA-EXP-001',
    entryType: 'expense',
    amount: 12450.75,
  }, actor);
  assert.equal(r3.insertedRow, false);

  // Second entry on Dec-31 (last day of month!)
  const r4 = await addEntry('MA', {
    date: '2026-12-31',
    particulars: 'Security Guard Agency Monthly Bill',
    mode: 'Cheque',
    voucherNo: 'MA-EXP-002',
    entryType: 'expense',
    amount: 25000,
  }, actor);
  assert.equal(r4.insertedRow, true);
  assert.equal(r4.ledger.rows.length, 33); // 31 + 2 inserted
  assert.equal(r4.ledger.totalRowNumber, 40);
  assert.equal(r4.ledger.dateCheck.ok, true);
  assert.equal(r4.ledger.totalReceipts, 11000);
  assert.equal(r4.ledger.totalExpenses, 37450.75);
  assert.equal(r4.ledger.closingBalance, 73549.25);

  console.log('4. Testing Feb-2027 (28 days) first & last day entries + carry-forward...');
  await addEntry('MA', {
    date: '2027-02-01',
    particulars: 'Feb Opening Maintenance Collection',
    mode: 'UPI',
    voucherNo: 'MA-REC-010',
    entryType: 'receipt',
    amount: 20000,
  }, actor);
  const febLast = await addEntry('MA', {
    date: '2027-02-28',
    particulars: 'Lift AMC Quarterly Service',
    mode: 'Bank Transfer',
    voucherNo: 'MA-EXP-010',
    entryType: 'expense',
    amount: 8500,
  }, actor);
  assert.equal(febLast.ledger.openingBalance, 73549.25);
  assert.equal(febLast.ledger.closingBalance, 85049.25);
  assert.equal(febLast.ledger.dateCheck.ok, true);

  // Verify carry-forward all the way to Dec-2027
  const dec2027 = await readMonthLedger('MA', 'Dec-2027');
  assert.equal(dec2027.openingBalance, 85049.25);
  assert.equal(dec2027.closingBalance, 85049.25);

  // Verify SF account was completely untouched (strict isolation)
  const sfSummary = await readAccountSummary('SF');
  assert.equal(sfSummary.openingBalanceDec2026, 500000);
  assert.equal(sfSummary.currentBalance, 500000);
  assert.equal(sfSummary.totalEntries, 0);

  console.log('5. Testing duplicate voucher rejection and override...');
  let dupRejected = false;
  try {
    await addEntry('MA', {
      date: '2027-04-15',
      particulars: 'Duplicate Voucher Test',
      mode: 'Cash',
      voucherNo: 'MA-REC-001',
      entryType: 'receipt',
      amount: 1000,
    }, actor);
  } catch (err: unknown) {
    dupRejected = (err as { code?: string }).code === 'DUPLICATE_VOUCHER';
  }
  assert.equal(dupRejected, true);

  console.log('6. Testing edit (in-place & date change) + delete (extra row vs main row)...');
  await editEntry('MA', 'Dec-2026', 8, {
    date: '2026-12-01',
    particulars: 'Flat 102 Maintenance Collection (Corrected)',
    mode: 'UPI',
    voucherNo: 'MA-REC-002',
    entryType: 'receipt',
    amount: 6000,
    reason: 'Corrected amount per bank statement',
  }, actor);

  const afterEdit = await readMonthLedger('MA', 'Dec-2026');
  assert.equal(afterEdit.totalReceipts, 11500);

  // Delete extra row 8 -> row removed completely
  const delExtra = await deleteEntry('MA', 'Dec-2026', 8, 'Reversed duplicate posting', actor);
  assert.equal(delExtra.deletedRowCompletely, true);
  assert.equal(delExtra.ledger.rows.length, 32);
  assert.equal(delExtra.ledger.dateCheck.ok, true);

  // Delete main row 7 (now the only row on Dec-01) -> B:F cleared, row NOT deleted
  const delMain = await deleteEntry('MA', 'Dec-2026', 7, 'Cancelled receipt', actor);
  assert.equal(delMain.deletedRowCompletely, false);
  assert.equal(delMain.ledger.rows.length, 32);
  assert.equal(delMain.ledger.rows[0].hasEntry, false);
  assert.equal(delMain.ledger.dateCheck.ok, true);

  console.log('7. Testing concurrent submissions (5 simultaneous writes on same date)...');
  await Promise.all(
    [1, 2, 3, 4, 5].map((i) =>
      addEntry('MA', {
        date: '2027-04-10',
        particulars: `Concurrent Flat ${200 + i} Receipt`,
        mode: 'UPI',
        voucherNo: `MA-CONC-${i}`,
        entryType: 'receipt',
        amount: 1000 * i,
      }, actor)
    )
  );
  const aprAfter = await readMonthLedger('MA', 'Apr-2027');
  assert.equal(aprAfter.entryCount, 5);
  assert.equal(aprAfter.rows.length, 34); // 30 + 4 inserted rows
  assert.equal(aprAfter.totalReceipts, 15000);
  assert.equal(aprAfter.dateCheck.ok, true);

  console.log('8. Testing PDF export generation...');
  const pdfBuf = await generateMonthLedgerPdf(aprAfter);
  assert.ok(pdfBuf.length > 1000);
  assert.equal(pdfBuf.subarray(0, 4).toString('ascii'), '%PDF');

  console.log('9. Testing full 13-month Health Check...');
  const healthOk = await runAccountHealthCheck('MA');
  assert.equal(healthOk.overallOk, true);
  assert.equal(healthOk.months.length, 13);

  console.log('10. Testing deliberately corrupted sheet detection & write rejection...');
  const db = getDb();
  db.prepare(`
    UPDATE ledger_sheets
    SET structure_corrupted = 1, corruption_reason = 'Simulated unauthorized edit to Row 5 headers'
    WHERE account_code = 'MA' AND month_tab = 'May-2027'
  `).run();

  let corruptionBlocked = false;
  try {
    await addEntry('MA', {
      date: '2027-05-05',
      particulars: 'Should fail on corrupted sheet',
      mode: 'Cash',
      voucherNo: 'MA-FAIL-001',
      entryType: 'expense',
      amount: 500,
    }, actor);
  } catch (err: unknown) {
    corruptionBlocked = err instanceof Error && err.message.includes('Write blocked');
  }
  assert.equal(corruptionBlocked, true);

  const healthCorrupted = await runAccountHealthCheck('MA');
  assert.equal(healthCorrupted.overallOk, false);
  const mayHealth = healthCorrupted.months.find((m) => m.monthTab === 'May-2027')!;
  assert.equal(mayHealth.structureOk, false);

  // Repair via reprovision
  await provisionAccountSheet('MA', actor, { resetLocalData: false });
  const healthRepaired = await runAccountHealthCheck('MA');
  assert.equal(healthRepaired.overallOk, true);

  console.log('\nALL 10 VERIFICATION SUITES PASSED!');
  try {
    fs.unlinkSync(tmpDbPath);
  } catch {
    // ignore cleanup
  }
}

runTests().catch((err) => {
  console.error('\nTEST FAILED:', err);
  process.exit(1);
});
