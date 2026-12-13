import crypto from 'crypto';
import cookieParser from 'cookie-parser';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import {
  LOCKOUT_DURATION_MS,
  MAX_FAILED_ATTEMPTS,
  attachSession,
  bootstrapEnvAdminIfConfigured,
  checkLoginRateLimit,
  clearSessionCookie,
  createSignedSession,
  getClientIp,
  hasAnyUsers,
  hashPassword,
  mapUserPublic,
  requireAdmin,
  requireAuth,
  requirePasswordChanged,
  requireWriteAccess,
  scrubAccountForUser,
  setSessionCookie,
  userHasAccountAccess,
  validatePasswordStrength,
  verifyCsrf,
  verifyPassword,
  type AuthenticatedRequest,
} from './auth.ts';
import { runBackup } from './backup.ts';
import { isGoogleServiceAccountConfigured } from './db.ts';
import { generateMonthLedgerPdf } from './pdfExport.ts';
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
} from './sheets/sheetEngine.ts';
import { store } from './store.ts';
import { PAYMENT_MODES, getActiveFyConfig, getMonthDefByTab } from '../src/shared/constants.ts';

const setupSchema = z.object({
  username: z
    .string()
    .trim()
    .min(3, 'Username must be at least 3 characters')
    .max(40, 'Username must not exceed 40 characters')
    .regex(
      /^[a-zA-Z0-9._-]+$/,
      'Username may only contain letters, numbers, dots, underscores, and hyphens'
    ),
  password: z.string().min(10, 'Password must be at least 10 characters').max(128),
});

const loginSchema = z.object({
  username: z.string().trim().min(1, 'Username is required').max(64),
  password: z.string().min(1, 'Password is required').max(128),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z.string().min(6, 'New password must be at least 6 characters').max(128),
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
    .regex(
      /^[a-zA-Z0-9._-]+$/,
      'Username may only contain letters, numbers, dots, underscores, and hyphens'
    ),
  password: z.string().min(6, 'Password must be at least 6 characters').max(128),
  role: z.enum(['admin', 'accountant', 'viewer']),
  allowed_accounts: z.array(z.string().trim().min(1)).min(1, 'Select at least one account'),
  must_change_password: z.boolean().optional(),
});

const updateUserSchema = z.object({
  role: z.enum(['admin', 'accountant', 'viewer']).optional(),
  allowed_accounts: z.array(z.string().trim().min(1)).min(1).optional(),
  is_active: z.boolean().optional(),
  unlock: z.boolean().optional(),
});

const resetPasswordSchema = z.object({
  newPassword: z.string().min(6, 'Temporary password must be at least 6 characters').max(128),
  mustChangePassword: z.boolean().optional(),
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
  accent_color: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/)
    .optional()
    .default('#4338CA'),
});

function formatZodError(err: z.ZodError): string {
  return err.issues.map((i) => i.message).join('; ');
}

