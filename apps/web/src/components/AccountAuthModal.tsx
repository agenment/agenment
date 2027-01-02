import React, { useState } from 'react';
import { Copy, KeyRound, LogIn, LogOut, Shield, UserPlus, X } from 'lucide-react';
import { apiFetch, setStoredSessionToken, type ApiContext } from '../lib/api';
import { useEscapeKey } from '../lib/useEscapeKey';

export interface AuthUserSummary {
  id: string;
  email: string;
  username: string;
  displayName: string;
  isPlatformAdmin: boolean;
}

export interface AuthMembershipSummary {
  membershipId: string;
  companyId: string;
  companySlug: string;
  companyName: string;
  employeeId: string | null;
  employeeCode: string | null;
  employeeName: string | null;
  employeeTitle: string | null;
  roleType: string | null;
  orgRole: string;
}

interface AccountAuthModalProps {
  open: boolean;
  onClose: () => void;
  ctx: ApiContext;
  user: AuthUserSummary | null;
  memberships: AuthMembershipSummary[];
  onAuthChanged: () => void;
  onSwitchCompany: (companyId: string) => void;
  onToast: (msg: string, isError?: boolean) => void;
}

export const AccountAuthModal: React.FC<AccountAuthModalProps> = ({
  open,
  onClose,
  ctx,
  user,
  memberships,
  onAuthChanged,
  onSwitchCompany,
  onToast
}) => {
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [account, setAccount] = useState('director@agenment.local');
  const [password, setPassword] = useState('agenment123');
  const [regEmail, setRegEmail] = useState('');
  const [regUsername, setRegUsername] = useState('');
  const [regDisplayName, setRegDisplayName] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [regInviteToken, setRegInviteToken] = useState('');
  const [inviteRole, setInviteRole] = useState<'member' | 'dept_manager' | 'auditor' | 'admin'>('member');
  const [createdInviteToken, setCreatedInviteToken] = useState('');
  const [busy, setBusy] = useState(false);

  useEscapeKey(open, onClose);
  if (!open) return null;

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await apiFetch<{ token: string; user: AuthUserSummary }>('/api/auth/login', { companyId: '' }, {
        method: 'POST',
        body: { account: account.trim(), password }
      });
      setStoredSessionToken(res.token);
      onToast(`已登录账号「${res.user.displayName}」`);
      onAuthChanged();
      onClose();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '登录失败', true);
    } finally {
      setBusy(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await apiFetch<{ token: string; user: AuthUserSummary }>('/api/auth/register', { companyId: '' }, {
        method: 'POST',
        body: {
          email: regEmail.trim(),
          username: regUsername.trim(),
          displayName: regDisplayName.trim(),
          password: regPassword,
          inviteToken: regInviteToken.trim() || undefined
        }
      });
      setStoredSessionToken(res.token);
      onToast(`已注册并登录「${res.user.displayName}」`);
      onAuthChanged();
      onClose();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '注册失败', true);
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    setBusy(true);
    try {
      await apiFetch('/api/auth/logout', ctx, { method: 'POST' });
    } catch {
      // ignore
    } finally {
      setStoredSessionToken(null);
      setBusy(false);
      onToast('已退出登录并吊销当前会话');
      onAuthChanged();
      onClose();
    }
  };

  const handleCreateInvite = async () => {
    if (!ctx.companyId) return;
    setBusy(true);
    try {
      const res = await apiFetch<{ inviteToken: string }>(
        `/api/companies/${ctx.companyId}/invitations`,
        ctx,
        { method: 'POST', body: { orgRole: inviteRole, expiresInHours: 72 } }
      );
      setCreatedInviteToken(res.inviteToken);
      onToast('已生成团队邀请码，有效期 72 小时');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '生成邀请失败', true);
    } finally {
      setBusy(false);
    }
  };

  const quickAccounts = [
    { label: '总经理（跨双司）', account: 'director@agenment.local' },
    { label: '研发总监', account: 'lead@agenment.local' },
    { label: '安全审计员', account: 'qa@agenment.local' },
    { label: '渠道运营', account: 'ops@agenment.local' }
  ];

  return (
    <div className="fixed inset-0 z-50 bg-black/45 backdrop-blur-xs flex items-center justify-center p-4" onClick={onClose}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-2xl bg-white text-zinc-900 border border-stone-200 shadow-2xl overflow-hidden"
      >
        <div className="px-5 py-4 border-b border-stone-200 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-zinc-700" />
            <h2 className="text-sm font-semibold">
              {user ? '当前账号与多公司权限' : '团队成员登录与账号管理'}
            </h2>
          </div>
          <button type="button" onClick={onClose} className="p-1 rounded-lg text-stone-400 hover:text-zinc-900 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 text-xs">
          {user ? (
            <>
              <div className="p-3.5 rounded-xl bg-stone-50 border border-stone-200 space-y-1">
                <div className="font-semibold text-zinc-900 flex items-center gap-2">
                  <span>{user.displayName}</span>
                  {user.isPlatformAdmin && (
                    <span className="px-1.5 py-0.5 rounded bg-zinc-900 text-white text-[10px]">平台管理员</span>
                  )}
                </div>
                <div className="text-stone-500">{user.email} · @{user.username}</div>
              </div>

              <div className="space-y-2">
                <div className="font-medium text-zinc-800">已加入公司与岗位映射</div>
                {memberships.length === 0 ? (
                  <div className="text-stone-500">当前账号尚未关联任何公司编制</div>
                ) : (
                  <div className="space-y-1.5">
                    {memberships.map((m) => (
                      <div
                        key={m.membershipId}
                        className="p-2.5 rounded-xl border border-stone-200 flex items-center justify-between gap-2"
                      >
                        <div>
                          <div className="font-medium text-zinc-900">{m.companyName}</div>
                          <div className="text-[11px] text-stone-500">
                            {m.employeeTitle || m.orgRole}
                            {m.employeeCode ? ` · ${m.employeeCode}` : ''}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            onSwitchCompany(m.companyId);
                            onClose();
                          }}
                          className="px-2.5 py-1 rounded-lg border border-stone-200 hover:bg-stone-100 text-[11px] cursor-pointer"
                        >
                          进入
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="pt-2 border-t border-stone-100 space-y-2">
                <div className="font-medium text-zinc-800 flex items-center gap-1.5">
                  <UserPlus className="w-3.5 h-3.5 text-stone-500" />
                  邀请新成员加入当前公司
                </div>
                <div className="flex gap-2">
                  <select
                    value={inviteRole}
                    onChange={(e) => setInviteRole(e.target.value as typeof inviteRole)}
                    className="flex-1 px-2.5 py-1.5 rounded-lg border border-stone-200 bg-white text-xs"
                  >
                    <option value="member">普通成员</option>
                    <option value="dept_manager">部门主管</option>
                    <option value="auditor">质量与安全审计</option>
                    <option value="admin">公司管理员</option>
                  </select>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleCreateInvite}
                    className="px-3 py-1.5 rounded-lg bg-zinc-900 text-white text-xs hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
                  >
                    生成邀请码
                  </button>
                </div>
                {createdInviteToken && (
                  <div className="p-2.5 rounded-lg bg-stone-50 border border-stone-200 flex items-center justify-between gap-2">
                    <code className="font-mono text-[11px] text-zinc-800 truncate">{createdInviteToken}</code>
                    <button
                      type="button"
                      onClick={() => {
                        navigator.clipboard?.writeText(createdInviteToken);
                        onToast('已复制邀请码');
                      }}
                      className="p-1 rounded hover:bg-stone-200 text-stone-600 cursor-pointer shrink-0"
                    >
                      <Copy className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}
              </div>

              <div className="pt-2 flex gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleLogout}
                  className="flex-1 py-2 rounded-xl border border-rose-200 text-rose-700 hover:bg-rose-50 font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <LogOut className="w-3.5 h-3.5" /> 退出登录
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="flex gap-1 bg-stone-100 p-1 rounded-xl">
                <button
                  type="button"
                  onClick={() => setMode('login')}
                  className={`flex-1 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
                    mode === 'login' ? 'bg-white text-zinc-900 shadow-xs' : 'text-stone-600'
                  }`}
                >
                  账号密码登录
                </button>
                <button
                  type="button"
                  onClick={() => setMode('register')}
                  className={`flex-1 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
                    mode === 'register' ? 'bg-white text-zinc-900 shadow-xs' : 'text-stone-600'
                  }`}
                >
                  注册 / 凭邀请入组
                </button>
              </div>

              {mode === 'login' ? (
                <form onSubmit={handleLogin} className="space-y-3">
                  <div>
                    <label className="block text-[11px] text-stone-500 mb-1">邮箱或用户名</label>
                    <input
                      required
                      value={account}
                      onChange={(e) => setAccount(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-stone-200"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-stone-500 mb-1">密码</label>
                    <input
                      required
                      type="password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl border border-stone-200"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <div className="text-[11px] text-stone-500">本地体验账号快速填充（默认密码 agenment123）</div>
                    <div className="flex flex-wrap gap-1.5">
                      {quickAccounts.map((q) => (
                        <button
                          key={q.account}
                          type="button"
                          onClick={() => {
                            setAccount(q.account);
                            setPassword('agenment123');
                          }}
                          className="px-2 py-1 rounded-lg border border-stone-200 bg-stone-50 text-[11px] text-zinc-700 hover:bg-stone-100 cursor-pointer"
                        >
                          {q.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={busy}
                    className="w-full py-2.5 rounded-xl bg-zinc-900 text-white font-medium hover:bg-zinc-800 disabled:opacity-50 flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <LogIn className="w-3.5 h-3.5" /> 立即登录
                  </button>
                </form>
              ) : (
                <form onSubmit={handleRegister} className="space-y-2.5">
                  <input required type="email" value={regEmail} onChange={(e) => setRegEmail(e.target.value)} placeholder="工作邮箱" className="w-full px-3 py-2 rounded-xl border border-stone-200" />
                  <input required value={regUsername} onChange={(e) => setRegUsername(e.target.value)} placeholder="用户名（字母数字下划线）" className="w-full px-3 py-2 rounded-xl border border-stone-200" />
                  <input required value={regDisplayName} onChange={(e) => setRegDisplayName(e.target.value)} placeholder="姓名" className="w-full px-3 py-2 rounded-xl border border-stone-200" />
                  <input required type="password" minLength={6} value={regPassword} onChange={(e) => setRegPassword(e.target.value)} placeholder="登录密码（至少 6 位）" className="w-full px-3 py-2 rounded-xl border border-stone-200" />
                  <input value={regInviteToken} onChange={(e) => setRegInviteToken(e.target.value)} placeholder="团队邀请码（选填，填写后自动加入公司）" className="w-full px-3 py-2 rounded-xl border border-stone-200 font-mono" />
                  <button
                    type="submit"
                    disabled={busy}
                    className="w-full py-2.5 rounded-xl bg-zinc-900 text-white font-medium hover:bg-zinc-800 disabled:opacity-50 flex items-center justify-center gap-1.5 cursor-pointer"
                  >
                    <Shield className="w-3.5 h-3.5" /> 注册并登录
                  </button>
                </form>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
