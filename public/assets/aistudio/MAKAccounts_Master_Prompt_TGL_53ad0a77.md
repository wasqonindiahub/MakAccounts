# MAKAccounts — Master Prompt (TGL)

## 1. Goal
Build a web app used **only by the accountant** of *MAK The Address Apartment Owners Association (R), Sturrock Road, Mangalore* to record receipts and expenses for two accounts: **Maintenance Account** and **Sinking Fund Account** (FY Dec-2026 → Dec-2027).

- Google Sheets is the backend and the official record. Each account is **one Google Spreadsheet**.
- **All data entry happens only in the app.** Nobody types in the sheets. Sheets are view-only for everyone except the app's service account and one admin.
- The sheet must look exactly like the existing Excel workbooks, so a committee member opening it sees a properly configured, familiar ledger.

## 2. Stack
React + Vite + TypeScript + Tailwind + shadcn/ui (frontend) · **Node.js + Express** (backend API) · **SQLite** single-file database for users, sessions and the audit log · Google Sheets API v4 via **service account** (key kept only on the server in environment variables / a secrets file outside the web root; never sent to the browser).

**No Supabase and no third-party auth.** Authentication is a simple username + password login handled by our own backend:
- Passwords are stored **only as salted hashes** (argon2id preferred, bcrypt cost ≥ 12 acceptable). Never store or log plaintext passwords.
- Login issues a signed session in an `httpOnly`, `Secure`, `SameSite=Strict` cookie (or short-lived JWT in such a cookie) with an idle timeout (e.g. 30 min) and an absolute timeout.
- Login rate limiting and temporary lockout after repeated failures; generic error message ("Invalid username or password").
- Admin creates/disables accountant users and can reset a password (forces a change on next login). Users can change their own password. Minimum password length 10.
- HTTPS only; CSRF protection for state-changing requests; input validation on every endpoint.

## 2a. Multi-account design (both accounts are first-class)
The app manages **two independent accounts** with identical layout. Nothing in the code may be hard-coded to one account. Drive everything from an `accounts` config (SQLite table or a `accounts.json` config file):

| Field | Maintenance | Sinking Fund |
|---|---|---|
| `code` | `MA` | `SF` |
| `display_name` | Maintenance Account | Sinking Fund Account |
| `sheet_title` (E1) | `MAINTENANCE ACCOUNT` | `SINKING FUND ACCOUNT` |
| `balance_label` (row 8+D) | `Balance in Maintenance Account` | `Balance in Sinking Fund Account` |
| `spreadsheet_id` | set at provisioning | set at provisioning |
| `opening_balance` | typed once by admin | typed once by admin |

Rules:
- Every API call, write lock, audit-log row, voucher-number uniqueness check, health check and PDF export is **scoped by `account_code`**.
- Balances, carry-forward and the Summary are calculated **per account**. Never mix the two.
- The UI has a persistent account switcher (and remembers the last one used). Colour or label the active account clearly so an entry is never posted to the wrong one. Show the account name on the Add Entry confirmation.
- The Dashboard shows both accounts side by side (opening, receipts, expenses, closing) with a link into each account's ledger.
- Roles can be granted per account (e.g. a user may be allowed on one account only).
- Adding a third account later = a new `accounts` row + provisioning run, no code change.
- Out of scope unless requested: transfers between the two accounts. If needed, an entry in one account is not automatically mirrored in the other.

## 3. Source workbooks (reference — exact structure to reproduce)
Both workbooks are identical in structure (Maintenance prefix `MA_`, Sinking Fund prefix `SF_`). 14 tabs each: **Summary** + 13 month tabs `Dec-2026, Jan-2027 … Dec-2027`.

