import React, { useEffect, useState } from 'react';
import { KeyRound, Plus, Unlock, UserCheck, UserX } from 'lucide-react';
import { toast } from 'sonner';
import type { AccountConfig, UserPublic, UserRole } from '../shared/types.ts';
import { api, ApiError } from '../lib/api.ts';
import { Button, Input, Label, Modal, Select } from './ui/primitives.tsx';

interface UsersViewProps {
  accounts: AccountConfig[];
  currentUser: UserPublic;
}

const ROLE_LABELS: Record<UserRole, string> = {
  admin: 'Administrator',
  accountant: 'Accountant',
  viewer: 'Committee Viewer (Read-Only)',
};

export function UsersView({ accounts, currentUser }: UsersViewProps) {
  const [users, setUsers] = useState<UserPublic[]>([]);
  const [loading, setLoading] = useState(false);

  // Create user modal
  const [createOpen, setCreateOpen] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState<UserRole>('viewer');
  const [newAllowed, setNewAllowed] = useState<string[]>(accounts.map((a) => a.code));
  const [forceChange, setForceChange] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Reset password modal
  const [resetTarget, setResetTarget] = useState<UserPublic | null>(null);
  const [tempPassword, setTempPassword] = useState('');
  const [resetError, setResetError] = useState<string | null>(null);

  const loadUsers = async () => {
    setLoading(true);
    try {
      const res = await api.getUsers();
      setUsers(res.users);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Failed to load users.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadUsers();
  }, []);

  const toggleAllowedCode = (code: string) => {
    setNewAllowed((prev) =>
      prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code]
    );
  };

  const createMinPwLength = newRole === 'viewer' ? 6 : 10;
  const resetMinPwLength = resetTarget?.role === 'viewer' ? 6 : 10;

  const handleRoleChange = (role: UserRole) => {
    setNewRole(role);
    setForceChange(role !== 'viewer');
    setCreateError(null);
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateError(null);
    if (newPassword.length < createMinPwLength) {
      setCreateError(`Password must be at least ${createMinPwLength} characters.`);
      return;
    }
    if (newAllowed.length === 0) {
      setCreateError('Grant access to at least one account.');
      return;
    }
    setSubmitting(true);
    try {
      await api.createUser({
        username: newUsername.trim(),
        password: newPassword,
        role: newRole,
        allowed_accounts: newAllowed,
        must_change_password: forceChange,
      });
      toast.success(`Created user "${newUsername.trim()}" (${ROLE_LABELS[newRole]}).`);
      setCreateOpen(false);
      setNewUsername('');
      setNewPassword('');
      setNewRole('viewer');
      setForceChange(false);
      setNewAllowed(accounts.map((a) => a.code));
      loadUsers();
    } catch (err) {
      setCreateError(err instanceof ApiError ? err.message : 'Unable to create user.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleActive = async (u: UserPublic) => {
    try {
      await api.updateUser(u.id, { is_active: !u.is_active });
      toast.success(u.is_active ? `Disabled ${u.username}.` : `Re-enabled ${u.username}.`);
      loadUsers();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Failed to update user.');
    }
  };

  const handleUnlock = async (u: UserPublic) => {
    try {
      await api.updateUser(u.id, { unlock: true });
      toast.success(`Unlocked ${u.username}.`);
      loadUsers();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Failed to unlock user.');
    }
  };

  const handleToggleAccountPermission = async (u: UserPublic, code: string) => {
    const has = u.allowed_accounts.includes(code);
    const next = has
      ? u.allowed_accounts.filter((c) => c !== code)
      : [...u.allowed_accounts, code];
    if (next.length === 0) {
      toast.error('Every user must have access to at least one account.');
      return;
    }
    try {
      await api.updateUser(u.id, { allowed_accounts: next });
      toast.success(`Updated account permissions for ${u.username}.`);
      loadUsers();
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Failed to update permissions.');
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!resetTarget) return;
    setResetError(null);
    if (tempPassword.length < resetMinPwLength) {
      setResetError(`Password must be at least ${resetMinPwLength} characters.`);
      return;
    }
    setSubmitting(true);
    try {
      const requireChange = resetTarget.role !== 'viewer';
      await api.resetUserPassword(resetTarget.id, tempPassword, requireChange);
      toast.success(
        requireChange
          ? `Password reset for ${resetTarget.username}. They must change it on next sign-in.`
          : `Password updated for ${resetTarget.username}. They can sign in immediately.`
      );
      setResetTarget(null);
      setTempPassword('');
      loadUsers();
    } catch (err) {
      setResetError(err instanceof ApiError ? err.message : 'Unable to reset password.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">User & Account Access Management</h2>
          <p className="text-xs text-slate-500">
            Create committee viewer (read-only) or accountant accounts, scope access per ledger (MA / SF), disable accounts, or reset passwords
          </p>
        </div>
        <Button size="sm" onClick={() => setCreateOpen(true)}>
          <Plus className="h-4 w-4" />
          New User
        </Button>
      </div>

      <div className="rounded-lg border border-slate-200 bg-white overflow-hidden">
        <div className="overflow-x-auto ledger-scroll">
          <table className="w-full text-left border-collapse min-w-[780px]">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-900 text-white text-xs">
                <th className="py-2.5 px-4 font-semibold">Username</th>
                <th className="py-2.5 px-4 font-semibold w-52">Role</th>
                <th className="py-2.5 px-4 font-semibold">Allowed Accounts</th>
                <th className="py-2.5 px-4 font-semibold w-36">Status</th>
                <th className="py-2.5 px-4 font-semibold text-right w-56">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {loading && users.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-8 text-center text-slate-500">
                    Loading users...
                  </td>
                </tr>
              ) : (
                users.map((u) => {
                  const isLocked = Boolean(
                    u.locked_until && new Date(u.locked_until).getTime() > Date.now()
                  );
                  return (
                    <tr key={u.id} className="hover:bg-slate-50">
                      <td className="py-3 px-4 font-semibold text-slate-900">
                        {u.username}
                        {u.id === currentUser.id && (
                          <span className="ml-2 font-normal text-slate-400">· You</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-slate-700">{ROLE_LABELS[u.role] || u.role}</td>
                      <td className="py-3 px-4">
                        <div className="flex flex-wrap items-center gap-3">
                          {accounts.map((acc) => {
                            const checked = u.allowed_accounts.includes(acc.code);
                            return (
                              <label
                                key={acc.code}
                                className="inline-flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer"
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => handleToggleAccountPermission(u, acc.code)}
                                  className="h-3.5 w-3.5 rounded border-slate-300"
                                />
                                <span className="font-mono font-medium">{acc.code}</span>
                              </label>
                            );
                          })}
                        </div>
                      </td>
                      <td className="py-3 px-4">
                        <div className="space-y-0.5">
                          <span
                            className={`font-semibold ${
                              !u.is_active
                                ? 'text-slate-400'
                                : isLocked
                                  ? 'text-red-700'
                                  : 'text-emerald-700'
                            }`}
                          >
                            {!u.is_active ? 'Disabled' : isLocked ? 'Locked' : 'Active'}
                          </span>
                          {u.must_change_password && (
                            <p className="text-[11px] text-amber-700">Must change password</p>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          {isLocked && (
                            <Button size="sm" variant="outline" onClick={() => handleUnlock(u)}>
                              <Unlock className="h-3.5 w-3.5" />
                              Unlock
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              setResetTarget(u);
                              setTempPassword('');
                              setResetError(null);
                            }}
                          >
                            <KeyRound className="h-3.5 w-3.5" />
                            Reset PW
                          </Button>
                          {u.id !== currentUser.id && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => handleToggleActive(u)}
                              title={u.is_active ? 'Disable user' : 'Enable user'}
                            >
                              {u.is_active ? (
                                <UserX className="h-4 w-4 text-red-700" />
                              ) : (
                                <UserCheck className="h-4 w-4 text-emerald-700" />
                              )}
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Create User Modal */}
      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Create Association User"
        description="Committee Viewers have read-only access (6+ char password). Accountants & Administrators require 10+ char passwords."
      >
        <form onSubmit={handleCreateUser} className="space-y-4">
          <div>
            <Label htmlFor="cu-role">Role</Label>
            <Select
              id="cu-role"
              value={newRole}
              onChange={(e) => handleRoleChange(e.target.value as UserRole)}
            >
              <option value="viewer">Committee Viewer (Read-Only)</option>
              <option value="accountant">Accountant (Can Add / Edit Entries)</option>
              <option value="admin">Administrator (Full Access)</option>
            </Select>
          </div>
          <div>
            <Label htmlFor="cu-user">Username</Label>
            <Input
              id="cu-user"
              value={newUsername}
              onChange={(e) => setNewUsername(e.target.value)}
              placeholder={newRole === 'viewer' ? 'e.g. committee or treasurer' : 'e.g. accountant1'}
              required
            />
          </div>
          <div>
            <Label htmlFor="cu-pass">
              Initial Password (min. {createMinPwLength} chars)
            </Label>
            <Input
              id="cu-pass"
              type="password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              minLength={createMinPwLength}
              required
            />
          </div>
          <div>
            <Label>Allowed Accounts</Label>
            <div className="space-y-2 rounded-md border border-slate-200 bg-slate-50 p-3">
              {accounts.map((acc) => (
                <label key={acc.code} className="flex items-center gap-2 text-xs text-slate-800 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={newAllowed.includes(acc.code)}
                    onChange={() => toggleAllowedCode(acc.code)}
                    className="h-4 w-4 rounded border-slate-300"
                  />
                  <span className="font-mono font-semibold">{acc.code}</span>
                  <span>— {acc.display_name}</span>
                </label>
              ))}
            </div>
          </div>
          <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={forceChange}
              onChange={(e) => setForceChange(e.target.checked)}
              className="h-4 w-4 rounded border-slate-300"
            />
            Require user to change password on first sign-in
          </label>
          {createError && (
            <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-800">
              {createError}
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? 'Creating...' : 'Create User'}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Reset Password Modal */}
      <Modal
        open={Boolean(resetTarget)}
        onClose={() => setResetTarget(null)}
        title={`Reset Password — ${resetTarget?.username ?? ''}`}
        description={
          resetTarget?.role === 'viewer'
            ? 'Active sessions will be signed out and the committee member can sign in right away with this new password.'
            : 'Active sessions will be invalidated and the user will be forced to set a new password on next sign-in.'
        }
      >
        <form onSubmit={handleResetPassword} className="space-y-4">
          <div>
            <Label htmlFor="rp-temp">
              {resetTarget?.role === 'viewer'
                ? `New Password (min. ${resetMinPwLength} characters)`
                : `Temporary Password (min. ${resetMinPwLength} characters)`}
            </Label>
            <Input
              id="rp-temp"
              type="password"
              value={tempPassword}
              onChange={(e) => setTempPassword(e.target.value)}
              minLength={resetMinPwLength}
              required
            />
          </div>
          {resetError && (
            <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-800">
              {resetError}
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={() => setResetTarget(null)}>
              Cancel
            </Button>
            <Button type="submit" disabled={submitting}>
              {submitting ? 'Resetting...' : 'Reset Password'}
            </Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
