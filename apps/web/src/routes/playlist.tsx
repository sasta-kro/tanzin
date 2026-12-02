import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { playlistDetailQuery, playlistListQuery, searchQuery } from '../api/queries';
import { player } from '../player/controller';
import { trackFromApi } from '../player/queue';
import {
  matchPlaylistTracks,
  usePlaylistEdits,
  usePlaylistOrganization,
  type PlaylistEditOutcome,
  type PlaylistOrganizationOutcome,
} from '../library/playlists';
import { playSelectionShuffled } from '../library/playback';
import { foldTag, parentChoices } from '../library/organization';
import type { PlaylistDetail } from '../api';
import { Artwork } from '../components/Artwork';
import { TrackList } from '../components/TrackList';
import { PlaylistSummaryRow } from '../components/cards';
import { EmptyState, ErrorState, SectionHeader, SkeletonRows } from '../components/states';
import {
  ChevronDownIcon,
  ChevronUpIcon,
  CloseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  RemoveIcon,
  SearchIcon,
  ShuffleIcon,
  TagIcon,
  TrashIcon,
} from '../components/icons';

// One private playlist with its ordered entries. Repeated tracks stay
// distinct rows; reorder, remove and add all write one new ordered list
// through the server so the engine stays the single source of truth.

function PlaylistHeroArtwork({ tracks, name }: { tracks: Array<{ albumId?: string | null }>; name: string }) {
  const { t } = useTranslation();
  const artworkId = tracks.find((track) => track.albumId != null)?.albumId ?? undefined;
  return <Artwork opaqueId={artworkId} alt={t('playlist.artworkAlt', { name })} size={600} className="h-full w-full" />;
}