### 3.1 Month tab layout
| Area | Content |
|---|---|
| E1:G1 (merged) | Title: `MAINTENANCE ACCOUNT` / `SINKING FUND ACCOUNT` |
| A2 / G2 | `◀ Prev Month` / `Next Month ▶` links (first month has no prev, last has no next) |
| B2 | Date safety check: `✔ All N dates OK` else `⚠ DATE MISSING – press Ctrl+Z` (N = days in month) |
| C2:E2 | `⌂ Summary / Dashboard` link |
| Row 3 / 4 | Tiles: MONTH · OPENING BALANCE (₹) · TOTAL RECEIPTS (₹) · TOTAL EXPENSES (₹) · CLOSING BALANCE (₹). Row 4: month date, opening, `=Total receipts`, `=Total expenses`, `=Closing` |
| Row 5 | Headers: Date · Particulars / Description · Mode · Receipt / Voucher No. · Receipts (₹) · Expenses (₹) · Balance (₹) · DayKey (hidden col H) |
| Row 6 | Opening row: B6 = `Balance brought forward (Opening Balance)`; A6 shows the month's first date |
| Rows 7 … 6+D | One main row per calendar day (D = days in month; Feb-2027 = 28). Column H holds that day's date (DayKey) |
| Row 7+D | `TOTAL` (A:D merged), E = sum receipts, F = sum expenses, G = `B4+E-F` |
| Row 8+D | `Balance in Maintenance Account` / `Balance in Sinking Fund Account` (D:F merged), G = closing |
| 3 rows below | Signature lines: `Prepared by` · `Verified by (Treasurer)` · `Approved by (Secretary)` |
| Footer | `MAK The Address Apartment Owners Association (R)  |  Sturrock Road, Mangalore` |

Total-row positions in the source (with no extra rows): 31-day months → row 38, 30-day months → row 37, Feb-2027 → row 35.

