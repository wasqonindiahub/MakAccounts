import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { getAllAccounts, getDb } from './db.ts';
import type { UserPublic, UserRole } from '../src/shared/types.ts';

export const BCRYPT_ROUNDS = 12;
export const MIN_PASSWORD_LENGTH = 10;
export const SESSION_COOKIE_NAME = 'makaccounts_sid';
export const IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
export const ABSOLUTE_TIMEOUT_MS = 8 * 60 * 60 * 1000; // 8 hours
export const MAX_FAILED_ATTEMPTS = 5;
export const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes

// Server-side secret for HMAC signing session tokens (in-memory fallback if env unset)
const SESSION_SIGNING_SECRET =
  process.env.SESSION_SECRET?.trim() || crypto.randomBytes(32).toString('hex');

export interface AuthenticatedRequest extends Request {
  user?: UserPublic;
  sessionId?: number;
  csrfToken?: string;
}

interface UserDbRow {
  id: number;
  username: string;
  password_hash: string;
  role: UserRole;
  allowed_accounts: string;
  is_active: number;
  must_change_password: number;
  failed_attempts: number;
  locked_until: string | null;
  created_at: string;
}

interface SessionJoinRow extends UserDbRow {
  session_id: number;
  csrf_token: string;
  last_activity_at: string;
  expires_at: string;
}

export function mapUserPublic(row: UserDbRow, includeSecurity = false): UserPublic {
  let allowed: string[] = [];
  try {
    const parsed = JSON.parse(row.allowed_accounts);
    if (Array.isArray(parsed)) {
      allowed = parsed.filter((x): x is string => typeof x === 'string');
    }
  } catch {
    allowed = [];
  }
  const base: UserPublic = {
    id: row.id,
    username: row.username,
    role: row.role,
    allowed_accounts: allowed,
    is_active: Boolean(row.is_active),
    must_change_password: Boolean(row.must_change_password),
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

export function validatePasswordStrength(password: string): string | null {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`;
  }
  if (password.length > 128) {
    return 'Password must not exceed 128 characters.';
  }
  return null;
}

function hashSessionToken(rawToken: string): string {
  return crypto.createHmac('sha256', SESSION_SIGNING_SECRET).update(rawToken).digest('hex');
}

export function hasAnyUsers(): boolean {
  const db = getDb();
  const row = db.prepare('SELECT COUNT(*) as cnt FROM users').get() as { cnt: number };
  return row.cnt > 0;
}

/**
 * Bootstrap initial admin from environment variables if configured and no users exist yet.
 */
export async function bootstrapEnvAdminIfConfigured(): Promise<void> {
  const envUser = process.env.INITIAL_ADMIN_USERNAME?.trim();
  const envPass = process.env.INITIAL_ADMIN_PASSWORD?.trim();
  if (!envUser || !envPass) return;
  if (envPass.length < MIN_PASSWORD_LENGTH) {
    console.warn('[MAKAccounts] INITIAL_ADMIN_PASSWORD is shorter than 10 characters; skipping env bootstrap.');
    return;
  }
  if (hasAnyUsers()) return;

  const db = getDb();
  const hash = await hashPassword(envPass);
  const allCodes = getAllAccounts().map((a) => a.code);
  db.prepare(`
    INSERT INTO users (username, password_hash, role, allowed_accounts, is_active, must_change_password)
    VALUES (?, ?, 'admin', ?, 1, 0)
  `).run(envUser, hash, JSON.stringify(allCodes));
}

export function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

// In-memory sliding-window IP rate limiter for login attempts
const loginAttemptsByIp = new Map<string, number[]>();
const IP_WINDOW_MS = 15 * 60 * 1000;
const MAX_IP_ATTEMPTS = 20;

export function checkLoginRateLimit(ip: string): { allowed: boolean; retryAfterSec?: number } {
  const now = Date.now();
  const timestamps = (loginAttemptsByIp.get(ip) || []).filter((t) => now - t < IP_WINDOW_MS);
  if (timestamps.length >= MAX_IP_ATTEMPTS) {
    const oldest = timestamps[0];
    const retryAfterSec = Math.ceil((oldest + IP_WINDOW_MS - now) / 1000);
    loginAttemptsByIp.set(ip, timestamps);
    return { allowed: false, retryAfterSec };
  }
  timestamps.push(now);
  loginAttemptsByIp.set(ip, timestamps);
  return { allowed: true };
}

export function createSession(
  userId: number,
  ip: string,
  userAgent: string
): { rawToken: string; csrfToken: string; expiresAt: Date } {
  const db = getDb();
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashSessionToken(rawToken);
  const csrfToken = crypto.randomBytes(24).toString('hex');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ABSOLUTE_TIMEOUT_MS);

  db.prepare(`
    INSERT INTO sessions (user_id, token_hash, csrf_token, ip_address, user_agent, created_at, last_activity_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    userId,
    tokenHash,
    csrfToken,
    ip,
    userAgent.slice(0, 250),
    now.toISOString(),
    now.toISOString(),
    expiresAt.toISOString()
  );

  // Prune expired sessions opportunistically
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now.toISOString());

  return { rawToken, csrfToken, expiresAt };
}

export function setSessionCookie(req: Request, res: Response, rawToken: string, expiresAt: Date): void {
  const isHttps =
    req.secure ||
    req.headers['x-forwarded-proto'] === 'https' ||
    (process.env.APP_URL || '').startsWith('https://');

  const envSameSite = (process.env.COOKIE_SAMESITE || '').trim().toLowerCase();
  const useStrict = envSameSite === 'strict';

  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    'HttpOnly',
    `Expires=${expiresAt.toUTCString()}`,
    `Max-Age=${Math.floor(ABSOLUTE_TIMEOUT_MS / 1000)}`,
  ];

  if (useStrict) {
    parts.push('SameSite=Strict');
    if (isHttps) parts.push('Secure');
  } else if (isHttps) {
    // Embedded HTTPS iframe compatibility + Partitioned CHIPS protection
    parts.push('SameSite=None');
    parts.push('Secure');
    parts.push('Partitioned');
  } else {
    parts.push('SameSite=Strict');
  }

  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(req: Request, res: Response): void {
  const isHttps =
    req.secure ||
    req.headers['x-forwarded-proto'] === 'https' ||
    (process.env.APP_URL || '').startsWith('https://');
  const envSameSite = (process.env.COOKIE_SAMESITE || '').trim().toLowerCase();
  const useStrict = envSameSite === 'strict';

  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'Max-Age=0',
  ];

  if (useStrict) {
    parts.push('SameSite=Strict');
    if (isHttps) parts.push('Secure');
  } else if (isHttps) {
    parts.push('SameSite=None');
    parts.push('Secure');
    parts.push('Partitioned');
  } else {
    parts.push('SameSite=Strict');
  }

  res.setHeader('Set-Cookie', parts.join('; '));
}