function AddTracksPanel({ onAdd, disabled }: { onAdd: (trackId: string) => void; disabled: boolean }) {
  const { t } = useTranslation();
  const [text, setText] = useState('');
  const query = text.trim();
  const results = useQuery({ ...searchQuery(query), enabled: query.length > 0 });

  return (
    <div className="panel p-4" data-testid="playlist-add-panel">
      <div className="relative">
        <span className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-paper-faint">
          <SearchIcon size={15} />
        </span>
        <input
          className="field-input with-leading-icon"
          data-testid="playlist-add-search"
          type="search"
          placeholder={t('playlist.findTracks')}
          aria-label={t('playlist.findTracks')}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </div>
      {query.length > 0 && results.isPending ? (
        <SkeletonRows count={3} />
      ) : query.length > 0 && results.isError ? (
        <p className="mt-3 text-xs text-clay-400">{results.error.message}</p>
      ) : query.length > 0 && (results.data?.tracks?.length ?? 0) === 0 ? (
        <p className="mt-3 text-xs text-paper-faint">{t('playlist.noMatchingTracks')}</p>
      ) : (results.data?.tracks?.length ?? 0) > 0 ? (
        <div className="mt-3 divide-y divide-white/5">
          {(results.data?.tracks ?? []).map((track) => (
            <div key={track.id} className="flex items-center gap-3 px-1 py-2">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-paper">{track.title}</p>
                <p className="truncate text-xs text-paper-dim">
                  {t('playlist.fromAlbum', { artist: track.artist, album: track.album })}
                </p>
              </div>
              <button
                type="button"
                className="btn btn-ghost px-3 py-1 text-xs"
                data-testid={`playlist-add-track-${track.id}`}
                aria-label={t('playlist.addToPlaylist', { title: track.title })}
                disabled={disabled}
                onClick={() => onAdd(track.id)}
              >
                <PlusIcon size={13} />
                {t('common.add')}
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function EditOutcomeBanner({
  outcome,
  onReload,
}: {
  outcome: { ok: false; conflict: boolean; message: string } | null;
  onReload: () => void;
}) {
  const { t } = useTranslation();
  if (outcome == null) return null;
  return (
    <div
      className="panel flex flex-col items-start gap-2 px-4 py-3"
      role="status"
      data-testid={outcome.conflict ? 'playlist-conflict' : 'playlist-edit-error'}
    >
      <p className="text-sm text-paper-dim">{outcome.message}</p>
      {outcome.conflict ? (
        <button type="button" className="btn btn-ghost px-3 py-1 text-xs" onClick={onReload}>
          {t('playlist.reloadOrder')}
        </button>
      ) : null}
    </div>
  );
}

// Tag rows of one draft: the chips with their remove action and the add
// field, bounded to the contract limits so the server never has to reject
// a client-composed list.
function TagEditorRows({
  tags,
  onChange,
  disabled,
}: {
  tags: string[];
  onChange: (tags: string[]) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const [input, setInput] = useState('');
  const [error, setError] = useState<string | null>(null);

  const addTag = () => {
    const trimmed = input.trim();
    if (trimmed.length === 0) return;
    if (tags.some((tag) => foldTag(tag) === foldTag(trimmed))) {
      setError(t('playlist.tagDuplicate'));
      return;
    }
    if (tags.length >= 16) {
      setError(t('playlist.tagLimitReached'));
      return;
    }
    setError(null);
    setInput('');
    onChange([...tags, trimmed]);
  };

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2" data-testid="playlist-tags">
        {tags.length === 0 ? <span className="text-xs text-paper-faint">{t('playlist.noTags')}</span> : null}
        {tags.map((tag) => (
          <span
            key={foldTag(tag)}
            className="flex items-center gap-1.5 rounded-full bg-white/5 px-3 py-1 text-xs text-paper"
          >
            {tag}
            <button
              type="button"
              className="icon-btn h-4 w-4 text-paper-faint hover:text-clay-400"
              aria-label={t('playlist.removeTagAria', { tag })}
              disabled={disabled}
              onClick={() => onChange(tags.filter((current) => foldTag(current) !== foldTag(tag)))}
            >
              <RemoveIcon size={10} />
            </button>
          </span>
        ))}
      </div>
      <div className="flex gap-2">
        <input
          className="field-input flex-1"
          data-testid="playlist-tag-input"
          placeholder={t('playlist.newTag')}
          aria-label={t('playlist.newTag')}
          value={input}
          maxLength={40}
          disabled={disabled}
          onChange={(event) => {
            setInput(event.target.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') addTag();
          }}
        />
        <button
          type="button"
          className="btn btn-ghost shrink-0 px-3 text-xs"
          data-testid="playlist-tag-add"
          disabled={disabled || input.trim().length === 0}
          onClick={addTag}
        >
          <PlusIcon size={13} />
          {t('common.add')}
        </button>
      </div>
      {error != null ? (
        <p className="text-xs text-clay-400" role="status">
          {error}
        </p>
      ) : null}
    </div>
  );
}

// The organization editor: choose the parent (or the Library root) and edit
// the tag list. The parent picker offers every playlist except this one and
// its own descendants, so a choice made here can never request a cycle; the
// server still guards concurrent moves and answers 409 on a lost race. While
// the playlist list is loading or failed, the parent draft keeps the current
// parent and saving stays blocked, so an unavailable list can never silently
// re-root the playlist.
function OrganizationPanel({ playlist, onDone }: { playlist: PlaylistDetail; onDone: () => void }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const list = useQuery(playlistListQuery());
  const organize = usePlaylistOrganization(playlist.id);
  const [parentDraft, setParentDraft] = useState<string>(playlist.parentId ?? '');
  const [tagDraft, setTagDraft] = useState<string[]>(playlist.tags ?? []);
  const [failure, setFailure] = useState<{ ok: false; conflict: boolean; message: string } | null>(null);

  const choices = list.data != null ? parentChoices(list.data, playlist.id) : [];
  const parentUnavailable = list.isPending || list.isError;

  const submit = () => {
    if (organize.isPending || parentUnavailable) return;
    setFailure(null);
    void organize
      .mutateAsync({ parent: parentDraft.length > 0 ? parentDraft : null, tags: tagDraft })
      .then((outcome: PlaylistOrganizationOutcome) => {
        if (outcome.ok) {
          onDone();
        } else {
          setFailure(outcome);
        }
      })
      .catch(() => {
        setFailure({ ok: false, conflict: false, message: t('errors.playlistOrganizationFailed') });
      });
  };

  return (
    <div className="panel space-y-5 p-4" data-testid="playlist-organization">
      <div className="space-y-2">
        <label className="block text-xs font-semibold text-paper-faint" htmlFor="playlist-parent">
          {t('playlist.parent')}
        </label>
        {list.isError ? (
          <div className="flex flex-col items-start gap-2" role="status" data-testid="playlist-parent-list-error">
            <p className="text-xs text-clay-400">{list.error.message}</p>
            <button
              type="button"
              className="btn btn-ghost px-3 py-1 text-xs"
              onClick={() => void list.refetch()}
            >
              {t('common.tryAgain')}
            </button>
          </div>
        ) : list.isPending ? (
          <p className="text-xs text-paper-faint" data-testid="playlist-parent-loading">
            {t('common.loading')}
          </p>
        ) : (
          <select
            id="playlist-parent"
            className="field-input"
            data-testid="playlist-parent-select"
            value={parentDraft}
            disabled={organize.isPending}
            onChange={(event) => setParentDraft(event.target.value)}
          >
            <option value="">{t('playlist.libraryRoot')}</option>
            {choices.map((choice) => (
              <option key={choice.id} value={choice.id}>
                {choice.name}
              </option>
            ))}
          </select>
        )}
        <p className="text-xs text-paper-faint">{t('playlist.parentHint')}</p>
      </div>
      <div className="space-y-2">
        <span className="block text-xs font-semibold text-paper-faint">
          {t('playlist.tagsLabel')}
        </span>
        <TagEditorRows tags={tagDraft} onChange={setTagDraft} disabled={organize.isPending} />
      </div>
      {failure != null ? (
        <div className="flex flex-col items-start gap-2" role="status" data-testid="playlist-organization-error">
          <p className="text-sm text-paper-dim">{failure.message}</p>
          {failure.conflict ? (
            <button
              type="button"
              className="btn btn-ghost px-3 py-1 text-xs"
              onClick={() => {
                setFailure(null);
                void queryClient.invalidateQueries({ queryKey: playlistDetailQuery(playlist.id).queryKey });
                void queryClient.invalidateQueries({ queryKey: playlistListQuery().queryKey });
              }}
            >
              {t('playlist.reloadOrder')}
            </button>
          ) : null}
        </div>
      ) : null}
      <div className="flex gap-2">
        <button type="button" className="btn btn-brass px-4 text-xs" data-testid="playlist-organization-save" disabled={organize.isPending || parentUnavailable} onClick={submit}>
          {organize.isPending ? t('common.loading') : t('common.save')}
        </button>
        <button type="button" className="btn btn-ghost px-4 text-xs" disabled={organize.isPending} onClick={onDone}>
          {t('common.cancel')}
        </button>
      </div>
    </div>
  );
}

// Sub-playlists nested under this one, one compact navigable row each.
function SubPlaylistRows({ subplaylists }: { subplaylists: NonNullable<PlaylistDetail['children']> }) {
  return (
    <ul className="space-y-1" data-testid="playlist-subplaylists">
      {subplaylists.map((child) => (
        <li key={child.id}>
          <PlaylistSummaryRow playlist={child} showIcon />
        </li>
      ))}
    </ul>
  );
}

export function PlaylistPage({ playlistId }: { playlistId: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const detail = useQuery(playlistDetailQuery(playlistId));
  const list = useQuery(playlistListQuery());
  const { rename, setTracks, remove } = usePlaylistEdits(playlistId);
  const [editingName, setEditingName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [showAdd, setShowAdd] = useState(false);
  const [showOrganize, setShowOrganize] = useState(false);
  const [lastFailure, setLastFailure] = useState<{ ok: false; conflict: boolean; message: string } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [finderText, setFinderText] = useState('');
  const finderInputRef = useRef<HTMLInputElement>(null);

  // The finder reads only the playlist it was opened on; navigating to
  // another playlist starts from the unfiltered list again.
  useEffect(() => {
    setFinderText('');
  }, [playlistId]);

  const applyEdit = (outcome: PlaylistEditOutcome) => {
    if (outcome.ok) {
      setLastFailure(null);
      return true;
    }
    setLastFailure(outcome);
    return false;
  };

  const applyEditOut = (promise: Promise<PlaylistEditOutcome>) => {
    void promise
      .then((outcome) => {
        applyEdit(outcome);
      })
      .catch(() => {
        // A network failure rejects the mutation instead of returning an
        // outcome; the surface must still offer a recoverable retry.
        setLastFailure({ ok: false, conflict: false, message: t('errors.playlistChangeFailed') });
      });
  };

  // Every edit carries the revision that accompanied the rendered list, so
  // the server compares against the state the listener actually saw.
  const moveEntryTo = (index: number, direction: 'up' | 'down') => {
    const tracks = detail.data?.tracks;
    const revision = detail.data?.revision;
    if (tracks == null || revision == null || setTracks.isPending) return;
    const target = direction === 'up' ? index - 1 : index + 1;
    if (target < 0 || target >= tracks.length) return;
    const ids = tracks.map((track) => track.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(target, 0, moved);
    applyEditOut(setTracks.mutateAsync({ trackIds: ids, revision }));
  };

  const removeEntryAt = (index: number) => {
    const tracks = detail.data?.tracks;
    const revision = detail.data?.revision;
    if (tracks == null || revision == null || setTracks.isPending) return;
    applyEditOut(
      setTracks.mutateAsync({
        trackIds: tracks.filter((_, position) => position !== index).map((track) => track.id),
        revision,
      }),
    );
  };

  const addTrack = (trackId: string) => {
    const tracks = detail.data?.tracks;
    const revision = detail.data?.revision;
    if (tracks == null || revision == null || setTracks.isPending) return;
    applyEditOut(setTracks.mutateAsync({ trackIds: [...tracks.map((track) => track.id), trackId], revision }));
  };

  const submitRename = () => {
    const trimmed = nameDraft.trim();
    const revision = detail.data?.revision;
    if (trimmed.length === 0 || revision == null || rename.isPending) return;
    void rename
      .mutateAsync({ name: trimmed, revision })
      .then((outcome) => {
        if (applyEdit(outcome)) {
          setEditingName(false);
        }
      })
      .catch(() => {
        setLastFailure({ ok: false, conflict: false, message: t('errors.playlistRenameFailed') });
      });
  };

  const submitDelete = () => {
    if (deleting || remove.isPending) return;
    setDeleting(true);
    void remove
      .mutateAsync()
      .then(() => {
        void navigate({ to: '/library' });
      })
      .catch(() => {
        setDeleting(false);
        setLastFailure({ ok: false, conflict: false, message: t('errors.playlistDeleteFailed') });
      });
  };

  if (detail.isPending) {
    return (
      <div className="space-y-6">
        <div className="flex flex-col items-center gap-6 sm:flex-row sm:items-end">
          <div className="skeleton h-44 w-44 rounded-[10px]" />
          <div className="space-y-3">
            <div className="skeleton h-10 w-56" />
            <div className="skeleton h-4 w-32" />
          </div>
        </div>
        <SkeletonRows count={4} />
      </div>
    );
  }
  if (detail.isError || detail.data == null) {
    return (
      <ErrorState
        message={detail.error?.message ?? t('playlist.unavailable')}
        onRetry={() => void detail.refetch()}
      />
    );
  }

  const playlist = detail.data;
  const metas = playlist.tracks.map(trackFromApi);
  const busy = rename.isPending || setTracks.isPending || remove.isPending;
  const parentName = playlist.parentId != null
    ? (list.data ?? []).find((entry) => entry.id === playlist.parentId)?.name
    : undefined;

  // The finder filters the loaded entries only. Matches keep their
  // original positions, so playback and positional edits keep addressing
  // the full list while only the matching rows render.
  const matches = matchPlaylistTracks(playlist.tracks, finderText);
  const filtering = matches != null;
  const visibleTracks = matches != null ? matches.map((entry) => entry.track) : playlist.tracks;
  const positions = filtering
    ? matches.map((entry) => entry.position)
    : playlist.tracks.map((_, index) => index);
  const clearFinder = () => {
    setFinderText('');
    finderInputRef.current?.focus();
  };

  return (
    <div className="space-y-8">
      <header className="flex flex-col items-center gap-6 sm:flex-row sm:items-end">
        <div className="cover h-44 w-44 shrink-0" data-testid="playlist-hero-artwork">
          <PlaylistHeroArtwork tracks={playlist.tracks} name={playlist.name} />
        </div>
        <div className="min-w-0 max-w-full flex-1 text-center sm:text-left">

          {editingName ? (
            <div className="mt-1 flex max-w-md gap-2" data-testid="playlist-rename-form">
              <input
                className="field-input flex-1"
                data-testid="playlist-rename-input"
                aria-label={t('playlist.name')}
                autoFocus
                maxLength={100}
                value={nameDraft}
                onChange={(event) => setNameDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') submitRename();
                  if (event.key === 'Escape') setEditingName(false);
                }}
              />
              <button type="button" className="btn btn-brass px-3 text-xs" disabled={busy} onClick={submitRename}>
                {t('common.save')}
              </button>
              <button
                type="button"
                className="btn btn-ghost px-3 text-xs"
                disabled={busy}
                onClick={() => setEditingName(false)}
              >
                {t('common.cancel')}
              </button>
            </div>
          ) : (
            <h1 className="display mt-1 truncate text-4xl text-paper sm:text-5xl" data-testid="playlist-title">
              {playlist.name}
            </h1>
          )}
          <p className="mt-2 text-sm text-paper-dim" data-testid="playlist-count">
            {t('playlist.tracks', { count: playlist.trackCount })}
          </p>
          {parentName != null || playlist.parentId != null ? (
            <p className="mt-1 text-xs text-paper-faint" data-testid="playlist-parent">
              {parentName != null ? (
                <>
                  {t('playlist.nestedUnder')}{' '}
                  <Link
                    to="/playlists/$playlistId"
                    params={{ playlistId: playlist.parentId ?? '' }}
                    className="hover:text-brass-300 hover:underline"
                  >
                    {parentName}
                  </Link>
                </>
              ) : (
                t('playlist.nestedUnderMissing')
              )}
            </p>
          ) : null}
          {(playlist.tags ?? []).length > 0 ? (
            <p className="mt-3 flex flex-wrap gap-2" data-testid="playlist-tag-list">
              {(playlist.tags ?? []).map((tag) => (
                <span key={foldTag(tag)} className="flex items-center gap-1 rounded-full bg-white/5 px-3 py-1 text-xs text-paper-dim">
                  <TagIcon size={11} className="text-brass-300" />
                  {tag}
                </span>
              ))}
            </p>
          ) : null}
          <div className="mt-5 flex flex-wrap items-center justify-center gap-3 sm:justify-start">
            <button
              type="button"
              className="btn btn-brass"
              data-testid="play-playlist"
              disabled={playlist.tracks.length === 0}
              onClick={() => player.playTrackList(metas, 0)}
            >
              <PlayIcon size={16} />
              {t('common.play')}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              data-testid="shuffle-playlist"
              disabled={playlist.tracks.length === 0}
              aria-label={t('playlist.playShuffled', { name: playlist.name })}
              onClick={() => playSelectionShuffled(metas)}
            >
              <ShuffleIcon size={16} />
              {t('common.shuffle')}
            </button>
            <button
              type="button"
              className="icon-btn"
              data-testid="playlist-rename"
              aria-label={t('playlist.renameAria', { name: playlist.name })}
              title={t('playlist.rename')}
              disabled={busy}
              onClick={() => {
                setNameDraft(playlist.name);
                setEditingName(true);
              }}
            >
              <PencilIcon size={16} />
            </button>
            <button
              type="button"
              className="icon-btn"
              data-testid="playlist-organize"
              aria-label={t('playlist.organizeAria', { name: playlist.name })}
              title={t('playlist.organize')}
              disabled={busy}
              onClick={() => setShowOrganize((value) => !value)}
            >
              <TagIcon size={16} />
            </button>
            <button
              type="button"
              className="icon-btn text-clay-400"
              data-testid="playlist-delete"
              aria-label={t('playlist.deleteAria', { name: playlist.name })}
              title={t('playlist.deleteAria', { name: playlist.name })}
              disabled={busy}
              onClick={submitDelete}
            >
              <TrashIcon size={16} />
            </button>
          </div>
        </div>
      </header>

      <EditOutcomeBanner
        outcome={lastFailure}
        onReload={() => {
          setLastFailure(null);
          void queryClient.invalidateQueries({ queryKey: playlistDetailQuery(playlistId).queryKey });
        }}
      />

      {showOrganize ? (
        <OrganizationPanel playlist={playlist} onDone={() => setShowOrganize(false)} />
      ) : null}

      {deleting ? (
        <div className="panel px-4 py-3 text-sm text-paper-dim" role="status">
          {t('playlist.deleting')}
        </div>
      ) : null}

      <section aria-labelledby="playlist-tracks-heading">
        <SectionHeader
          title={t('playlist.tracks')}
          id="playlist-tracks-heading"
          action={
            <div
              className="flex min-w-0 flex-1 flex-wrap items-center gap-2 sm:flex-none"
              data-testid="playlist-track-finder"
            >
              <div className="relative min-w-0 flex-1 sm:w-64 sm:flex-none">
                <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-paper-faint">
                  <SearchIcon size={14} />
                </span>
                <input
                  ref={finderInputRef}
                  id="playlist-track-finder-input"
                  className="field-input with-leading-icon"
                  type="text"
                  autoComplete="off"
                  data-testid="playlist-track-finder-input"
                  placeholder={t('playlist.finderPlaceholder')}
                  aria-label={t('playlist.finderLabel')}
                  value={finderText}
                  onChange={(event) => setFinderText(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === 'Escape') clearFinder();
                  }}
                />
              </div>
              <button
                type="button"
                className="icon-btn shrink-0"
                data-testid="playlist-track-finder-clear"
                aria-label={t('playlist.finderClear')}
                title={t('playlist.finderClear')}
                disabled={finderText.length === 0}
                onClick={clearFinder}
              >
                <CloseIcon size={14} />
              </button>
              <button
                type="button"
                className="btn btn-ghost shrink-0 px-3 py-1 text-xs"
                data-testid="playlist-toggle-add"
                disabled={busy}
                onClick={() => setShowAdd((value) => !value)}
              >
                {showAdd ? t('common.close') : t('playlist.addTracks')}
              </button>
            </div>
          }
        />
        {showAdd ? <div className="mb-4"><AddTracksPanel onAdd={addTrack} disabled={busy} /></div> : null}
        {playlist.tracks.length === 0 ? (
          <EmptyState
            title={t('playlist.empty')}
            hint={t('playlist.emptyHint')}
          />
        ) : (
          <>
            {filtering ? (
              <div className="mb-3 space-y-1" role="status" data-testid="playlist-track-finder-status">
                <p className="text-xs text-paper-dim">
                  {t('playlist.finderShowing', {
                    count: visibleTracks.length,
                    total: playlist.tracks.length,
                  })}
                </p>
                <p className="text-xs text-paper-faint">{t('playlist.finderReorderHint')}</p>
              </div>
            ) : null}
            {filtering && visibleTracks.length === 0 ? (
              <div
                className="panel flex flex-col items-center gap-1 px-6 py-8 text-center"
                role="status"
                data-testid="playlist-track-finder-empty"
              >
                <p className="text-sm text-paper-dim">{t('playlist.finderNoMatches', { query: finderText.trim() })}</p>
                <p className="max-w-sm text-xs text-paper-faint">{t('playlist.finderNoMatchesHint')}</p>
              </div>
            ) : (
              <TrackList
                tracks={visibleTracks}
                origin={{ tracks: playlist.tracks, positions }}
                context={{ label: playlist.name }}
                showAlbumColumn
                rowActions={(track, position) => (
                  <>
                    {filtering ? null : (
                      <>
                        <button
                          type="button"
                          className="icon-btn"
                          data-testid="playlist-move-up"
                          aria-label={t('playlist.moveUp', { title: track.title })}
                          disabled={busy}
                          onClick={() => moveEntryTo(position, 'up')}
                        >
                          <ChevronUpIcon size={14} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          data-testid="playlist-move-down"
                          aria-label={t('playlist.moveDown', { title: track.title })}
                          disabled={busy}
                          onClick={() => moveEntryTo(position, 'down')}
                        >
                          <ChevronDownIcon size={14} />
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="icon-btn text-clay-400"
                      data-testid="playlist-remove"
                      aria-label={t('playlist.remove', { title: track.title })}
                      disabled={busy}
                      onClick={() => removeEntryAt(position)}
                    >
                      <RemoveIcon size={14} />
                    </button>
                  </>
                )}
              />
            )}
          </>
        )}
      </section>

      {(playlist.children ?? []).length > 0 ? (
        <section aria-labelledby="playlist-children-heading">
          <SectionHeader title={t('playlist.subplaylists')} id="playlist-children-heading" />
          <SubPlaylistRows subplaylists={playlist.children ?? []} />
        </section>
      ) : null}

      <p className="text-xs text-paper-faint">
        <Link to="/library" className="hover:text-brass-300 hover:underline">
          {t('playlist.backToLibrary')}
        </Link>
      </p>
    </div>
  );
}
