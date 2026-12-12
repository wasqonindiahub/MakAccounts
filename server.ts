import 'dotenv/config';
import cookieParser from 'cookie-parser';
import express, { type NextFunction, type Request, type Response } from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { z } from 'zod';
import {
  LOCKOUT_DURATION_MS,
  MAX_FAILED_ATTEMPTS,
  SESSION_COOKIE_NAME,
  attachSession,
  bootstrapEnvAdminIfConfigured,
  checkLoginRateLimit,
  clearSessionCookie,
  createSession,
  deleteAllSessionsForUser,
  deleteSessionByToken,
  getClientIp,
  hasAnyUsers,
  hashPassword,
  mapUserPublic,
  recordLoginEvent,
  requireAdmin,
  requireAuth,
  requirePasswordChanged,
  setSessionCookie,
  userHasAccountAccess,
  validatePasswordStrength,
  verifyCsrf,
  verifyPassword,
  type AuthenticatedRequest,
} from './server/auth.ts';
import { runBackup, startDailyBackupScheduler } from './server/backup.ts';
import {
  ensureLocalSheetsInitialized,
  getAccountByCode,
  getAllAccounts,
  getDb,
  isGoogleServiceAccountConfigured,
} from './server/db.ts';
import { generateMonthLedgerPdf } from './server/pdfExport.ts';
import {
  addEntry,
  checkDuplicateVoucher,
  deleteEntry,
  editEntry,
  provisionAccountSheet,
  readAccountSummary,
  readMonthLedger,
  runAccountHealthCheck,
  setOpeningBalance,
  writeAuditLog,
} from './server/sheets/sheetEngine.ts';
import { FY_MONTH_MAP, PAYMENT_MODES } from './src/shared/constants.ts';
import type { AuditLogRecord, BackupRecord, LoginEventRecord } from './src/shared/types.ts';

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';

// ---------------------------------------------------------------------------
// Zod Validation Schemas
// ---------------------------------------------------------------------------
const setupSchema = z.object({
  username: z
    .string()
    .trim()
    .min(3, 'Username must be at least 3 characters')
    .max(40, 'Username must not exceed 40 characters')
    .regex(/^[a-zA-Z0-9._-]+$/, 'Username may only contain letters, numbers, dots, underscores, and hyphens'),
  password: z.string().min(10, 'Password must be at least 10 characters').max(128),
});

const loginSchema = z.object({
  username: z.string().trim().min(1, 'Username is required').max(64),
  password: z.string().min(1, 'Password is required').max(128),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z.string().min(10, 'New password must be at least 10 characters').max(128),
});

const entrySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Invalid date format (expected YYYY-MM-DD)'),
  particulars: z.string().trim().min(1, 'Particulars is required').max(300),
  mode: z.enum(PAYMENT_MODES),
  voucherNo: z.string().trim().min(1, 'Receipt / Voucher No. is required').max(80),
  entryType: z.enum(['receipt', 'expense']),
  amount: z.number().positive('Amount must be greater than 0').max(1_000_000_000),
  overrideDuplicateVoucher: z.boolean().optional(),
  duplicateReason: z.string().trim().max(300).optional(),
});

const updateEntrySchema = entrySchema.extend({
  reason: z.string().trim().min(3, 'Please provide a reason for editing this entry').max(300),
});

const deleteEntrySchema = z.object({
  reason: z.string().trim().min(3, 'Please provide a reason for deleting this entry').max(300),
});

const createUserSchema = z.object({
  username: z
    .string()
    .trim()
    .min(3)
    .max(40)
    .regex(/^[a-zA-Z0-9._-]+$/, 'Username may only contain letters, numbers, dots, underscores, and hyphens'),
  password: z.string().min(10, 'Password must be at least 10 characters').max(128),
  role: z.enum(['admin', 'accountant']),
  allowed_accounts: z.array(z.string().trim().min(1)).min(1, 'Select at least one account'),
  must_change_password: z.boolean().optional().default(true),
});

