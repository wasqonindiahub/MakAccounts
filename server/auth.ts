import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { isRunningOnVercel } from './db.ts';
import { store, type StoredUserRow } from './store.ts';
import type { AccountConfig, UserPublic, UserRole } from '../src/shared/types.ts';

export const BCRYPT_ROUNDS = 12;
export const MIN_PASSWORD_LENGTH = 10;
export const MIN_VIEWER_PASSWORD_LENGTH = 6;
export const SESSION_COOKIE_NAME = 'makaccounts_sid';
export const IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
export const ABSOLUTE_TIMEOUT_MS = 8 * 60 * 60 * 1000; // 8 hours
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes

// Server-side secret for HMAC-SHA256 signing session cookies (set SESSION_SECRET in Vercel env vars)
const SESSION_SIGNING_SECRET =
  process.env.SESSION_SECRET?.trim() || crypto.randomBytes(32).toString('hex');

export interface AuthenticatedRequest extends Request {
  user?: UserPublic;
  csrfToken?: string;
}

interface SignedSessionPayload {
  uid: number;
  ver: number;
  csrf: string;
  iat: number; // issued-at timestamp (ms)
  act: number; // last-activity timestamp (ms)
}

export function mapUserPublic(row: StoredUserRow, includeSecurity = false): UserPublic {
  const base: UserPublic = {
    id: row.id,
    username: row.username,
    role: row.role,
    allowed_accounts: row.allowed_accounts,
    is_active: row.is_active,
    must_change_password: row.must_change_password,
    created_at: row.created_at,
  };
  if (includeSecurity) {
    base.failed_attempts = row.failed_attempts;
    base.locked_until = row.locked_until;
  }
  return base;
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export function getMinPasswordLength(role: UserRole = 'accountant'): number {
  return role === 'viewer' ? MIN_VIEWER_PASSWORD_LENGTH : MIN_PASSWORD_LENGTH;
}

export function validatePasswordStrength(password: string, role: UserRole = 'accountant'): string | null {
  const minLen = getMinPasswordLength(role);
  if (typeof password !== 'string' || password.length < minLen) {
    return `Password must be at least ${minLen} characters long.`;
  }
  if (password.length > 128) {
    return 'Password must not exceed 128 characters.';
  }
  return null;
}

function signPayload(payload: SignedSessionPayload): string {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SIGNING_SECRET)
    .update(data)
    .digest('base64url');
  return `${data}.${sig}`;
}

