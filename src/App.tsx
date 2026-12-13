import React, { useCallback, useEffect, useState } from 'react';
import {
  BookOpen,
  FileClock,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu,
  Plus,
  Settings2,
  Users,
  X,
} from 'lucide-react';
import { Toaster, toast } from 'sonner';
import {
  ASSOCIATION_NAME,
  DEFAULT_FY_CONFIG,
  type FinancialYearConfig,
} from './shared/constants.ts';
import type {
  AccountConfig,
  AccountSummaryData,
  LedgerRow,
  MonthLedgerData,
  UserPublic,
} from './shared/types.ts';
import { api, ApiError, setCsrfToken, setOnUnauthorized } from './lib/api.ts';
import { AuthScreen, ChangePasswordModal } from './components/AuthScreen.tsx';
import { DashboardView } from './components/DashboardView.tsx';
import { MonthLedgerView } from './components/MonthLedgerView.tsx';
import { DeleteEntryModal, EntryModal } from './components/EntryModal.tsx';
import { AuditLogView } from './components/AuditLogView.tsx';
import { UsersView } from './components/UsersView.tsx';
import { AdminView } from './components/AdminView.tsx';
import { Button } from './components/ui/primitives.tsx';

type NavScreen = 'dashboard' | 'ledger' | 'audit' | 'users' | 'admin';

const LAST_ACCOUNT_KEY = 'makaccounts_last_account';

