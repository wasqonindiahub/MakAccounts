import React, { useState } from 'react';
import { Lock, ShieldCheck, KeyRound, Eye, EyeOff } from 'lucide-react';
import {
  ASSOCIATION_ADDRESS,
  ASSOCIATION_NAME,
  type FinancialYearConfig,
} from '../shared/constants.ts';
import type { AccountConfig, UserPublic, UserRole } from '../shared/types.ts';
import { api, ApiError } from '../lib/api.ts';
import { Button, Input, Label, Modal } from './ui/primitives.tsx';

interface AuthScreenProps {
  initialized: boolean;
  mustChangePasswordUser: UserPublic | null;
  fy: FinancialYearConfig;
  onAuthenticated: (data: {
    user: UserPublic;
    csrfToken: string;
    accounts: AccountConfig[];
    googleConfigured: boolean;
    fy: FinancialYearConfig;
  }) => void;
  onPasswordChanged: (user: UserPublic, csrfToken: string) => void;
  onLogout: () => void;
}

export function AuthScreen({
  initialized,
  mustChangePasswordUser,
  fy,
  onAuthenticated,
  onPasswordChanged,
  onLogout,
}: AuthScreenProps) {
  const [username, setUsername] = useState(initialized ? '' : 'admin');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [showPw, setShowPw] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (password.length < 10) {
      setError('Password must be at least 10 characters long.');
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.setupInitialAdmin(username.trim(), password);
      onAuthenticated(res);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to complete initial setup.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await api.login(username.trim(), password);
      onAuthenticated(res);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Invalid username or password');
    } finally {
      setSubmitting(false);
    }
  };

  const forcedMinLen = mustChangePasswordUser?.role === 'viewer' ? 6 : 10;

  const handleForcedPasswordChange = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (password.length < forcedMinLen) {
      setError(`New password must be at least ${forcedMinLen} characters long.`);
      return;
    }
    if (password !== confirmPassword) {
      setError('New passwords do not match.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.changePassword(currentPassword, password);
      onPasswordChanged(res.user, res.csrfToken);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to change password.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col justify-between px-4 py-10">
      <div className="mx-auto w-full max-w-md my-auto">
        <div className="mb-8 text-center">
          <div className="mx-auto mb-3 flex h-50 w-40 items-center justify-center">
  <img
    src="/mak-logo.png"
    alt="MAKAccounts Logo"
    className="h-full w-full object-contain"
  />
</div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">MAKAccounts</h1>
          <p className="mt-1.5 text-sm font-medium text-slate-700">{ASSOCIATION_NAME}</p>
          <p className="mt-0.5 text-xs text-slate-500">
            {ASSOCIATION_ADDRESS} · FY {fy.label}
          </p>
        </div>

        <div className="rounded-lg border border-slate-200 bg-white p-6 sm:p-8 shadow-sm">
          {mustChangePasswordUser ? (
            <>
              <div className="mb-5">
                <h2 className="text-lg font-semibold text-slate-900">Password update required</h2>
                <p className="mt-1 text-sm text-slate-600">
                  Signed in as <span className="font-semibold text-slate-900">{mustChangePasswordUser.username}</span>. Set a new password (minimum {forcedMinLen} characters) to continue.
                </p>
              </div>
              <form onSubmit={handleForcedPasswordChange} className="space-y-4">
                <div>
                  <Label htmlFor="cur-pw">Current / Temporary Password</Label>
                  <Input
                    id="cur-pw"
                    type="password"
                    autoComplete="current-password"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    required
                  />
                </div>
                <div>
                  <Label htmlFor="new-pw">New Password (min. {forcedMinLen} characters)</Label>
                  <Input
                    id="new-pw"
                    type={showPw ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    minLength={forcedMinLen}
                    required
                  />
                </div>
                <div>
                  <Label htmlFor="conf-pw">Confirm New Password</Label>
                  <Input
                    id="conf-pw"
                    type={showPw ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    minLength={forcedMinLen}
                    required
                  />
                </div>
                {error && (
                  <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2.5 text-xs font-medium text-red-800">
                    {error}
                  </div>
                )}
                <div className="flex items-center justify-between gap-3 pt-2">
                  <Button type="button" variant="ghost" onClick={onLogout}>
                    Sign out
                  </Button>
                  <Button type="submit" disabled={submitting}>
                    {submitting ? 'Updating...' : 'Update Password'}
                  </Button>
                </div>
              </form>
            </>
          ) : !initialized ? (
            <>
              <div className="mb-5">
                <h2 className="text-lg font-semibold text-slate-900">First-run administrator setup</h2>
                <p className="mt-1 text-sm text-slate-600">
                  Create the initial administrator account to secure MAKAccounts. This setup locks permanently once completed.
                </p>
              </div>
              <form onSubmit={handleSetup} className="space-y-4">
                <div>
                  <Label htmlFor="setup-username">Administrator Username</Label>
                  <Input
                    id="setup-username"
                    type="text"
                    autoComplete="username"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="e.g. treasurer.admin"
                    required
                  />
                </div>
                <div>
                  <Label htmlFor="setup-password">Password (minimum 10 characters)</Label>
                  <div className="relative">
                    <Input
                      id="setup-password"
                      type={showPw ? 'text' : 'password'}
                      autoComplete="new-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      minLength={10}
                      required
                      className="pr-10"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPw((v) => !v)}
                      aria-label={showPw ? 'Hide password' : 'Show password'}
                      className="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                    >
                      {showPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                </div>
                <div>
                  <Label htmlFor="setup-confirm">Confirm Password</Label>
                  <Input
                    id="setup-confirm"
                    type={showPw ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    minLength={10}
                    required
                  />
                </div>
                {error && (
                  <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2.5 text-xs font-medium text-red-800">
                    {error}
                  </div>
                )}
                <Button type="submit" className="w-full" disabled={submitting}>
                  {submitting ? 'Creating Administrator...' : 'Create Administrator & Continue'}
                </Button>
              </form>
            </>
          ) : (
            <>
              <div className="mb-5">
                <h2 className="text-lg font-semibold text-slate-900">Sign in</h2>
                <p className="mt-1 text-sm text-slate-600">
                  Authorized association accountants and committee members only.
                </p>
              </div>
              <form onSubmit={handleLogin} className="space-y-4">
                <div>
                  <Label htmlFor="login-username">Username</Label>
                  <Input
                    id="login-username"
                    type="text"
                    autoComplete="username"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="Enter your username"
                    required
                    autoFocus
                  />
                </div>
                <div>
                  <Label htmlFor="login-password">Password</Label>
                  <div className="relative">
                    <Input
                      id="login-password"
                      type={showPw ? 'text' : 'password'}
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Enter your password"
                      required
                      className="pr-10"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPw((v) => !v)}
                      aria-label={showPw ? 'Hide password' : 'Show password'}
                      className="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                    >
                      {showPw ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                </div>
                {error && (
                  <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2.5 text-xs font-medium text-red-800">
                    {error}
                  </div>
                )}
                <Button type="submit" className="w-full" disabled={submitting}>
                  {submitting ? 'Signing in...' : 'Sign In'}
                </Button>
              </form>
            </>
          )}
        </div>
      </div>

      <footer className="mt-8 text-center text-xs text-slate-500">
        {ASSOCIATION_NAME} · {ASSOCIATION_ADDRESS}
      </footer>
    </div>
  );
}

export function ChangePasswordModal({
  open,
  userRole = 'accountant',
  onClose,
  onSuccess,
}: {
  open: boolean;
  userRole?: UserRole;
  onClose: () => void;
  onSuccess: (user: UserPublic, csrfToken: string) => void;
}) {
  const minLen = userRole === 'viewer' ? 6 : 10;
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (newPassword.length < minLen) {
      setError(`New password must be at least ${minLen} characters.`);
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('New passwords do not match.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await api.changePassword(currentPassword, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      onSuccess(res.user, res.csrfToken);
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to change password.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Change your password"
      description={`Minimum ${minLen} characters. Changing your password rotates your active session.`}
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <Label htmlFor="cp-current">Current Password</Label>
          <Input
            id="cp-current"
            type="password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            required
          />
        </div>
        <div>
          <Label htmlFor="cp-new">New Password</Label>
          <Input
            id="cp-new"
            type="password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            minLength={minLen}
            required
          />
        </div>
        <div>
          <Label htmlFor="cp-confirm">Confirm New Password</Label>
          <Input
            id="cp-confirm"
            type="password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            minLength={minLen}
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
          <Button type="submit" disabled={submitting}>
            {submitting ? 'Saving...' : 'Save Password'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
