import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  createAccount,
  disableAccount,
  enableAccount,
  issueInvitation,
  listAccountSessions,
  listAccounts,
  listInvitations,
  revokeAccountSession,
  revokeInvitation,
  rotateAccountCredential,
  type Account,
  type SessionInfo,
} from '../api';
import { apiErrorMessage } from '../api/queries';
import { EmptyState, ErrorState, SectionHeader, SkeletonRows } from '../components/states';
import { PencilIcon, PlusIcon, ShieldIcon } from '../components/icons';
import { useUiLocale } from '../i18n';
import { formatDateTime } from '../lib/format';

// The admin console works through the accepted account and invitation APIs.
// A listener who reaches this route sees the server's own authorization
// failure in the section error surfaces; no client-side role gate stands
// between the browser and the API decision.
//
// The one-time invitation token lives in component state only: it is shown
// in the issue flow, never stored, never routed through a URL, and gone
// once dismissed.

const ADMIN_ACCOUNTS_KEY = ['admin', 'accounts'] as const;
const ADMIN_INVITATIONS_KEY = ['admin', 'invitations'] as const;

function accountsQuery() {
  return {
    queryKey: ADMIN_ACCOUNTS_KEY,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const { data, error } = await listAccounts({ signal });
      if (error != null) throw new Error(apiErrorMessage(error));
      return data?.accounts ?? [];
    },
    retry: false,
    staleTime: 10 * 1000,
  };
}

function invitationsQuery() {
  return {
    queryKey: ADMIN_INVITATIONS_KEY,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const { data, error } = await listInvitations({ signal });
      if (error != null) throw new Error(apiErrorMessage(error));
      return data?.invitations ?? [];
    },
    retry: false,
    staleTime: 10 * 1000,
  };
}

function useAdminAction(onDone?: () => void) {
  const queryClient = useQueryClient();
  const [failure, setFailure] = useState<string | null>(null);
  const run = async (action: () => Promise<{ error?: unknown }>) => {
    setFailure(null);
    const { error } = await action();
    if (error != null) {
      setFailure(apiErrorMessage(error));
      return false;
    }
    await queryClient.invalidateQueries({ queryKey: ADMIN_ACCOUNTS_KEY });
    await queryClient.invalidateQueries({ queryKey: ADMIN_INVITATIONS_KEY });
    onDone?.();
    return true;
  };
  return { run, failure };
}

// Status and role tokens stay as their API codes in English; every other
// language renders the translated label. Unknown codes pass through as
// upstream text.
function StatusBadge({ status }: { status: string }) {
  const { t } = useTranslation();
  const tone =
    status === 'active'
      ? 'text-brass-300'
      : status === 'pending'
        ? 'text-paper-dim'
        : 'text-clay-400';
  const label = t(`admin.status.${status}`, { defaultValue: status });
  return <span className={`text-xs font-semibold uppercase tracking-wide ${tone}`}>{label}</span>;
}

function AccountSessions({ accountId }: { accountId: string }) {
  const { t } = useTranslation();
  const locale = useUiLocale();
  const [failure, setFailure] = useState<string | null>(null);
  const sessions = useQuery({
    queryKey: ['admin', 'sessions', accountId],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const { data, error } = await listAccountSessions({ path: { accountId }, signal });
      if (error != null) throw new Error(apiErrorMessage(error));
      return (data?.sessions ?? []) as SessionInfo[];
    },
  });
  const revoke = useMutation({
    mutationFn: async (sessionId: string) => {
      const { error } = await revokeAccountSession({ path: { accountId, sessionId } });
      if (error != null) throw new Error(apiErrorMessage(error));
    },
    onSuccess: () => {
      setFailure(null);
      void sessions.refetch();
    },
    onError: (error) => setFailure(error.message),
  });

  return (
    <div className="border-t border-white/5 px-2 py-3" data-testid="account-sessions">
      {sessions.isPending ? (
        <p className="text-xs text-paper-faint">{t('admin.loadingSessions')}</p>
      ) : sessions.isError ? (
        <p className="text-xs text-clay-400">{sessions.error.message}</p>
      ) : (sessions.data ?? []).length === 0 ? (
        <p className="text-xs text-paper-faint">{t('admin.noSessions')}</p>
      ) : (
        <ul className="space-y-1">
          {(sessions.data ?? []).map((session) => (
            <li key={session.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-paper-dim">
              <span className="timecode">{formatDateTime(session.createdAt, locale)}</span>
              <span className="text-paper-faint">{t('admin.expires', { datetime: formatDateTime(session.expiresAt, locale) })}</span>
              <button
                type="button"
                className="btn btn-ghost px-2 py-0.5 text-[0.65rem]"
                disabled={revoke.isPending}
                onClick={() => revoke.mutate(session.id)}
              >
                {t('admin.revoke')}
              </button>
            </li>
          ))}
        </ul>
      )}
      {failure != null ? (
        <p className="mt-1 text-xs text-clay-400" role="status">
          {failure}
        </p>
      ) : null}
    </div>
  );
}