export default function App() {
  const [bootLoading, setBootLoading] = useState(true);
  const [initialized, setInitialized] = useState(true);
  const [user, setUser] = useState<UserPublic | null>(null);
  const [accounts, setAccounts] = useState<AccountConfig[]>([]);
  const [googleConfigured, setGoogleConfigured] = useState(false);
  const [fy, setFy] = useState<FinancialYearConfig>(DEFAULT_FY_CONFIG);

  const [activeAccountCode, setActiveAccountCode] = useState<string>(() => {
    try {
      return localStorage.getItem(LAST_ACCOUNT_KEY) || 'MA';
    } catch {
      return 'MA';
    }
  });
  const [screen, setScreen] = useState<NavScreen>('dashboard');
  const [selectedMonth, setSelectedMonth] = useState<string>(DEFAULT_FY_CONFIG.firstMonthTab);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Data states
  const [summaries, setSummaries] = useState<AccountSummaryData[]>([]);
  const [dashboardLoading, setDashboardLoading] = useState(false);
  const [ledger, setLedger] = useState<MonthLedgerData | null>(null);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [exportingPdf, setExportingPdf] = useState(false);

  // Modals
  const [entryModalOpen, setEntryModalOpen] = useState(false);
  const [entryModalMode, setEntryModalMode] = useState<'add' | 'edit'>('add');
  const [entryPrefillDate, setEntryPrefillDate] = useState<string | undefined>(undefined);
  const [editContext, setEditContext] = useState<{ monthTab: string; row: LedgerRow } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<LedgerRow | null>(null);
  const [changePwOpen, setChangePwOpen] = useState(false);

  const handleSelectAccount = useCallback((code: string) => {
    setActiveAccountCode(code);
    try {
      localStorage.setItem(LAST_ACCOUNT_KEY, code);
    } catch {
      // ignore storage errors
    }
  }, []);

  const refreshSession = useCallback(async () => {
    try {
      const res = await api.getSession();
      setInitialized(res.initialized);
      setUser(res.user);
      setCsrfToken(res.csrfToken);
      setAccounts(res.accounts);
      setGoogleConfigured(res.googleConfigured);
      if (res.fy) {
        setFy(res.fy);
        setSelectedMonth((prev) =>
          res.fy.months.some((m) => m.tabName === prev) ? prev : res.fy.firstMonthTab
        );
      }
      if (res.accounts.length > 0) {
        setActiveAccountCode((prev) =>
          res.accounts.some((a) => a.code === prev) ? prev : res.accounts[0].code
        );
      }
    } catch {
      setUser(null);
      setCsrfToken(null);
    } finally {
      setBootLoading(false);
    }
  }, []);

  useEffect(() => {
    setOnUnauthorized(() => {
      setUser(null);
      setCsrfToken(null);
      toast.error('Your session expired. Please sign in again.');
    });
    refreshSession();
    return () => setOnUnauthorized(null);
  }, [refreshSession]);

  const loadDashboard = useCallback(async () => {
    if (!user || user.must_change_password) return;
    setDashboardLoading(true);
    try {
      const res = await api.getDashboard();
      setSummaries(res.summaries);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'Unable to load dashboard summary.');
    } finally {
      setDashboardLoading(false);
    }
  }, [user]);

  const loadMonthLedger = useCallback(
    async (code: string, monthTab: string) => {
      if (!user || user.must_change_password) return;
      setLedgerLoading(true);
      try {
        const data = await api.getMonthLedger(code, monthTab);
        setLedger(data);
      } catch (err) {
        toast.error(err instanceof ApiError ? err.message : 'Unable to load month ledger.');
      } finally {
        setLedgerLoading(false);
      }
    },
    [user]
  );

  useEffect(() => {
    if (!user || user.must_change_password) return;
    if (screen === 'dashboard') {
      loadDashboard();
    } else if (screen === 'ledger' && activeAccountCode) {
      loadMonthLedger(activeAccountCode, selectedMonth);
    }
  }, [user, screen, activeAccountCode, selectedMonth, loadDashboard, loadMonthLedger]);

  const handleLogout = async () => {
    try {
      await api.logout();
    } finally {
      setUser(null);
      setCsrfToken(null);
      setSummaries([]);
      setLedger(null);
      setScreen('dashboard');
    }
  };

  if (bootLoading) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center">
        <p className="text-sm font-medium text-slate-600">Loading MAKAccounts...</p>
      </div>
    );
  }

  // Auth / First-run setup / Forced password change gate
  if (!user || user.must_change_password) {
    return (
      <>
        <Toaster position="top-right" richColors />
        <AuthScreen
          initialized={initialized}
          mustChangePasswordUser={user?.must_change_password ? user : null}
          fy={fy}
          onAuthenticated={(data) => {
            setInitialized(true);
            setUser(data.user);
            setCsrfToken(data.csrfToken);
            setAccounts(data.accounts);
            setGoogleConfigured(data.googleConfigured);
            if (data.fy) {
              setFy(data.fy);
              setSelectedMonth((prev) =>
                data.fy.months.some((m) => m.tabName === prev) ? prev : data.fy.firstMonthTab
              );
            }
            if (data.accounts.length > 0 && !data.accounts.some((a) => a.code === activeAccountCode)) {
              handleSelectAccount(data.accounts[0].code);
            }
            toast.success(`Signed in as ${data.user.username}.`);
          }}
          onPasswordChanged={(updatedUser, newCsrf) => {
            setUser(updatedUser);
            setCsrfToken(newCsrf);
            toast.success('Password updated successfully.');
          }}
          onLogout={handleLogout}
        />
      </>
    );
  }

  const activeAccount =
    accounts.find((a) => a.code === activeAccountCode) || accounts[0];

  const openAddEntryForAccount = (accountCode?: string, prefillDate?: string) => {
    if (accountCode && accountCode !== activeAccountCode) {
      handleSelectAccount(accountCode);
    }
    setEntryModalMode('add');
    setEditContext(null);
    setEntryPrefillDate(prefillDate);
    setEntryModalOpen(true);
  };

  const handleExportPdf = async () => {
    if (!activeAccount) return;
    setExportingPdf(true);
    try {
      await api.downloadMonthPdf(activeAccount.code, selectedMonth);
      toast.success(`Exported ${activeAccount.code}_${selectedMonth}.pdf`);
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : 'PDF export failed.');
    } finally {
      setExportingPdf(false);
    }
  };

  const navItems: Array<{ id: NavScreen; label: string; icon: React.ReactNode; adminOnly?: boolean }> = [
    { id: 'dashboard', label: 'Dashboard', icon: <LayoutDashboard className="h-4 w-4" /> },
    { id: 'ledger', label: 'Month Ledger', icon: <BookOpen className="h-4 w-4" /> },
    { id: 'audit', label: 'Audit Log', icon: <FileClock className="h-4 w-4" />, adminOnly: true },
    { id: 'users', label: 'Users', icon: <Users className="h-4 w-4" />, adminOnly: true },
    { id: 'admin', label: 'Admin', icon: <Settings2 className="h-4 w-4" />, adminOnly: true },
  ];

  const visibleNav = navItems.filter((item) => !item.adminOnly || user.role === 'admin');
  const isViewer = user.role === 'viewer';
  const roleLabel =
    user.role === 'viewer'
      ? 'Committee Viewer'
      : user.role === 'admin'
        ? 'Admin'
        : 'Accountant';
  const isSF = activeAccount?.code === 'SF';

  const breadcrumbLabel = (() => {
    if (screen === 'dashboard') return 'Dashboard / Annual Summary';
    if (screen === 'ledger') return `${activeAccount?.display_name || ''} / ${selectedMonth}`;
    if (screen === 'audit') return 'Administration / Audit Log';
    if (screen === 'users') return 'Administration / Users';
    return 'Administration / Settings & Health';
  })();

  const SidebarContent = (
    <div className="flex h-full flex-col bg-white border-r border-slate-200">
      {/* Brand Wordmark */}
      <div className="border-b border-slate-200 px-5 py-4">
        <div className="flex items-center justify-between">
          <span className="font-display text-lg font-bold tracking-tight text-slate-900">
            MAKAccounts
          </span>
          <button
            type="button"
            onClick={() => setMobileMenuOpen(false)}
            className="lg:hidden rounded p-1 text-slate-500 hover:bg-slate-100"
            aria-label="Close navigation"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
        <p className="mt-0.5 text-[11px] text-slate-500 truncate">{ASSOCIATION_NAME}</p>
      </div>

      {/* Persistent Account Switcher (Section 2a) */}
      <div className="border-b border-slate-200 px-4 py-4">
        <p className="mb-2 px-1 text-[11px] font-semibold text-slate-500">
          Active Account Ledger
        </p>
        <div className="space-y-1.5" role="radiogroup" aria-label="Select active account">
          {accounts.map((acc) => {
            const active = acc.code === activeAccount?.code;
            const accIsSF = acc.code === 'SF';
            return (
              <button
                key={acc.code}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => {
                  handleSelectAccount(acc.code);
                  setMobileMenuOpen(false);
                }}
                className={`w-full rounded-md border px-3 py-2.5 text-left transition-colors cursor-pointer ${
                  active
                    ? accIsSF
                      ? 'border-blue-800 bg-blue-900 text-white'
                      : 'border-emerald-800 bg-emerald-900 text-white'
                    : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold truncate">{acc.display_name}</span>
                  <span
                    className={`font-mono text-[11px] font-bold shrink-0 ${
                      active ? 'text-white/90' : 'text-slate-500'
                    }`}
                  >
                    {acc.code}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Navigation */}
      <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-1" aria-label="Main navigation">
        {visibleNav.map((item) => {
          const active = screen === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setScreen(item.id);
                setMobileMenuOpen(false);
              }}
              className={`flex w-full items-center gap-2.5 rounded-md px-3 py-2.5 text-sm font-medium transition-colors cursor-pointer ${
                active
                  ? 'bg-slate-900 text-white'
                  : 'text-slate-700 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Signed-in User & Security Actions */}
      <div className="border-t border-slate-200 p-4 space-y-2.5 bg-slate-50/70">
        <div>
          <p className="text-xs font-semibold text-slate-900 truncate">{user.username}</p>
          <p className="text-[11px] text-slate-500">
            {roleLabel} · FY {fy.label}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            className="flex-1 text-xs"
            onClick={() => setChangePwOpen(true)}
          >
            <KeyRound className="h-3.5 w-3.5" />
            Password
          </Button>
          <Button size="sm" variant="ghost" onClick={handleLogout} title="Sign out">
            <LogOut className="h-4 w-4" />
          </Button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-slate-50 flex">
      <Toaster position="top-right" richColors />

      {/* Desktop Sidebar */}
      <aside className="hidden lg:block lg:w-64 lg:shrink-0 lg:sticky lg:top-0 lg:h-screen">
        {SidebarContent}
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            className="fixed inset-0 bg-slate-950/40"
            onClick={() => setMobileMenuOpen(false)}
          />
          <div className="relative z-50 w-72 max-w-[85vw] h-full">{SidebarContent}</div>
        </div>
      )}

      {/* Main Content Workspace */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Bar Contract: Breadcrumb on left + Active account indicator + Primary CTA on right */}
        <header className="sticky top-0 z-20 flex h-14 items-center justify-between gap-4 border-b border-slate-200 bg-white px-4 sm:px-6">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden rounded-md p-2 text-slate-600 hover:bg-slate-100"
              aria-label="Open navigation menu"
            >
              <Menu className="h-5 w-5" />
            </button>
            <p className="text-sm font-medium text-slate-700 truncate">{breadcrumbLabel}</p>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {activeAccount && (
              <span
                className={`hidden sm:inline-block text-xs font-semibold ${
                  isSF ? 'text-blue-800' : 'text-emerald-800'
                }`}
              >
                {activeAccount.display_name} ({activeAccount.code})
              </span>
            )}
            {isViewer ? (
              <span className="text-xs font-medium text-slate-500">Read-Only</span>
            ) : (
              activeAccount && (
                <Button
                  size="sm"
                  onClick={() =>
                    openAddEntryForAccount(
                      activeAccount.code,
                      screen === 'ledger' && ledger ? ledger.firstDateISO : undefined
                    )
                  }
                  className={
                    isSF
                      ? 'bg-blue-800 hover:bg-blue-900 text-white'
                      : 'bg-emerald-800 hover:bg-emerald-900 text-white'
                  }
                >
                  <Plus className="h-4 w-4" />
                  Add Entry
                </Button>
              )
            )}
          </div>
        </header>

        <main className="flex-1 p-4 sm:p-6 lg:p-8 max-w-[1400px] w-full mx-auto">
          {screen === 'dashboard' && (
            <DashboardView
              summaries={summaries}
              fy={fy}
              activeAccountCode={activeAccount?.code || 'MA'}
              loading={dashboardLoading}
              readOnly={isViewer}
              onSelectAccount={handleSelectAccount}
              onOpenLedger={(code, monthTab) => {
                handleSelectAccount(code);
                setSelectedMonth(monthTab);
                setScreen('ledger');
              }}
              onOpenAddEntry={(code) => openAddEntryForAccount(code)}
            />
          )}

          {screen === 'ledger' && (
            <MonthLedgerView
              ledger={ledger}
              fy={fy}
              loading={ledgerLoading}
              readOnly={isViewer}
              onSelectMonth={(tab) => setSelectedMonth(tab)}
              onBackToDashboard={() => setScreen('dashboard')}
              onOpenAddEntry={(prefillDate) =>
                openAddEntryForAccount(activeAccount?.code, prefillDate)
              }
              onEditRow={(row) => {
                setEntryModalMode('edit');
                setEditContext({ monthTab: selectedMonth, row });
                setEntryModalOpen(true);
              }}
              onDeleteRow={(row) => setDeleteTarget(row)}
              onExportPdf={handleExportPdf}
              exportingPdf={exportingPdf}
            />
          )}

          {screen === 'audit' && user.role === 'admin' && (
            <AuditLogView accounts={accounts} fy={fy} />
          )}

          {screen === 'users' && user.role === 'admin' && (
            <UsersView accounts={accounts} currentUser={user} />
          )}

          {screen === 'admin' && user.role === 'admin' && (
            <AdminView
              accounts={accounts}
              fy={fy}
              googleConfigured={googleConfigured}
              onRefreshAccounts={async () => {
                await refreshSession();
                await loadDashboard();
              }}
            />
          )}
        </main>
      </div>

      {/* Add / Edit Entry Modal */}
      {!isViewer && activeAccount && (
        <EntryModal
          open={entryModalOpen}
          mode={entryModalMode}
          account={activeAccount}
          fy={fy}
          initialDate={entryPrefillDate}
          editContext={editContext}
          onClose={() => setEntryModalOpen(false)}
          onSaved={(savedMonthTab, updatedLedger) => {
            toast.success(
              entryModalMode === 'add'
                ? `Entry posted to ${activeAccount.display_name} (${savedMonthTab}).`
                : `Entry updated in ${activeAccount.display_name} (${savedMonthTab}).`
            );
            setSelectedMonth(savedMonthTab);
            setLedger(updatedLedger);
            if (screen === 'dashboard') {
              loadDashboard();
            }
          }}
        />
      )}

      {/* Delete Entry Modal */}
      {!isViewer && activeAccount && (
        <DeleteEntryModal
          open={Boolean(deleteTarget)}
          account={activeAccount}
          monthTab={selectedMonth}
          row={deleteTarget}
          onClose={() => setDeleteTarget(null)}
          onDeleted={(updatedLedger) => {
            toast.success(`Entry removed from ${activeAccount.display_name} (${selectedMonth}).`);
            setLedger(updatedLedger);
          }}
        />
      )}

      {/* Change Password Modal */}
      <ChangePasswordModal
        open={changePwOpen}
        userRole={user.role}
        onClose={() => setChangePwOpen(false)}
        onSuccess={(updatedUser, newCsrf) => {
          setUser(updatedUser);
          setCsrfToken(newCsrf);
          toast.success('Your password has been updated.');
        }}
      />
    </div>
  );
}