export function deleteSessionByToken(rawToken: string): void {
  const db = getDb();
  const tokenHash = hashSessionToken(rawToken);
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
}

export function deleteAllSessionsForUser(userId: number): void {
  const db = getDb();
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

export function recordLoginEvent(params: {
  username: string;
  userId: number | null;
  success: boolean;
  ip: string;
  userAgent: string;
  reason?: string;
}): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO login_events (username, user_id, success, ip_address, user_agent, reason)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    params.username,
    params.userId,
    params.success ? 1 : 0,
    params.ip,
    params.userAgent.slice(0, 250),
    params.reason || null
  );
}

export function attachSession(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const rawToken = req.cookies?.[SESSION_COOKIE_NAME];
  if (!rawToken || typeof rawToken !== 'string') {
    return next();
  }

  const db = getDb();
  const tokenHash = hashSessionToken(rawToken);
  const row = db
    .prepare(`
      SELECT
        s.id as session_id,
        s.csrf_token,
        s.last_activity_at,
        s.expires_at,
        u.id,
        u.username,
        u.password_hash,
        u.role,
        u.allowed_accounts,
        u.is_active,
        u.must_change_password,
        u.failed_attempts,
        u.locked_until,
        u.created_at
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
    `)
    .get(tokenHash) as SessionJoinRow | undefined;

  if (!row) {
    clearSessionCookie(req, res);
    return next();
  }

  const nowMs = Date.now();
  const expiresMs = new Date(row.expires_at).getTime();
  const lastActMs = new Date(row.last_activity_at).getTime();

  // Check absolute timeout, idle timeout, and active flag
  if (!row.is_active || nowMs > expiresMs || nowMs - lastActMs > IDLE_TIMEOUT_MS) {
    db.prepare('DELETE FROM sessions WHERE id = ?').run(row.session_id);
    clearSessionCookie(req, res);
    return next();
  }

  // Refresh idle timeout activity timestamp
  db.prepare('UPDATE sessions SET last_activity_at = ? WHERE id = ?').run(
    new Date(nowMs).toISOString(),
    row.session_id
  );

  req.user = mapUserPublic(row);
  req.sessionId = row.session_id;
  req.csrfToken = row.csrf_token;
  next();
}

export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required. Please sign in.' });
    return;
  }
  next();
}

export function requirePasswordChanged(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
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

export function verifyCsrf(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    return next();
  }

  // Verify Origin if present matches Host / X-Forwarded-Host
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

  // For authenticated state-changing routes, verify session-bound CSRF token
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
    // Unauthenticated POST (login/setup) still requires X-Requested-With custom header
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