function AccountRow({ account }: { account: Account }) {
  const { t } = useTranslation();
  const locale = useUiLocale();
  const { run, failure } = useAdminAction();
  const [expanded, setExpanded] = useState(false);

  const act = (path: 'disable' | 'enable' | 'credential-rotation', confirmText: string | null) => {
    if (confirmText != null && !window.confirm(confirmText)) return;
    void run(() =>
      path === 'disable'
        ? disableAccount({ path: { accountId: account.id } })
        : path === 'enable'
          ? enableAccount({ path: { accountId: account.id } })
          : rotateAccountCredential({ path: { accountId: account.id } }),
    );
  };


  return (
    <div className="border-b border-white/5" data-testid="admin-account-row" data-username={account.username}>
      <div className="flex flex-wrap items-center gap-3 px-2 py-2">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-paper">
            {account.displayName} <span className="text-paper-faint">{account.username}</span>
          </p>
          <p className="text-xs text-paper-faint">{t('admin.created', { datetime: formatDateTime(account.createdAt, locale) })}</p>
        </div>
        <span className="text-xs text-paper-dim">{t(`admin.role.${account.role}`, { defaultValue: account.role })}</span>
        <StatusBadge status={account.status} />
        <div className="flex flex-wrap items-center gap-1">
          {account.status !== 'disabled' ? (
            <button
              type="button"
              className="btn btn-ghost px-2 py-0.5 text-xs"
              data-testid="account-disable"
              onClick={() =>
                act('disable', t('admin.disableConfirm', { username: account.username }))
              }
            >
              {t('admin.disable')}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-ghost px-2 py-0.5 text-xs"
              data-testid="account-enable"
              onClick={() => act('enable', null)}
            >
              {t('admin.enable')}
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost px-2 py-0.5 text-xs"
            data-testid="account-rotate"
            title={t('admin.credentialTitle')}
            onClick={() =>
              act(
                'credential-rotation',
                t('admin.credentialConfirm', { username: account.username }),
              )
            }
          >
            <PencilIcon size={13} />
            {t('admin.credential')}
          </button>
          <button
            type="button"
            className="btn btn-ghost px-2 py-0.5 text-xs"
            data-testid="account-sessions-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {t('admin.sessions')}
          </button>
        </div>
      </div>
      {expanded ? <AccountSessions accountId={account.id} /> : null}
      {failure != null ? (
        <p className="px-2 pb-2 text-xs text-clay-400" role="status">
          {failure}
        </p>
      ) : null}
    </div>
  );
}

function CreateAccountForm() {
  const { t } = useTranslation();
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [failure, setFailure] = useState<string | null>(null);
  const queryClient = useQueryClient();

  const create = useMutation({
    mutationFn: async () => {
      const { error } = await createAccount({
        body: { username: username.trim(), displayName: displayName.trim() },
      });
      if (error != null) throw new Error(apiErrorMessage(error));
    },
    onSuccess: () => {
      setFailure(null);
      setUsername('');
      setDisplayName('');
      void queryClient.invalidateQueries({ queryKey: ADMIN_ACCOUNTS_KEY });
    },
    onError: (error) => setFailure(error.message),
  });

  return (
    <form
      className="mb-4 flex flex-wrap gap-2"
      data-testid="admin-create-account"
      onSubmit={(event) => {
        event.preventDefault();
        if (username.trim().length > 0 && displayName.trim().length > 0) create.mutate();
      }}
    >
      <input
        className="field-input w-44"
        data-testid="admin-create-username"
        placeholder={t('admin.engineUsername')}
        aria-label={t('admin.engineUsername')}
        value={username}
        onChange={(event) => setUsername(event.target.value)}
      />
      <input
        className="field-input w-56"
        data-testid="admin-create-display"
        placeholder={t('admin.displayName')}
        aria-label={t('admin.displayName')}
        value={displayName}
        onChange={(event) => setDisplayName(event.target.value)}
      />
      <button
        type="submit"
        className="btn btn-brass"
        data-testid="admin-create-submit"
        disabled={create.isPending || username.trim().length === 0 || displayName.trim().length === 0}
      >
        <PlusIcon size={14} />
        {create.isPending ? t('admin.creating') : t('admin.createAccount')}
      </button>
      {failure != null ? (
        <p className="w-full text-xs text-clay-400" role="status" data-testid="admin-create-error">
          {failure}
        </p>
      ) : null}
    </form>
  );
}

function IssueInvitationForm({ accounts }: { accounts: Account[] }) {
  const { t } = useTranslation();
  const pending = accounts.filter((account) => account.status === 'pending');
  const [accountId, setAccountId] = useState('');
  const [issued, setIssued] = useState<{ username: string; token: string } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const queryClient = useQueryClient();

  const selected = pending.find((account) => account.id === accountId) ?? null;

  const issue = useMutation({
    mutationFn: async () => {
      const { data, error } = await issueInvitation({
        body: { accountId: selected?.id ?? '', expiresInHours: 168 },
      });
      if (error != null) throw new Error(apiErrorMessage(error));
      return data ?? null;
    },
    onSuccess: (data) => {
      setFailure(null);
      if (data != null) {
        setIssued({ username: data.username, token: data.token });
      }
      void queryClient.invalidateQueries({ queryKey: ADMIN_INVITATIONS_KEY });
    },
    onError: (error) => setFailure(error.message),
  });

  return (
    <div className="mb-4">
      <div className="flex flex-wrap gap-2">
        <select
          className="field-input w-64"
          data-testid="invitation-account-select"
          aria-label={t('admin.pendingLabel')}
          value={accountId}
          onChange={(event) => setAccountId(event.target.value)}
        >
          <option value="">{t('admin.selectPending')}</option>
          {pending.map((account) => (
            <option key={account.id} value={account.id}>
              {account.displayName} ({account.username})
            </option>
          ))}
        </select>
        <button
          type="button"
          className="btn btn-brass"
          data-testid="invitation-issue"
          disabled={selected == null || issue.isPending}
          onClick={() => issue.mutate()}
        >
          {issue.isPending ? t('admin.issuing') : t('admin.issue')}
        </button>
      </div>
      {pending.length === 0 ? (
        <p className="mt-2 text-xs text-paper-faint">
          {t('admin.invitationsHint')}
        </p>
      ) : null}
      {failure != null ? (
        <p className="mt-2 text-xs text-clay-400" role="status" data-testid="invitation-issue-error">
          {failure}
        </p>
      ) : null}
      {issued != null ? (
        <div className="panel mt-3 flex flex-col gap-2 px-4 py-3" data-testid="invitation-token-panel">
          <p className="text-sm font-semibold text-paper">
            {t('admin.invitationFor', { username: issued.username })}
          </p>
          <p className="text-xs text-paper-faint">
            {t('admin.tokenHint')}
          </p>
          <code
            className="block break-all rounded-md bg-ink-800 px-3 py-2 text-xs text-brass-300"
            data-testid="invitation-token"
          >
            {issued.token}
          </code>
          <div className="flex gap-2">
            <button
              type="button"
              className="btn btn-ghost px-3 py-1 text-xs"
              data-testid="invitation-copy"
              onClick={() => void navigator.clipboard?.writeText(issued.token).catch(() => {})}
            >
              {t('common.copy')}
            </button>
            <button
              type="button"
              className="btn btn-ghost px-3 py-1 text-xs"
              data-testid="invitation-dismiss"
              onClick={() => setIssued(null)}
            >
              {t('common.done')}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function InvitationRow({ invitation }: { invitation: { id: string; username: string; status: string; createdAt: string; expiresAt: string } }) {
  const { t } = useTranslation();
  const locale = useUiLocale();
  const [failure, setFailure] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const revoke = useMutation({
    mutationFn: async () => {
      const { error } = await revokeInvitation({ path: { invitationId: invitation.id } });
      if (error != null) throw new Error(apiErrorMessage(error));
    },
    onSuccess: () => {
      setFailure(null);
      void queryClient.invalidateQueries({ queryKey: ADMIN_INVITATIONS_KEY });
    },
    onError: (error) => setFailure(error.message),
  });

  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-white/5 px-2 py-2" data-testid="admin-invitation-row" data-status={invitation.status}>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold text-paper">{invitation.username}</p>
        <p className="text-xs text-paper-faint">
          {t('admin.createdExpires', {
            created: formatDateTime(invitation.createdAt, locale),
            expires: formatDateTime(invitation.expiresAt, locale),
          })}
        </p>
      </div>
      <StatusBadge status={invitation.status} />
      {invitation.status === 'open' ? (
        <button
          type="button"
          className="btn btn-ghost px-2 py-0.5 text-xs"
          data-testid="invitation-revoke"
          disabled={revoke.isPending}
          onClick={() => revoke.mutate()}
        >
          {t('admin.revoke')}
        </button>
      ) : null}
      {failure != null ? (
        <p className="w-full text-xs text-clay-400" role="status">
          {failure}
        </p>
      ) : null}
    </div>
  );
}

export function AdminPage() {
  const { t } = useTranslation();
  const accounts = useQuery(accountsQuery());
  const invitations = useQuery(invitationsQuery());
  const [filter, setFilter] = useState('');

  const accountRows = (accounts.data ?? []).filter((account) => {
    const needle = filter.trim().toLowerCase();
    if (needle.length === 0) return true;
    return (
      account.username.toLowerCase().includes(needle) ||
      account.displayName.toLowerCase().includes(needle)
    );
  });

  return (
    <div className="space-y-10">
      <header>

        <h1 className="display mt-1 text-3xl text-paper sm:text-4xl">{t('admin.title')}</h1>
        <p className="mt-2 max-w-xl text-sm text-paper-dim">
          {t('admin.intro')}
        </p>
      </header>

      <section aria-labelledby="admin-accounts-heading">
        <SectionHeader title={t('admin.accounts')} id="admin-accounts-heading" />
        <div className="mb-4">
          <input
            className="field-input max-w-xs"
            data-testid="admin-account-filter"
            placeholder={t('admin.filterPlaceholder')}
            aria-label={t('admin.filterLabel')}
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
        </div>
        <CreateAccountForm />
        {accounts.isPending ? (
          <SkeletonRows count={4} />
        ) : accounts.isError ? (
          <ErrorState message={accounts.error.message} onRetry={() => void accounts.refetch()} />
        ) : accountRows.length === 0 ? (
          <EmptyState title={t('admin.noAccounts')} hint={t('admin.noAccountsHint')} />
        ) : (
          <div className="panel divide-y divide-white/5" data-testid="admin-account-list">
            {accountRows.map((account) => (
              <AccountRow key={account.id} account={account} />
            ))}
          </div>
        )}
      </section>

      <section aria-labelledby="admin-invitations-heading">
        <SectionHeader title={t('admin.invitations')} id="admin-invitations-heading" />
        {accounts.isError ? null : <IssueInvitationForm accounts={accounts.data ?? []} />}
        {invitations.isPending ? (
          <SkeletonRows count={3} />
        ) : invitations.isError ? (
          <ErrorState message={invitations.error.message} onRetry={() => void invitations.refetch()} />
        ) : (invitations.data ?? []).length === 0 ? (
          <EmptyState title={t('admin.noInvitations')} hint={t('admin.noInvitationsHint')} />
        ) : (
          <div className="panel divide-y divide-white/5" data-testid="admin-invitation-list">
            {(invitations.data ?? []).map((invitation) => (
              <InvitationRow key={invitation.id} invitation={invitation} />
            ))}
          </div>
        )}
      </section>

      <p className="flex items-center gap-2 text-xs text-paper-faint">
        <ShieldIcon size={13} />
        {t('admin.footer')}
      </p>
    </div>
  );
}