### 3.2 Behaviour to preserve
- **Date (col A)** format `dd-mmm-yy (ddd)`; alternating shading on even days; the opening row is highlighted.
- **Mode** dropdown: `Cash, Bank Transfer, UPI, Cheque, Card`.
- **Receipts / Expenses** must be decimals ≥ 0; format `#,##0.00;[Red]-#,##0.00;"-"`.
- **Balance (col G)**: blank on rows with no receipt/expense (except row 6 shows opening); otherwise `opening + cumulative receipts − cumulative expenses` down to that row.
- **Opening balance**: Dec-2026 B4 is the only typed opening balance (set once, by the app's admin screen). Every later month `B4 = previous month G4`.
- **Summary tab**: title `Annual Summary / Dashboard • Dec 2026 – Dec 2027`; four tiles (Opening balance Dec 2026, Total receipts, Total expenses, Current balance); 13-row table (# · Month · Opening · Receipts · Expenses · Net Surplus/(Deficit) · Closing) showing a month only if it has started or has entries; a TOTAL FOR THE PERIOD row; and a short usage note block.
- Freeze panes at A6; print area A1:G(last footer row); hidden DayKey column; protected formulas.

## 4. Sheet build rules (important)
1. **Do not upload the .xlsx.** Excel Tables, structured references (`MA_Dec2026[DayKey]`) and "Insert Table Rows Above" do not work the same in Google Sheets. Build a **native Google Sheet template** with the same look and ordinary A1 formulas.
2. Write a one-time **provisioning script** (Node script run by the admin) that creates both spreadsheets from the template: tabs, merges, fonts, number formats, conditional formats, data validation, frozen panes, print areas, hidden column, tab order, and internal links between months and the Summary.
3. **Date column design:** every row (including inserted rows) carries its own DayKey value in hidden column H, written by the app. Column A = `H` formatted as above. The date check counts distinct DayKeys = days in month and flags blank/invalid dates. This replaces the Excel "MIN of rows below" trick and does not depend on row position.
4. **Balance formula** per row uses plain ranges, e.g. `=IF(AND(E7="",F7=""),"",$B$4+SUM($E$7:E7)-SUM($F$7:F7))`, so it survives row inserts.
5. **Protection:** protect all formula, date and layout cells; editors = service account + admin only; everyone else view-only. Do not rely on an Excel-style password.
6. Cross-month and Summary references must be plain cell references so that Google Sheets adjusts them automatically when rows are inserted.

## 5. How the app writes an entry
1. Validate in the app: date inside FY range, Mode in list, exactly one of Receipt/Expense > 0, amount ≥ 0, Particulars not empty, Voucher/Receipt No. unique per account (warn on duplicate, allow override with reason).
2. Open the date's block in that month tab (find by DayKey in column H).
3. If the date's main row has no receipt/expense, **write into B:F of that row**.
4. Otherwise **insert a new row directly below the last row of that date's block** (`insertDimension` inside the month's data range), copy formulas and formats from the row above (`copyPaste`), set its DayKey, then write B:F. Entries on one date stay in the order they were entered.
5. Writes use `batchUpdate` and happen **inside a single backend request handler, one at a time per account** (queue or lock) to avoid clashes. After writing, read the month back and verify: date check OK, closing balance = opening + receipts − expenses.
6. If verification fails, roll back (delete the inserted row / restore cells) and show an error. Never leave the sheet half-written.

**Edit:** change B:F of the same row. If the date changes, treat it as delete + add.
**Delete:** clear B:F on a main row; delete the row entirely if it is an inserted extra row. Never delete a date's main row or the opening row.

## 6. Audit log (not in the sheet)
SQLite table `audit_log`: id, account, month_tab, sheet_row, action (add/edit/delete), before (JSON), after (JSON), user_id, created_at, reason. Also a `users` table (id, username, password_hash, role, allowed_accounts, is_active, must_change_password, failed_attempts, locked_until, created_at) and a `login_events` table (who, when, success/fail, IP). Keep the sheets clean — no extra visible tabs.

## 7. App screens
- **Login** (username + password, hashed in our own backend; roles: `accountant`, `admin`), change-password screen, and an admin Users screen.
- **Account switcher**: Maintenance / Sinking Fund.
- **Dashboard**: tiles and 13-month table mirroring the Summary tab.
- **Month ledger**: read-only view mirroring the sheet (opening row, day rows, totals, closing, balance), month navigation.
- **Add entry** form: Date, Particulars, Mode, Voucher/Receipt No., Receipt or Expense amount.
- **Edit / Delete** with reason, plus **Audit log** view (admin).
- **Admin**: set Dec-2026 opening balance (one-time), reprovision sheets, health check (date checks and balance carry-forward across all 13 months).
- Buttons: *Open in Google Sheets* (view-only link), *Export month to PDF*.
- Mobile-friendly.

## 8. Non-functional
- Amounts in ₹ with 2 decimals, Indian grouping in the UI where practical.
- All Google API calls server-side only; service-account key in server environment variables only. SQLite file lives outside the web root and is included in the daily backup.
- Handle API rate limits with retry and backoff.
- Daily backup: copy both spreadsheets to a backup folder in Drive.
- Show a clear error if the sheet structure has been changed outside the app (run a structure check before every write).

## 9. Build order
1. Native Sheet template for both accounts (all 14 tabs), verified against the Excel look and formulas.
2. Express backend skeleton, SQLite schema, password-hash login/session, then provisioning script + service account + permissions.
3. Backend endpoint: add entry (insert logic, verification, rollback), behind login.
4. Edit/delete + audit log.
5. Frontend screens.
6. Health check, backups, PDF export.
7. Testing: Feb (28 days), 30- and 31-day months, multiple entries on one date, first and last day of month, carry-forward across all months, concurrent submissions, and a deliberately corrupted sheet.

## 10. Acceptance
- Opening either spreadsheet shows the same layout, formatting, dropdowns, tiles and Summary as the Excel originals.
- Every entry made in the app appears in the correct date row with the correct running balance, totals, carry-forward and Summary.
- The date check shows ✔ on every month after any sequence of add/edit/delete operations.
- No one except the app and the admin can change the sheet.