function getParamStr(val: string | string[] | undefined): string {
  return Array.isArray(val) ? val[0] || '' : val || '';
}

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function createExpressApp(): Promise<Express> {
  await store.init();
  await bootstrapEnvAdminIfConfigured();

  const app = express();
  app.set('trust proxy', 1);

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.use(express.json({ limit: '512kb' }));
  app.use(cookieParser());
  app.use(attachSession);
  app.use('/api', verifyCsrf);

  // -------------------------------------------------------------------------
  // VERCEL CRON BACKUP ENDPOINT
  // -------------------------------------------------------------------------
  const handleCronBackup = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const cronSecret = process.env.CRON_SECRET?.trim();
      const authHeader = String(req.headers.authorization || '');
      const expected = cronSecret ? `Bearer ${cronSecret}` : '';
      if (!cronSecret || !safeEqualStrings(authHeader, expected)) {
        res.status(401).json({ error: 'Unauthorized cron trigger.' });
        return;
      }
      const backups = await runBackup('vercel_cron');
      res.json({ ok: true, count: backups.length });
    } catch (err) {
      next(err);
    }
  };
  app.get('/api/cron/backup', handleCronBackup);
  app.post('/api/cron/backup', handleCronBackup);

  // -------------------------------------------------------------------------
  // AUTH ROUTES
  // -------------------------------------------------------------------------
  app.get('/api/auth/me', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      const initialized = await hasAnyUsers();
      const allAccounts = await store.listAccounts();
      const visibleAccounts = req.user
        ? allAccounts
            .filter((a) => userHasAccountAccess(req.user!, a.code))
            .map((a) => scrubAccountForUser(a, req.user!))
        : [];

      res.json({
        initialized,
        user: req.user || null,
        csrfToken: req.csrfToken || null,
        accounts: visibleAccounts,
        googleConfigured: isGoogleServiceAccountConfigured(),
        fy: getActiveFyConfig(),
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auth/setup', async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (await hasAnyUsers()) {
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

      const hash = await hashPassword(parsed.data.password);
      const allAccounts = await store.listAccounts();
      const allCodes = allAccounts.map((a) => a.code);
      const ip = getClientIp(req);
      const ua = String(req.headers['user-agent'] || '');

      const createdUser = await store.createInitialAdminIfEmpty({
        username: parsed.data.username,
        password_hash: hash,
        allowed_accounts: allCodes,
      });

      if (!createdUser) {
        res.status(409).json({ error: 'Application is already initialized. Please sign in.' });
        return;
      }

      const { signedToken, csrfToken, expiresAt } = createSignedSession(createdUser);
      setSessionCookie(req, res, signedToken, expiresAt);

      await store.appendLoginEvent({
        username: createdUser.username,
        userId: createdUser.id,
        success: true,
        ip,
        userAgent: ua,
        reason: 'Initial admin setup',
      });

      res.status(201).json({
        user: mapUserPublic(createdUser),
        csrfToken,
        accounts: allAccounts,
        googleConfigured: isGoogleServiceAccountConfigured(),
        fy: getActiveFyConfig(),
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auth/login', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ip = getClientIp(req);
      const ua = String(req.headers['user-agent'] || '');
      const rl = await checkLoginRateLimit(ip);
      if (!rl.allowed) {
        await store.appendLoginEvent({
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
      const userRow = await store.getUserByUsername(username);

      if (!userRow || !userRow.is_active) {
        await store.appendLoginEvent({
          username,
          userId: userRow ? userRow.id : null,
          success: false,
          ip,
          userAgent: ua,
          reason: userRow ? 'Account disabled' : 'Unknown username',
        });
        res.status(401).json({ error: 'Invalid username or password' });
        return;
      }

      if (userRow.locked_until && new Date(userRow.locked_until).getTime() > Date.now()) {
        await store.appendLoginEvent({
          username: userRow.username,
          userId: userRow.id,
          success: false,
          ip,
          userAgent: ua,
          reason: 'Account temporarily locked',
        });
        res.status(429).json({
          error:
            'Account temporarily locked after repeated failed attempts. Try again later or ask an administrator to unlock.',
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

        await store.updateUser(userRow.id, {
          failed_attempts: nextAttempts,
          locked_until: lockedUntil,
        });

        await store.appendLoginEvent({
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

      const cleanUser =
        userRow.failed_attempts > 0 || userRow.locked_until
          ? await store.updateUser(userRow.id, { failed_attempts: 0, locked_until: null })
          : userRow;

      const { signedToken, csrfToken, expiresAt } = createSignedSession(cleanUser);
      setSessionCookie(req, res, signedToken, expiresAt);

      await store.appendLoginEvent({
        username: cleanUser.username,
        userId: cleanUser.id,
        success: true,
        ip,
        userAgent: ua,
        reason: 'Sign in successful',
      });

      const userPub = mapUserPublic(cleanUser);
      const visibleAccounts = (await store.listAccounts())
        .filter((a) => userHasAccountAccess(userPub, a.code))
        .map((a) => scrubAccountForUser(a, userPub));

      res.json({
        user: userPub,
        csrfToken,
        accounts: visibleAccounts,
        googleConfigured: isGoogleServiceAccountConfigured(),
        fy: getActiveFyConfig(),
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/auth/logout', async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    try {
      clearSessionCookie(req, res);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post(
    '/api/auth/change-password',
    requireAuth,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const parsed = changePasswordSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: formatZodError(parsed.error) });
          return;
        }

        const { currentPassword, newPassword } = parsed.data;
        const pwErr = validatePasswordStrength(newPassword, req.user!.role);
        if (pwErr) {
          res.status(400).json({ error: pwErr });
          return;
        }
        if (currentPassword === newPassword) {
          res.status(400).json({ error: 'New password must be different from your current password.' });
          return;
        }

        const userRow = (await store.getUserById(req.user!.id))!;
        const matches = await verifyPassword(currentPassword, userRow.password_hash);
        if (!matches) {
          res.status(400).json({ error: 'Current password is incorrect.' });
          return;
        }

        const newHash = await hashPassword(newPassword);
        const updated = await store.updateUser(userRow.id, {
          password_hash: newHash,
          must_change_password: false,
          bump_session_version: true,
        });

        const { signedToken, csrfToken, expiresAt } = createSignedSession(updated);
        setSessionCookie(req, res, signedToken, expiresAt);

        res.json({
          ok: true,
          user: mapUserPublic(updated),
          csrfToken,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // -------------------------------------------------------------------------
  // ACCOUNT ACCESS GUARD
  // -------------------------------------------------------------------------
  async function checkAccountGuard(
    req: AuthenticatedRequest,
    res: Response,
    accountCode: string
  ): Promise<boolean> {
    const account = await store.getAccount(accountCode);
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
  app.get(
    '/api/accounts',
    requireAuth,
    requirePasswordChanged,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const accounts = (await store.listAccounts())
          .filter((a) => userHasAccountAccess(req.user!, a.code))
          .map((a) => scrubAccountForUser(a, req.user!));
        res.json({ accounts });
      } catch (err) {
        next(err);
      }
    }
  );

  app.get(
    '/api/dashboard',
    requireAuth,
    requirePasswordChanged,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const allowed = (await store.listAccounts()).filter((a) =>
          userHasAccountAccess(req.user!, a.code)
        );
        const summaries = (await Promise.all(allowed.map((acc) => readAccountSummary(acc.code)))).map(
          (s) => ({ ...s, account: scrubAccountForUser(s.account, req.user!) })
        );
        res.setHeader(
          'Cache-Control',
          req.user!.role === 'viewer' ? 'private, max-age=30' : 'no-store'
        );
        res.json({ summaries });
      } catch (err) {
        next(err);
      }
    }
  );

  app.get(
    '/api/accounts/:code/summary',
    requireAuth,
    requirePasswordChanged,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const code = getParamStr(req.params.code).toUpperCase();
        if (!(await checkAccountGuard(req, res, code))) return;
        const summary = await readAccountSummary(code);
        res.setHeader(
          'Cache-Control',
          req.user!.role === 'viewer' ? 'private, max-age=30' : 'no-store'
        );
        res.json({ ...summary, account: scrubAccountForUser(summary.account, req.user!) });
      } catch (err) {
        next(err);
      }
    }
  );

  app.get(
    '/api/accounts/:code/months/:monthTab',
    requireAuth,
    requirePasswordChanged,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const code = getParamStr(req.params.code).toUpperCase();
        const monthTab = getParamStr(req.params.monthTab);
        if (!(await checkAccountGuard(req, res, code))) return;
        if (!getMonthDefByTab(monthTab)) {
          res.status(400).json({ error: `Invalid month tab: ${monthTab}` });
          return;
        }
        const ledger = await readMonthLedger(code, monthTab);
        res.setHeader(
          'Cache-Control',
          req.user!.role === 'viewer' ? 'private, max-age=30' : 'no-store'
        );
        res.json({ ...ledger, account: scrubAccountForUser(ledger.account, req.user!) });
      } catch (err) {
        next(err);
      }
    }
  );

  app.get(
    '/api/accounts/:code/check-voucher',
    requireAuth,
    requirePasswordChanged,
    requireWriteAccess,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const code = getParamStr(req.params.code).toUpperCase();
        if (!(await checkAccountGuard(req, res, code))) return;
        const voucherNo = String(req.query.voucherNo || '').trim();
        const excludeMonth = String(req.query.excludeMonth || '').trim();
        const excludeRow = Number(req.query.excludeRow || 0);
        const exclude =
          excludeMonth && excludeRow > 0 ? { monthTab: excludeMonth, sheetRow: excludeRow } : undefined;
        const result = await checkDuplicateVoucher(code, voucherNo, exclude);
        res.json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/accounts/:code/entries',
    requireAuth,
    requirePasswordChanged,
    requireWriteAccess,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const code = getParamStr(req.params.code).toUpperCase();
        if (!(await checkAccountGuard(req, res, code))) return;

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
    }
  );

  app.put(
    '/api/accounts/:code/months/:monthTab/entries/:sheetRow',
    requireAuth,
    requirePasswordChanged,
    requireWriteAccess,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const code = getParamStr(req.params.code).toUpperCase();
        const monthTab = getParamStr(req.params.monthTab);
        const sheetRow = Number(getParamStr(req.params.sheetRow));
        if (!(await checkAccountGuard(req, res, code))) return;
        if (!getMonthDefByTab(monthTab) || !Number.isInteger(sheetRow) || sheetRow < 7) {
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
    }
  );

  app.delete(
    '/api/accounts/:code/months/:monthTab/entries/:sheetRow',
    requireAuth,
    requirePasswordChanged,
    requireWriteAccess,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const code = getParamStr(req.params.code).toUpperCase();
        const monthTab = getParamStr(req.params.monthTab);
        const sheetRow = Number(getParamStr(req.params.sheetRow));
        if (!(await checkAccountGuard(req, res, code))) return;
        if (!getMonthDefByTab(monthTab) || !Number.isInteger(sheetRow) || sheetRow < 7) {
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
    }
  );

  app.get(
    '/api/accounts/:code/months/:monthTab/pdf',
    requireAuth,
    requirePasswordChanged,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const code = getParamStr(req.params.code).toUpperCase();
        const monthTab = getParamStr(req.params.monthTab);
        if (!(await checkAccountGuard(req, res, code))) return;
        if (!getMonthDefByTab(monthTab)) {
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
    }
  );

  // -------------------------------------------------------------------------
  // ADMIN ROUTES
  // -------------------------------------------------------------------------
  app.get(
    '/api/admin/users',
    requireAuth,
    requirePasswordChanged,
    requireAdmin,
    async (_req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const users = await store.listUsers();
        res.json({ users: users.map((u) => mapUserPublic(u, true)) });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/admin/users',
    requireAuth,
    requirePasswordChanged,
    requireAdmin,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const parsed = createUserSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: formatZodError(parsed.error) });
          return;
        }

        const validCodes = new Set((await store.listAccounts()).map((a) => a.code));
        const allowed = parsed.data.allowed_accounts
          .map((c) => c.toUpperCase())
          .filter((c) => validCodes.has(c));
        if (allowed.length === 0) {
          res.status(400).json({ error: 'Select at least one valid account code.' });
          return;
        }

        const pwErr = validatePasswordStrength(parsed.data.password, parsed.data.role);
        if (pwErr) {
          res.status(400).json({ error: pwErr });
          return;
        }

        const existing = await store.getUserByUsername(parsed.data.username);
        if (existing) {
          res.status(409).json({ error: `Username "${parsed.data.username}" already exists.` });
          return;
        }

        const hash = await hashPassword(parsed.data.password);
        const defaultMustChange = parsed.data.role !== 'viewer';
        const created = await store.createUser({
          username: parsed.data.username,
          password_hash: hash,
          role: parsed.data.role,
          allowed_accounts: allowed,
          must_change_password: parsed.data.must_change_password ?? defaultMustChange,
        });

        res.status(201).json({ user: mapUserPublic(created, true) });
      } catch (err) {
        next(err);
      }
    }
  );

  app.patch(
    '/api/admin/users/:id',
    requireAuth,
    requirePasswordChanged,
    requireAdmin,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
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

        const target = await store.getUserById(userId);
        if (!target) {
          res.status(404).json({ error: 'User not found.' });
          return;
        }

        if (userId === req.user!.id && parsed.data.is_active === false) {
          res.status(400).json({ error: 'You cannot disable your own administrator account.' });
          return;
        }
        if (
          target.role === 'admin' &&
          ((parsed.data.role !== undefined && parsed.data.role !== 'admin') ||
            parsed.data.is_active === false)
        ) {
          const allUsers = await store.listUsers();
          const activeAdmins = allUsers.filter((u) => u.role === 'admin' && u.is_active);
          if (activeAdmins.length <= 1) {
            res.status(400).json({ error: 'At least one active administrator account must remain.' });
            return;
          }
        }

        const patch: Parameters<typeof store.updateUser>[1] = {};
        if (parsed.data.role !== undefined) patch.role = parsed.data.role;
        if (parsed.data.allowed_accounts !== undefined) {
          const validCodes = new Set((await store.listAccounts()).map((a) => a.code));
          const filtered = parsed.data.allowed_accounts
            .map((c) => c.toUpperCase())
            .filter((c) => validCodes.has(c));
          if (filtered.length === 0) {
            res.status(400).json({ error: 'At least one valid account must be granted.' });
            return;
          }
          patch.allowed_accounts = filtered;
        }
        if (parsed.data.is_active !== undefined) {
          patch.is_active = parsed.data.is_active;
          if (!parsed.data.is_active) patch.bump_session_version = true;
        }
        if (parsed.data.unlock) {
          patch.failed_attempts = 0;
          patch.locked_until = null;
        }

        const updated = await store.updateUser(userId, patch);
        res.json({ user: mapUserPublic(updated, true) });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/admin/users/:id/reset-password',
    requireAuth,
    requirePasswordChanged,
    requireAdmin,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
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

        const target = await store.getUserById(userId);
        if (!target) {
          res.status(404).json({ error: 'User not found.' });
          return;
        }

        const pwErr = validatePasswordStrength(parsed.data.newPassword, target.role);
        if (pwErr) {
          res.status(400).json({ error: pwErr });
          return;
        }

        const newHash = await hashPassword(parsed.data.newPassword);
        await store.updateUser(userId, {
          password_hash: newHash,
          must_change_password: parsed.data.mustChangePassword ?? target.role !== 'viewer',
          failed_attempts: 0,
          locked_until: null,
          bump_session_version: true,
        });

        res.json({ ok: true });
      } catch (err) {
        next(err);
      }
    }
  );

  app.get(
    '/api/admin/audit-log',
    requireAuth,
    requirePasswordChanged,
    requireAdmin,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const account = String(req.query.account || '').trim().toUpperCase();
        const action = String(req.query.action || '').trim();
        const monthTab = String(req.query.monthTab || '').trim();
        const limit = Math.min(500, Math.max(10, Number(req.query.limit || 200)));

        const logs = await store.listAuditLogs({ account, action, monthTab, limit });
        res.json({ logs });
      } catch (err) {
        next(err);
      }
    }
  );

  app.get(
    '/api/admin/login-events',
    requireAuth,
    requirePasswordChanged,
    requireAdmin,
    async (_req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const events = await store.listLoginEvents(100);
        res.json({ events });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/admin/accounts/:code/opening-balance',
    requireAuth,
    requirePasswordChanged,
    requireAdmin,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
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
    }
  );

  app.post(
    '/api/admin/accounts/:code/provision',
    requireAuth,
    requirePasswordChanged,
    requireAdmin,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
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
    }
  );

  app.post(
    '/api/admin/accounts/:code/health-check',
    requireAuth,
    requirePasswordChanged,
    requireAdmin,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const code = getParamStr(req.params.code).toUpperCase();
        const result = await runAccountHealthCheck(code);
        res.json(result);
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/admin/accounts',
    requireAuth,
    requirePasswordChanged,
    requireAdmin,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const parsed = createAccountSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: formatZodError(parsed.error) });
          return;
        }

        const existing = await store.getAccount(parsed.data.code);
        if (existing) {
          res.status(409).json({ error: `Account code "${parsed.data.code}" already exists.` });
          return;
        }

        const createdAccount = await store.createAccount(parsed.data);

        const adminUser = await store.getUserById(req.user!.id);
        if (adminUser && !adminUser.allowed_accounts.includes(parsed.data.code)) {
          await store.updateUser(adminUser.id, {
            allowed_accounts: [...adminUser.allowed_accounts, parsed.data.code],
          });
        }

        await writeAuditLog({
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

        res.status(201).json({ account: createdAccount });
      } catch (err) {
        next(err);
      }
    }
  );

  app.get(
    '/api/admin/backups',
    requireAuth,
    requirePasswordChanged,
    requireAdmin,
    async (_req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const backups = await store.listBackups(50);
        res.json({ backups });
      } catch (err) {
        next(err);
      }
    }
  );

  app.post(
    '/api/admin/backups/run',
    requireAuth,
    requirePasswordChanged,
    requireAdmin,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      try {
        const backups = await runBackup(req.user!.username);
        res.status(201).json({ backups });
      } catch (err) {
        next(err);
      }
    }
  );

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

  return app;
}