function verifySignedToken(token: string): SignedSessionPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  if (!data || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', SESSION_SIGNING_SECRET)
    .update(data)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as SignedSessionPayload;
    if (
      typeof parsed.uid !== 'number' ||
      typeof parsed.ver !== 'number' ||
      typeof parsed.csrf !== 'string' ||
      typeof parsed.iat !== 'number' ||
      typeof parsed.act !== 'number'
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function hasAnyUsers(): Promise<boolean> {
  return (await store.countUsers()) > 0;
}

export async function bootstrapEnvAdminIfConfigured(): Promise<void> {
  const envUser = process.env.INITIAL_ADMIN_USERNAME?.trim();
  const envPass = process.env.INITIAL_ADMIN_PASSWORD?.trim();
  if (!envUser || !envPass) return;
  if (envPass.length < MIN_PASSWORD_LENGTH) {
    console.warn('[MAKAccounts] INITIAL_ADMIN_PASSWORD is shorter than 10 characters; skipping env bootstrap.');
    return;
  }
  if (await hasAnyUsers()) return;

  const hash = await hashPassword(envPass);
  const allCodes = (await store.listAccounts()).map((a) => a.code);
  await store.createInitialAdminIfEmpty({
    username: envUser,
    password_hash: hash,
    allowed_accounts: allCodes,
  });
}

export function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

export async function checkLoginRateLimit(ip: string): Promise<{ allowed: boolean }> {
  const recentFails = await store.countRecentFailedLoginsByIp(ip, 15 * 60 * 1000);
  return { allowed: recentFails < 20 };
}

export function createSignedSession(user: StoredUserRow): {
  signedToken: string;
  csrfToken: string;
  expiresAt: Date;
} {
  const now = Date.now();
  const csrfToken = crypto.randomBytes(24).toString('hex');
  const signedToken = signPayload({
    uid: user.id,
    ver: user.session_version,
    csrf: csrfToken,
    iat: now,
    act: now,
  });
  return {
    signedToken,
    csrfToken,
    expiresAt: new Date(now + ABSOLUTE_TIMEOUT_MS),
  };
}

function getCookieSameSiteMode(isHttps: boolean): 'strict' | 'none' {
  const envSameSite = (process.env.COOKIE_SAMESITE || '').trim().toLowerCase();
  if (envSameSite === 'strict') return 'strict';
  if (envSameSite === 'none') return 'none';
  if (isRunningOnVercel() || !isHttps) return 'strict';
  return 'none';
}

export function setSessionCookie(req: Request, res: Response, token: string, expiresAt: Date): void {
  const isHttps =
    req.secure ||
    req.headers['x-forwarded-proto'] === 'https' ||
    isRunningOnVercel() ||
    (process.env.APP_URL || '').startsWith('https://');

  const mode = getCookieSameSiteMode(isHttps);

  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `Expires=${expiresAt.toUTCString()}`,
    `Max-Age=${Math.floor(ABSOLUTE_TIMEOUT_MS / 1000)}`,
  ];

  if (mode === 'strict') {
    parts.push('SameSite=Strict');
    if (isHttps) parts.push('Secure');
  } else {
    parts.push('SameSite=None');
    parts.push('Secure');
    parts.push('Partitioned');
  }

  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(req: Request, res: Response): void {
  const isHttps =
    req.secure ||
    req.headers['x-forwarded-proto'] === 'https' ||
    isRunningOnVercel() ||
    (process.env.APP_URL || '').startsWith('https://');

  const mode = getCookieSameSiteMode(isHttps);

  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'Max-Age=0',
  ];

  if (mode === 'strict') {
    parts.push('SameSite=Strict');
    if (isHttps) parts.push('Secure');
  } else {
    parts.push('SameSite=None');
    parts.push('Secure');
    parts.push('Partitioned');
  }

  res.setHeader('Set-Cookie', parts.join('; '));
}

export async function attachSession(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const rawCookie = req.cookies?.[SESSION_COOKIE_NAME];
    if (!rawCookie || typeof rawCookie !== 'string') {
      return next();
    }

    const payload = verifySignedToken(rawCookie);
    if (!payload) {
      clearSessionCookie(req, res);
      return next();
    }

    const now = Date.now();
    // Enforce absolute (8h) and idle (30m) timeouts
    if (now - payload.iat > ABSOLUTE_TIMEOUT_MS || now - payload.act > IDLE_TIMEOUT_MS) {
      clearSessionCookie(req, res);
      return next();
    }

    const userRow = await store.getUserById(payload.uid);
    if (!userRow || !userRow.is_active || userRow.session_version !== payload.ver) {
      clearSessionCookie(req, res);
      return next();
    }

    // Refresh sliding idle activity timestamp every 2 minutes
    if (now - payload.act > 2 * 60 * 1000) {
      const refreshedToken = signPayload({ ...payload, act: now });
      setSessionCookie(req, res, refreshedToken, new Date(payload.iat + ABSOLUTE_TIMEOUT_MS));
    }

    req.user = mapUserPublic(userRow);
    req.csrfToken = payload.csrf;
    next();
  } catch (err) {
    next(err);
  }
}

export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required. Please sign in.' });
    return;
  }
  next();
}

export function requirePasswordChanged(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  if (req.user.must_change_password) {
    res.status(403).json({
      error: 'You must change your password before continuing.',
      code: 'MUST_CHANGE_PASSWORD',
    });
    return;
  }
  next();
}

export function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  if (req.user.role !== 'admin') {
    res.status(403).json({ error: 'Administrator privileges required.' });
    return;
  }
  next();
}

export function requireWriteAccess(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  if (req.user.role === 'viewer') {
    res.status(403).json({ error: 'Committee Viewer accounts have read-only access.' });
    return;
  }
  next();
}

export function scrubAccountForUser(account: AccountConfig, user: UserPublic): AccountConfig {
  if (user.role !== 'viewer') return account;
  return {
    ...account,
    spreadsheet_id: null,
    spreadsheet_url: null,
  };
}

export function verifyCsrf(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    return next();
  }

  if (req.path === '/cron/backup') {
    return next();
  }

  const origin = req.headers.origin;
  const host = (req.headers['x-forwarded-host'] as string) || req.headers.host;
  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost !== host) {
        res.status(403).json({ error: 'Cross-origin request blocked.' });
        return;
      }
    } catch {
      res.status(403).json({ error: 'Invalid request origin.' });
      return;
    }
  }

  if (req.csrfToken) {
    const headerToken = req.headers['x-csrf-token'];
    if (
      typeof headerToken !== 'string' ||
      headerToken.length !== req.csrfToken.length ||
      !crypto.timingSafeEqual(Buffer.from(headerToken), Buffer.from(req.csrfToken))
    ) {
      res.status(403).json({ error: 'Invalid or missing CSRF token. Please refresh and try again.' });
      return;
    }
  } else {
    const xrw = req.headers['x-requested-with'];
    if (xrw !== 'XMLHttpRequest') {
      res.status(403).json({ error: 'Missing required request header.' });
      return;
    }
  }

  next();
}

export function userHasAccountAccess(user: UserPublic, accountCode: string): boolean {
  if (user.allowed_accounts.includes(accountCode)) return true;
  if (user.role === 'admin' && user.allowed_accounts.length === 0) return true;
  return false;
}