const updateUserSchema = z.object({
  role: z.enum(['admin', 'accountant']).optional(),
  allowed_accounts: z.array(z.string().trim().min(1)).min(1).optional(),
  is_active: z.boolean().optional(),
  unlock: z.boolean().optional(),
});

const resetPasswordSchema = z.object({
  newPassword: z.string().min(10, 'Temporary password must be at least 10 characters').max(128),
});

const openingBalanceSchema = z.object({
  openingBalance: z.number().finite().min(-1_000_000_000).max(1_000_000_000),
  forceOverride: z.boolean().optional().default(false),
});

const createAccountSchema = z.object({
  code: z
    .string()
    .trim()
    .toUpperCase()
    .min(2)
    .max(8)
    .regex(/^[A-Z0-9]+$/, 'Account code must be uppercase letters/numbers'),
  display_name: z.string().trim().min(3).max(80),
  sheet_title: z.string().trim().min(3).max(80),
  balance_label: z.string().trim().min(3).max(100),
  accent_color: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional().default('#4338CA'),
});

function formatZodError(err: z.ZodError): string {
  return err.issues.map((i) => i.message).join('; ');
}

function getParamStr(val: string | string[] | undefined): string {
  return Array.isArray(val) ? val[0] || '' : val || '';
}

async function createApp() {
  getDb();
  await bootstrapEnvAdminIfConfigured();
  startDailyBackupScheduler();

  const app = express();
  app.set('trust proxy', 1);

  // Security headers (allow iframe embedding in AI Studio preview; do not set X-Frame-Options)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.use(express.json({ limit: '512kb' }));
  app.use(cookieParser());
  app.use(attachSession);

  // Apply CSRF check to all API state-changing requests
  app.use('/api', verifyCsrf);

  // -------------------------------------------------------------------------
  // AUTH ROUTES
  // -------------------------------------------------------------------------
  app.get('/api/auth/me', (req: AuthenticatedRequest, res: Response) => {
    const initialized = hasAnyUsers();
    const allAccounts = getAllAccounts();
    const visibleAccounts = req.user
      ? allAccounts.filter((a) => userHasAccountAccess(req.user!, a.code))
      : [];

    res.json({
      initialized,
      user: req.user || null,
      csrfToken: req.csrfToken || null,
      accounts: visibleAccounts,
      googleConfigured: isGoogleServiceAccountConfigured(),
    });
  });

  app.post('/api/auth/setup', async (req: Request, res: Response) => {
    if (hasAnyUsers()) {
      res.status(409).json({ error: 'Application is already initialized. Please sign in.' });
      return;
    }

    const parsed = setupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: formatZodError(parsed.error) });
      return;
    }

    const pwErr = validatePasswordStrength(parsed.data.password);
    if (pwErr) {
      res.status(400).json({ error: pwErr });
      return;
    }

    const db = getDb();
    const hash = await hashPassword(parsed.data.password);
    const allCodes = getAllAccounts().map((a) => a.code);
    const ip = getClientIp(req);
    const ua = String(req.headers['user-agent'] || '');

    let newUserId: number;
    try {
      // Atomic check-and-insert transaction prevents race conditions on first-run setup
      const createFirstAdmin = db.transaction(() => {
        const count = (db.prepare('SELECT COUNT(*) as cnt FROM users').get() as { cnt: number }).cnt;
        if (count > 0) {
          throw new Error('ALREADY_INITIALIZED');
        }
        const info = db
          .prepare(`
            INSERT INTO users (username, password_hash, role, allowed_accounts, is_active, must_change_password)
            VALUES (?, ?, 'admin', ?, 1, 0)
          `)
          .run(parsed.data.username, hash, JSON.stringify(allCodes));
        return Number(info.lastInsertRowid);
      });
      newUserId = createFirstAdmin();
    } catch (err) {
      if (err instanceof Error && err.message === 'ALREADY_INITIALIZED') {
        res.status(409).json({ error: 'Application is already initialized. Please sign in.' });
        return;
      }
      throw err;
    }

    const { rawToken, csrfToken, expiresAt } = createSession(newUserId, ip, ua);
    setSessionCookie(req, res, rawToken, expiresAt);
    recordLoginEvent({
      username: parsed.data.username,
      userId: newUserId,
      success: true,
      ip,
      userAgent: ua,
      reason: 'Initial admin setup',
    });

    const userRow = db.prepare('SELECT * FROM users WHERE id = ?').get(newUserId) as never;
    res.status(201).json({
      user: mapUserPublic(userRow),
      csrfToken,
      accounts: getAllAccounts(),
      googleConfigured: isGoogleServiceAccountConfigured(),
    });
  });

  app.post('/api/auth/login', async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    const ua = String(req.headers['user-agent'] || '');
    const rl = checkLoginRateLimit(ip);
    if (!rl.allowed) {
      recordLoginEvent({
        username: String(req.body?.username || ''),
        userId: null,
        success: false,
        ip,
        userAgent: ua,
        reason: 'IP rate limit exceeded',
      });
      res.status(429).json({
        error: 'Too many sign-in attempts. Please wait a few minutes and try again.',
      });
      return;
    }

    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid username or password' });
      return;
    }

    const { username, password } = parsed.data;
    const db = getDb();
    const userRow = db
      .prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE')
      .get(username) as
      | {
          id: number;
          username: string;
          password_hash: string;
          role: 'admin' | 'accountant';
          allowed_accounts: string;
          is_active: number;
          must_change_password: number;
          failed_attempts: number;
          locked_until: string | null;
          created_at: string;
        }
      | undefined;

    if (!userRow || !userRow.is_active) {
      recordLoginEvent({
        username,
        userId: userRow?.id ?? null,
        success: false,
        ip,
        userAgent: ua,
        reason: userRow ? 'Account disabled' : 'Unknown username',
      });
      res.status(401).json({ error: 'Invalid username or password' });
      return;
    }

    // Check account lockout
    if (userRow.locked_until && new Date(userRow.locked_until).getTime() > Date.now()) {
      recordLoginEvent({
        username: userRow.username,
        userId: userRow.id,
        success: false,
        ip,
        userAgent: ua,
        reason: 'Account temporarily locked',
      });
      res.status(429).json({
        error: 'Account temporarily locked after repeated failed attempts. Try again later or ask an administrator to unlock.',
      });
      return;
    }

    const valid = await verifyPassword(password, userRow.password_hash);
    if (!valid) {
      const nextAttempts = userRow.failed_attempts + 1;
      const lockedUntil =
        nextAttempts >= MAX_FAILED_ATTEMPTS
          ? new Date(Date.now() + LOCKOUT_DURATION_MS).toISOString()
          : null;

      db.prepare(`
        UPDATE users
        SET failed_attempts = ?, locked_until = ?, updated_at = datetime('now')
        WHERE id = ?
      `).run(nextAttempts, lockedUntil, userRow.id);

      recordLoginEvent({
        username: userRow.username,
        userId: userRow.id,
        success: false,
        ip,
        userAgent: ua,
        reason: lockedUntil ? 'Incorrect password (account locked)' : 'Incorrect password',
      });

      res.status(401).json({ error: 'Invalid username or password' });
      return;
    }

    // Success: reset failed attempts & create session
    db.prepare(`
      UPDATE users
      SET failed_attempts = 0, locked_until = NULL, updated_at = datetime('now')
      WHERE id = ?
    `).run(userRow.id);

    const { rawToken, csrfToken, expiresAt } = createSession(userRow.id, ip, ua);
    setSessionCookie(req, res, rawToken, expiresAt);

    recordLoginEvent({
      username: userRow.username,
      userId: userRow.id,
      success: true,
      ip,
      userAgent: ua,
      reason: 'Sign in successful',
    });

    const userPub = mapUserPublic(userRow);
    const visibleAccounts = getAllAccounts().filter((a) => userHasAccountAccess(userPub, a.code));

    res.json({
      user: userPub,
      csrfToken,
      accounts: visibleAccounts,
      googleConfigured: isGoogleServiceAccountConfigured(),
    });
  });

  app.post('/api/auth/logout', (req: AuthenticatedRequest, res: Response) => {
    const rawToken = req.cookies?.[SESSION_COOKIE_NAME];
    if (typeof rawToken === 'string' && rawToken.length > 0) {
      deleteSessionByToken(rawToken);
    }
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  app.post('/api/auth/change-password', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const parsed = changePasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: formatZodError(parsed.error) });
      return;
    }

    const { currentPassword, newPassword } = parsed.data;
    if (currentPassword === newPassword) {
      res.status(400).json({ error: 'New password must be different from your current password.' });
      return;
    }

    const db = getDb();
    const userRow = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user!.id) as {
      id: number;
      username: string;
      password_hash: string;
    };

    const matches = await verifyPassword(currentPassword, userRow.password_hash);
    if (!matches) {
      res.status(400).json({ error: 'Current password is incorrect.' });
      return;
    }

    const newHash = await hashPassword(newPassword);
    db.prepare(`
      UPDATE users
      SET password_hash = ?, must_change_password = 0, updated_at = datetime('now')
      WHERE id = ?
    `).run(newHash, userRow.id);

    // Rotate session for security after password change
    deleteAllSessionsForUser(userRow.id);
    const ip = getClientIp(req);
    const ua = String(req.headers['user-agent'] || '');
    const { rawToken, csrfToken, expiresAt } = createSession(userRow.id, ip, ua);
    setSessionCookie(req, res, rawToken, expiresAt);

    const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(userRow.id) as never;
    res.json({
      ok: true,
      user: mapUserPublic(updated),
      csrfToken,
    });
  });

  // -------------------------------------------------------------------------
  // ACCOUNT ACCESS GUARD HELPER
  // -------------------------------------------------------------------------
  function checkAccountGuard(req: AuthenticatedRequest, res: Response, accountCode: string): boolean {
    const account = getAccountByCode(accountCode);
    if (!account) {
      res.status(404).json({ error: `Unknown account: ${accountCode}` });
      return false;
    }
    if (!userHasAccountAccess(req.user!, accountCode)) {
      res.status(403).json({ error: `You do not have access to ${account.display_name}.` });
      return false;
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // DASHBOARD & LEDGER ROUTES
  // -------------------------------------------------------------------------
  app.get('/api/accounts', requireAuth, requirePasswordChanged, (req: AuthenticatedRequest, res: Response) => {
    const accounts = getAllAccounts().filter((a) => userHasAccountAccess(req.user!, a.code));
    res.json({ accounts });
  });

  app.get('/api/dashboard', requireAuth, requirePasswordChanged, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const allowed = getAllAccounts().filter((a) => userHasAccountAccess(req.user!, a.code));
      const summaries = await Promise.all(allowed.map((acc) => readAccountSummary(acc.code)));
      res.json({ summaries });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/accounts/:code/summary', requireAuth, requirePasswordChanged, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const code = getParamStr(req.params.code).toUpperCase();
      if (!checkAccountGuard(req, res, code)) return;
      const summary = await readAccountSummary(code);
      res.json(summary);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/accounts/:code/months/:monthTab', requireAuth, requirePasswordChanged, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const code = getParamStr(req.params.code).toUpperCase();
      const monthTab = getParamStr(req.params.monthTab);
      if (!checkAccountGuard(req, res, code)) return;
      if (!FY_MONTH_MAP[monthTab]) {
        res.status(400).json({ error: `Invalid month tab: ${monthTab}` });
        return;
      }
      const ledger = await readMonthLedger(code, monthTab);
      res.json(ledger);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/accounts/:code/check-voucher', requireAuth, requirePasswordChanged, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const code = getParamStr(req.params.code).toUpperCase();
      if (!checkAccountGuard(req, res, code)) return;
      const voucherNo = String(req.query.voucherNo || '').trim();
      const excludeMonth = String(req.query.excludeMonth || '').trim();
      const excludeRow = Number(req.query.excludeRow || 0);
      const exclude = excludeMonth && excludeRow > 0 ? { monthTab: excludeMonth, sheetRow: excludeRow } : undefined;
      const result = await checkDuplicateVoucher(code, voucherNo, exclude);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/accounts/:code/entries', requireAuth, requirePasswordChanged, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const code = getParamStr(req.params.code).toUpperCase();
      if (!checkAccountGuard(req, res, code)) return;

      const parsed = entrySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: formatZodError(parsed.error) });
        return;
      }

      const result = await addEntry(code, parsed.data, {
        id: req.user!.id,
        username: req.user!.username,
      });
      res.status(201).json(result);
    } catch (err: unknown) {
      const e = err as Error & { code?: string; existingLocation?: unknown };
      if (e.code === 'DUPLICATE_VOUCHER') {
        res.status(409).json({
          error: e.message,
          code: 'DUPLICATE_VOUCHER',
          existingLocation: e.existingLocation,
        });
        return;
      }
      next(err);
    }
  });

  app.put('/api/accounts/:code/months/:monthTab/entries/:sheetRow', requireAuth, requirePasswordChanged, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const code = getParamStr(req.params.code).toUpperCase();
      const monthTab = getParamStr(req.params.monthTab);
      const sheetRow = Number(getParamStr(req.params.sheetRow));
      if (!checkAccountGuard(req, res, code)) return;
      if (!FY_MONTH_MAP[monthTab] || !Number.isInteger(sheetRow) || sheetRow < 7) {
        res.status(400).json({ error: 'Invalid month tab or sheet row number.' });
        return;
      }

      const parsed = updateEntrySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: formatZodError(parsed.error) });
        return;
      }

      const result = await editEntry(code, monthTab, sheetRow, parsed.data, {
        id: req.user!.id,
        username: req.user!.username,
      });
      res.json(result);
    } catch (err: unknown) {
      const e = err as Error & { code?: string; existingLocation?: unknown };
      if (e.code === 'DUPLICATE_VOUCHER') {
        res.status(409).json({
          error: e.message,
          code: 'DUPLICATE_VOUCHER',
          existingLocation: e.existingLocation,
        });
        return;
      }
      next(err);
    }
  });

  app.delete('/api/accounts/:code/months/:monthTab/entries/:sheetRow', requireAuth, requirePasswordChanged, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const code = getParamStr(req.params.code).toUpperCase();
      const monthTab = getParamStr(req.params.monthTab);
      const sheetRow = Number(getParamStr(req.params.sheetRow));
      if (!checkAccountGuard(req, res, code)) return;
      if (!FY_MONTH_MAP[monthTab] || !Number.isInteger(sheetRow) || sheetRow < 7) {
        res.status(400).json({ error: 'Invalid month tab or sheet row number.' });
        return;
      }

      const parsed = deleteEntrySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: formatZodError(parsed.error) });
        return;
      }

      const result = await deleteEntry(code, monthTab, sheetRow, parsed.data.reason, {
        id: req.user!.id,
        username: req.user!.username,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/accounts/:code/months/:monthTab/pdf', requireAuth, requirePasswordChanged, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const code = getParamStr(req.params.code).toUpperCase();
      const monthTab = getParamStr(req.params.monthTab);
      if (!checkAccountGuard(req, res, code)) return;
      if (!FY_MONTH_MAP[monthTab]) {
        res.status(400).json({ error: `Invalid month tab: ${monthTab}` });
        return;
      }

      const ledger = await readMonthLedger(code, monthTab);
      const pdfBuffer = await generateMonthLedgerPdf(ledger);
      const safeFileName = `MAKAccounts_${code}_${monthTab}.pdf`;
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${safeFileName}"`);
      res.send(pdfBuffer);
    } catch (err) {
      next(err);
    }
  });

  // -------------------------------------------------------------------------
  // ADMIN ROUTES
  // -------------------------------------------------------------------------
  app.get('/api/admin/users', requireAuth, requirePasswordChanged, requireAdmin, (_req: AuthenticatedRequest, res: Response) => {
    const db = getDb();
    const rows = db.prepare('SELECT * FROM users ORDER BY created_at ASC').all() as never[];
    res.json({ users: rows.map((r) => mapUserPublic(r, true)) });
  });

  app.post('/api/admin/users', requireAuth, requirePasswordChanged, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const parsed = createUserSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: formatZodError(parsed.error) });
      return;
    }

    const validCodes = new Set(getAllAccounts().map((a) => a.code));
    const allowed = parsed.data.allowed_accounts.map((c) => c.toUpperCase()).filter((c) => validCodes.has(c));
    if (allowed.length === 0) {
      res.status(400).json({ error: 'Select at least one valid account code.' });
      return;
    }

    const db = getDb();
    const existing = db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(parsed.data.username);
    if (existing) {
      res.status(409).json({ error: `Username "${parsed.data.username}" already exists.` });
      return;
    }

    const hash = await hashPassword(parsed.data.password);
    const info = db
      .prepare(`
        INSERT INTO users (username, password_hash, role, allowed_accounts, is_active, must_change_password)
        VALUES (?, ?, ?, ?, 1, ?)
      `)
      .run(
        parsed.data.username,
        hash,
        parsed.data.role,
        JSON.stringify(allowed),
        parsed.data.must_change_password ? 1 : 0
      );

    const created = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid) as never;
    res.status(201).json({ user: mapUserPublic(created, true) });
  });

  app.patch('/api/admin/users/:id', requireAuth, requirePasswordChanged, requireAdmin, (req: AuthenticatedRequest, res: Response) => {
    const userId = Number(getParamStr(req.params.id));
    if (!Number.isInteger(userId) || userId <= 0) {
      res.status(400).json({ error: 'Invalid user ID.' });
      return;
    }
    const parsed = updateUserSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: formatZodError(parsed.error) });
      return;
    }

    const db = getDb();
    const target = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as
      | { id: number; role: string; is_active: number }
      | undefined;
    if (!target) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }

    // Prevent disabling yourself or demoting the last active admin
    if (userId === req.user!.id && parsed.data.is_active === false) {
      res.status(400).json({ error: 'You cannot disable your own administrator account.' });
      return;
    }
    if (
      target.role === 'admin' &&
      (parsed.data.role === 'accountant' || parsed.data.is_active === false)
    ) {
      const adminCount = (
        db.prepare("SELECT COUNT(*) as cnt FROM users WHERE role = 'admin' AND is_active = 1").get() as {
          cnt: number;
        }
      ).cnt;
      if (adminCount <= 1) {
        res.status(400).json({ error: 'At least one active administrator account must remain.' });
        return;
      }
    }

    const updates: string[] = [];
    const params: unknown[] = [];

    if (parsed.data.role !== undefined) {
      updates.push('role = ?');
      params.push(parsed.data.role);
    }
    if (parsed.data.allowed_accounts !== undefined) {
      const validCodes = new Set(getAllAccounts().map((a) => a.code));
      const filtered = parsed.data.allowed_accounts.map((c) => c.toUpperCase()).filter((c) => validCodes.has(c));
      if (filtered.length === 0) {
        res.status(400).json({ error: 'At least one valid account must be granted.' });
        return;
      }
      updates.push('allowed_accounts = ?');
      params.push(JSON.stringify(filtered));
    }
    if (parsed.data.is_active !== undefined) {
      updates.push('is_active = ?');
      params.push(parsed.data.is_active ? 1 : 0);
      if (!parsed.data.is_active) {
        deleteAllSessionsForUser(userId);
      }
    }
    if (parsed.data.unlock) {
      updates.push('failed_attempts = 0', 'locked_until = NULL');
    }

    if (updates.length > 0) {
      updates.push("updated_at = datetime('now')");
      params.push(userId);
      db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...params);
    }

    const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as never;
    res.json({ user: mapUserPublic(updated, true) });
  });

  app.post('/api/admin/users/:id/reset-password', requireAuth, requirePasswordChanged, requireAdmin, async (req: AuthenticatedRequest, res: Response) => {
    const userId = Number(getParamStr(req.params.id));
    if (!Number.isInteger(userId) || userId <= 0) {
      res.status(400).json({ error: 'Invalid user ID.' });
      return;
    }
    const parsed = resetPasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: formatZodError(parsed.error) });
      return;
    }

    const db = getDb();
    const target = db.prepare('SELECT id FROM users WHERE id = ?').get(userId);
    if (!target) {
      res.status(404).json({ error: 'User not found.' });
      return;
    }

    const newHash = await hashPassword(parsed.data.newPassword);
    db.prepare(`
      UPDATE users
      SET password_hash = ?, must_change_password = 1, failed_attempts = 0, locked_until = NULL, updated_at = datetime('now')
      WHERE id = ?
    `).run(newHash, userId);

    deleteAllSessionsForUser(userId);
    res.json({ ok: true });
  });

  app.get('/api/admin/audit-log', requireAuth, requirePasswordChanged, requireAdmin, (req: AuthenticatedRequest, res: Response) => {
    const db = getDb();
    const account = String(req.query.account || '').trim().toUpperCase();
    const action = String(req.query.action || '').trim();
    const monthTab = String(req.query.monthTab || '').trim();
    const limit = Math.min(500, Math.max(10, Number(req.query.limit || 200)));

    const where: string[] = [];
    const params: unknown[] = [];
    if (account && account !== 'ALL') {
      where.push('account = ?');
      params.push(account);
    }
    if (action && action !== 'ALL') {
      where.push('action = ?');
      params.push(action);
    }
    if (monthTab && monthTab !== 'ALL') {
      where.push('month_tab = ?');
      params.push(monthTab);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = db
      .prepare(`SELECT * FROM audit_log ${whereSql} ORDER BY id DESC LIMIT ?`)
      .all(...params, limit) as Array<{
      id: number;
      account: string;
      month_tab: string;
      sheet_row: number;
      action: AuditLogRecord['action'];
      before: string | null;
      after: string | null;
      user_id: number | null;
      username: string;
      created_at: string;
      reason: string | null;
    }>;

    const logs: AuditLogRecord[] = rows.map((r) => ({
      ...r,
      before: r.before ? JSON.parse(r.before) : null,
      after: r.after ? JSON.parse(r.after) : null,
    }));

    res.json({ logs });
  });

  app.get('/api/admin/login-events', requireAuth, requirePasswordChanged, requireAdmin, (_req: AuthenticatedRequest, res: Response) => {
    const db = getDb();
    const rows = db
      .prepare('SELECT * FROM login_events ORDER BY id DESC LIMIT 100')
      .all() as Array<Omit<LoginEventRecord, 'success'> & { success: number }>;

    res.json({
      events: rows.map((r) => ({ ...r, success: Boolean(r.success) })),
    });
  });

  app.post('/api/admin/accounts/:code/opening-balance', requireAuth, requirePasswordChanged, requireAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const code = getParamStr(req.params.code).toUpperCase();
      const parsed = openingBalanceSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: formatZodError(parsed.error) });
        return;
      }
      const updated = await setOpeningBalance(
        code,
        parsed.data.openingBalance,
        { id: req.user!.id, username: req.user!.username },
        parsed.data.forceOverride
      );
      res.json({ account: updated });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/admin/accounts/:code/provision', requireAuth, requirePasswordChanged, requireAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const code = getParamStr(req.params.code).toUpperCase();
      const resetLocalData = Boolean(req.body?.resetLocalData);
      const result = await provisionAccountSheet(
        code,
        { id: req.user!.id, username: req.user!.username },
        { resetLocalData }
      );
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/admin/accounts/:code/health-check', requireAuth, requirePasswordChanged, requireAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const code = getParamStr(req.params.code).toUpperCase();
      const result = await runAccountHealthCheck(code);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/admin/accounts', requireAuth, requirePasswordChanged, requireAdmin, (req: AuthenticatedRequest, res: Response) => {
    const parsed = createAccountSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: formatZodError(parsed.error) });
      return;
    }

    const db = getDb();
    const existing = db.prepare('SELECT code FROM accounts WHERE code = ?').get(parsed.data.code);
    if (existing) {
      res.status(409).json({ error: `Account code "${parsed.data.code}" already exists.` });
      return;
    }

    db.prepare(`
      INSERT INTO accounts (code, display_name, sheet_title, balance_label, accent_color)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      parsed.data.code,
      parsed.data.display_name,
      parsed.data.sheet_title,
      parsed.data.balance_label,
      parsed.data.accent_color
    );

    ensureLocalSheetsInitialized(db, parsed.data.code, parsed.data.sheet_title, true);

    // Grant newly created account to current admin user automatically
    const adminRow = db.prepare('SELECT allowed_accounts FROM users WHERE id = ?').get(req.user!.id) as {
      allowed_accounts: string;
    };
    const currentAllowed: string[] = JSON.parse(adminRow.allowed_accounts || '[]');
    if (!currentAllowed.includes(parsed.data.code)) {
      currentAllowed.push(parsed.data.code);
      db.prepare('UPDATE users SET allowed_accounts = ? WHERE id = ?').run(
        JSON.stringify(currentAllowed),
        req.user!.id
      );
    }

    writeAuditLog({
      account: parsed.data.code,
      monthTab: 'Summary',
      sheetRow: 0,
      action: 'provision',
      before: null,
      after: parsed.data,
      userId: req.user!.id,
      username: req.user!.username,
      reason: 'Added new account via Admin panel',
    });

    res.status(201).json({ account: getAccountByCode(parsed.data.code) });
  });

  app.get('/api/admin/backups', requireAuth, requirePasswordChanged, requireAdmin, (_req: AuthenticatedRequest, res: Response) => {
    const db = getDb();
    const backups = db.prepare('SELECT * FROM backups ORDER BY id DESC LIMIT 50').all() as BackupRecord[];
    res.json({ backups });
  });

  app.post('/api/admin/backups/run', requireAuth, requirePasswordChanged, requireAdmin, async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const backups = await runBackup(req.user!.username);
      res.status(201).json({ backups });
    } catch (err) {
      next(err);
    }
  });

  // -------------------------------------------------------------------------
  // API Error Handler
  // -------------------------------------------------------------------------
  app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : 'An unexpected server error occurred.';
    const status = message.toLowerCase().includes('not found')
      ? 404
      : message.toLowerCase().includes('write blocked') ||
          message.toLowerCase().includes('delete blocked') ||
          message.toLowerCase().includes('already been set')
        ? 409
        : 400;
    if (status >= 500) {
      console.error('[MAKAccounts API Error]', err);
    }
    res.status(status).json({ error: message });
  });

  // -------------------------------------------------------------------------
  // FRONTEND SERVING (Vite middleware in dev, dist/ static in production)
  // -------------------------------------------------------------------------
  if (!IS_PROD) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[MAKAccounts] Server running on http://0.0.0.0:${PORT} (${IS_PROD ? 'production' : 'development'})`);
  });
}

createApp().catch((err) => {
  console.error('[MAKAccounts] Fatal startup error:', err);
  process.exit(1);
});
