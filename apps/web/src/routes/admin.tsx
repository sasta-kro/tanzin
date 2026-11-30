import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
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

function StatusBadge({ status }: { status: string }) {
  const tone =
    status === 'active'
      ? 'text-brass-300'
      : status === 'pending'
        ? 'text-paper-dim'
        : 'text-clay-400';
  return <span className={`text-xs font-semibold uppercase tracking-wide ${tone}`}>{status}</span>;
}

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function AccountSessions({ accountId }: { accountId: string }) {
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
        <p className="text-xs text-paper-faint">Loading sessions</p>
      ) : sessions.isError ? (
        <p className="text-xs text-clay-400">{sessions.error.message}</p>
      ) : (sessions.data ?? []).length === 0 ? (
        <p className="text-xs text-paper-faint">No active sessions.</p>
      ) : (
        <ul className="space-y-1">
          {(sessions.data ?? []).map((session) => (
            <li key={session.id} className="flex items-center gap-3 text-xs text-paper-dim">
              <span className="timecode">{formatDateTime(session.createdAt)}</span>
              <span className="text-paper-faint">expires {formatDateTime(session.expiresAt)}</span>
              <button
                type="button"
                className="btn btn-ghost px-2 py-0.5 text-[0.65rem]"
                disabled={revoke.isPending}
                onClick={() => revoke.mutate(session.id)}
              >
                Revoke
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
          <p className="text-xs text-paper-faint">created {formatDateTime(account.createdAt)}</p>
        </div>
        <span className="text-xs text-paper-dim">{account.role}</span>
        <StatusBadge status={account.status} />
        <div className="flex items-center gap-1">
          {account.status !== 'disabled' ? (
            <button
              type="button"
              className="btn btn-ghost px-2 py-0.5 text-xs"
              data-testid="account-disable"
              onClick={() =>
                act('disable', `Disable ${account.username}? Sessions are revoked and sign-in is blocked.`)
              }
            >
              Disable
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-ghost px-2 py-0.5 text-xs"
              data-testid="account-enable"
              onClick={() => act('enable', null)}
            >
              Enable
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost px-2 py-0.5 text-xs"
            data-testid="account-rotate"
            title="Record an upstream credential change"
            onClick={() =>
              act(
                'credential-rotation',
                `Record a credential rotation for ${account.username}? Sessions are revoked.`,
              )
            }
          >
            <PencilIcon size={13} />
            Credential
          </button>
          <button
            type="button"
            className="btn btn-ghost px-2 py-0.5 text-xs"
            data-testid="account-sessions-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            Sessions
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
        placeholder="Engine username"
        aria-label="Engine username"
        value={username}
        onChange={(event) => setUsername(event.target.value)}
      />
      <input
        className="field-input w-56"
        data-testid="admin-create-display"
        placeholder="Display name"
        aria-label="Display name"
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
        {create.isPending ? 'Creating' : 'Create account'}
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
          aria-label="Pending account to invite"
          value={accountId}
          onChange={(event) => setAccountId(event.target.value)}
        >
          <option value="">Select a pending account</option>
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
          {issue.isPending ? 'Issuing' : 'Issue invitation'}
        </button>
      </div>
      {pending.length === 0 ? (
        <p className="mt-2 text-xs text-paper-faint">
          Invitations target pending accounts. Create one first through the account form.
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
            Invitation for {issued.username}, expires in one week
          </p>
          <p className="text-xs text-paper-faint">
            The token appears once now and cannot be retrieved again. Deliver it through a private channel.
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
              Copy
            </button>
            <button
              type="button"
              className="btn btn-ghost px-3 py-1 text-xs"
              data-testid="invitation-dismiss"
              onClick={() => setIssued(null)}
            >
              Done
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function InvitationRow({ invitation }: { invitation: { id: string; username: string; status: string; createdAt: string; expiresAt: string } }) {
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
          created {formatDateTime(invitation.createdAt)}, expires {formatDateTime(invitation.expiresAt)}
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
          Revoke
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
        <p className="overline">Administration</p>
        <h1 className="display mt-1 text-3xl text-paper sm:text-4xl">Access console</h1>
        <p className="mt-2 max-w-xl text-sm text-paper-dim">
          Account lifecycle, sessions and invitations. Password changes stay a manual operator task in the music
          engine.
        </p>
      </header>

      <section aria-labelledby="admin-accounts-heading">
        <SectionHeader title="Accounts" id="admin-accounts-heading" />
        <div className="mb-4">
          <input
            className="field-input max-w-xs"
            data-testid="admin-account-filter"
            placeholder="Look up by name or username"
            aria-label="Look up accounts by name or username"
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
          <EmptyState title="No matching accounts" hint="Adjust the lookup or create a new pending account." />
        ) : (
          <div className="panel divide-y divide-white/5" data-testid="admin-account-list">
            {accountRows.map((account) => (
              <AccountRow key={account.id} account={account} />
            ))}
          </div>
        )}
      </section>

      <section aria-labelledby="admin-invitations-heading">
        <SectionHeader title="Invitations" id="admin-invitations-heading" />
        {accounts.isError ? null : <IssueInvitationForm accounts={accounts.data ?? []} />}
        {invitations.isPending ? (
          <SkeletonRows count={3} />
        ) : invitations.isError ? (
          <ErrorState message={invitations.error.message} onRetry={() => void invitations.refetch()} />
        ) : (invitations.data ?? []).length === 0 ? (
          <EmptyState title="No invitations yet" hint="Issue one for a pending account above." />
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
        Admin actions are limited to the admin role and validated by the API on every request.
      </p>
    </div>
  );
}
